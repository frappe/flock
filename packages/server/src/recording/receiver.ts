import {type WebSocket,type RawData} from 'ws';
import {version,type types} from 'mediasoup';
import type {ContentShare} from '@flock/processing-protocol';
import {decodeRawData} from '../ws-data.js';
import {AuthError} from '../auth.js';
import {bootMs, deadlines, streamDeadlines} from '../authority/native.js';
import type {ExecutionShard} from '../execution.js';
import {VideoAllocation,needsLayerRecovery} from '../video-layer-recovery.js';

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
type Grant={capture:string;project:string;room:string;session:string;remaining_ms:number;content_share?:ContentShare|null};
type LayerPreference={producerId:string;spatialLayer:number;temporalLayer:number};
type Request={transport?:string;publication?:string;consumer?:string;dtlsParameters?:types.DtlsParameters;rtpCapabilities?:types.RtpCapabilities;layers?:unknown;since?:unknown};

function isLoopbackHost(hostname:string):boolean{
 return hostname==='127.0.0.1'||hostname==='localhost'||hostname==='::1'||hostname==='[::1]';
}

function isRemoteSignalUrl(raw:string|undefined):boolean{
 if(!raw)return false;
 try{
  const url=new URL(raw);
  return url.protocol==='wss:'&&url.hostname.length>0&&!isLoopbackHost(url.hostname);
 }catch{
  return false;
 }
}

export function recorderIceAddress(
 listenIp=process.env.RTC_LISTEN_IP,
 announcedIp=process.env.RTC_ANNOUNCED_IP,
 recordingAnnouncedIp=process.env.FLOCK_RECORDING_ANNOUNCED_IP,
 signalUrl=process.env.FLOCK_RECORDING_SIGNAL_URL,
):string{
 const override=recordingAnnouncedIp?.trim();
 if(override)return override;
 const announced=announcedIp?.trim();
 if(announced&&isRemoteSignalUrl(signalUrl))return announced;
 if(!listenIp||listenIp==='0.0.0.0')return '127.0.0.1';
 if(listenIp==='::')return '::1';
 return listenIp;
}

export type RecorderHooks={
 signalUrl?:string;
 onAttach?:(grant:Grant)=>void;
 onCapabilities?:(grant:Grant,rtpCapabilities:types.RtpCapabilities)=>void;
 onLayersChanged?:(grant:Grant)=>void;
 onClose?:(grant:Grant)=>void;
};

export type RecorderHandle={
 preferredLayer:(producerId:string)=>number|undefined;
 wantedLayer:(producerId:string,isScreen:boolean)=>number|undefined;
};

