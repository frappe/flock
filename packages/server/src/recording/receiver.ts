import {type WebSocket,type RawData} from 'ws';
import type {types} from 'mediasoup';
import {decodeRawData} from '../ws-data.js';
import {AuthError} from '../auth.js';
import {bootMs, deadlines, streamDeadlines} from '../authority/native.js';
import type {ExecutionShard} from '../execution.js';

type Publication={
 producer:types.Producer;
 shard:ExecutionShard;
 connection:string;
 authority:number;
};
export type Projection={
 members:{connection:string;name:string}[];
 spotlight:string|null;
 activeSpeaker:string|null;
 stage:string[];
 publications:Publication[];
};
type Grant={capture:string;project:string;room:string;session:string;remaining_ms:number};
type Request={transport?:string;publication?:string;consumer?:string;dtlsParameters?:types.DtlsParameters;rtpCapabilities?:types.RtpCapabilities};

export function recorderIceAddress(listenIp=process.env.RTC_LISTEN_IP):string{
 if(!listenIp||listenIp==='0.0.0.0')return '127.0.0.1';
 if(listenIp==='::')return '::1';
 return listenIp;
}

export type RecorderHooks={
 onAttach?:(grant:Grant)=>void;
 onCapabilities?:(grant:Grant,rtpCapabilities:types.RtpCapabilities)=>void;
 onClose?:(grant:Grant)=>void;
};

