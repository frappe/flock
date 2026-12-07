import {Call} from '../../examples/two-person/node_modules/@finch/core/dist/index.js';
import {Device} from 'mediasoup-client';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
window.startProbe=async({room,publisher=false,publisherSubject='publisher',microphone=true,camera=true,screen=false,microphoneGain=1})=>{
 const endpoints=[],times=[],caps=new Map();let capTail=Promise.resolve();
 const applyCap=(source,d)=>{capTail=capTail.then(async()=>{if(!source.closed&&caps.get(source.id)?.revision===d.revision)await source.setMaxSpatialLayer(d.spatialLayer);}).catch(console.error);return capTail;};
 async function endpoint(subject,publish=false){
  const started=performance.now();
  const grant=await(await fetch('/grant',{method:'POST',body:JSON.stringify({room,subject,actions:publish?['publish_audio','publish_video','publish_screen']:['subscribe']})})).json();
  if(!grant.token)throw Error(JSON.stringify(grant));
  const ws=new WebSocket('ws://'+location.host+'/signal');let id=0;const pending=new Map();
  ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.event==='producerDemand'){const d=m.data,old=caps.get(d.producerId);if(!old||d.revision>old.revision){caps.set(d.producerId,d);const source=endpoints.flatMap(e=>e.sources??[]).find(p=>p.id===d.producerId);if(source?.kind==='video')void applyCap(source,d);}}if(m.id){const p=pending.get(m.id);if(p){clearTimeout(p.timer);pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);}}};
  await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
  const request=(method,data={})=>new Promise((resolve,reject)=>{const key=++id;const timer=setTimeout(()=>{pending.delete(key);reject(Error(method+' timeout'));},30000);pending.set(key,{resolve,reject,timer});ws.send(JSON.stringify({id:key,method,data}));});
  const joined=await request('join',{...grant,protocol:1});
  const device=new Device();await device.load({routerRtpCapabilities:joined.rtpCapabilities});
  const direction=publish?'send':'recv',params=await request('createTransport',{direction});
  const sampled=!publish&&Number(subject.split('-')[1])<3;
  const transport=publish?device.createSendTransport(params):device.createRecvTransport({...params,additionalSettings:sampled?{}:{encodedInsertableStreams:true}});
  transport.on('connect',({dtlsParameters},ok,fail)=>{request('connectTransport',{transportId:transport.id,dtlsParameters}).then(ok,fail);});
  const endpoint={ws,transport,request,device,consumers:[],elements:[],index:Number(subject.split('-')[1])};endpoints.push(endpoint);
  if(publish){
   transport.on('produce',({kind,rtpParameters,appData},ok,fail)=>{request('produce',{transportId:transport.id,kind,rtpParameters,source:kind==='video'?(appData.source??'camera'):'mic'}).then(ok,fail);});
   let context,osc,destination,gain;
   if(microphone){context=new AudioContext();osc=context.createOscillator();destination=context.createMediaStreamDestination();osc.frequency.value=440;gain=context.createGain();gain.gain.value=microphoneGain;osc.connect(gain).connect(destination);osc.start();await context.resume();endpoint.audio=context;endpoint.osc=osc;}

   const video=camera?(await(window.sharedCamera??=navigator.mediaDevices.getUserMedia({video:{width:1280,height:720,frameRate:30},audio:false}))).getVideoTracks()[0].clone():undefined;
   endpoint.gain=gain;
   endpoint.sources=[];
   if(microphone)endpoint.sources.push(await transport.produce({track:destination.stream.getAudioTracks()[0]}));
   if(camera)endpoint.sources.push(await transport.produce({track:video,encodings:[{rid:'q',scaleResolutionDownBy:4,maxBitrate:120000},{rid:'h',scaleResolutionDownBy:2,maxBitrate:500000},{rid:'f',scaleResolutionDownBy:1,maxBitrate:1800000}]}));
   if(!camera){clearInterval(endpoint.timer);video?.stop();}
   if(screen){const display=document.createElement('canvas');display.width=1920;display.height=1080;const drawing=display.getContext('2d');let n=0;endpoint.screenTimer=setInterval(()=>{drawing.fillStyle='white';drawing.fillRect(0,0,1920,1080);drawing.fillStyle='black';drawing.font='24px sans-serif';for(let row=0;row<35;row++)drawing.fillText('Flock workload '+n+' row '+row+' publication '+subject,20,row*30+30);n++;},1000/15);endpoint.sources.push(await transport.produce({track:display.captureStream(15).getVideoTracks()[0],encodings:[{maxBitrate:4000000}],appData:{source:'screen'}}));} 
   for(const p of endpoint.sources){const d=caps.get(p.id);if(d&&p.kind==='video')await applyCap(p,d);}
   endpoint.renewal=setInterval(async()=>{
    if(ws.readyState!==WebSocket.OPEN){clearInterval(endpoint.renewal);return;}
    try{
     const fresh=await(await fetch('/grant',{method:'POST',body:JSON.stringify({room,subject,actions:['publish_audio','publish_video','publish_screen']})})).json();
     if(!fresh.token)throw Error('publisher grant renewal rejected');
     await request('renew',fresh);console.log('PUBLISHER_AUTHORITY_RENEWED',subject);
    }catch(error){console.error('PUBLISHER_AUTHORITY_RENEWAL_FAILED',String(error));}
   },120000);

  }else{
   for(const source of (endpoints.find(e=>e.sources)?.sources??joined.producers)){
    const params=await request('consume',{transportId:transport.id,producerId:source.id,rtpCapabilities:device.rtpCapabilities});
    const consumer=await transport.consume(params);endpoint.consumers.push(consumer);
    if(!sampled){const {readable}=consumer.rtpReceiver.createEncodedStreams();void readable.pipeTo(new WritableStream({write(){}})).catch(()=>{});}
    await request('resume',{consumerId:consumer.id});
    if(Number(subject.split('-')[1])<3){const element=document.createElement(consumer.kind==='video'?'video':'audio');element.autoplay=true;element.srcObject=new MediaStream([consumer.track]);document.body.append(element);await element.play();endpoint.elements.push(element);}
   }
   times.push(performance.now()-started);
  }
  return endpoint;
 }
 const sample=async()=>Promise.all(endpoints.filter(e=>e.consumers.length).map(async(e)=>({receiver:e.index,paths:await Promise.all(e.consumers.map(async c=>{
  const report=await c.getStats();const inbound=[...report.values()].find(s=>s.type==='inbound-rtp');
  return {producer:c.producerId,kind:c.kind,...inbound};
 }))})));
 if(publisher)await endpoint(publisherSubject,true);
 window.controller={
  setGain(value){for(const e of endpoints)if(e.gain)e.gain.gain.setValueAtTime(value,e.audio.currentTime);},
  async join(offset,count){await Promise.all(Array.from({length:count},(_,j)=>endpoint('receiver-'+(offset+j))));return times;},
  sample,
  async senderStats(){const source=endpoints.find(e=>e.sources);return source?Promise.all(source.sources.map(async p=>({producer:p.id,stats:[...(await p.getStats()).values()].filter(s=>s.type==='outbound-rtp')}))):[];},
  async close(){for(const e of endpoints){e.transport.close();e.ws.close();clearInterval(e.timer);clearInterval(e.screenTimer);clearInterval(e.renewal);e.osc?.stop();await e.audio?.close();for(const el of e.elements)el.remove();}}
 };
 (window.controllers??=[]).push(window.controller);
};