export function acceptRecorder(
 ws:WebSocket,
 authorize:(action:'attach'|'verify')=>Promise<Grant>,
 project:(grant:Grant)=>Projection|undefined,
 hooks?:RecorderHooks,
):RecorderHandle{
 let grant:Grant|undefined, expires=0, refreshing=false, closed=false, attached=false, hasLayerPreferences=false;
 let revision=0, lastView='';
 const transports=new Map<string,{transport:types.WebRtcTransport;shard:ExecutionShard;allocation?:VideoAllocation}>();
 const consumers=new Map<string,{consumer:types.Consumer;transport:types.WebRtcTransport;allocation?:VideoAllocation}>();
 const preferredLayers=new Map<string,{spatialLayer:number;temporalLayer:number}>();
 const seenPublications=new Set<string>();
 const closedConsumers=new Set<string>();
 const remember=(set:Set<string>,id:string)=>{
  set.delete(id);set.add(id);
  if(set.size>512){const oldest=set.values().next().value;if(oldest!==undefined)set.delete(oldest);}
 };
 const close=()=>{
  if(closed)return;
  closed=true;
  preferredLayers.clear();
  clearInterval(timer);
  for(const {transport} of transports.values())transport.close();
  transports.clear();
  consumers.clear();
  if(attached&&grant)hooks?.onClose?.(grant);
  ws.close();
  setTimeout(()=>ws.terminate(),500).unref();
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
 const dropPreferredLayer=(producerId:string)=>{if(!closed&&preferredLayers.delete(producerId)&&grant)hooks?.onLayersChanged?.(grant);};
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
   if(!source){
    consumer.close();
    consumers.delete(consumer.id);
    dropPreferredLayer(consumer.producerId);
    return;
   }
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
    {
     for(const p of view.publications)remember(seenPublications,p.producer.id);
     const seen=b.since===revision, state={members:view.members,spotlight:view.spotlight,
      activeSpeaker:view.activeSpeaker,stage:view.stage,contentShare:grant?.content_share??null,publications:view.publications.map(({producer,connection,shard})=>({
       id:producer.id,connection,shard:shard.generation,kind:producer.kind,source:producer.appData.source,
      }))};
     const previous=lastView, head={version:1,revision:++revision,observedMs:Date.now()};
     lastView=JSON.stringify(state);
     return seen&&previous===lastView?{...head,unchanged:true}:{...head,...state};
    }
   case 'transport': {
    const source=view.publications.find(p=>p.producer.id===b.publication);
    if(!source){
     if(typeof b.publication==='string'&&seenPublications.has(b.publication))throw new AuthError('publication_gone','Publication no longer active');
     throw reject();
    }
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
     transports.set(transport.id,{transport,shard:source.shard,allocation:VideoAllocation.create(transport,needsLayerRecovery(version))});
     transport.observer.on('close',()=>transports.delete(transport!.id));
    }
    const address=recorderIceAddress(undefined,undefined,undefined,hooks?.signalUrl);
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
    if(!source){
     if(typeof b.publication==='string'&&seenPublications.has(b.publication))throw new AuthError('publication_gone','Publication no longer active');
     throw reject();
    }
    if(!b.rtpCapabilities||!owned||source.shard!==owned.shard||consumers.size>=100
       ||[...consumers.values()].some(c=>c.consumer.producerId===b.publication))throw reject();
    if(grant)hooks?.onCapabilities?.(grant,b.rtpCapabilities);
    if(!owned.shard.router.canConsume({producerId:source.producer.id,rtpCapabilities:b.rtpCapabilities}))
     throw new AuthError('codec_unsupported','Recorder cannot decode producer codec');
    const consumer=await owned.transport.consume({producerId:source.producer.id,rtpCapabilities:b.rtpCapabilities,paused:true});
    try{
     if(!current().publications.some(p=>p.producer.id===source.producer.id))throw new AuthError('publication_gone','Publication closed');
     await streamDeadlines(owned.transport,consumer.id,Math.min(expires,source.authority),source.shard.lease,source.shard.lease);
     current();
    }catch(error){consumer.close();throw error;}
    consumers.set(consumer.id,{consumer,transport:owned.transport,allocation:owned.allocation});
    consumer.observer.on('close',()=>{
     consumers.delete(consumer.id);
     remember(closedConsumers,consumer.id);
     dropPreferredLayer(consumer.producerId);
    });
    const pref=source.producer.kind==='video'?preferredLayers.get(source.producer.id):undefined;
    if(pref)await consumer.setPreferredLayers(pref).catch(()=>{});
    owned.allocation?.register(consumer,()=>consumers.has(consumer.id));
    return {id:consumer.id,producerId:consumer.producerId,kind:consumer.kind,rtpParameters:consumer.rtpParameters};
   }
   case 'resume': case 'release': {
    const owned=consumers.get(b.consumer??'');
    if(method==='release'){
     if(owned){
      consumers.delete(owned.consumer.id);
      owned.consumer.close();
      dropPreferredLayer(owned.consumer.producerId);
     }
     return {};
    }
    if(!owned){
     if(typeof b.consumer==='string'&&closedConsumers.has(b.consumer))throw new AuthError('publication_gone','Publication closed');
     throw reject();
    }
    if(!view.publications.some(p=>p.producer.id===owned.consumer.producerId))throw new AuthError('publication_gone','Publication closed');
    await owned.consumer.resume();
    owned.allocation?.ready(owned.consumer);
    return {};
   }
   case 'setPreferredLayers': {
    if(!Array.isArray(b.layers))throw new AuthError('invalid_request','Invalid preferred layers');
    const videoProducers=new Set(view.publications.filter(p=>p.producer.kind==='video').map(p=>p.producer.id));
    const next=new Map<string,LayerPreference>();
    for(const item of b.layers){
     if(typeof item!=='object'||item===null)continue;
     const producerId='producerId' in item?item.producerId:undefined;
     const rawSpatial='spatialLayer' in item?item.spatialLayer:undefined;
     const rawTemporal='temporalLayer' in item?item.temporalLayer:undefined;
     if(typeof producerId!=='string'||!videoProducers.has(producerId))continue;
     if(typeof rawSpatial!=='number'||!Number.isFinite(rawSpatial))continue;
     const spatialLayer=Math.max(0,Math.min(2,Math.trunc(rawSpatial)));
     const temporalLayer=typeof rawTemporal==='number'&&Number.isFinite(rawTemporal)
      ? Math.max(0,Math.min(2,Math.trunc(rawTemporal))) : 2;
     next.set(producerId,{producerId,spatialLayer,temporalLayer});
    }
    const firstSet=!hasLayerPreferences;
    hasLayerPreferences=true;
    let changed=firstSet||preferredLayers.size!==next.size;
    if(!changed){
     for(const [producerId,{spatialLayer}] of next){
      if(preferredLayers.get(producerId)?.spatialLayer!==spatialLayer){changed=true;break;}
     }
    }
    preferredLayers.clear();
    for(const [producerId,{spatialLayer,temporalLayer}] of next)preferredLayers.set(producerId,{spatialLayer,temporalLayer});
    const updates:Promise<void>[]=[];
    for(const {consumer,allocation} of consumers.values()){
     if(consumer.closed||consumer.kind!=='video')continue;
     const pref=next.get(consumer.producerId);
     if(!pref)continue;
     const layers={spatialLayer:pref.spatialLayer,temporalLayer:pref.temporalLayer};
     updates.push(allocation?allocation.setPreference(consumer,layers):consumer.setPreferredLayers(layers));
    }
    await Promise.allSettled(updates);
    if(changed&&grant)hooks?.onLayersChanged?.(grant);
    return {ok:true};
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
 return {
  preferredLayer:(producerId:string)=>preferredLayers.get(producerId)?.spatialLayer,
  wantedLayer:(producerId:string,isScreen:boolean)=>closed?undefined:!hasLayerPreferences?2:preferredLayers.get(producerId)?.spatialLayer??(isScreen?2:undefined),
 };
}
