import {observeReceiveEpochs,sampleInbound,expectMediaProgress} from './progress';
import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {freePort,freeRtcBase} from './free-ports';
import {useTurnEnv} from './turn-env';
test.describe.configure({mode:'parallel'});
test('shared cross-Worker pipes follow receiver demand and preserve unrelated exact media identities',async({browser})=>{
 const restoreTurn=useTurnEnv();
 const {start}=await import('../../packages/server/dist/index.js');
 const port=await freePort();
 let app:Awaited<ReturnType<typeof start>>;
 try{app=await start({port,rtcPort:await freeRtcBase(3),workerCount:3,roomWorkerParticipantLimit:2,testParticipantLimit:8,testFaults:true});}catch(error){restoreTurn();throw error;}
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const context=await browser.newContext(),pages:any[]=[];await observeReceiveEpochs(context);
 const health=async()=>await(await fetch(`http://127.0.0.1:${port}/health`)).json();
 try{
  const room='sharded-'+crypto.randomUUID();
  for(let i=0;i<5;i++){
   const page=await context.newPage();pages.push(page);
   await page.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
   await page.route('**/join-token',async r=>{const b=JSON.parse(r.request().postData()!);const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({...b,actions:i<2?['publish_audio','publish_video','publish_screen']:['subscribe']})});await r.fulfill({status:response.status,json:await response.json()});});
   await page.goto('http://127.0.0.1:7881');
   if(i<2)await page.evaluate(()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),dest=ctx.createMediaStreamDestination();gain.gain.value=.1;osc.connect(gain).connect(dest);osc.start();const native=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=async constraints=>{if(constraints?.video)return native(constraints);await ctx.resume();return dest.stream;};});
   await page.locator('#room').fill(room);await page.locator('#subject').fill('shard-'+i);await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');
   if(i<2){await page.locator('#mic').click();await page.locator('#camera').click();}
  }
  const samples=async(page:any)=>sampleInbound(page);
  for(const page of pages.slice(2))await expect.poll(async()=>(await samples(page)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length,{timeout:8000}).toBe(4);
  await expect.poll(async()=>(await health()).pipes).toMatchObject({representations:8,references:12});
  console.log('ROOM_SPILL_PROOF',JSON.stringify({limit:2,workers:(await health()).workers.map((w:any)=>w.participants),pipes:(await health()).pipes}));
  for(const page of pages.slice(2))await page.evaluate(async()=>(window as any).finch.setReceiverDemand(1,{visible:[]}));
  await expect.poll(async()=>(await health()).pipes).toMatchObject({representations:4,references:6});
  await expect.poll(async()=>(await samples(pages[3])).filter((s:any)=>s.kind==='audio'&&s.bytesReceived>0).length).toBe(2);
  const exact=(await samples(pages[3])).filter((s:any)=>s.kind==='audio');expect(exact).toHaveLength(2);
  const verify=async()=>{const next=await samples(pages[3]);for(const before of exact){const after=next.find((s:any)=>s.producerId===before.producerId);expectMediaProgress(before,after);Object.assign(before,after);}};
  await pages[2].evaluate(async()=>(window as any).finch.leave());
  await expect.poll(async()=>(await health()).pipes).toMatchObject({representations:4,references:4});
  for(let i=0;i<3;i++){await pages[3].waitForTimeout(250);await verify();}
  await pages[4].evaluate(async()=>(window as any).finch.leave());
  await expect.poll(async()=>(await health()).pipes).toMatchObject({representations:2,references:2});
  for(let i=0;i<3;i++){await pages[3].waitForTimeout(250);await verify();}
  await pages[3].evaluate(async()=>(window as any).finch.leave());
  await expect.poll(async()=>(await health()).pipes).toMatchObject({representations:0,references:0,pairs:0});
  console.log('SHARDED_PIPE_PROOF',JSON.stringify({exact:exact.map((s:any)=>({producerId:s.producerId,consumerId:s.consumerId,bytes:s.bytesReceived})),final:(await health()).pipes,workers:(await health()).workers.map((w:any)=>w.participants)}));
 }finally{try{await context.close();}finally{try{await app.close();}finally{restoreTurn();}}}
});

for(const size of [2,3,10])test(`room-affine ${size}-person media stays on one of three Workers with zero pipes`,async({browser})=>{
 const restoreTurn=useTurnEnv();
 const {start}=await import('../../packages/server/dist/index.js');
 const port=await freePort();
 let app:Awaited<ReturnType<typeof start>>;
 try{app=await start({port,rtcPort:await freeRtcBase(3),workerCount:3,testParticipantLimit:10,testFaults:true});}catch(error){restoreTurn();throw error;}
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const context=await browser.newContext(),pages:any[]=[];await observeReceiveEpochs(context);
 const health=async()=>await(await fetch(`http://127.0.0.1:${port}/health`)).json();
 try{
  const room='sharded-'+crypto.randomUUID();
  for(let i=0;i<size;i++){
   const page=await context.newPage();pages.push(page);
   await page.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
   await page.route('**/join-token',async r=>{const b=JSON.parse(r.request().postData()!);const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({...b,actions:i===0?['publish_audio']:['subscribe']})});await r.fulfill({status:response.status,json:await response.json()});});
   await page.goto('http://127.0.0.1:7881');
   if(i===0)await page.evaluate(()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),dest=ctx.createMediaStreamDestination();gain.gain.value=.1;osc.connect(gain).connect(dest);osc.start();const native=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=async constraints=>{if(constraints?.video)return native(constraints);await ctx.resume();return dest.stream;};});
   await page.locator('#room').fill(room);await page.locator('#subject').fill('shard-'+i);await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');
   if(i===0)await page.locator('#mic').click();
  }
  for(const page of pages.slice(1))await expect.poll(async()=>(await sampleInbound(page)).filter((s:any)=>s.bytesReceived>0).length).toBe(1);
  const before=await sampleInbound(pages[1]);
  await pages[1].waitForTimeout(250);
  const after=await sampleInbound(pages[1]);expectMediaProgress(before[0],after.find((s:any)=>s.producerId===before[0].producerId));
  await expect.poll(async()=>(await health()).workers.map((w:any)=>w.participants)).toEqual([size,0,0]);
  const observed=await health();
  expect(observed.pipes).toMatchObject({pairs:0,representations:0,references:0});
  console.log('ROOM_AFFINE_MEDIA_PROOF',JSON.stringify({size,workers:observed.workers.map((w:any)=>w.participants),pipes:observed.pipes}));
 }finally{try{await context.close();}finally{try{await app.close();}finally{restoreTurn();}}}
});