window.startSpot=async({room,subject})=>{
 const call=new Call(),elements=new Map(),arrivals=[];let mixer,destination,recorder,recordingCanvas,recordingTimer,recordingStarted,layoutFrames=0,chunks=[];
 const mix=track=>{if(mixer&&track.kind==='audio')mixer.createMediaStreamSource(new MediaStream([track])).connect(destination);};
 call.onError=e=>console.log('SPOT_ERROR',String(e));
 call.onTrack=(track,id)=>{mix(track);const el=document.createElement(track.kind==='video'?'video':'audio');el.autoplay=true;el.muted=track.kind==='video';el.srcObject=new MediaStream([track]);document.body.append(el);void el.play().catch(()=>{});elements.set(id,el);arrivals.push({id,kind:track.kind,at:Date.now()});};
 call.onTrackClosed=id=>{elements.get(id)?.remove();elements.delete(id)};
 let demandPromise,selection;
 call.onPublications=pubs=>{
  if(demandPromise)return;
  const cameras=pubs.filter(p=>p.kind==='video'&&p.source==='camera'),screens=pubs.filter(p=>p.source==='screen');
  if(!cameras.length)return;
  selection={visible:cameras.slice(0,1).map(p=>({producerId:p.id,spatialLayer:0,temporalLayer:2})),pins:[...cameras.slice(-1).map(p=>({producerId:p.id,spatialLayer:2,temporalLayer:2})),...screens.map(p=>({producerId:p.id,spatialLayer:0,temporalLayer:2}))]};
  demandPromise=call.setReceiverDemand(2,selection);
 };
 const began=Date.now();
 const grant=await(await fetch('/grant',{method:'POST',body:JSON.stringify({room,subject,actions:['subscribe']})})).json();
 await call.connect('ws://'+location.host+'/signal');await call.join({...grant,initialReceiverDemand:{revision:1,visible:[],pins:[]}});await demandPromise;
 const pubs=call.getPublications(),cameras=pubs.filter(p=>p.kind==='video'&&p.source==='camera'),screens=pubs.filter(p=>p.source==='screen');
 const visible=cameras.slice(0,1).map(p=>({producerId:p.id,spatialLayer:0,temporalLayer:2}));
 const pins=[...cameras.slice(-1).map(p=>({producerId:p.id,spatialLayer:2,temporalLayer:2})),...screens.map(p=>({producerId:p.id,spatialLayer:0,temporalLayer:2}))];
 await demandPromise;
 window.spot={call,
 frame(id){const el=elements.get(id);if(!el?.videoWidth)return null;const c=document.createElement('canvas');c.width=el.videoWidth;c.height=el.videoHeight;c.getContext('2d').drawImage(el,0,0);return c.toDataURL('image/png');},
 async record(){
  if(![...elements.values()].some(el=>el.tagName==='VIDEO'&&el.videoWidth>0))throw Error('Recorder has no decoded selected video');
  mixer=new AudioContext();destination=mixer.createMediaStreamDestination();for(const el of elements.values())for(const t of el.srcObject.getAudioTracks())mix(t);await mixer.resume();
  recordingCanvas=document.createElement('canvas');recordingCanvas.width=1280;recordingCanvas.height=720;const draw=()=>{const ctx=recordingCanvas.getContext('2d');ctx.fillStyle='#111';ctx.fillRect(0,0,1280,720);const videos=[...elements].filter(([,el])=>el.tagName==='VIDEO').slice(0,4);videos.forEach(([id,el],i)=>{if(el.videoWidth)ctx.drawImage(el,(i%2)*640,Math.floor(i/2)*360,640,360)});ctx.fillStyle='white';ctx.font='16px sans-serif';ctx.fillText('Flock Shared Stage '+Date.now(),12,24);layoutFrames++};draw();recordingTimer=setInterval(draw,1000/15);
  const stream=recordingCanvas.captureStream(15);stream.addTrack(destination.stream.getAudioTracks()[0]);recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8,opus',videoBitsPerSecond:1800000});chunks=[];recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data)};recordingStarted=Date.now();recorder.start(1000);return {startedAt:recordingStarted,width:1280,height:720,fps:15};
 },
 async stopRecording(){if(!recorder)return null;await new Promise(r=>{recorder.onstop=r;recorder.stop()});clearInterval(recordingTimer);await mixer.close();const blob=new Blob(chunks,{type:recorder.mimeType});const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob)});return {startedAt:recordingStarted,stoppedAt:Date.now(),layoutFrames,mime:recorder.mimeType,bytes:blob.size,data};},
 async sample(){return {at:Date.now(),began,arrivals,publications:call.getPublications(),inbound:await call.inboundStats(),inventory:await call.mediaInventory(),videos:[...elements].filter(([,el])=>el.tagName==='VIDEO').map(([id,el])=>({id,width:el.videoWidth,height:el.videoHeight,frames:el.getVideoPlaybackQuality().totalVideoFrames}))}},async close(){await call.leave();for(const el of elements.values())el.remove();}};
 return {joinedMs:Date.now()-began,visible,pins};
};
