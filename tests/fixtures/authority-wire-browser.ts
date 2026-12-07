import {Device} from 'mediasoup-client';
const w=window as any;
w.startSources=async(configs:any[],capabilities:any)=>{
 const device=new Device();await device.load({routerRtpCapabilities:capabilities});
 const stream=await navigator.mediaDevices.getUserMedia({video:{width:320,height:240,frameRate:15}});
 w.transports=[];w.producers=[];
 for(const [index,config] of configs.entries()){
  const transport=device.createSendTransport(config);w.transports.push(transport);
  transport.on('connect',({dtlsParameters},ok,fail)=>{w.native({op:'connect',role:'source',index,dtlsParameters}).then(ok,fail);});
  transport.on('produce',({kind,rtpParameters},ok,fail)=>{w.native({op:'publish',index,kind,rtpParameters}).then(ok,fail);});
  w.producers.push(await transport.produce({track:stream.getVideoTracks()[0].clone()}));
 }
};
w.receiverCapabilities=async(capabilities:any)=>{w.device=new Device();await w.device.load({routerRtpCapabilities:capabilities});return w.device.rtpCapabilities;};
w.startReceiver=async(config:any,consumers:any[])=>{
 const device:Device=w.device;
 const transport=device.createRecvTransport(config);w.transports=[transport];w.consumers=[];
 transport.on('connect',({dtlsParameters},ok,fail)=>{w.native({op:'connect',role:'endpoint',dtlsParameters}).then(ok,fail);});
 for(const data of consumers){
  const consumer=await transport.consume(data);w.consumers.push(consumer);
  const video=document.createElement('video');video.autoplay=true;video.muted=true;video.srcObject=new MediaStream([consumer.track]);document.body.append(video);void video.play().catch(()=>{});
 }
 await w.native({op:'resume'});
};
w.inbound=async()=>Promise.all(w.consumers.map(async(c:any)=>[...(await c.getStats()).values()].filter((s:any)=>s.type==='inbound-rtp').map((s:any)=>({bytes:s.bytesReceived,frames:s.framesDecoded})).at(0)));

