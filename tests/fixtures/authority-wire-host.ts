import * as mediasoup from 'mediasoup';
import {once} from 'node:events';
import {bootMs,deadlines,streamDeadlines,createAuthorityWorker} from '../../packages/server/src/authority/native.js';
const workers=await Promise.all([createAuthorityWorker({rtcMinPort:51000,rtcMaxPort:51999}),createAuthorityWorker({rtcMinPort:51000,rtcMaxPort:51999})]);
const codecs:mediasoup.types.RouterOptions['mediaCodecs']=[{kind:'video',mimeType:'video/VP8',clockRate:90000,parameters:{},rtcpFeedback:[{type:'nack'},{type:'nack',parameter:'pli'},{type:'ccm',parameter:'fir'}]}];
const routers=await Promise.all(workers.map(w=>w.createRouter({mediaCodecs:codecs})));
const sources=await Promise.all([0,1].map(()=>routers[0].createWebRtcTransport({enableSctp:false,listenInfos:[{protocol:'udp',ip:'127.0.0.1'}]})));
const endpoint=await routers[1].createWebRtcTransport({enableSctp:false,listenInfos:[{protocol:'udp',ip:'127.0.0.1'}]});
const pipes=await Promise.all(routers.map(r=>r.createPipeTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1'},enableSctp:false,enableRtx:false,enableSrtp:false})));
for(const t of [...sources,endpoint,...pipes])await deadlines(t,bootMs()+120000,bootMs()+60000);
const config=(t:mediasoup.types.WebRtcTransport)=>({id:t.id,iceParameters:t.iceParameters,iceCandidates:t.iceCandidates,dtlsParameters:t.dtlsParameters});
const publications:mediasoup.types.Producer[]=[];
let targetPipeClosedAt:number|undefined;
const paths:{source:mediasoup.types.Producer;pipe:mediasoup.types.Consumer;remote:mediasoup.types.Producer;consumer:mediasoup.types.Consumer}[]=[];
async function bounds(path:typeof paths[number],kind:string,until:number,fault?:string){
 const future=bootMs()+45000;
 const values=[future,future,future];values[kind==='sourceLease'?1:kind==='destinationLease'?2:0]=until;
 if(fault!=='feedback')await deadlines(sources[publications.indexOf(path.source)],values[0],values[1]);
 const resources:[mediasoup.types.Transport,string,string][]=[[pipes[0],path.pipe.id,'feedback'],[pipes[1],path.remote.id,'remote'],[endpoint,path.consumer.id,'endpoint']];
 for(const [transport,id,role] of resources){
  if(fault==='endpoint'&&role==='endpoint'||fault==='feedback'&&role==='feedback')continue;
  await streamDeadlines(transport,id,values[0],values[1],values[2]);
 }
}
async function close(){for(const worker of workers){if(worker.subprocessClosed)continue;const done=once(worker,'subprocessclose');worker.close();await done;}}
process.on('message',(message:any)=>{void (async()=>{
 const b=message.body;let result:any;
 switch(b.op){
  case 'connect': await (b.role==='source'?sources[b.index]:endpoint).connect({dtlsParameters:b.dtlsParameters});result={ok:true};break;
  case 'publish':{
   const producer=await sources[b.index].produce({kind:b.kind,rtpParameters:b.rtpParameters,keyFrameRequestDelay:Number(process.env.WIRE_KEYFRAME_DELAY_MS??0)});
   publications[b.index]=producer;result={id:producer.id};break;
  }
  case 'pipe':{
   await pipes[0].connect({ip:'127.0.0.1',port:b.ports[0]});await pipes[1].connect({ip:'127.0.0.1',port:b.ports[1]});
   for(const source of publications){
    const pipe=await pipes[0].consume({producerId:source.id});
    const remote=await pipes[1].produce({id:source.id,kind:source.kind,rtpParameters:pipe.rtpParameters});
    const consumer=await endpoint.consume({producerId:remote.id,rtpCapabilities:b.capabilities,paused:true});
    const path={source,pipe,remote,consumer};paths.push(path);await bounds(path,'authority',bootMs()+45000);await pipe.requestKeyFrame();
   }
   result=paths.map(p=>({id:p.consumer.id,producerId:p.consumer.producerId,kind:p.consumer.kind,rtpParameters:p.consumer.rtpParameters,pipeSsrc:p.pipe.rtpParameters.encodings![0].ssrc}));break;
  }
  case 'resume':for(const p of paths)await p.consumer.resume();result={ok:true};break;
  case 'arm':{
   paths[0].pipe.observer.once('close',()=>{targetPipeClosedAt=bootMs();});
   let deadline:number;
   if(b.kind==='revocation'){
    paths[0].source.close();paths[0].pipe.close();paths[0].remote.close();paths[0].consumer.close();
    await Promise.all(workers.map(w=>w.dump()));deadline=bootMs();
   }else{deadline=bootMs()+2000;await bounds(paths[0],b.kind,deadline,b.fault);} 
   await Promise.all(workers.map(w=>w.dump()));result={deadline};break;
  }
  case 'targetPipeClosedAt':result=targetPipeClosedAt;break;
  case 'close':await close();if(process.send)process.send({id:message.id,result:{ok:true}},undefined,undefined,()=>process.exit(0));else process.exit(0);return;
  default:throw Error('Unknown fixture command');
 }
 process.send?.({id:message.id,result});
 })().catch(error=>process.send?.({id:message.id,error:String(error)}));});
process.on('SIGTERM',()=>{void close().finally(()=>process.exit(0));});
process.send?.({ready:true,workerPids:workers.map(w=>w.pid),capabilities:routers[0].rtpCapabilities,sources:sources.map(config),endpoint:config(endpoint),pipePorts:pipes.map(t=>t.tuple.localPort)});
