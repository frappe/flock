import {demoOrigin,turnUdpUrl} from './stack-urls';
import {test,expect} from '@playwright/test';
import {progressUntil,observeReceiveEpochs,expectMediaProgress,sampleInbound} from './progress';
import {freePort,freeRtcBase} from './free-ports';
import {useTurnEnv} from './turn-env';
import {advancedFrom,delay} from './progress-wait';

test.describe.configure({mode:'parallel'});

for(const scenario of [false,true,'transport','slow-sender-stats','slow-receiver-stats']){
const slowStats=typeof scenario==='string'&&scenario.startsWith('slow-');
const permanent=slowStats?'transport':scenario;
test(scenario==='slow-receiver-stats'?'native receive stats work stays inside the health sampling cadence':scenario==='slow-sender-stats'?'slow native sender stats cannot postpone receive transport repair':permanent==='transport'?'video Consumer exhaustion replaces the receive transport once and restores decode':permanent===true?'permanent video blackhole exhausts bounded transport repair with a typed visible error':'video stall requests a keyframe before recreating its Consumer while every unaffected path advances',async({browser})=>{
 test.setTimeout(90000);
 const restoreTurn=useTurnEnv(turnUdpUrl);
 const port=await freePort();
 let app:Awaited<ReturnType<typeof import('../../packages/server/dist/index.js').start>>|undefined;
 try{
  const {start}=await import('../../packages/server/dist/index.js');
  const {readFileSync}=await import('node:fs');
  app=await start({port,rtcPort:await freeRtcBase(1),testFaults:true});
  const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
  const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
  await observeReceiveEpochs(context);
  const a=await context.newPage(),b=await context.newPage();let pause:(id:string)=>void=()=>{throw Error('No socket');};
  try{
   if(slowStats)await b.addInitScript(receiver=>{
    const delay=async(report:RTCStatsReport)=>{if((window as any).senderStatsDelay&&[...report.values()].some(r=>r.type===(receiver?'inbound-rtp':'outbound-rtp')))await new Promise(r=>setTimeout(r,receiver?120:600));return report;};
    const pc=RTCPeerConnection.prototype.getStats;
    RTCPeerConnection.prototype.getStats=async function(...args){return delay(await pc.apply(this,args));};
    const sender=RTCRtpSender.prototype.getStats;
    RTCRtpSender.prototype.getStats=async function(){return delay(await sender.call(this));};
    const receive=RTCRtpReceiver.prototype.getStats;
    RTCRtpReceiver.prototype.getStats=async function(){return delay(await receive.call(this));};
   },scenario==='slow-receiver-stats');
   await b.routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();server.onMessage(raw=>{const m=JSON.parse(String(raw));if(permanent===true&&m.result?.observedAt)for(const c of m.result.consumers)c.paused=false;socket.send(JSON.stringify(m));});pause=id=>server.send(JSON.stringify({id:999999,method:'testPauseConsumer',data:{consumerId:id,permanent}}));});
   const room='receiver-health-'+crypto.randomUUID();
   for(const [p,subject] of [[a,'a'],[b,'b']] as const){
    await p.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
    await p.route('**/join-token',async r=>{const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:r.request().postData()});await r.fulfill({status:response.status,contentType:'application/json',body:await response.text()});});
    await p.goto(demoOrigin);await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();
   }
   const sample=sampleInbound;
   await expect.poll(async()=> (await sample(b)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
   await expect.poll(async()=> (await sample(a)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
   const originalRecv=(await b.evaluate(async()=> (window as any).finch.mediaInventory())).transports.find((t:any)=>t.direction==='recv').id;
   const rows=await sample(b),affected=rows.find((s:any)=>s.kind==='video'),healthyAudio=rows.find((s:any)=>s.kind==='audio');
   const advances=(old:any[],next:any[])=>old.every((r:any)=>{const v=next.find((v:any)=>v.producerId===r.producerId);if(!v)return false;if(v.consumerId!==r.consumerId)return !!permanent&&v.bytesReceived>0&&v.packetsReceived>0;return v.bytesReceived>r.bytesReceived&&(r.kind!=='video'||v.framesDecoded>r.framesDecoded);});
   const unaffected=async()=>{
    const x=await sample(a),y=(await sample(b)).filter((s:any)=>s.producerId!==affected.producerId);
    if(permanent){
     await b.waitForTimeout(1000);
     for(const [page,old] of [[a,x],[b,y]] as const){const next=await sample(page);if(page===b&&(await b.evaluate(async()=> (window as any).finch.mediaInventory())).transports.every((t:any)=>t.id!==originalRecv))continue;expect(old).toHaveLength(page===a?2:1);for(const r of old){const v=next.find((v:any)=>v.producerId===r.producerId);if(v.consumerId!==r.consumerId){expect(permanent).toBeTruthy();expect(page).toBe(b);expect(v.bytesReceived).toBeGreaterThan(0);expect(v.packetsReceived).toBeGreaterThan(0);}else expectMediaProgress(r,v);}}
     return;
    }
    const nextA=await advancedFrom(x,()=>sample(a),advances,{label:'unaffected sender'});
    const nextB=await advancedFrom(y,()=>sample(b),advances,{label:'unaffected receiver'});
    for(const [page,old,next] of [[a,x,nextA],[b,y,nextB]] as const){
     expect(old).toHaveLength(page===a?2:1);
     for(const r of old){const v=next.find((v:any)=>v.producerId===r.producerId);expectMediaProgress(r,v);}
    }
   };
   if(slowStats)await b.evaluate(()=>{(window as any).senderStatsDelay=true;});
   pause(affected.consumerId);const start=Date.now();
   // Negative control: keep the paused Consumer flat across a detector sampling
   // window while the unaffected paths advance.
   await unaffected();const frozen=(await sample(b)).find((s:any)=>s.producerId===affected.producerId);
   await delay(1000);expect((await sample(b)).find((s:any)=>s.producerId===affected.producerId).bytesReceived).toBe(frozen.bytesReceived);
   if(permanent===true){
    await progressUntil(45000,unaffected,async()=> (await b.locator('#status').textContent())?.includes('media_recovery_exhausted')??false);
    const report=JSON.parse(await b.evaluate(async()=> (window as any).finch.exportDiagnostics()));
    const actions=report.recovery.map((e:any)=>e.action);
    expect(actions).toEqual(['request_keyframe','recreate_consumer','replace_recv_transport','exhausted']);
    const elapsed=Date.now()-start;console.log('permanent receive give-up/observed ms',report.recovery.find((e:any)=>e.action==='exhausted').at-start,elapsed);
    await expect.poll(async()=> (await sample(b)).some((r:any)=>r.producerId===healthyAudio.producerId&&r.bytesReceived>0),{timeout:10000}).toBe(true);
    for(let i=0;i<2;i++){const before=(await sample(b)).find((r:any)=>r.producerId===healthyAudio.producerId);await unaffected();expectMediaProgress(before,(await sample(b)).find((r:any)=>r.producerId===healthyAudio.producerId));}
    const stable=JSON.parse(await b.evaluate(async()=> (window as any).finch.exportDiagnostics()));
    expect(stable.recovery.map((e:any)=>e.action)).toEqual(actions);
    expect((await sample(b)).find((s:any)=>s.producerId===affected.producerId)?.framesDecoded??0).toBe(0);
    return;
   }
   await progressUntil(30000,unaffected,async()=> (await sample(b)).some((s:any)=>s.producerId===affected.producerId&&s.consumerId!==affected.consumerId&&s.bytesReceived>0&&s.framesDecoded>0));
   const repairMs=Date.now()-start;const report=JSON.parse(await b.evaluate(async()=> (window as any).finch.exportDiagnostics()));console.log('RECEIVE_PHASE_PROOF',JSON.stringify({scenario,start,repairMs,recovery:report.recovery,phases:report.recoveryPhases}));if(permanent==='transport')expect(repairMs).toBeLessThan(9000);const attempt=report.recovery.find((e:any)=>e.id===affected.consumerId&&e.action==='recreate_consumer');expect(attempt).toBeTruthy();const keyframe=report.recovery.find((e:any)=>e.id===affected.consumerId&&e.action==='request_keyframe');expect(keyframe.at).toBeLessThan(attempt.at);if(permanent==='transport')expect(report.recovery.some((e:any)=>e.action==='replace_recv_transport')).toBe(true);console.log('receive keyframe/recreate/first media ms',keyframe.at-start,attempt.at-start,repairMs);
   await expect.poll(async()=> (await sample(b)).some((r:any)=>r.producerId===healthyAudio.producerId&&r.bytesReceived>0)).toBe(true);
   // Two rounds prove both directions keep advancing after the repaired
   // Consumer settles; a third identical window only repeats the same proof.
   for(let i=0;i<2;i++){
    const before=await sample(b),reverse=await sample(a);
    const after=await advancedFrom(before,()=>sample(b),(old,next)=>old.every((s:any)=>next.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(s.kind!=='video'||v.framesDecoded>s.framesDecoded)&&(typeof s.totalAudioEnergy!=='number'||v.totalAudioEnergy>s.totalAudioEnergy))),{label:'receive progress'});
    const reverseAfter=await advancedFrom(reverse,()=>sample(a),(old,next)=>old.every((s:any)=>next.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived)),{label:'reverse progress'});
    expect(before).toHaveLength(2);expect(after).toHaveLength(2);if(!permanent)expect(after.find((s:any)=>s.producerId===healthyAudio.producerId).consumerId).toBe(healthyAudio.consumerId);
    expect(reverse.every((s:any)=>reverseAfter.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived))).toBe(true);
   }
   expect((await b.evaluate(async()=> (window as any).finch.mediaInventory())).consumers).toHaveLength(2);
  }catch(error){console.log(await b.evaluate(async()=> (window as any).finch.exportDiagnostics()));throw error;}finally{await context.close();}
 }finally{await app?.close();restoreTurn();}
});
}
