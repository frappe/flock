import {demoOrigin} from './stack-urls';
import {test,expect} from '@playwright/test';
import {observeSignalingTiming,signalingTiming} from './signaling-timing';
import {sampleInbound,observeReceiveEpochs,expectMediaProgress} from './progress';

for(let iteration=0;iteration<Number(process.env.HEALTH_LOOP??1);iteration++)test('periodic health sampling leaves new subscriptions responsive'+(process.env.HEALTH_LOOP?' '+iteration:''),async({browser})=>{
 test.setTimeout(45000);
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 await observeReceiveEpochs(context);await observeSignalingTiming(context);
 if(process.env.HEALTH_SOURCE_START_DELAY_MS)await context.addInitScript(delay=>{
  const w=window as any;w.sourceStart=[];
  const transceiver=RTCPeerConnection.prototype.addTransceiver;
  RTCPeerConnection.prototype.addTransceiver=function(track,options){
   const result=transceiver.call(this,track,options);
   if((typeof track==='string'?track:track.kind)==='video'&&(document.querySelector('#subject') as HTMLInputElement)?.value==='a'){
    const worker=new Worker(URL.createObjectURL(new Blob([`onrtctransform=e=>{const start=Date.now();let dropped=false,forwarded=false;e.transformer.readable.pipeThrough(new TransformStream({async transform(frame,controller){const remaining=e.transformer.options.delay-(Date.now()-start);if(remaining>0){if(!dropped){postMessage({event:'source-first-held',at:Date.now()});dropped=true;}await new Promise(r=>setTimeout(r,remaining));}if(!forwarded){postMessage({event:'source-first-forward',at:Date.now()});forwarded=true;}controller.enqueue(frame);}})).pipeTo(e.transformer.writable);};`],{type:'text/javascript'})));
    worker.onmessage=e=>w.sourceStart.push(e.data);
    result.sender.transform=new w.RTCRtpScriptTransform(worker,{delay});
   }
   return result;
  };
 },Number(process.env.HEALTH_SOURCE_START_DELAY_MS));
 const a=await context.newPage(),b=await context.newPage();
 let armed=false,closing=false,healthAt=0,cameraAt=0,announcedAt=0,queue=Promise.resolve();
 const barriers=new Map<number,()=>void>(),cancelDelays=new Set<()=>void>(),timeline:any[]=[];
 const diagnosticDelay=(milliseconds=3000)=>new Promise<void>(resolve=>{
  const finish=()=>{clearTimeout(timer);cancelDelays.delete(finish);resolve();};
  const timer=setTimeout(finish,milliseconds);cancelDelays.add(finish);
 });
 try{
  await b.routeWebSocket('**/signal',socket=>{
   const server=socket.connectToServer();
   socket.onMessage(raw=>{
    const m=JSON.parse(String(raw));
    queue=queue.then(async()=>{
     if(closing)return;
     if(armed&&m.method==='mediaEvidence'){
      const done=new Promise<void>(resolve=>barriers.set(m.id,resolve));
      healthAt||=Date.now();timeline.push({at:Date.now(),method:m.method,event:'request'});
      server.send(raw);await done;
     }else{timeline.push({at:Date.now(),method:m.method,event:'request'});if(armed&&m.method==='resume'&&process.env.HEALTH_RESUME_DELAY_MS){await diagnosticDelay(Number(process.env.HEALTH_RESUME_DELAY_MS));timeline.push({at:Date.now(),method:m.method,event:'forwarded'});}server.send(raw);}
    });
   });
   server.onMessage(async raw=>{
    const m=JSON.parse(String(raw)),release=barriers.get(m.id);
    if(!release){if(!closing)socket.send(raw);return;}
    const diagnostics=!!m.result?.udp||Array.isArray(m.result?.workers);
    timeline.push({at:Date.now(),event:'evidence-ready',diagnostics});
    try{
     if(diagnostics)await diagnosticDelay();
     if(!closing)socket.send(raw);
    }finally{barriers.delete(m.id);release();}
   });
  });
  const room='health-signaling-'+Date.now();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){
   await p.goto(demoOrigin);await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);
   await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
  }
  await a.locator('#mic').click();
  await expect.poll(async()=>(await sampleInbound(b)).some((r:any)=>r.kind==='audio'&&r.bytesReceived>0)).toBe(true);
  cameraAt=Date.now();timeline.push({at:cameraAt,event:'source-start'});await a.locator('#camera').click();
  await expect.poll(async()=>(await a.evaluate(async()=>(window as any).finch.mediaInventory())).producers.some((r:any)=>r.kind==='video')).toBe(true);
  announcedAt=Date.now();timeline.push({at:announcedAt,event:'publication-ready'});
  const id=(await a.evaluate(async()=>(window as any).finch.mediaInventory())).producers.find((r:any)=>r.kind==='video').id;
  await expect.poll(async()=>(await sampleInbound(b)).some((r:any)=>r.producerId===id&&r.framesDecoded>0)).toBe(true);
  const initial=(await sampleInbound(b)).find((r:any)=>r.producerId===id);
  timeline.push({at:Date.now(),event:'source-flowing',consumerId:initial.consumerId});
  await b.evaluate(async()=>(window as any).finch.setReceiverDemand(1,{visible:[]}));
  await expect.poll(async()=>(await b.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.some((r:any)=>r.producerId===id)).toBe(false);
  const audio=(await sampleInbound(b)).find((r:any)=>r.kind==='audio');
  armed=true;await expect.poll(()=>healthAt).toBeGreaterThan(0);
  await b.evaluate(()=>(window as any).nativeFirstSeen.clear());
  const start=Date.now();timeline.push({at:start,event:'subscription-start'});
  await b.evaluate(async id=>(window as any).finch.setReceiverDemand(2,{visible:[{producerId:id,spatialLayer:0,temporalLayer:2}]}),id);
  await expect.poll(async()=>(await sampleInbound(b)).some((r:any)=>r.producerId===id&&r.consumerId!==initial.consumerId&&r.framesDecoded>0),{timeout:1000,intervals:[25]}).toBe(true);
  const elapsedMs=Date.now()-start;
  expect(elapsedMs).toBeLessThan(1000);
  const received=(await sampleInbound(b)).find((r:any)=>r.producerId===id);
  const timing=await signalingTiming(b);
  const resumed=timing.timeline.findLast((r:any)=>r.event==='reply'&&r.method==='resume'&&r.at>=start);
  const native=timing.native.find((r:any)=>r.statsId===received.statsId);
  expect(resumed).toBeTruthy();expect(resumed.at-start).toBeLessThan(1000);
  expect(native?.rtpAt).toBeGreaterThanOrEqual(start);expect(native?.decodedAt-start).toBeLessThan(1000);
  expectMediaProgress(audio,(await sampleInbound(b)).find((r:any)=>r.producerId===audio.producerId));
  console.log('HEALTH_SIGNALING_PROOF',JSON.stringify({healthAt,cameraAt,announcedAt,start,elapsedMs,
   subscriptionMs:resumed.at-start,firstRtpMs:native.rtpAt-start,firstDecodeMs:native.decodedAt-start,
   initialConsumer:initial.consumerId,consumer:received.consumerId,timeline,
   source:await a.evaluate(()=>(window as any).sourceStart),browser:timing}));
 }catch(error){if(process.env.HEALTH_TRACE_LATE==='1')await b.waitForTimeout(2000);console.log('HEALTH_SIGNALING_FAILURE',JSON.stringify({healthAt,cameraAt,announcedAt,timeline,source:await a.evaluate(()=>(window as any).sourceStart),browser:await signalingTiming(b)}));throw error;}
 finally{
  closing=true;for(const cancel of cancelDelays)cancel();for(const release of barriers.values())release();
  await queue;await context.close();
 }
});

