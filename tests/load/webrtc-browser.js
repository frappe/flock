import {Device} from 'mediasoup-client';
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
   const context=new AudioContext(),osc=context.createOscillator(),destination=context.createMediaStreamDestination();osc.frequency.value=440;const gain=context.createGain();gain.gain.value=microphoneGain;osc.connect(gain).connect(destination);osc.start();await context.resume();
   endpoint.audio=context;endpoint.osc=osc;
   const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=720;const ctx=canvas.getContext('2d');let frame=0;
   endpoint.timer=setInterval(()=>{ctx.fillStyle=`hsl(${frame++%360} 80% 50%)`;ctx.fillRect(0,0,1280,720);ctx.fillStyle='white';ctx.fillRect(frame%1200,100,80,80);},1000/30);
   const video=canvas.captureStream(30).getVideoTracks()[0];
   endpoint.sources=[];
   if(microphone)endpoint.sources.push(await transport.produce({track:destination.stream.getAudioTracks()[0]}));
   if(camera)endpoint.sources.push(await transport.produce({track:video,encodings:[{rid:'q',scaleResolutionDownBy:4,maxBitrate:120000},{rid:'h',scaleResolutionDownBy:2,maxBitrate:500000},{rid:'f',scaleResolutionDownBy:1,maxBitrate:1800000}]}));
   if(!camera){clearInterval(endpoint.timer);video.stop();}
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
 const sample=async()=>Promise.all(endpoints.flatMap(e=>e.consumers.length?[async()=>({receiver:e.index,paths:await Promise.all(e.consumers.map(async c=>{
  const report=await c.getStats();const inbound=[...report.values()].find(s=>s.type==='inbound-rtp');
  return {producer:c.producerId,kind:c.kind,...inbound};
 }))})]:[]) .map(fn=>fn()));
 if(publisher)await endpoint(publisherSubject,true);
 window.controller={
  async join(offset,count){await Promise.all(Array.from({length:count},(_,j)=>endpoint('receiver-'+(offset+j))));return times;},
  sample,
  async senderStats(){const source=endpoints.find(e=>e.sources);return source?Promise.all(source.sources.map(async p=>({producer:p.id,stats:[...(await p.getStats()).values()].filter(s=>s.type==='outbound-rtp')}))):[];},
  async close(){for(const e of endpoints){e.transport.close();e.ws.close();clearInterval(e.timer);clearInterval(e.screenTimer);clearInterval(e.renewal);e.osc?.stop();await e.audio?.close();for(const el of e.elements)el.remove();}}
 };
};
