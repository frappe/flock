import {chromium} from 'playwright';
import {readFileSync} from 'node:fs';
import {Worker} from 'node:worker_threads';
import {start} from '../../packages/server/dist/index.js';
const count=Number(process.env.PUBLISHERS??2),samples=Number(process.env.SAMPLES??10);
const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
const app=await start({port:7871,rtcPort:50131,testParticipantLimit:Math.max(4,count+1)});
const browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});
const context=await browser.newContext();const load:Worker[]=[];
const room='startup-latency-'+Date.now();
try{
 async function join(subject:string,publisher:boolean){
  const p=await context.newPage();
  await p.route('**/config',r=>r.fulfill({json:{signaling:'ws://127.0.0.1:7871/signal'}}));
  await p.route('**/join-token',async r=>{const body={...r.request().postDataJSON(),actions:publisher?['publish_audio','publish_video','publish_screen']:['subscribe']};const response=await fetch('http://127.0.0.1:7871/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify(body)});await r.fulfill({status:response.status,contentType:'application/json',body:await response.text()});});
  await p.goto('http://127.0.0.1:7881');
  if(publisher)await p.evaluate(()=>{const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();osc.connect(dest);osc.start();navigator.mediaDevices.getUserMedia=async c=>{if(c?.audio){await ctx.resume();return dest.stream;}return original(c);};});
  await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);
  await p.evaluate(()=>{const w=window as any;w.startupBegin=performance.now();w.startupResult={};w.startupTimer=setInterval(async()=>{const rows=await w.finch?.inboundStats().catch(()=>[]);for(const s of rows??[]){if(s.kind==='audio'&&s.bytesReceived>0)w.startupResult.audio??=performance.now()-w.startupBegin;if(s.kind==='video'&&s.framesDecoded>0)w.startupResult.video??=performance.now()-w.startupBegin;}},20);});
  await p.locator('#join').click();await p.locator('#status').filter({hasText:'joined'}).waitFor({timeout:5000});return p;
 }
 for(let i=0;i<count;i++){
  const p=await join('publisher-'+i,true);
  await p.evaluate(async()=>{const w=window as any;await w.finch.publishMic();await w.finch.publishCamera();});
  console.log('PUBLISHER_INVENTORY',await p.evaluate(async()=>(await (window as any).finch.mediaInventory()).producers));
 }
 if(process.env.STARTUP_LOAD==='1')for(let i=0;i<2;i++)load.push(new Worker(`const {performance}=require('node:perf_hooks');setInterval(()=>{const end=performance.now()+75;while(performance.now()<end){}},100);`,{eval:true}));
 for(let i=0;i<samples;i++){
  const p=await join('receiver-'+i,false);
  try{await p.waitForFunction(()=>{const r=(window as any).startupResult;return r.audio!==undefined&&r.video!==undefined;},{},{timeout:5000});}
  catch{console.log('STARTUP_TIMEOUT',JSON.stringify({publishers:count,load:process.env.STARTUP_LOAD??'0',sample:i,diagnostics:await p.evaluate(async()=>JSON.parse(await (window as any).finch.exportDiagnostics())),...await p.evaluate(()=>(window as any).startupResult)}));throw Error('media readiness exceeded 5000ms');}
  const result=await p.evaluate(()=>(window as any).startupResult);
  console.log('STARTUP_SAMPLE',JSON.stringify({publishers:count,load:process.env.STARTUP_LOAD??'0',sample:i,...result}));
  await p.evaluate(async()=>{clearInterval((window as any).startupTimer);await (window as any).finch.leave();});await p.close();
 }
}finally{await Promise.all(load.map(w=>w.terminate()));await context.close();await browser.close();await app.close();}
