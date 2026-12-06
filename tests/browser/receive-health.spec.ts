import {test,expect} from '@playwright/test';
import {freePort,freeRtcBase} from './free-ports';
import {useTurnEnv} from './turn-env';
import {advancedFrom, delay} from './progress-wait';

test('one paused SFU audio Consumer is recreated while video and reverse media keep flowing',async({browser})=>{
 const restoreTurn=useTurnEnv();
 const port=await freePort();
 let app:Awaited<ReturnType<typeof import('../../packages/server/dist/index.js').start>>|undefined;
 try{
  const {start}=await import('../../packages/server/dist/index.js');
  const {readFileSync}=await import('node:fs');
  app=await start({port,rtcPort:await freeRtcBase(1),testFaults:true});
  const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
  const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
  const a=await context.newPage(),b=await context.newPage();let pause:(id:string)=>void=()=>{throw Error('No socket');};
  try{
   await b.routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();pause=id=>server.send(JSON.stringify({id:999999,method:'testPauseConsumer',data:{consumerId:id}}));});
   const room='receiver-health-'+Date.now();
   for(const [p,subject] of [[a,'a'],[b,'b']] as const){
    await p.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
    await p.route('**/join-token',async r=>{const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:r.request().postData()});await r.fulfill({status:response.status,contentType:'application/json',body:await response.text()});});
    await p.goto('http://127.0.0.1:7881');await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();
   }
   const sample=(p:typeof a)=>p.evaluate(async()=> (window as any).finch.inboundStats());
   await expect.poll(async()=> (await sample(b)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
   const rows=await sample(b),audio=rows.find((s:any)=>s.kind==='audio'),video=rows.find((s:any)=>s.kind==='video');
   pause(audio.consumerId);const start=Date.now();
   // Negative control: a paused Consumer stays flat across two full detector
   // sampling windows before repair is allowed to run.
   await delay(1000);const frozen=(await sample(b)).find((s:any)=>s.producerId===audio.producerId);await delay(1000);expect((await sample(b)).find((s:any)=>s.producerId===audio.producerId).bytesReceived).toBe(frozen.bytesReceived);
   await expect.poll(async()=> (await sample(b)).some((s:any)=>s.producerId===audio.producerId&&s.consumerId!==audio.consumerId&&s.bytesReceived>0),{timeout:15000}).toBe(true);
   const repairMs=Date.now()-start;const report=JSON.parse(await b.evaluate(async()=> (window as any).finch.exportDiagnostics()));const attempt=report.recovery.find((e:any)=>e.id===audio.consumerId&&e.action==='recreate_consumer');expect(attempt).toBeTruthy();console.log('receive detection/repair ms',attempt.at-start,repairMs);
   for(let i=0;i<3;i++){
    const before=await sample(b),reverse=await sample(a);
    const after=await advancedFrom(before,()=>sample(b),(old,next)=>old.every((s:any)=>next.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(s.kind!=='video'||v.framesDecoded>s.framesDecoded)&&(typeof s.totalAudioEnergy!=='number'||v.totalAudioEnergy>s.totalAudioEnergy))),{label:'receive progress'});
    const reverseAfter=await advancedFrom(reverse,()=>sample(a),(old,next)=>old.every((s:any)=>next.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived)),{label:'reverse progress'});
    expect(after.find((s:any)=>s.kind==='video').consumerId).toBe(video.consumerId);
    expect(reverse.every((s:any)=>reverseAfter.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived))).toBe(true);
   }
   expect((await b.evaluate(async()=> (window as any).finch.mediaInventory())).consumers).toHaveLength(2);
  }finally{await context.close();}
 }finally{await app?.close();restoreTurn();}
});