export function acceptRecorder(
 ws:WebSocket,
 authorize:(action:'attach'|'verify')=>Promise<Grant>,
 project:(grant:Grant)=>Projection|undefined,
 hooks?:RecorderHooks,
){
 let grant:Grant|undefined, expires=0, refreshing=false, closed=false, attached=false;
 let revision=0;
 const transports=new Map<string,{transport:types.WebRtcTransport;shard:ExecutionShard}>();
 const consumers=new Map<string,{consumer:types.Consumer;transport:types.WebRtcTransport}>();
 const close=()=>{
  if(closed)return;
  closed=true;
  clearInterval(timer);
  for(const {transport} of transports.values())transport.close();
  transports.clear();
  consumers.clear();
  if(attached&&grant)hooks?.onClose?.(grant);
  ws.close();
 };
 ws.once('close',close);
 ws.on('error',close);

 const reject=()=>new AuthError('recording_fenced','Recorder authority unavailable');
 const current=()=>{
  if(closed||!grant||bootMs()>=expires)throw reject();
  const view=project(grant);
  if(!view)throw reject();
  return view;
 };
 const refresh=async(action:'attach'|'verify')=>{
  const began=bootMs();
  const result=await authorize(action);
  if(closed||began+result.remaining_ms-50<=bootMs())throw reject();
  grant=result;
  expires=began+result.remaining_ms-50;
  const view=current();
  if(action==='attach'&&!attached){attached=true;hooks?.onAttach?.(result);}
  const feeds=new Map(view.publications.map(p=>[p.producer.id,p]));
  await Promise.all([...transports.values()].map(({transport,shard})=>deadlines(transport,expires,shard.lease)));
  await Promise.all([...consumers.values()].map(async({consumer,transport})=>{
   const source=feeds.get(consumer.producerId);
   if(!source){consumer.close();consumers.delete(consumer.id);return;}
   await streamDeadlines(transport,consumer.id,Math.min(expires,source.authority),source.shard.lease,source.shard.lease);
  }));
  return result;
 };
 const timer=setInterval(()=>{
  if(!grant)return;
  if(bootMs()>=expires){close();return;}
  if(!refreshing){
   refreshing=true;
   void refresh('verify').catch(close).finally(()=>{refreshing=false;});
  }
 },650).unref();
 const admission=refresh('attach');
 void admission.catch(close);

 async function request(method:string,b:Request){
  const view=current();
  switch(method){
   case 'snapshot':
    if(b.rtpCapabilities&&grant)hooks?.onCapabilities?.(grant,b.rtpCapabilities);
    return {version:1,revision:++revision,observedMs:Date.now(),members:view.members,spotlight:view.spotlight,
     activeSpeaker:view.activeSpeaker,stage:view.stage,publications:view.publications.map(({producer,connection,shard})=>({
      id:producer.id,connection,shard:shard.generation,kind:producer.kind,source:producer.appData.source,
     }))};
   case 'transport': {
    const source=view.publications.find(p=>p.producer.id===b.publication);
    if(!source)throw reject();
    let transport=[...transports.values()].find(t=>t.shard===source.shard)?.transport;
    if(!transport){
     if(transports.size>=32)throw reject();
     transport=await source.shard.router.createWebRtcTransport({webRtcServer:source.shard.rtc,enableUdp:true,enableTcp:false,
      initialAvailableOutgoingBitrate:3_000_000});
     try{
      current();
      await deadlines(transport,expires,source.shard.lease);
      current();
     }catch(error){transport.close();throw error;}
     transports.set(transport.id,{transport,shard:source.shard});
     transport.observer.on('close',()=>transports.delete(transport!.id));
    }
    const address=recorderIceAddress();
    return {id:transport.id,iceParameters:transport.iceParameters,iceCandidates:transport.iceCandidates.map(candidate=>({...candidate,
       address,ip:address})),
     dtlsParameters:transport.dtlsParameters,routerRtpCapabilities:source.shard.router.rtpCapabilities};
   }
   case 'connect': {
    const owned=transports.get(b.transport??'');
    if(!owned||!b.dtlsParameters)throw reject();
    await owned.transport.connect({dtlsParameters:b.dtlsParameters});
    return {};
   }
   case 'consume': {
    const owned=transports.get(b.transport??'');
    const source=view.publications.find(p=>p.producer.id===b.publication);
    if(!b.rtpCapabilities||!owned||source?.shard!==owned.shard||consumers.size>=100
       ||[...consumers.values()].some(c=>c.consumer.producerId===b.publication))throw reject();
    if(grant)hooks?.onCapabilities?.(grant,b.rtpCapabilities);
    if(!owned.shard.router.canConsume({producerId:source.producer.id,rtpCapabilities:b.rtpCapabilities}))
     throw new AuthError('codec_unsupported','Recorder cannot decode producer codec');
    const consumer=await owned.transport.consume({producerId:source.producer.id,rtpCapabilities:b.rtpCapabilities,paused:true});
    try{
     if(!current().publications.some(p=>p.producer.id===source.producer.id))throw reject();
     await streamDeadlines(owned.transport,consumer.id,Math.min(expires,source.authority),source.shard.lease,source.shard.lease);
     current();
    }catch(error){consumer.close();throw error;}
    consumers.set(consumer.id,{consumer,transport:owned.transport});
    consumer.observer.on('close',()=>consumers.delete(consumer.id));
    return {id:consumer.id,producerId:consumer.producerId,kind:consumer.kind,rtpParameters:consumer.rtpParameters};
   }
   case 'resume': case 'release': {
    const owned=consumers.get(b.consumer??'');
    if(method==='release'){owned?.consumer.close();return {};}
    if(!owned||!view.publications.some(p=>p.producer.id===owned.consumer.producerId))throw reject();
    await owned.consumer.resume();
    return {};
   }
   default: throw new AuthError('action_denied','Recorder action denied');
  }
 }

 let queue:Promise<void>=Promise.resolve(), pending=0;
 ws.on('message',(raw:RawData)=>{
  if(++pending>16){close();return;}
  queue=queue.then(async()=>{
   let id:number|undefined;
   try{
    const message=JSON.parse(decodeRawData(raw));
    id=message.id;
    await admission;
    const result=await request(message.method,message.data??{});
    if(!closed)ws.send(JSON.stringify({id,result}));
   }catch(error){
    if(!closed)ws.send(JSON.stringify({id,error:error instanceof AuthError?error.code:'recording_request_failed'}));
   }
  }).catch(close).finally(()=>{pending--;});
 });
}
