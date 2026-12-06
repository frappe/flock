import {observeReceiveEpochs,sampleInbound,expectMediaProgress} from './progress';
import {test,expect} from '@playwright/test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {freePort,freeRtcBase} from './free-ports';
for(const workers of [2,4])test(`one of ${workers} Workers dies: recovery stays below ten seconds and unaffected exact media keeps flowing`,async({browser})=>{
 test.setTimeout(30000);
 const serverPort=await freePort(),rtcPort=await freeRtcBase(workers);
 const child=spawn(process.execPath,['tests/browser/sharded-host.mjs'],{env:{...process.env,SERVER_PORT:String(serverPort),RTC_PORT:String(rtcPort),SHARDED_WORKERS:String(workers),TURN_SECRET_FILE:process.cwd()+'/.dev/data/turn-secret',TURN_URLS:'turn:127.0.0.1:3478?transport=udp'},stdio:['ignore','pipe','pipe']});
 let childError='';child.stderr.on('data',s=>{childError+=s;});
 const context=await browser.newContext(),pages:any[]=[];await observeReceiveEpochs(context);
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const health=async()=>await(await fetch(`http://127.0.0.1:${serverPort}/health`)).json();
 try{
  await new Promise<void>((resolve,reject)=>{child.stdout.on('data',s=>{if(String(s).includes('signaling ready'))resolve();});child.once('exit',()=>reject(Error(childError)));});
  const room='sharded-'+Date.now();
  const affectedReceiver=1;
  for(let i=0;i<(workers===4?6:4);i++){
   const publishes=i===0||i===2;
   const page=await context.newPage();pages.push(page);
   await page.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${serverPort}/signal`}}));
   await page.route('**/join-token',async r=>{const b=JSON.parse(r.request().postData()!);const response=await fetch(`http://127.0.0.1:${serverPort}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({...b,actions:publishes?['publish_audio']:['subscribe']})});await r.fulfill({status:response.status,json:await response.json()});});
   await page.goto('http://127.0.0.1:7881?recovery=1');
   if(publishes)await page.evaluate(()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),dest=ctx.createMediaStreamDestination();gain.gain.value=.1;osc.connect(gain).connect(dest);osc.start();navigator.mediaDevices.getUserMedia=async()=>{await ctx.resume();return dest.stream.clone();};});
   await page.locator('#room').fill(room);await page.locator('#subject').fill('shard-'+i);await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');
   if(publishes)await page.locator('#mic').click();
  }
  const samples=async(page:any)=>sampleInbound(page);
  for(const page of [pages[1],...pages.slice(3)])await expect.poll(async()=>(await samples(page)).filter((s:any)=>s.bytesReceived>0).length,{timeout:8000}).toBe(2);

  const lost=(await pages[0].evaluate(async()=>(window as any).finch.mediaInventory())).producers[0].id;
  const source=(await pages[2].evaluate(async()=>(window as any).finch.mediaInventory())).producers[0].id;
  const before=(await samples(pages[3])).find((s:any)=>s.producerId===source);
  expect(before.bytesReceived).toBeGreaterThan(0);
  const old=(await health()).workers[0];
  expect(Number(readFileSync(`/proc/${old.pid}/stat`,'utf8').split(') ')[1].split(' ')[1])).toBe(child.pid);
  const began=Date.now(),windows:any[]=[];
  process.kill(old.pid,'SIGKILL');
  let previous=before,recovered=false;
  while(Date.now()-began<10000){
   expect(child.exitCode,childError).toBeNull();
   await pages[3].waitForTimeout(200);
   const exact=(await samples(pages[3])).find((s:any)=>s.producerId===source);
   expectMediaProgress(previous,exact);previous=exact;
   const current=await samples(pages[affectedReceiver]);
   windows.push({ms:Date.now()-began,producerId:source,consumerId:exact.consumerId,bytes:exact.bytesReceived});
   const receiver=await samples(pages[3]);
   if(current.some((s:any)=>s.producerId===source&&s.bytesReceived>0)&&receiver.some((s:any)=>s.producerId!==source&&s.producerId!==lost&&s.bytesReceived>0)&&await pages[0].locator('#status').textContent()==='joined'&&await pages[affectedReceiver].locator('#status').textContent()==='joined'){expect(receiver.some((s:any)=>s.producerId===lost)).toBe(false);recovered=true;break;}
  }
  expect(recovered).toBe(true);const recoveryMs=Date.now()-began;expect(recoveryMs).toBeLessThan(10000);
  for(let i=0;i<3;i++){await pages[3].waitForTimeout(250);const exact=(await samples(pages[3])).find((s:any)=>s.producerId===source);expectMediaProgress(previous,exact);previous=exact;}
  const after=await health();expect(after.workers[0].pid).not.toBe(old.pid);
  console.log('WORKER_FAILURE_PROOF',JSON.stringify({workers,recoveryMs,oldPid:old.pid,newPid:after.workers[0].pid,placements:after.workers.map((w:any)=>w.participants),pipes:after.pipes,unaffected:windows}));
 }finally{await context.close();if(child.exitCode===null){const done=once(child,'exit');child.kill('SIGTERM');await done;}}
});
