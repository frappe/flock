import {test,expect} from '@playwright/test';
import {spawn, type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {freePort,freeRtcBase} from './free-ports';
test('isolated gateway crash honors takeover margin then restores bidirectional media',async({browser})=>{
 test.skip(process.env.RUN_RECOVERY_CRASH!=='1','opt-in isolated process fault');test.setTimeout(115000);
 const serverPort=await freePort(),rtcPort=await freeRtcBase(1);
 const base=`http://127.0.0.1:${serverPort}`;const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 let child:ChildProcess|undefined;let refused=0;
 const launch=async()=>{
  child=spawn(process.execPath,['packages/server/dist/index.js','--fixture-ports'],{env:{...process.env,SERVER_PORT:String(serverPort),RTC_PORT:String(rtcPort)},stdio:['ignore','pipe','pipe']});
  await new Promise<void>((resolve,reject)=>{child!.stdout!.on('data',s=>{if(String(s).includes('signaling ready'))resolve();});child!.once('exit',()=>reject(new Error('Isolated gateway exited during startup')));child!.stderr!.on('data',s=>process.stderr.write(s));});
 };
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});const pages=[await context.newPage(),await context.newPage()];
 try{
  await launch();const room='crash-'+Date.now();
  for(const [i,p] of pages.entries()){
   await p.route('**/config',route=>route.fulfill({json:{signaling:base.replace('http:','ws:')+'/signal'}}));
   await p.route('**/join-token',async route=>{try {const response=await fetch(base+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:route.request().postData()});await route.fulfill({status:response.status,contentType:'application/json',body:await response.text()});}catch{await route.fulfill({status:503,json:{message:'Owned gateway restarting'}});}});
   await p.routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();server.onClose((code,reason)=>{if(reason==='replacement_unavailable')refused++;socket.close({code:code===1006?1001:code,reason});});});
   await p.goto('http://127.0.0.1:7881?recovery=1');await p.locator('#room').fill(room);await p.locator('#subject').fill('p'+i);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();
  }
  const progress=async()=>{for(const p of pages){const sample=()=>p.evaluate(async()=> (window as any).finch.inboundStats());await expect.poll(async()=> (await sample()).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);const before=await sample();await expect.poll(async()=>{const after=await sample();return before.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(s.kind!=='video'||v.framesDecoded>s.framesDecoded)));}).toBe(true);}};
  await progress();const ready=Date.now();await expect.poll(()=>Date.now()-ready,{timeout:7000}).toBeGreaterThan(3500);
  const exited=once(child!,'exit');child!.kill('SIGKILL');await exited;await launch();
  await expect.poll(()=>refused,{timeout:10000}).toBeGreaterThan(0);
  for(const p of pages)await expect(p.locator('#status')).toHaveText('joined',{timeout:80000});
  await progress();
 }finally{await context.close();if(child&&child.exitCode===null){const done=once(child,'exit');child.kill('SIGTERM');await done;}}
});
