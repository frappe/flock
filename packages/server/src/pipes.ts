import {udpBuffer,udpObservation} from './udp.js';
import type {types} from 'mediasoup';
import type {ExecutionShard} from './execution.js';
import {bootMs,deadlines,streamDeadlines,deadlineBatch,createAuthorizedStream} from './authority/native.js';
export type Origin={shard:ExecutionShard;producer:types.Producer;authority:()=>number};
type Pair={source:types.PipeTransport;destination:types.PipeTransport;entries:number;from:ExecutionShard;to:ExecutionShard};
type Entry={origin:Origin;destination:ExecutionShard;references:Set<string>;ready:Promise<void>;pair?:Pair;consumer?:types.Consumer;producer?:types.Producer;closed:boolean;detachOrigin?:()=>void};
type SocketObservation={port:number}&Awaited<ReturnType<typeof udpObservation>>;
export class RoomPipes{
 private pairs=new Map<string,Promise<Pair>>();
 private claims=new Map<string,number>();
 private entries=new Map<string,Entry>();
 private stopped=false;
 private receive=udpBuffer('RTC_RECV_BUFFER_SIZE');
 private send=udpBuffer('RTC_SEND_BUFFER_SIZE');
 private pairKey(a:ExecutionShard,b:ExecutionShard){return [a.generation,b.generation].sort().join(':');}
 private key(origin:Origin,to:ExecutionShard){return origin.producer.id+':'+to.generation;}
 private async pair(from:ExecutionShard,to:ExecutionShard):Promise<Pair>{
  if(this.stopped)throw Error('Publication unavailable');
  if(from.index>to.index)return this.pair(to,from);
  const key=this.pairKey(from,to);this.claims.set(key,(this.claims.get(key)??0)+1);let pending=this.pairs.get(key);
  if(!pending){
   pending=(async()=>{
    const [srcRes, dstRes] = await Promise.allSettled([
     from.router.createPipeTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1',recvBufferSize:this.receive,sendBufferSize:this.send},enableSctp:false,enableRtx:false}),
     to.router.createPipeTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1',recvBufferSize:this.receive,sendBufferSize:this.send},enableSctp:false,enableRtx:false}),
    ]);
    if(srcRes.status==='rejected'||dstRes.status==='rejected'){
     if(srcRes.status==='fulfilled')srcRes.value.close();
     if(dstRes.status==='fulfilled')dstRes.value.close();
     if(srcRes.status==='rejected')throw srcRes.reason;
     if(dstRes.status==='rejected')throw dstRes.reason;
    }
    const source=srcRes.value, destination=dstRes.value;
    try{
     if(this.stopped)throw Error('Publication unavailable');
     const pair={source,destination,entries:0,from,to};await this.armPair(pair);
     await Promise.all([source.connect({ip:'127.0.0.1',port:destination.tuple.localPort}),destination.connect({ip:'127.0.0.1',port:source.tuple.localPort})]);
     if(this.stopped)throw Error('Publication unavailable');
     return pair;
    }catch(error){source.close();destination.close();throw error;}
   })();this.pairs.set(key,pending);void pending.catch(()=>{if(this.pairs.get(key)===pending)this.pairs.delete(key);});
  }
  return pending.catch(error=>{const n=(this.claims.get(key)??1)-1;if(n)this.claims.set(key,n);else this.claims.delete(key);throw error;});
 }
 private async armPair(pair:Pair){
  const lease=Math.min(pair.from.lease,pair.to.lease),authority=bootMs()+299900;
  await Promise.all([deadlines(pair.source,authority,lease),deadlines(pair.destination,authority,lease)]);
 }
 private async arm(entry:Entry){
  const {origin,destination,pair,consumer,producer}=entry;
  await Promise.all([streamDeadlines(pair!.from===origin.shard?pair!.source:pair!.destination,consumer!.id,origin.authority(),origin.shard.lease,destination.lease),streamDeadlines(pair!.from===origin.shard?pair!.destination:pair!.source,producer!.id,origin.authority(),origin.shard.lease,destination.lease)]);
 }
 async acquire(origin:Origin,destination:ExecutionShard,reference:string){
  const publicationDeadline=()=>Math.min(origin.authority(),origin.shard.lease,destination.lease);
  const authorize=()=>{
   if(publicationDeadline()<=bootMs())throw Error('flock_deadline_expired');
   if(this.stopped||origin.producer.closed||destination.router.closed)throw Error('Publication unavailable');
   return publicationDeadline();
  };
  authorize();
  if(origin.shard===destination)return {release:()=>{},producer:origin.producer};
  const key=this.key(origin,destination);let entry=this.entries.get(key);
  if(!entry){
   const created:Entry={origin,destination,references:new Set(),ready:Promise.resolve(),closed:false};
   entry=created;
   const current=created;this.entries.set(key,created);
   const ensureDemand=()=>{
    if(current.closed||!current.references.size)throw Error('Pipe demand became obsolete');
    return authorize();
   };
   created.ready=(async()=>{
    const pair=await this.pair(origin.shard,destination);current.pair=pair;pair.entries++;
    try{
     ensureDemand();
     const [sourcePipe, destinationPipe]=pair.from===origin.shard?[pair.source,pair.destination]:[pair.destination,pair.source];
     const consumer=await createAuthorizedStream(sourcePipe,ensureDemand(),()=> {
      ensureDemand();
      return sourcePipe.consume({producerId:origin.producer.id});
     });
     current.consumer=consumer;
     const producer=await createAuthorizedStream(destinationPipe,ensureDemand(),()=>{
      ensureDemand();
      if(consumer.closed)throw Error('Pipe stream closed');
      return destinationPipe.produce({id:origin.producer.id,kind:consumer.kind,rtpParameters:consumer.rtpParameters,paused:origin.producer.paused});
     });
     current.producer=producer;
     ensureDemand();
     if(consumer.closed||producer.closed)throw Error('Pipe stream closed');
     if(consumer.kind==='video')await consumer.requestKeyFrame();
     const originClosed=()=>this.remove(key,current);origin.producer.observer.once('close',originClosed);current.detachOrigin=()=>origin.producer.observer.off('close',originClosed);
     current.consumer.on('producerpause',()=>{void current.producer?.pause().catch(()=>{});});
     current.consumer.on('producerresume',()=>{void current.producer?.resume().catch(()=>{});});
     current.consumer.on('producerclose',()=>this.remove(key,current));
     current.consumer.observer.once('close',()=>this.remove(key,current));current.producer.observer.once('close',()=>this.remove(key,current));
     ensureDemand();
     if(consumer.closed||producer.closed)throw Error('Pipe stream closed');
    }catch(error){this.remove(key,current);throw error;}
   })();
  }
  entry.references.add(reference);const current=entry;
  const release=()=>{current.references.delete(reference);if(!current.references.size)this.remove(key,current);};
  try{await current.ready;authorize();if(current.closed||!current.references.has(reference))throw Error('Pipe reference closed');return {release,producer:current.producer!};}catch(error){release();throw error;}
 }
 private remove(key:string,entry:Entry){
  entry.closed=true;
  if(this.entries.get(key)===entry)this.entries.delete(key);
  const pair=entry.pair,consumer=entry.consumer,producer=entry.producer;entry.pair=undefined;entry.consumer=undefined;entry.producer=undefined;
  entry.detachOrigin?.();consumer?.close();producer?.close();
  if(pair){pair.entries--;const pairKey=this.pairKey(entry.origin.shard,entry.destination),remaining=(this.claims.get(pairKey)??1)-1;if(remaining)this.claims.set(pairKey,remaining);else{this.claims.delete(pairKey);this.pairs.delete(pairKey);pair.source.close();pair.destination.close();}}
 }
 async refresh(publications?:ReadonlySet<string>){
  const entries=[...this.entries.values()].filter(entry=>!publications||publications.has(entry.origin.producer.id));
  const pairs=publications?[...new Set(entries.flatMap(entry=>entry.pair?[entry.pair]:[]))]:await Promise.all(this.pairs.values());
  await Promise.all(pairs.map(p=>this.armPair(p)));
  await deadlineBatch(entries.map(entry=>async()=>{await entry.ready;if(!entry.closed)await this.arm(entry);}),32);
 }
 async workers(){
  const rows=new Map<number,{transports:number;consumers:number;producers:number;references:number;sockets:SocketObservation[]}>();
  const row=(index:number)=>{if(!rows.has(index))rows.set(index,{transports:0,consumers:0,producers:0,references:0,sockets:[]});return rows.get(index)!;};
  const pairs=(await Promise.all([...this.pairs.values()].map(pending=>pending.catch(()=>undefined)))).flatMap(p=>p?[p]:[]);
  const ends=pairs.flatMap(p=>[[p.from,p.source],[p.to,p.destination]] as const);
  const observed=await Promise.all(ends.map(([,t])=>udpObservation(t.tuple.localPort,this.receive,this.send)));
  ends.forEach(([shard,t],i)=>{const r=row(shard.index);r.transports++;r.sockets.push({port:t.tuple.localPort,...observed[i]});});
  for(const e of this.entries.values()){row(e.origin.shard.index).consumers++;const r=row(e.destination.index);r.producers++;r.references+=e.references.size;}
  return rows;
 }
 snapshot(){return {pairs:this.pairs.size,representations:this.entries.size,references:[...this.entries.values()].reduce((n,e)=>n+e.references.size,0)};}
 close(){this.stopped=true;for(const [key,e]of Array.from(this.entries))this.remove(key,e);}
}