test('cold camera publication reaches first decode within one second',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 await observeReceiveEpochs(context);await observeSignalingTiming(context);
 const a=await context.newPage(),b=await context.newPage();let start=0,announcedAt=0;
 try{
  const room='cold-camera-'+Date.now();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){
   await p.goto(demoOrigin);await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);
   await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
  }
  await a.locator('#mic').click();
  await expect.poll(async()=>(await sampleInbound(b)).some((r:any)=>r.kind==='audio'&&r.bytesReceived>0)).toBe(true);
  start=Date.now();await a.locator('#camera').click();
  await expect.poll(async()=>(await a.evaluate(async()=>(window as any).finch.mediaInventory())).producers.some((r:any)=>r.kind==='video')).toBe(true);
  announcedAt=Date.now();
  const id=(await a.evaluate(async()=>(window as any).finch.mediaInventory())).producers.find((r:any)=>r.kind==='video').id;
  await expect.poll(async()=>(await sampleInbound(b)).some((r:any)=>r.producerId===id&&r.framesDecoded>0),{timeout:1000,intervals:[25]}).toBe(true);
  const elapsedMs=Date.now()-start;expect(elapsedMs).toBeLessThan(1000);
  const timing=await signalingTiming(b),row=timing.native.find((r:any)=>r.kind==='video');
  const resumed=timing.timeline.findLast((r:any)=>r.event==='reply'&&r.method==='resume'&&r.at>=start);
  console.log('COLD_CAMERA_PROOF',JSON.stringify({start,announcedAt,elapsedMs,
   subscriptionMs:resumed?.at-start,firstRtpMs:row?.rtpAt-start,firstDecodeMs:row?.decodedAt-start,browser:timing}));
 }catch(error){console.log('COLD_CAMERA_FAILURE',JSON.stringify({start,announcedAt,browser:await signalingTiming(b)}));throw error;}
 finally{await context.close();}
});
