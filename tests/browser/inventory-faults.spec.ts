import {test,expect} from '@playwright/test';
import {advancedFrom,delay} from './progress-wait';

test('lost inventory events reconcile exact publications; reset/missing stats and playback rejection stay distinct from media loss',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 const a=await context.newPage(),b=await context.newPage();
 try{
  await b.routeWebSocket('**/signal',ws=>{const server=ws.connectToServer();server.onMessage(data=>{const m=JSON.parse(String(data));if(m.event!=='producer'&&m.event!=='producerClosed')ws.send(data);});});
  await b.addInitScript(()=>{
   const w=window as any;w.statsMode='normal';w.rejectPlay=false;
   const stats=RTCRtpReceiver.prototype.getStats;
   RTCRtpReceiver.prototype.getStats=async function(){
    const bypass=w.nativeReads>0;if(bypass)w.nativeReads--;const result=await stats.call(this);if(bypass)return result;if(w.statsMode==='missing')return new Map() as any;
    if(w.statsMode==='reset')return new Map([...result].map(([id,r]:[string,any])=>[id,r.type==='inbound-rtp'?{...r,packetsReceived:0,bytesReceived:0,framesDecoded:0}:r])) as any;return result;
   };
   const play=HTMLMediaElement.prototype.play;
   HTMLMediaElement.prototype.play=function(){return w.rejectPlay?Promise.reject(new DOMException('Fixture autoplay denied','NotAllowedError')):play.call(this);};
  });
  const room='inventory-fault-'+Date.now();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){await p.goto('http://127.0.0.1:7881');await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();}
  const sample=(p:typeof a)=>p.evaluate(async()=>{const w=window as any;w.nativeReads=2;return w.finch.inboundStats();});
  await expect.poll(async()=> (await sample(b)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length,{timeout:12000}).toBe(2);
  await expect.poll(async()=> (await sample(a)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  const windowProgress=async()=>{const [x,y]=await Promise.all([sample(a),sample(b)]);const advances=(old:any[],next:any[])=>old.every((r:any)=>{const s=next.find((s:any)=>s.producerId===r.producerId);return !!s&&s.consumerId===r.consumerId&&s.bytesReceived>r.bytesReceived&&(r.kind!=='video'||s.framesDecoded>r.framesDecoded);});const [nextA,nextB]=await Promise.all([advancedFrom(x,()=>sample(a),advances,{label:'sender progress'}),advancedFrom(y,()=>sample(b),advances,{label:'receiver progress'})]);for(const [old,next] of [[x,nextA],[y,nextB]] as const){expect(old).toHaveLength(2);for(const r of old){const s=next.find((s:any)=>s.producerId===r.producerId);expect(s.consumerId).toBe(r.consumerId);expect(s.bytesReceived).toBeGreaterThan(r.bytesReceived);if(r.kind==='video')expect(s.framesDecoded).toBeGreaterThan(r.framesDecoded);}}};
  for(let i=0;i<3;i++)await windowProgress();
  // Actual playback failure, while exact-path RTP and decode continue.
  const videoId=(await sample(b)).find((s:any)=>s.kind==='video').producerId;
  expect(await b.evaluate(async id=>{(window as any).rejectPlay=true;const el=document.getElementById(id) as HTMLVideoElement;el.pause();try{await el.play();return false;}catch{return el.paused;}},videoId)).toBe(true);
  for(let i=0;i<3;i++)await windowProgress();
  const report=JSON.parse(await b.evaluate(async id=> (window as any).finch.exportDiagnostics([{producerId:id,playRejected:true,paused:true}]),videoId));
  expect(report.playback).toEqual([{producerId:videoId,playRejected:true,paused:true}]);expect(report.recovery).toEqual([]);
  await b.evaluate(async id=>{(window as any).rejectPlay=false;await (document.getElementById(id) as HTMLVideoElement).play();},videoId);
  // Reset and unavailable stats are unknown, never eligibility for repair.
  for(const mode of ['reset','missing']){
   await b.evaluate(mode=>{(window as any).statsMode=mode;},mode);
   const unknownAt=Date.now();
   for(let i=0;i<5;i++)await windowProgress();
   if(Date.now()-unknownAt<4000)await delay(4000-(Date.now()-unknownAt));
   const evidence=JSON.parse(await b.evaluate(async()=> (window as any).finch.exportDiagnostics()));
   expect(evidence.media.filter((s:any)=>s.direction==='recv').every((s:any)=>s.counters.bytesReceived===(mode==='reset'?0:null))).toBe(true);
   expect(await b.evaluate(()=>(window as any).finch.mediaHealth().every((s:any)=>s.attempts===0))).toBe(true);
   await b.evaluate(()=>{(window as any).statsMode='normal';});await windowProgress();
  }
  await a.evaluate(async()=>{await (window as any).finch.unpublish('camera');});
  await expect.poll(async()=> (await b.evaluate(async()=> (window as any).finch.mediaInventory())).consumers.length,{timeout:12000}).toBe(1);
  await a.locator('#camera').click();
  await expect.poll(async()=> (await sample(b)).filter((s:any)=>s.kind==='video'&&s.producerId!==videoId&&s.framesDecoded>0).length,{timeout:12000}).toBe(1);
  for(let i=0;i<3;i++)await windowProgress();
 }finally{await context.close();}
});
