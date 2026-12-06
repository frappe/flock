import { repoRoot } from '../paths.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { types } from 'mediasoup';
import { Spool } from './spool.js';
import { ConnectionDuration } from './duration.js';
import { ProcessingMeter } from './processing.js';
import { EgressCounter } from './counters.js';

type Binding={project:string;connection:string;execution_generation:string;jti:string;exp:number};
type Tracked={t:types.WebRtcTransport;b:Binding;c:EgressCounter;epoch:number;start:string;period:string;connectedAt?:number;milliseconds:bigint};
const expiry=(b:Binding)=>new Date(b.exp*1000).toISOString().replace('T',' ').slice(0,19);
const utc=()=>new Date().toISOString().replace('T',' ').slice(0,-1);
export function metering(store:{call:(method:string,body:any,observe?:(timing:{elapsedMs:number;serverTiming:string|null})=>void)=>Promise<any>},instance:string,options:{sampleIntervalMs?:number}={}) {
 const sampleIntervalMs=options.sampleIntervalMs??500;
 if(!Number.isSafeInteger(sampleIntervalMs)||sampleIntervalMs<1||sampleIntervalMs>60000)throw Error('sampleIntervalMs must be an integer from 1 to 60000');
 const dir=process.env.FLOCK_DATA_DIR??resolve(repoRoot,'.dev/data');
 const maxCursors=Number(process.env.FLOCK_METERING_MAX_CURSORS??100000);
 if(!Number.isSafeInteger(maxCursors)||maxCursors<1||maxCursors>10000000)throw Error('Invalid FLOCK_METERING_MAX_CURSORS');
 const spool=new Spool(resolve(dir,`metering-${instance}.sqlite`),100000,{maxCursors});
 try{spool.recover();}catch(error){spool.close();throw error;}
 const tracked=new Map<string,Tracked>(), bindings=new Map<string,Binding>();
 const durations=new Map<string,{counter:ConnectionDuration;jti:string}>();
 const promptUntil=new Map<string,number>();
 let closing=false;
 let controlTiming:{elapsedMs:number;serverTiming:string|null}|undefined;
 const send=(checkpoints:any[])=>store.call('usage-checkpoints',{checkpoints},timing=>{controlTiming=timing;});
 const boot=randomUUID(); let flight:Promise<void>|undefined,delivery:Promise<void>|undefined;
 const processing=new ProcessingMeter(spool,boot);
 async function tick(force=false) {
  if(flight){await flight;if(force)return tick(true);return;}
  flight=sample(force);
  try {await flight;} finally {flight=undefined;}
 }
 async function sample(force=false) {
  try {
   if(force)spool.checkpoint();
   try{processing.checkpoint(force||closing);}catch(error){console.error('Caption metering pending:',(error as Error).message);}
   const samples:Record<string,unknown>[]=[],end=utc();
   for(const [id,r] of tracked) {
    if(r.t.closed){
     spool.finish(id+'-duration-'+r.period);spool.finish(id+'-'+r.period);tracked.delete(id);
     const source='connection-'+r.b.connection+'-duration-'+r.period;
     if(![...tracked.values()].some(t=>t.b.connection===r.b.connection&&t.period===r.period)){
      spool.finish(source);durations.get(source)?.counter.rotateGeneration();
     }
     continue;
    }
    if(r.period!==end.slice(0,7)){
     const source='connection-'+r.b.connection+'-duration-'+r.period;spool.finish(source);durations.delete(source);
     spool.finish(id+'-duration-'+r.period);spool.finish(id+'-'+r.period);r.connectedAt=undefined;r.milliseconds=0n;r.c=new EgressCounter();r.start=end;r.period=end.slice(0,7);
    }
    const epoch=r.epoch;
    const stats=(await r.t.getStats())[0];
    if(!Number.isSafeInteger(stats.bytesSent)){spool.finish(id+'-'+r.period);tracked.delete(id);continue;}
    const now=Date.now();
    const connected=r.t.dtlsState==='connected' && ['connected','completed'].includes(r.t.iceState) && !!r.t.iceSelectedTuple;
    const previous=r.connectedAt;r.connectedAt=connected?now:undefined;
    if(!connected || expiry(r.b)<r.start || end<r.start){
     r.c.observe(false,String(stats.bytesSent),epoch);
     continue;
    }
    // Require consecutive native connectivity observations. A stalled sampler
    // cannot turn an unobserved gap into duration; ICE consent bounds liveness.
    if(previous!==undefined && now>previous && now-previous<=1000 && previous<r.b.exp*1000){
     const stop=Math.min(now,r.b.exp*1000);
     r.milliseconds+=BigInt(stop-previous);
     samples.push({...r.b,source_id:id+'-duration-'+r.period,boot_id:boot,leg_type:'duration',cumulative:r.milliseconds.toString(),window_start:new Date(previous).toISOString().replace('T',' ').slice(0,-1),window_end:new Date(stop).toISOString().replace('T',' ').slice(0,-1)});
    }
    r.c.observe(now<r.b.exp*1000 && epoch===r.epoch,String(stats.bytesSent),epoch);
    samples.push({...r.b,source_id:id+'-'+r.period,boot_id:boot,leg_type:'sfu_egress',cumulative:r.c.total.toString(),window_start:r.start,window_end:end<expiry(r.b)?end:expiry(r.b)});
   }
   // Union the two native transports before checkpointing. This is the same
   // Participant Connection interval union used by control, with no new time.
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
    // One connection observation per sampling pass. Only contiguous union
    // intervals combine; an unobserved gap remains a separate checkpoint.
    if(previous&&previous.window_end===checkpoint.window_start)checkpoints[index!]={...checkpoint,window_start:previous.window_start};
    else{connectionWindows.set(source,checkpoints.length);checkpoints.push(checkpoint);}
   }
   for(const [source,entry] of durations){
    const binding=bindings.get(entry.jti);
    if(!source.endsWith('-duration-'+end.slice(0,7)) || !binding || (binding.exp*1000<Date.now() && ![...tracked.values()].some(r=>r.b.connection===binding.connection))){spool.finish(source);durations.delete(source);}
   }
   for(const [connection,until] of promptUntil)if(until<Date.now())promptUntil.delete(connection);
   spool.observeMany(checkpoints,closing||force,new Set(promptUntil.keys()));
  } catch(e) {console.error('Metering pending:',(e as Error).message);}

 }
 function deliver() {
  if(delivery)return delivery;
  delivery=spool.flushBatch(send,128,()=>!closing)
   .then(()=>spool.retire(sources=>store.call('usage-retirement',{sources})))
   .catch(e=>{console.error('Metering delivery pending:',(e as Error).message);})
   .finally(()=>{delivery=undefined;});
  return delivery;
 }
 function checkpoint(){
  if(closing)return;
  try{spool.checkpoint();void deliver();}catch(error){console.error('Metering pending:',(error as Error).message);}
 }
 // Upload latency must never hold the native observation cadence hostage.
 const timer=setInterval(()=>{void tick();void deliver();},sampleIntervalMs);
 return {
  checkpoint,
  processing,
  completeProcessing:(sample:Record<string,unknown>)=>spool.complete(sample),
  mediaActive(connection:string){promptUntil.set(connection,Date.now()+5000);},
  health:()=>({...spool.health(),controlTiming}),
  track(t:types.WebRtcTransport,b:Binding){
   bindings.set(b.jti,b);
   const row={t,b,c:new EgressCounter(),epoch:0,start:utc(),period:utc().slice(0,7),connectedAt:undefined as number|undefined,milliseconds:0n};tracked.set(t.id,row);
   t.on('iceselectedtuplechange',checkpoint);
   const connectivityChanged=()=>{
    if(t.dtlsState!=='connected'||!['connected','completed'].includes(t.iceState))row.epoch++;
    checkpoint();
   };
   t.on('icestatechange',connectivityChanged);
   t.on('dtlsstatechange',connectivityChanged);
   t.observer?.once('close',checkpoint);
  },
  renew(connection:string,exp:number){
   for(const r of tracked.values())if(r.b.connection===connection)r.b.exp=exp;
   for(const b of bindings.values())if(b.connection===connection)b.exp=exp;
  },
  async close(){closing=true;clearInterval(timer);try{await tick();await delivery;for(const [id,r] of tracked){spool.finish(id+'-duration-'+r.period);spool.finish(id+'-'+r.period);}for(const source of durations.keys())spool.finish(source);let passes=0;await spool.flushBatch(send,128,()=>passes++===0).catch(()=>{});}finally{spool.close();}},
 };
}
