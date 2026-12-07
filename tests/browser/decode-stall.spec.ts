import {demoOrigin} from './stack-urls';
import {test,expect} from '@playwright/test';
import {progressUntil,observeReceiveEpochs} from './progress';

test('encoded-frame loss stops decode while RTP advances; owned keyframe restores the same Consumer',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 await observeReceiveEpochs(context);
 const a=await context.newPage(),b=await context.newPage();
 let keyframes=0,lossArmed=false,closing=false,targetConsumerId='';
 const releases=new Set<Promise<void>>();let releaseKeyframe:()=>void=()=>{};
 const startupRequests=new Set<number>();let startupReplyAt=0;
 const allowKeyframe=new Promise<void>(resolve=>{releaseKeyframe=resolve;});
 try{
  await b.addInitScript(({releaseDelay})=>{
   const w=window as any;w.decoders=[];w.decodeFaultTrace=[];let command=0;
   const source=`let drop=false;onmessage=async e=>{const {seq,drop:next}=e.data;if(!next&&${releaseDelay})await new Promise(r=>setTimeout(r,${releaseDelay}));drop=next;postMessage({event:'state',seq,drop,at:Date.now()});};onrtctransform=e=>{const t=e.transformer;t.readable.pipeThrough(new TransformStream({transform(frame,controller){if(frame.type==='key')postMessage({event:'keyframe',drop,at:Date.now()});if(!drop)controller.enqueue(frame);}})).pipeTo(t.writable);};`;
   const url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));
   const attached=new WeakSet(),acks=new Map<number,()=>void>();
   w.setDecodeFault=async(drop:boolean,acknowledged:boolean)=>{
    await Promise.all(w.decoders.map((worker:Worker)=>{
     const seq=++command;w.decodeFaultTrace.push({event:'command',seq,drop,at:Date.now()});
     const ack=acknowledged?new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>{acks.delete(seq);reject(Error('Decode fault state not acknowledged'));},1000);acks.set(seq,()=>{clearTimeout(timer);resolve();});}):Promise.resolve();
     worker.postMessage({seq,drop});return ack;
    }));
   };
   const remote:(description:RTCSessionDescriptionInit)=>Promise<void>=RTCPeerConnection.prototype.setRemoteDescription;
   RTCPeerConnection.prototype.setRemoteDescription=async function(this:RTCPeerConnection,description:RTCSessionDescriptionInit){
    await remote.call(this,description);
    for(const r of this.getReceivers())if(r.track.kind==='video'&&!attached.has(r)){
     const worker=new Worker(url);worker.onmessage=e=>{w.decodeFaultTrace.push(e.data);if(w.decodeFaultTrace.length>100)w.decodeFaultTrace.shift();if(e.data.event==='state'){acks.get(e.data.seq)?.();acks.delete(e.data.seq);}};
     r.transform=new w.RTCRtpScriptTransform(worker);w.decoders.push(worker);attached.add(r);
    }
   } as typeof RTCPeerConnection.prototype.setRemoteDescription;
  },{releaseDelay:Number(process.env.DECODE_FAULT_APPLY_DELAY_MS??0)});
  await b.routeWebSocket('**/signal',socket=>{
   const server=socket.connectToServer();
   server.onMessage(raw=>{const m=JSON.parse(String(raw));if(startupRequests.delete(m.id))startupReplyAt=Date.now();if(!closing)socket.send(raw);});
   socket.onMessage(async raw=>{
    const m=JSON.parse(String(raw));
    if(!lossArmed&&m.method==='requestKeyFrame')startupRequests.add(m.id);
    if(lossArmed&&m.method==='requestKeyFrame'&&m.data.consumerId===targetConsumerId){
     keyframes++;
     const release=(async()=>{await allowKeyframe;if(closing)return;await b.evaluate(()=>(window as any).setDecodeFault(false,true));if(!closing)server.send(raw);})();
     releases.add(release);try{await release;}finally{releases.delete(release);}return;
    }
    if(!closing)server.send(raw);
   });
  });
  const room='decode-stall-'+Date.now();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){await p.goto(demoOrigin);await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();}
  const sample=(p:typeof a)=>p.evaluate(async()=>{const w=window as any;return (await w.finch.inboundStats()).map((r:any)=>({...r,receiveEpoch:w.receiveEpoch??0,native:w.nativeProgressReports.get(r.statsId)?.findLast((n:any)=>n.bytesReceived===r.bytesReceived&&n.packetsReceived===r.packetsReceived)}));});
  await expect.poll(async()=> (await sample(b)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  await expect.poll(async()=> (await sample(a)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  const video=(await sample(b)).find((s:any)=>s.kind==='video');targetConsumerId=video.consumerId;
  expect(await b.evaluate(()=>(window as any).decoders.length)).toBeGreaterThan(0);
  await expect.poll(async()=>(await b.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.find((c:any)=>c.id===video.consumerId)?.currentLayers?.spatialLayer??0).toBeGreaterThan(0);
  await expect.poll(()=>startupReplyAt>0&&startupRequests.size===0&&Date.now()-startupReplyAt>=550,{timeout:5000,intervals:[25]}).toBe(true);
  const unaffected=async()=>{const x=await sample(a),y=(await sample(b)).filter((s:any)=>s.producerId!==video.producerId);await b.waitForTimeout(1000);for(const [p,old] of [[a,x],[b,y]] as const){const next=await sample(p);expect(old).toHaveLength(p===a?2:1);for(const r of old){const v=next.find((s:any)=>s.producerId===r.producerId);try{expect(v.consumerId).toBe(r.consumerId);expect(v.bytesReceived).toBeGreaterThan(r.bytesReceived);if(r.kind==='video')expect(v.framesDecoded).toBeGreaterThan(r.framesDecoded);}catch(error){console.log('DECODE_UNAFFECTED_FAILURE',JSON.stringify({before:r,after:v,diagnostics:await Promise.all([a,b].map(page=>page.evaluate(async()=>JSON.parse(await (window as any).finch.exportDiagnostics())))),fault:await b.evaluate(()=>(window as any).decodeFaultTrace)}));throw error;}}}};
  lossArmed=true;await b.evaluate(()=>(window as any).setDecodeFault(true,true));const start=Date.now();
  await b.evaluate(async id=>(window as any).finch.setReceiverDemand(1,{visible:[{producerId:id,spatialLayer:0,temporalLayer:2}]}),video.producerId);
  await unaffected();const frozen=(await sample(b)).find((s:any)=>s.producerId===video.producerId);await unaffected();const stopped=(await sample(b)).find((s:any)=>s.producerId===video.producerId);
  expect(stopped.framesDecoded).toBe(frozen.framesDecoded);expect(stopped.bytesReceived).toBeGreaterThan(frozen.bytesReceived);
  await expect.poll(()=>b.evaluate(id=>(window as any).finch.mediaHealth().find((p:any)=>p.id===id)?.attempts??0,video.consumerId),{timeout:6000}).toBe(1);
  console.log('KEYFRAME_OVERLAP_PROOF',JSON.stringify({requests:keyframes,health:await b.evaluate(()=>(window as any).finch.mediaHealth())}));
  releaseKeyframe();
  await progressUntil(15000,unaffected,async()=> (await sample(b)).find((s:any)=>s.producerId===video.producerId).framesDecoded>stopped.framesDecoded);
  expect(keyframes).toBe(1);console.log('decode stall keyframe recovery ms',Date.now()-start);console.log('DECODE_FAULT_PROOF',JSON.stringify(await b.evaluate(()=>(window as any).decodeFaultTrace)));
  for(let i=0;i<3;i++){const x=(await sample(b)).find((s:any)=>s.producerId===video.producerId);await unaffected();const y=(await sample(b)).find((s:any)=>s.producerId===video.producerId);expect(y.consumerId).toBe(video.consumerId);expect(y.framesDecoded).toBeGreaterThan(x.framesDecoded);}
 }catch(error){console.log('DECODE_FAULT_FAILURE',JSON.stringify(await b.evaluate(()=>(window as any).decodeFaultTrace).catch(()=>[])));throw error;}finally{closing=true;releaseKeyframe();await Promise.all([...releases]);await context.close();}
});
