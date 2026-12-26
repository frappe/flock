import { repoRoot } from '../paths.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { types } from 'mediasoup';
import { AsyncSpool } from './async-spool.js';
import type { FlushBatchResult, MeteringCheckpoint, MeteringSample, RetirementCursor } from './types.js';
import { ConnectionDuration } from './duration.js';
import { ProcessingMeter } from './processing.js';
import { EgressCounter } from './counters.js';

type Binding={project:string;connection:string;execution_generation:string;jti:string;exp:number};
type StatsObserver=(stats:types.WebRtcTransportStat)=>void;
type Tracked={t:types.WebRtcTransport;b:Binding;c:EgressCounter;epoch:number;start:string;period:string;connectedAt?:number;milliseconds:bigint;observe?:StatsObserver};
type MeteringStore={
 call(method:'usage-checkpoints',body:{checkpoints:MeteringCheckpoint[]},observe?:(timing:{elapsedMs:number;serverTiming:string|null})=>void):Promise<FlushBatchResult>;
 call(method:'usage-retirement',body:{sources:RetirementCursor[]},observe?:(timing:{elapsedMs:number;serverTiming:string|null})=>void):Promise<{retired:RetirementCursor[]}>;
};
const REJECTED_RETRY_MAX_MS=30000;
const expiry=(b:Binding)=>new Date(b.exp*1000).toISOString().replace('T',' ').slice(0,19);
const utc=()=>new Date().toISOString().replace('T',' ').slice(0,-1);
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
export async function metering(store:MeteringStore,instance:string) {
 const dir=process.env.FLOCK_DATA_DIR??resolve(repoRoot,'.dev/data');
 const maxCursors=Number(process.env.FLOCK_METERING_MAX_CURSORS??100000);
 if(!Number.isSafeInteger(maxCursors)||maxCursors<1||maxCursors>10000000)throw Error('Invalid FLOCK_METERING_MAX_CURSORS');
 const spool=await AsyncSpool.open(resolve(dir,`metering-${instance}.sqlite`),100000,{maxCursors});
 const tracked=new Map<string,Tracked>(), bindings=new Map<string,Binding>();
 const durations=new Map<string,{counter:ConnectionDuration;jti:string}>();
 const promptUntil=new Map<string,number>();
 let closing=false;
 const dirtyConnections=new Map<string,number>();
 let stateVersion=0;
 let sampleOffset=0;
 const pendingFinishes=new Map<string,(()=>void)|undefined>();
 const queueFinish=(source:string,onDone?:()=>void)=>{
  const prior=pendingFinishes.get(source);
  pendingFinishes.set(source,prior&&onDone?()=>{prior();onDone();}:onDone??prior);
 };
 async function drainPendingFinishes(){
  for(const [source,onDone] of pendingFinishes){
   try{await spool.finish(source);}catch{return false;}
   pendingFinishes.delete(source);
   onDone?.();
  }
  return true;
 }
 let controlTiming:{elapsedMs:number;serverTiming:string|null}|undefined;
 let rejections=0,retryAt=0;
 const send=async(checkpoints:MeteringCheckpoint[])=>{
  const result=await store.call('usage-checkpoints',{checkpoints},timing=>{controlTiming=timing;});
  rejections=result.error?(result.results.length?1:rejections+1):0;
  retryAt=rejections?performance.now()+Math.min(REJECTED_RETRY_MAX_MS,500*2**Math.min(rejections-1,10)):0;
  return result;
 };
 const boot=randomUUID(); let flight:Promise<void>|undefined,delivery:Promise<void>|undefined;
 const processing=new ProcessingMeter(spool,boot);
 async function readTransportStats(t:types.WebRtcTransport){
  let timer:NodeJS.Timeout|undefined;
  try{
   return await Promise.race([
    t.getStats(),
    new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),400).unref();}),
   ]);
  }catch{return undefined;}
  finally{clearTimeout(timer);}
 }
 async function tick(force=false) {
  if(flight){await flight;if(force)return tick(true);return;}
  flight=sample(force);
  try {await flight;} finally {flight=undefined;}
 }
 async function sample(force=false) {
  const sampledAt=Date.now(),end=utc();
  try {
   if(!(await drainPendingFinishes()))return;
   const changed=new Map(dirtyConnections);
   const samples:MeteringSample[]=[],live:[string,Tracked][]=[];
   const rollovers:[string,Tracked][]=[],closed:string[]=[],liveConnections=new Set<string>();
   for(const [,r] of tracked)if(!r.t.closed)liveConnections.add(r.b.connection+'-'+r.period);
   for(const [id,r] of tracked) {
    if(r.t.closed){
     queueFinish(id+'-duration-'+r.period);queueFinish(id+'-'+r.period);closed.push(id);
     const source='connection-'+r.b.connection+'-duration-'+r.period;
     if(!liveConnections.has(r.b.connection+'-'+r.period))queueFinish(source,()=>durations.get(source)?.counter.rotateGeneration());
     continue;
    }
    if(r.period!==end.slice(0,7)){
     queueFinish('connection-'+r.b.connection+'-duration-'+r.period);
     queueFinish(id+'-duration-'+r.period);queueFinish(id+'-'+r.period);
     rollovers.push([id,r]);continue;
    }
    live.push([id,r]);
   }
   if(!(await drainPendingFinishes()))return;
   for(const id of closed)tracked.delete(id);
   for(const [id,r] of rollovers){
    durations.delete('connection-'+r.b.connection+'-duration-'+r.period);
    r.connectedAt=undefined;r.milliseconds=0n;r.c=new EgressCounter();r.start=end;r.period=end.slice(0,7);live.push([id,r]);
   }
   const shift=live.length?sampleOffset%live.length:0;
   const rotated=live.length?[...live.slice(shift),...live.slice(0,shift)]:[];
   let sampled=0;
   const tickDeadline=performance.now()+900;
   for(let offset=0;offset<rotated.length;offset+=32){
    if(performance.now()>=tickDeadline)break;
    const batch=rotated.slice(offset,offset+32);
    const results=await Promise.all(batch.map(async([id,r])=>{
     const epoch=r.epoch;
     const rows=await readTransportStats(r.t);
     return {id,r,epoch,stats:rows?.[0]};
    }));
    sampled+=results.length;
    for(const {id,r,epoch,stats} of results){
     if(!stats||r.t.closed)continue;
     r.observe?.(stats);
     if(!Number.isSafeInteger(stats.bytesSent)){queueFinish(id+'-'+r.period);tracked.delete(id);continue;}
     const now=sampledAt;
     const connected=r.t.dtlsState==='connected' && ['connected','completed'].includes(r.t.iceState) && !!r.t.iceSelectedTuple;
     const previous=r.connectedAt;r.connectedAt=connected?now:undefined;
     if(!connected || expiry(r.b)<r.start || end<r.start){
      r.c.observe(false,String(stats.bytesSent),epoch);
      continue;
     }
     if(previous!==undefined && now>previous && now-previous<=1000 && previous<r.b.exp*1000){
      const stop=Math.min(now,r.b.exp*1000);
      r.milliseconds+=BigInt(stop-previous);
      samples.push({...r.b,source_id:id+'-duration-'+r.period,boot_id:boot,leg_type:'duration',cumulative:r.milliseconds.toString(),window_start:new Date(previous).toISOString().replace('T',' ').slice(0,-1),window_end:new Date(stop).toISOString().replace('T',' ').slice(0,-1)});
     }
     r.c.observe(now<r.b.exp*1000 && epoch===r.epoch,String(stats.bytesSent),epoch);
     samples.push({...r.b,source_id:id+'-'+r.period,boot_id:boot,leg_type:'sfu_egress',cumulative:r.c.total.toString(),window_start:r.start,window_end:end<expiry(r.b)?end:expiry(r.b)});
    }
   }
   sampleOffset=live.length?(sampleOffset+sampled)%live.length:0;
   const checkpoints=samples.filter(s=>s.leg_type!=='duration');
   const connectionWindows=new Map<string,number>();
   const intervals=samples.filter(s=>s.leg_type==='duration').sort((a,b)=>Date.parse(String(a.window_start))-Date.parse(String(b.window_start)));
   for(const sample of intervals){
    const source='connection-'+sample.connection+'-duration-'+String(sample.window_end).slice(0,7);
    const entry=durations.get(source)??{counter:new ConnectionDuration(),jti:String(sample.jti)};durations.set(source,entry);
    const prior=entry.counter;
    const observed=prior.observe(Date.parse(String(sample.window_start)+'Z'),Date.parse(String(sample.window_end)+'Z'));
    if(!observed)continue;
    const checkpoint={...sample,source_id:source,boot_id:prior.boot,cumulative:observed.cumulative,window_start:new Date(observed.start).toISOString().replace('T',' ').slice(0,-1)};
    const index=connectionWindows.get(source),previous=index===undefined?undefined:checkpoints[index];
    if(previous&&previous.window_end===checkpoint.window_start)checkpoints[index!]={...checkpoint,window_start:previous.window_start};
    else{connectionWindows.set(source,checkpoints.length);checkpoints.push(checkpoint);}
   }
   const activeConnections=new Set<string>();
   const activeJtis=new Set<string>();
   for(const r of tracked.values()){activeConnections.add(r.b.connection);activeJtis.add(r.b.jti);}
   for(const [source,entry] of durations){
    const binding=bindings.get(entry.jti);
    if(!source.endsWith('-duration-'+end.slice(0,7)) || !binding || (binding.exp*1000<Date.now() && !activeConnections.has(binding.connection))){queueFinish(source,()=>durations.delete(source));}
    else activeJtis.add(entry.jti);
   }
   for(const jti of bindings.keys())if(!activeJtis.has(jti))bindings.delete(jti);
   for(const [connection,until] of promptUntil)if(until<Date.now())promptUntil.delete(connection);
   if(!(await drainPendingFinishes()))return;
   if(force)await spool.checkpoint();
   else if(changed.size)await spool.checkpoint([...changed.keys()]);
   try{await processing.checkpoint(force||closing);}catch(error){console.error('Caption metering pending:',errorText(error));}
   await spool.observeMany(checkpoints,closing||force,new Set(promptUntil.keys()),[...changed.keys()]);
   for(const [connection,version] of changed){
    if(dirtyConnections.get(connection)===version)dirtyConnections.delete(connection);
   }
  } catch(e) {console.error('Metering pending:',errorText(e));}

 }
 function deliver() {
  if(delivery)return delivery;
  if(rejections&&performance.now()<retryAt)return Promise.resolve();
  let probing=false;
  const probe=rejections>0;
  delivery=spool.flushBatch(send,probe?1:128,()=>{
   if(closing||probing)return false;
   probing=probe;
   return true;
  })
   .then(()=>spool.retire(sources=>store.call('usage-retirement',{sources})))
   .catch(e=>{console.error('Metering delivery pending:',errorText(e));})
   .finally(()=>{delivery=undefined;});
  return delivery;
 }
 async function checkpoint(connection:string){
  if(closing)return;
  try{await spool.checkpoint([connection]);void deliver();}catch(error){console.error('Metering pending:',errorText(error));}
 }

 const timer=setInterval(()=>{void tick();void deliver();},500);
 return {
  checkpoint,
  tick:()=>tick(),
  processing,
  completeProcessing:(sample:MeteringSample)=>spool.complete(sample),
  mediaActive(connection:string){promptUntil.set(connection,Date.now()+5000);},
  spoolAlive:()=>spool.health().spoolAlive,
  health:()=>({...spool.health(),controlTiming}),
  testKillSpoolWorker:()=>spool.testTerminateWorker(),
  track(t:types.WebRtcTransport,b:Binding,observe?:StatsObserver){
   bindings.set(b.jti,b);
   const row:Tracked={t,b,c:new EgressCounter(),epoch:0,start:utc(),period:utc().slice(0,7),milliseconds:0n,observe};tracked.set(t.id,row);
   const markStateChanged=()=>{if(!closing)dirtyConnections.set(b.connection,++stateVersion);};
   t.on('iceselectedtuplechange',markStateChanged);
   const connectivityChanged=()=>{
    if(t.dtlsState!=='connected'||!['connected','completed'].includes(t.iceState))row.epoch++;
    markStateChanged();
   };
   t.on('icestatechange',connectivityChanged);
   t.on('dtlsstatechange',connectivityChanged);
   t.observer?.once('close',markStateChanged);
  },
  renew(connection:string,exp:number){
   for(const r of tracked.values())if(r.b.connection===connection)r.b.exp=exp;
   for(const b of bindings.values())if(b.connection===connection)b.exp=exp;
  },
  async close(){closing=true;clearInterval(timer);try{await tick();await delivery;for(const [id,r] of tracked){queueFinish(id+'-duration-'+r.period);queueFinish(id+'-'+r.period);}tracked.clear();for(const source of durations.keys())queueFinish(source);durations.clear();await drainPendingFinishes();let passes=0;await spool.flushBatch(send,128,()=>passes++===0).catch(()=>{});}finally{await spool.close();}},
 };
}
