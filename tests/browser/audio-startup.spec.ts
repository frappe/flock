import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {start} from '../../packages/server/dist/index.js';
import {freePort,freeRtcBase} from './free-ports';
import {useTurnEnv} from './turn-env';

test('microphones that fit the selection slots receive media before a level report',async({browser})=>{
 const restoreTurn=useTurnEnv();
 const port=await freePort();
 let app:Awaited<ReturnType<typeof start>>;
 try{app=await start({port,rtcPort:await freeRtcBase(1),testParticipantLimit:4});}catch(error){restoreTurn();throw error;}
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const context=await browser.newContext();
 const room='startup-'+Date.now();
 try{
  async function join(subject:string,gain:number){
   const p=await context.newPage();
   await p.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
   await p.route('**/join-token',async r=>{const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:r.request().postData()});await r.fulfill({status:response.status,contentType:'application/json',body:await response.text()});});
   await p.goto('http://127.0.0.1:7881');
   await p.evaluate(gain=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),volume=ctx.createGain(),dest=ctx.createMediaStreamDestination();volume.gain.value=gain;osc.connect(volume).connect(dest);osc.start();(window as any).startupAudio=ctx;navigator.mediaDevices.getUserMedia=async()=>{await ctx.resume();return dest.stream;};},gain);
   await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
   return p;
  }
  const first=await join('first',.1);await first.locator('#mic').click();
  const receiver=await join('receiver',0);
  await expect.poll(async()=>(await receiver.evaluate(async()=>(window as any).finch.inboundStats())).filter((s:any)=>s.bytesReceived>0).length).toBe(1);
  // A below-threshold source produces real RTP but no qualifying level report.
  // Once room observation has begun this must still be ready without waiting
  // for speech: both microphones fit in the three selection slots.
  const quiet=await join('quiet',.00001);await quiet.locator('#mic').click();
  await expect.poll(()=>quiet.evaluate(async()=>(await (window as any).finch.mediaInventory()).producers.length)).toBe(1);
  const id=await quiet.evaluate(async()=>(await (window as any).finch.mediaInventory()).producers[0].id);
  await expect.poll(async()=>(await receiver.evaluate(async()=>(window as any).finch.inboundStats())).some((s:any)=>s.producerId===id&&s.bytesReceived>0),{timeout:5000}).toBe(true);
 }finally{try{await context.close();}finally{try{await app.close();}finally{restoreTurn();}}}
});

test('three other open microphones fit when the receiver also publishes its own microphone',async({browser})=>{
 const restoreTurn=useTurnEnv();
 const port=await freePort();
 let app:Awaited<ReturnType<typeof start>>;
 try{app=await start({port,rtcPort:await freeRtcBase(1),testParticipantLimit:4});}catch(error){restoreTurn();throw error;}
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const context=await browser.newContext();
 const room='own-mic-'+Date.now();
 try{
  async function join(subject:string,gain:number){
   const p=await context.newPage();
   await p.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
   await p.route('**/join-token',async r=>{const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:r.request().postData()});await r.fulfill({status:response.status,contentType:'application/json',body:await response.text()});});
   await p.goto('http://127.0.0.1:7881');
   await p.evaluate(gain=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),volume=ctx.createGain(),dest=ctx.createMediaStreamDestination();volume.gain.value=gain;osc.connect(volume).connect(dest);osc.start();(window as any).startupAudio=ctx;navigator.mediaDevices.getUserMedia=async()=>{await ctx.resume();return dest.stream;};},gain);
   await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
   return p;
  }
  const receiver=await join('receiver',.1);await receiver.locator('#mic').click();
  const others=[];
  for(let i=0;i<3;i++){const page=await join('quiet-'+i,.00001);await page.locator('#mic').click();others.push(page);}
  await expect.poll(()=>others[2].evaluate(async()=>(await (window as any).finch.mediaInventory()).producers.length)).toBe(1);
  const id=await others[2].evaluate(async()=>(await (window as any).finch.mediaInventory()).producers[0].id);
  await expect.poll(async()=>(await receiver.evaluate(async()=>(window as any).finch.inboundStats())).some((s:any)=>s.producerId===id&&s.bytesReceived>0),{timeout:5000}).toBe(true);
  await expect.poll(async()=>(await receiver.evaluate(async()=>(window as any).finch.inboundStats())).filter((s:any)=>s.bytesReceived>0).length).toBe(3);
  console.log('OWN_MIC_SLOT_PROOF',JSON.stringify(await receiver.evaluate(async()=>(window as any).finch.inboundStats())));
 }finally{try{await context.close();}finally{try{await app.close();}finally{restoreTurn();}}}
});
