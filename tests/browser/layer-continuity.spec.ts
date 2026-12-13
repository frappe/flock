import {test,expect} from '@playwright/test';
import {observeReceiveEpochs,sampleInbound,expectMediaProgress} from './progress';

const iterations=Number(process.env.LAYER_ITERATIONS??1);
for(let iteration=0;iteration<iterations;iteration++)test('spatial upshift refreshes decoder references without replacing healthy media'+(iterations>1?` (${iteration+1})`:''),async({browser})=>{
 test.setTimeout(60000);
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 await observeReceiveEpochs(context);
 const a=await context.newPage(),b=await context.newPage();
 let armed=false,blockedAt=0,keyframeAt=0,releasedAt=0,affectedId='';
 let before:any[]=[],reverse:any[]=[],frozen:any,observed:any;
 let targetTrackId='';
 const layers:any[]=[];
 const startupRequests=new Set<number>();let startupReplyAt=0;
 try{
  await b.addInitScript(()=>{
   const w=window as any;w.layerDecoders=[];w.layerTimeline=[];
   const pending=new Map<number,{resolve:()=>void;timer:ReturnType<typeof setTimeout>}>();let sequence=0;
   const url=URL.createObjectURL(new Blob([`let drop=false,armed=false,token=0,forwarded=false;const history=[];onmessage=e=>{drop=e.data.drop;token=e.data.token;armed=true;postMessage({event:'control',at:Date.now(),drop,token,history:history.slice()});};onrtctransform=e=>{const t=e.transformer;t.readable.pipeThrough(new TransformStream({transform(frame,c){history.push({at:Date.now(),type:frame.type,timestamp:frame.timestamp,drop});if(history.length>256)history.shift();if(armed&&(frame.type==='key'||(!drop&&!forwarded))){postMessage({event:'frame',at:Date.now(),drop,token,type:frame.type,timestamp:frame.timestamp});if(!drop)forwarded=true;}if(!drop)c.enqueue(frame);}})).pipeTo(t.writable);};`],{type:'text/javascript'}));
   w.setLayerDrop=(drop:boolean)=>{
    const target=w.layerDecoders.filter((d:any)=>d.trackId===w.layerTargetTrackId);
    if(target.length!==1)throw Error('Expected one exact encoded-frame fault target');
    return Promise.all(target.map(({worker}:{worker:Worker})=>new Promise<void>((resolve,reject)=>{
    const token=++sequence,timer=setTimeout(()=>{pending.delete(token);reject(Error('Encoded-frame fault control did not acknowledge'));},1000);
    pending.set(token,{resolve,timer});worker.postMessage({drop,token});
   })));};
   const attached=new WeakSet<RTCRtpReceiver>(),remote:(description:RTCSessionDescriptionInit)=>Promise<void>=RTCPeerConnection.prototype.setRemoteDescription;
   RTCPeerConnection.prototype.setRemoteDescription=async function(this:RTCPeerConnection,description:RTCSessionDescriptionInit){
    await remote.call(this,description);
    for(const receiver of this.getReceivers())if(receiver.track.kind==='video'&&!attached.has(receiver)){
     const worker=new Worker(url);
     worker.onmessage=e=>{
      w.layerTimeline.push({trackId:receiver.track.id,...e.data});if(w.layerTimeline.length>40)w.layerTimeline.shift();
      if(e.data.event==='control'){const ack=pending.get(e.data.token);if(ack){pending.delete(e.data.token);clearTimeout(ack.timer);ack.resolve();}}
     };
     receiver.transform=new w.RTCRtpScriptTransform(worker);w.layerDecoders.push({worker,trackId:receiver.track.id});attached.add(receiver);
    }
   } as typeof RTCPeerConnection.prototype.setRemoteDescription;
  });
  await b.routeWebSocket('**/signal',socket=>{
   const server=socket.connectToServer();
   server.onMessage(async raw=>{
    const m=JSON.parse(String(raw));
    if(startupRequests.delete(m.id))startupReplyAt=Date.now();
    if(m.event==='consumerLayers'){
     layers.push({at:Date.now(),...m.data});
     if(armed&&!blockedAt&&m.data.producerId===affectedId&&m.data.layers?.spatialLayer>0){
      await b.evaluate(async()=>{await (window as any).setLayerDrop(true);});
      blockedAt=Date.now();frozen=(await sampleInbound(b)).find((r:any)=>r.producerId===affectedId);
     }
    }
    socket.send(raw);
   });
   socket.onMessage(async raw=>{
    const m=JSON.parse(String(raw));
    if(!armed&&m.method==='requestKeyFrame')startupRequests.add(m.id);
    if(blockedAt&&!keyframeAt&&m.method==='requestKeyFrame'){
     keyframeAt=Date.now();
     await b.evaluate(async()=>{await (window as any).setLayerDrop(false);});
     releasedAt=Date.now();
    }
    server.send(raw);
   });
  });
  const room='layer-continuity-'+Date.now();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){
   await p.goto('http://127.0.0.1:7881');await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);
   await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();
  }
  await a.locator('#camera').click();
  await expect.poll(async()=>(await a.evaluate(async()=>(window as any).finch.mediaInventory())).producers.some((p:any)=>p.kind==='video')).toBe(true);
  affectedId=(await a.evaluate(async()=>(window as any).finch.mediaInventory())).producers.find((p:any)=>p.kind==='video').id;
  await b.evaluate(async id=>(window as any).finch.setReceiverDemand(1,{visible:[{producerId:id,spatialLayer:0,temporalLayer:2}],pins:[]}),affectedId);
  await expect.poll(async()=>(await b.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.find((c:any)=>c.producerId===affectedId)?.currentLayers?.spatialLayer).toBe(0);
  await expect.poll(async()=>(await sampleInbound(b)).find((r:any)=>r.producerId===affectedId)?.framesDecoded??0).toBeGreaterThan(0);
  await expect.poll(()=>startupReplyAt>0&&startupRequests.size===0&&Date.now()-startupReplyAt>=550,{timeout:5000,intervals:[25]}).toBe(true);
  const ready=(await sampleInbound(b)).find((r:any)=>r.producerId===affectedId);
  await b.waitForTimeout(1000);
  expectMediaProgress(ready,(await sampleInbound(b)).find((r:any)=>r.producerId===affectedId));
  before=await sampleInbound(b);reverse=await sampleInbound(a);const video=before.find((r:any)=>r.producerId===affectedId);
  targetTrackId=await b.evaluate(id=>{
   const element=document.getElementById(id) as HTMLVideoElement;
   const track=(element.srcObject as MediaStream).getVideoTracks()[0];
   (window as any).layerTargetTrackId=track.id;(window as any).layerProducerId=id;return track.id;
  },affectedId);
  armed=true;
  await b.evaluate(async id=>(window as any).finch.setPins([{producerId:id,spatialLayer:2,temporalLayer:2}]),affectedId);
  await expect.poll(()=>blockedAt,{timeout:8000}).toBeGreaterThan(0);
  await expect.poll(()=>releasedAt,{timeout:8000}).toBeGreaterThan(0);
  const chronology=await b.evaluate(()=>(window as any).layerTimeline.find((e:any)=>e.event==='control'&&e.drop)?.history??[]);
  let largestClockErrorMs=0;
  for(let i=1;i<chronology.length;i++){
   const previous=chronology[i-1],current=chronology[i];
   const ticks=(current.timestamp-previous.timestamp)|0;
   const error=Math.abs(ticks/90-(current.at-previous.at));
   largestClockErrorMs=Math.max(largestClockErrorMs,error);
   expect(error,'continuous 90 kHz RTP clock across spatial switches').toBeLessThan(500);
  }
  expect(keyframeAt-blockedAt).toBeLessThan(1000);
  const deadline=keyframeAt+1000,remaining=()=>Math.max(1,deadline-Date.now());
  const fresh=()=>b.evaluate(()=>(window as any).layerTimeline.find((e:any)=>e.trackId===(window as any).layerTargetTrackId&&e.event==='frame'&&e.type==='key'&&!e.drop));
  await expect.poll(fresh,{timeout:remaining(),intervals:[25]}).toBeTruthy();
  const reference=await fresh();expect(reference.at-releasedAt).toBeLessThan(1000);
  await expect.poll(async()=>{
   observed=(await sampleInbound(b)).find((r:any)=>r.producerId===affectedId);
   const n=observed?.observation.native,fn=frozen.observation.native;
   return (n?.keyFramesDecoded??0)>(fn.keyFramesDecoded??0)||
    (n?.codec?.toLowerCase()==='video/vp9'&&observed.framesDecoded>frozen.framesDecoded&&(n.frameHeight??0)>(fn.frameHeight??0));
  },{timeout:remaining(),intervals:[25]}).toBe(true);
  expect(Date.now()-keyframeAt).toBeLessThan(1000);
  expect(observed.framesDecoded).toBeGreaterThan(frozen.framesDecoded);
  const after=await sampleInbound(b),reverseAfter=await sampleInbound(a);
  for(const old of before)expectMediaProgress(old,after.find((r:any)=>r.producerId===old.producerId));
  for(const old of reverse)expectMediaProgress(old,reverseAfter.find((r:any)=>r.producerId===old.producerId));
  expect((await b.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.find((c:any)=>c.producerId===affectedId).id).toBe(video.consumerId);
  console.log('LAYER_CONTINUITY_PROOF',JSON.stringify({blockedAt,keyframeAt,releasedAt,targetTrackId,delayMs:keyframeAt-blockedAt,largestClockErrorMs,reference,referenceMs:reference.at-releasedAt,decodedMs:observed.observation.wall-keyframeAt,frozen,observed,layers,timeline:await b.evaluate(()=>(window as any).layerTimeline)}));
 }catch(error){console.log('LAYER_CONTINUITY_TRACE',JSON.stringify({armed,blockedAt,keyframeAt,releasedAt,targetTrackId,layers,frozen,observed,latest:await sampleInbound(b),timeline:await b.evaluate(()=>(window as any).layerTimeline),inventory:await b.evaluate(async()=>(window as any).finch.mediaInventory())}));throw error;}finally{await context.close();}
});
