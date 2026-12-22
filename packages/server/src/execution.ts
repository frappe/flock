import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {AuthError} from './auth.js';
import {availableParallelism,hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import * as mediasoup from 'mediasoup';
import {bootMs,createAuthorityWorker} from './authority/native.js';
import {AuthoritySupervisor} from './authority/supervisor.js';
import {udpGrantPolicy,udpObservation,verifyUdpGrant} from './udp.js';
type Store={call<T=unknown>(method:string,body:unknown):Promise<T>};
type VolumeListener=(rows:mediasoup.types.AudioLevelObserverVolume[])=>void;
export type AudioLevelObserverHandle={on(event:'volumes',listener:VolumeListener):void;off(event:'volumes',listener:VolumeListener):void;addProducer(options:{producerId:string}):Promise<void>};
export type ExecutionShard={id:string;generation:string;project:string;session:string;worker:mediasoup.types.Worker;rtc:mediasoup.types.WebRtcServer;router:mediasoup.types.Router;observer:AudioLevelObserverHandle;lease:number;index:number;participants:number};
type SlotState='spawning'|'live'|'evicting'|'dead';
class ChannelTimeoutError extends Error{}
const nodeIdentity=process.env.FLOCK_NODE_ID||(hostname()||'local').replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,64)||'local';

function configuredCount(name:string,fallback:number){
 const raw=process.env[name];
 if(raw===undefined||raw==='')return fallback;
 const value=Number(raw);
 if(!Number.isSafeInteger(value)||value<1)throw new Error(`${name} must be a positive integer`);
 return value;
}
function configuredMs(name:string,fallback:number,min:number,max:number){
 const raw=process.env[name];
 if(raw===undefined||raw==='')return fallback;
 const value=Number(raw);
 if(!Number.isSafeInteger(value)||value<min||value>max){
  throw new Error(`${name} must be an integer from ${min} to ${max}`);
 }
 return value;
}

function withChannelTimeout<T>(work:Promise<T>,ms:number,label:string,pauseGraceMs=25):Promise<T>{
 let settled=false;
 let timer:NodeJS.Timeout|undefined;
 let grace:NodeJS.Timeout|undefined;
 return new Promise<T>((resolve,reject)=>{
  work.then(
   value=>{if(!settled){settled=true;clearTimeout(timer);clearTimeout(grace);resolve(value);}},
   error=>{if(!settled){settled=true;clearTimeout(timer);clearTimeout(grace);reject(error);}},
  );
  timer=setTimeout(()=>{
   if(settled)return;
   setImmediate(()=>{
    if(settled)return;
    if(pauseGraceMs<=0){
     settled=true;
     reject(new ChannelTimeoutError(`${label} timed out after ${ms}ms`));
     return;
    }
    grace=setTimeout(()=>{
     if(settled)return;
     settled=true;
     reject(new ChannelTimeoutError(`${label} timed out after ${ms}ms`));
    },pauseGraceMs);
    grace.unref();
   });
  },ms);
  timer.unref();
 });
}

const configuredPtime=Number(process.env.FLOCK_OPUS_PTIME_MS||40);
if(configuredPtime!==40&&configuredPtime!==60)throw new RangeError('FLOCK_OPUS_PTIME_MS must be 40 or 60');
export const opusPtime:40|60=configuredPtime;
export const audioObserverInterval=(ptime:40|60)=>ptime===60?700:460;
const AUDIO_OBSERVER_INTERVAL_MS=audioObserverInterval(opusPtime);
const AUDIO_OBSERVER_STAGGER_MS=AUDIO_OBSERVER_INTERVAL_MS/2;

async function createStaggeredAudioObserver(router:mediasoup.types.Router):Promise<AudioLevelObserverHandle>{
 const primary=await router.createAudioLevelObserver({maxEntries:1004,threshold:-80,interval:AUDIO_OBSERVER_INTERVAL_MS});
 const listeners=new Set<VolumeListener>();
 const producers=new Set<string>();
 let secondary:mediasoup.types.AudioLevelObserver|undefined;
 const timer=setTimeout(()=>{
  if(router.closed)return;
  void router.createAudioLevelObserver({maxEntries:1004,threshold:-80,interval:AUDIO_OBSERVER_INTERVAL_MS}).then(obs=>{
   if(router.closed){obs.close();return;}
   secondary=obs;
   for(const listener of listeners)obs.on('volumes',listener);
   for(const producerId of producers)void obs.addProducer({producerId}).catch(()=>{});
  }).catch(()=>{});
 },AUDIO_OBSERVER_STAGGER_MS);
 timer.unref();
 router.observer?.once('close',()=>clearTimeout(timer));
 return {
  on(event,listener){listeners.add(listener);primary.on(event,listener);secondary?.on(event,listener);},
  off(event,listener){listeners.delete(listener);primary.off(event,listener);secondary?.off(event,listener);},
  async addProducer(options){
   producers.add(options.producerId);
   await primary.addProducer(options);
   if(secondary)await secondary.addProducer(options).catch(()=>{});
  },
 };
}

export function workerPortPlan(base:number,count:number,production=true){
 if(!Number.isSafeInteger(count)||count<1||count>32)throw Error('Worker count must be an integer from 1 to 32');
 const ports=Array.from({length:count},(_,i)=>base+i);
 if(!Number.isSafeInteger(base)||ports.some(p=>p<1024||p>65535 ||
   (p>=50200&&p<=50478)||(p>=20000&&p<=32000)||(production&&p>=50090&&p<=50199)))
  throw Error('Worker port plan overlaps a reserved range or is invalid');
 return ports;
}

const videoStartBitrate = Math.max(300, Math.min(5000, Number(process.env.FLOCK_VIDEO_START_BITRATE ?? 1500) || 1500));
type RouterCodec=NonNullable<mediasoup.types.RouterOptions['mediaCodecs']>[number];
const video=(mimeType:string,parameters?:Record<string,string|number>):RouterCodec=>({kind:'video',mimeType,clockRate:90000,parameters:{...parameters,'x-google-start-bitrate':videoStartBitrate}});
export const routerCodecs:RouterCodec[]=[{kind:'audio',mimeType:'audio/opus',clockRate:48000,channels:2,parameters:{useinbandfec:1,usedtx:1,ptime:opusPtime}},video('video/VP8'),video('video/H264',{'packetization-mode':1,'profile-level-id':'42e01f','level-asymmetry-allowed':1}),video('video/VP9',{'profile-id':0}),video('video/AV1')];
export function buildListenInfos(port:number,recvBufferSize:number,sendBufferSize:number,enableTcp:boolean,env:NodeJS.ProcessEnv=process.env):mediasoup.types.TransportListenInfo[]{
 const protos:('udp'|'tcp')[]=enableTcp?['udp','tcp']:['udp'];
 const pair=(ip:string,announcedAddress:string)=>protos.map(protocol=>({protocol,ip,announcedAddress,port,recvBufferSize,sendBufferSize}));
 const infos=pair(env.RTC_LISTEN_IP??'127.0.0.1',env.RTC_ANNOUNCED_IP??'127.0.0.1');
 if(!env.RTC_LISTEN_IP6)return infos;
 const announced6=env.RTC_ANNOUNCED_IP6?.trim();
 if(!announced6)throw new Error('RTC_ANNOUNCED_IP6 is required when RTC_LISTEN_IP6 is set');
 return [...infos,...pair(env.RTC_LISTEN_IP6,announced6)];
}
const placementSampleMs=250;
type PlacementCpu={previous?:{at:number;total:number};smoothed?:number;reading?:boolean;busy:boolean};
type RoomConsumption={transports:number;video:number};
type PlacementMetrics={videoConsumers?:(index:number)=>number;cpuPercent?:(index:number)=>number;roomConsumption?:(index:number,room:string)=>RoomConsumption|undefined};
export type SupervisorLike={available:boolean;close():Promise<void>};
export type PoolDeps={
 startSupervisor:(onFailure:()=>void)=>Promise<SupervisorLike>;
 createWorker:(settings:mediasoup.types.WorkerSettings,supervisor?:SupervisorLike)=>Promise<mediasoup.types.Worker>;
 readProcessStart:(pid:number)=>string;
 isProcessAlive:(pid:number,started:string)=>boolean;
 killProcess:(pid:number,signal:NodeJS.Signals)=>void;
 verifyUdp:(port:number,pid:number,receive:number,send:number,policy:ReturnType<typeof udpGrantPolicy>)=>Promise<Awaited<ReturnType<typeof verifyUdpGrant>>>;
 delay:(ms:number)=>Promise<void>;
};
type PoolOptions={
 base:number;count?:number;roomWorkerParticipantLimit?:number;placementMetrics?:PlacementMetrics;
 workerVideoBudget?:number;placementAssumedTiles?:number;
 fixture?:boolean;tcp?:boolean;receive:number;send:number;nativeLeaseMs?:number;
 channelTimeoutMs?:number;supervisorRestartMs?:number;pauseGraceMs?:number;retryBaseMs?:number;
 onFailure?:(shards:ExecutionShard[])=>Promise<void>;onAuthorityFailure?:()=>void;
 deps?:Partial<PoolDeps>;
};
type Slot={
 epoch:number;state:SlotState;worker:mediasoup.types.Worker;rtc:mediasoup.types.WebRtcServer;
 load:number;videoConsumers:number;rooms:Map<string,RoomConsumption>;placementCpu:PlacementCpu;port:number;started:string;
 udpStartup:Awaited<ReturnType<typeof verifyUdpGrant>>;consecutiveChannelTimeouts:number;
 probeFlight?:Promise<void>;
};
type UnretiredEntry={shard:ExecutionShard;pid:number;started:string};

const defaultDeps:PoolDeps={
 startSupervisor:onFailure=>AuthoritySupervisor.start(onFailure),
 // SAFETY: Default createWorker only receives supervisors produced by AuthoritySupervisor.start.
 createWorker:(settings,supervisor)=>createAuthorityWorker(settings,supervisor as AuthoritySupervisor|undefined),
 readProcessStart:pid=>readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ')[19],
 isProcessAlive:(pid,started)=>{
  let stat:string|undefined;
  try{stat=readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1];}catch(error){const code=typeof error==='object'&&error!==null&&'code' in error?error.code:undefined;if(code==='ENOENT')return false;throw error;}
  return !!stat&&stat.split(' ')[19]===started&&!stat.startsWith('Z');
 },
 killProcess:(pid,signal)=>{process.kill(pid,signal);},
 verifyUdp:(port,pid,receive,send,policy)=>verifyUdpGrant(port,pid,receive,send,policy),
 delay:ms=>new Promise(resolve=>{const t=setTimeout(resolve,ms);t.unref();}),
};

function isTransientRetireError(error:unknown){
 return error instanceof TypeError
  ||(error instanceof DOMException&&['TimeoutError','AbortError'].includes(error.name))
  ||(error instanceof AuthError&&error.code==='control_unavailable');
}

export class ExecutionPool{
 private slots:Slot[]=[];
 private slotEpochs:number[]=[];
 private nextEpoch=0;
 private supervisorEpoch=0;
 private cohort=randomUUID();
 private roomLoads=new Map<string,Map<number,number>>();
 private inventory=new Set<ExecutionShard>();
 private unretired=new Map<string,UnretiredEntry>();
 private cpu=new Map<number,{at:number;total:number}>();
 private placementTimer?:NodeJS.Timeout;
 private unretiredTimer?:NodeJS.Timeout;
 private sweepingUnretired=false;
 private closing=false;
 private supervisor?:SupervisorLike;
 private supervisorRecovery?:Promise<void>;
 private supervisorRestartTimer?:NodeJS.Timeout;
 private failures=new Set<Promise<void>>();
 private stopped=new Set<string>();
 private shards=new Map<string,Promise<ExecutionShard>>();
 private wakeWaiters=new Set<()=>void>();
 private deps:PoolDeps;
 private channelTimeoutMs:number;
 private supervisorRestartMs:number;
 private pauseGraceMs:number;
 private retryBaseMs:number;
 private constructor(private store:Store,private options:PoolOptions & {busyCpuPercent:number;workerVideoBudget:number;placementAssumedTiles:number;udpPolicy:ReturnType<typeof udpGrantPolicy>}){
  this.deps={...defaultDeps,...options.deps};
  this.channelTimeoutMs=options.channelTimeoutMs??configuredMs('FLOCK_WORKER_CHANNEL_TIMEOUT_MS',2500,500,15000);
  this.supervisorRestartMs=options.supervisorRestartMs??configuredMs('FLOCK_SUPERVISOR_RESTART_MS',2000,0,60000);
  this.pauseGraceMs=options.pauseGraceMs??25;
  this.retryBaseMs=options.retryBaseMs??250;
 }
 static async create(store:Store,options:PoolOptions){
  const limit=options.roomWorkerParticipantLimit??200;
  if(!Number.isSafeInteger(limit)||limit<1)throw Error('Room Worker participant limit must be a positive safe integer');
  const busyCpuPercent=Number(process.env.FLOCK_WORKER_BUSY_CPU_PERCENT??70);
  if(!Number.isFinite(busyCpuPercent)||busyCpuPercent<=0||busyCpuPercent>100)
   throw Error('FLOCK_WORKER_BUSY_CPU_PERCENT must be a number greater than 0 and at most 100');
  const workerVideoBudget=options.workerVideoBudget??configuredCount('FLOCK_WORKER_VIDEO_CONSUMER_BUDGET',300);
  const placementAssumedTiles=options.placementAssumedTiles??configuredCount('FLOCK_PLACEMENT_ASSUMED_TILES',12);
  if(!Number.isSafeInteger(workerVideoBudget)||workerVideoBudget<1)throw Error('Worker video budget must be a positive safe integer');
  if(!Number.isSafeInteger(placementAssumedTiles)||placementAssumedTiles<1)throw Error('Placement assumed tiles must be a positive safe integer');
  if(placementAssumedTiles>workerVideoBudget)throw Error('FLOCK_PLACEMENT_ASSUMED_TILES must not exceed FLOCK_WORKER_VIDEO_CONSUMER_BUDGET');
  const udpPolicy=udpGrantPolicy(options.receive,options.send);
  const pool=new ExecutionPool(store,{...options,roomWorkerParticipantLimit:limit,busyCpuPercent,workerVideoBudget,placementAssumedTiles,udpPolicy});
  const count=options.count??Math.max(1,availableParallelism()-1);
  const ports=workerPortPlan(options.base,count,!options.fixture);
  const health=await store.call<{execution_protocols?:number[];execution_cohorts?:boolean}>('health',{});
  if(!health.execution_protocols?.includes(2)||!health.execution_cohorts)throw Error('Control must support execution protocol 2 before Worker placement');
  try{
   pool.supervisor=await pool.deps.startSupervisor(()=>pool.handleSupervisorFailure());
   for(const port of ports){
    const index=pool.slots.length;
    const epoch=++pool.nextEpoch;
    pool.slotEpochs[index]=epoch;
    pool.slots.push(await pool.spawn(port,index,epoch));
   }
   if(!options.placementMetrics?.cpuPercent){
    const sample=()=>{for(let i=0;i<pool.slots.length;i++)void pool.samplePlacementCpu(i,pool.slots[i]);};
    sample();
    pool.placementTimer=setInterval(sample,placementSampleMs).unref();
   }
   pool.unretiredTimer=setInterval(()=>{void pool.sweepUnretired();},15_000).unref();
   return pool;
  }catch(error){await pool.close();throw error;}
 }
 private scheduleSupervisorRestart(){
  if(this.closing||this.supervisorRestartMs===0||this.supervisorRecovery||this.supervisorRestartTimer)return;
  this.supervisorRestartTimer=setTimeout(()=>{
   this.supervisorRestartTimer=undefined;
   if(this.closing||this.supervisorRecovery)return;
   const recovery=this.restartSupervisor()
    .catch(error=>console.error('Authority supervisor recovery failed',String(error)))
    .finally(()=>{
     if(this.supervisorRecovery===recovery)this.supervisorRecovery=undefined;
     if(!this.closing&&!this.authorityAvailable&&this.supervisorRestartMs>0){
      this.scheduleSupervisorRestart();
     }
    });
   this.supervisorRecovery=recovery;
  },this.supervisorRestartMs);
  this.supervisorRestartTimer.unref();
 }
 private handleSupervisorFailure(){
  this.supervisorEpoch++;
  try{this.options.onAuthorityFailure?.();}catch(error){console.error('Authority failure callback error',String(error));}
  this.scheduleSupervisorRestart();
 }
 private async closeWorker(worker:mediasoup.types.Worker){
  if(worker.subprocessClosed)return;
  const done=once(worker,'subprocessclose');
  try{worker.close();}catch{}
  await withChannelTimeout(done,2000,'worker.subprocessclose',0).catch(()=>{
   try{this.deps.killProcess(worker.pid,'SIGKILL');}catch{}
  });
 }
 private wait(ms:number){
  if(this.closing)return Promise.resolve();
  return new Promise<void>(resolve=>{
   let done=false;
   const finish=()=>{if(!done){done=true;this.wakeWaiters.delete(finish);resolve();}};
   this.wakeWaiters.add(finish);
   void this.deps.delay(ms).then(finish);
  });
 }
 private async proveStopped(pid:number,started:string){
  for(let attempt=0;;attempt++){
   if(!this.deps.isProcessAlive(pid,started))return;
   if(attempt===0)try{this.deps.killProcess(pid,'SIGKILL');}catch{}
   if(attempt>200)throw Error('Native Worker stop proof unavailable');
   await this.deps.delay(10);
  }
 }
 private async retireEntryBounded(entry:UnretiredEntry,maxAttempts=3){
  let delay=this.retryBaseMs;
  for(let attempt=0;attempt<maxAttempts&&!this.closing;attempt++){
   try{
    await this.store.call('retire',{project:entry.shard.project,session:entry.shard.session,generation:entry.shard.generation});
    this.unretired.delete(entry.shard.generation);
    return;
   }catch(error){
    if(!isTransientRetireError(error)){
     this.unretired.delete(entry.shard.generation);
     console.error('Shard retirement non-transient error',entry.shard.generation,String(error));
     return;
    }
    if(attempt+1<maxAttempts){
     await this.wait(delay);
     delay=Math.min(delay*2,2000);
    }
   }
  }
 }
 private async retireEntriesBounded(entries:UnretiredEntry[],maxAttempts=3,concurrency=8){
  for(let offset=0;offset<entries.length&&!this.closing;offset+=concurrency){
   const batch=entries.slice(offset,offset+concurrency);
   await Promise.allSettled(batch.map(entry=>this.retireEntryBounded(entry,maxAttempts)));
  }
 }
 async sweepUnretired(){
  if(this.closing||this.sweepingUnretired||!this.unretired.size)return;
  this.sweepingUnretired=true;
  try{
   const pending=[...this.unretired.values()].filter(e=>this.stopped.has(e.shard.generation));
   if(pending.length)await this.retireEntriesBounded(pending,1,8);
  }finally{this.sweepingUnretired=false;}
 }
 private async restartSupervisor(){
  const runEpoch=++this.supervisorEpoch;
  const oldSupervisor=this.supervisor;
  this.supervisor=undefined;
  await oldSupervisor?.close().catch(()=>{});
  const oldSlots=[...this.slots];
  const slotTargetEpochs=oldSlots.map((slot,i)=>{
   slot.state='dead';
   const next=++this.nextEpoch;
   this.slotEpochs[i]=next;
   return next;
  });
  await Promise.all(oldSlots.map(async s=>{
   await this.closeWorker(s.worker);
   await this.proveStopped(s.worker.pid,s.started);
  }));
  const stale=new Map<string,UnretiredEntry>(this.unretired);
  const resolvedShards=await Promise.allSettled([...this.shards].map(async ([key,pending])=>({key,shard:await pending})));
  for(const outcome of resolvedShards){
   if(outcome.status!=='fulfilled'||!outcome.value.shard)continue;
   const {key,shard}=outcome.value;
   this.stopped.add(shard.generation);
   this.inventory.delete(shard);
   this.shards.delete(key);
   if(!stale.has(shard.generation)){
    const owner=oldSlots.find(s=>s.worker===shard.worker);
    stale.set(shard.generation,{shard,pid:shard.worker.pid,started:owner?.started??''});
   }
  }
  const staleList=[...stale.values()];
  await Promise.all(staleList.map(async entry=>{
   this.stopped.add(entry.shard.generation);
   this.unretired.set(entry.shard.generation,entry);
   if(entry.started)await this.proveStopped(entry.pid,entry.started);
  }));
  await this.retireEntriesBounded(staleList,3,8);
  let backoff=this.retryBaseMs;
  while(!this.closing&&this.supervisorEpoch===runEpoch){
   let next:SupervisorLike|undefined;
   try{
    this.cohort=randomUUID();
    next=await this.deps.startSupervisor(()=>this.handleSupervisorFailure());
    if(this.closing||this.supervisorEpoch!==runEpoch){
     await next.close().catch(()=>{});
     return;
    }
    this.supervisor=next;
    break;
   }catch(error){
    if(next)await next.close().catch(()=>{});
    console.error('Authority supervisor restart retrying',String(error));
    await this.wait(backoff);
    backoff=Math.min(backoff*2,5000);
   }
  }
  if(this.closing||this.supervisorEpoch!==runEpoch||!this.authorityAvailable)return;
  await Promise.all(oldSlots.map((slot,i)=>{
   if(this.slotEpochs[i]===slotTargetEpochs[i])slot.state='spawning';
   return this.spawnSlotWithRetry(i,slot.port,slotTargetEpochs[i],runEpoch);
  }));
 }
 private async spawnSlotWithRetry(index:number,port:number,expectedEpoch:number,expectedSupervisorEpoch:number){
  let spawnDelay=this.retryBaseMs;
  while(this.authorityAvailable&&!this.closing&&this.slotEpochs[index]===expectedEpoch&&this.supervisorEpoch===expectedSupervisorEpoch){
   let replacement:Slot|undefined;
   try{
    replacement=await this.spawn(port,index,expectedEpoch);
    if(!this.authorityAvailable||this.closing||this.slotEpochs[index]!==expectedEpoch||this.supervisorEpoch!==expectedSupervisorEpoch){
     await this.closeWorker(replacement.worker);
     return;
    }
    this.slots[index]=replacement;
    return;
   }catch(error){
    if(replacement)await this.closeWorker(replacement.worker);
    console.error('Worker replacement spawn retrying',index,String(error));
    await this.wait(spawnDelay);
    spawnDelay=Math.min(spawnDelay*2,5000);
   }
  }
 }
 private async spawn(port:number,index:number,epoch:number):Promise<Slot>{
  const worker=await this.deps.createWorker({rtcMinPort:Number(process.env.RTC_MIN_PORT??51000),rtcMaxPort:Number(process.env.RTC_MAX_PORT??51999),logLevel:'warn'},this.supervisor);
  try{
   const started=this.deps.readProcessStart(worker.pid);
   const rtc=await worker.createWebRtcServer({listenInfos:buildListenInfos(port,this.options.receive,this.options.send,this.options.tcp??process.env.FLOCK_RTC_TCP!=='0')});
   const udpStartup=await this.deps.verifyUdp(port,worker.pid,this.options.receive,this.options.send,this.options.udpPolicy);
   if(worker.closed)throw Error('Worker closed before UDP listener qualification');
   const slot:Slot={epoch,state:'live',worker,rtc,port,load:0,videoConsumers:0,rooms:new Map(),placementCpu:{busy:false},started,udpStartup,consecutiveChannelTimeouts:0};
   worker.observer.on('newrouter',router=>{
    const room=typeof router.appData?.room==='string'?router.appData.room:undefined;
    router.observer.on('newtransport',transport=>{
     const endpoint=room!==undefined&&transport.appData?.participant===true;
     let transportVideo=0;
     const consumption=(change:number)=>{
      if(!endpoint)return;
      const entry=slot.rooms.get(room)??{transports:0,video:0};
      const before=transportVideo;
      transportVideo+=change;
      entry.video+=change;
      if(!before&&transportVideo)entry.transports++;
      if(before&&!transportVideo)entry.transports--;
      if(entry.transports||entry.video)slot.rooms.set(room,entry);else slot.rooms.delete(room);
     };
     transport.observer.on('newconsumer',consumer=>{
      if(consumer.kind!=='video')return;
      let closed=consumer.closed;
      let active=!closed&&!consumer.paused&&!consumer.producerPaused;
      if(active){slot.videoConsumers++;consumption(1);}
      const setActive=(next:boolean)=>{
       if(active===next||(next&&closed))return;
       active=next;
       slot.videoConsumers+=next?1:-1;
       consumption(next?1:-1);
      };
      consumer.observer.on('pause',()=>setActive(false));
      consumer.observer.on('resume',()=>setActive(true));
      consumer.observer.once('close',()=>{setActive(false);closed=true;});
     });
    });
   });
   worker.on('died',()=>{
    if(this.closing||slot.state!=='live'||this.slots[index]!==slot||this.slotEpochs[index]!==slot.epoch)return;
    slot.state='dead';
    const recoveryEpoch=++this.nextEpoch;
    this.slotEpochs[index]=recoveryEpoch;
    const expectedSupervisorEpoch=this.supervisorEpoch;
    const flight=this.recover(index,slot,recoveryEpoch,expectedSupervisorEpoch)
     .catch(error=>console.error('Worker replacement unavailable',index,String(error)));
    this.failures.add(flight);void flight.finally(()=>this.failures.delete(flight));
   });
   return slot;
  }catch(error){await this.closeWorker(worker);throw error;}
 }
 private async verifyChannelOrEvict(index:number,slot:Slot,error:unknown){
  if(!(error instanceof ChannelTimeoutError)||this.closing||slot.state!=='live'||this.slots[index]!==slot)return;
  if(slot.probeFlight){
   await slot.probeFlight;
   return;
  }
  slot.consecutiveChannelTimeouts++;
  let probe:Promise<void>|undefined;
  probe=(async()=>{
   try{
    await withChannelTimeout(slot.worker.dump(),Math.min(this.channelTimeoutMs,1000),'worker.probe',this.pauseGraceMs);
    slot.consecutiveChannelTimeouts=0;
   }catch(probeError){
    if(probeError instanceof ChannelTimeoutError&&slot.state==='live'&&this.slots[index]===slot){
     this.evictUnresponsive(index,slot);
    }
   }finally{
    if(slot.probeFlight===probe)slot.probeFlight=undefined;
   }
  })();
  slot.probeFlight=probe;
  await probe;
 }
 private evictUnresponsive(index:number,slot:Slot){
  if(slot.state!=='live'||this.slots[index]!==slot||this.slotEpochs[index]!==slot.epoch||this.closing)return;
  slot.state='evicting';
  const recoveryEpoch=++this.nextEpoch;
  this.slotEpochs[index]=recoveryEpoch;
  const expectedSupervisorEpoch=this.supervisorEpoch;
  console.error('Unresponsive mediasoup Worker channel, replacing slot',index,slot.worker.pid);
  try{this.deps.killProcess(slot.worker.pid,'SIGKILL');}catch{}
  try{slot.worker.close();}catch{}
  const flight=this.recover(index,slot,recoveryEpoch,expectedSupervisorEpoch)
   .catch(error=>console.error('Worker replacement unavailable',index,String(error)));
  this.failures.add(flight);void flight.finally(()=>this.failures.delete(flight));
 }
 private async recover(index:number,slot:Slot,expectedEpoch:number,expectedSupervisorEpoch:number){
  await this.proveStopped(slot.worker.pid,slot.started);
  const affected:ExecutionShard[]=[];
  for(const [key,pending]of Array.from(this.shards)){
   const shard=await pending.catch(()=>undefined);
   if(shard?.worker===slot.worker){this.stopped.add(shard.generation);this.inventory.delete(shard);this.shards.delete(key);affected.push(shard);}
  }
  const affectedEntries=affected.map(shard=>{
   const entry={shard,pid:slot.worker.pid,started:slot.started};
   this.unretired.set(shard.generation,entry);
   return entry;
  });
  await this.retireEntriesBounded(affectedEntries,3,8);
  try{await this.options.onFailure?.(affected);}catch(error){console.error('Worker failure notification error',String(error));}
  if(!this.authorityAvailable||this.closing||this.slotEpochs[index]!==expectedEpoch||this.supervisorEpoch!==expectedSupervisorEpoch)return;
  slot.state='spawning';
  await this.spawnSlotWithRetry(index,slot.port,expectedEpoch,expectedSupervisorEpoch);
 }
 private updatePlacementCpu(cpu:PlacementCpu,percent:number){
  const threshold=this.options.busyCpuPercent;
  cpu.smoothed=cpu.smoothed===undefined?percent:(cpu.smoothed+percent)/2;
  cpu.busy=cpu.busy?cpu.smoothed>=threshold*0.9:cpu.smoothed>threshold;
 }
 private async samplePlacementCpu(index:number,slot:Slot){
  const cpu=slot.placementCpu;
  if(cpu.reading||slot.state!=='live'||slot.worker.closed)return;
  cpu.reading=true;
  try{
   const usage=await withChannelTimeout(slot.worker.getResourceUsage(),this.channelTimeoutMs,'worker.getResourceUsage',this.pauseGraceMs);
   slot.consecutiveChannelTimeouts=0;
   const at=performance.now(),total=usage.ru_utime+usage.ru_stime,previous=cpu.previous;
   cpu.previous={at,total};
   if(previous&&at>previous.at)this.updatePlacementCpu(cpu,100*(total-previous.total)/(at-previous.at));
  }catch(error){
   if(error instanceof ChannelTimeoutError)void this.verifyChannelOrEvict(index,slot,error);
  }finally{cpu.reading=false;}
 }
 get authorityAvailable(){return !this.closing&&this.supervisor?.available===true;}
 get degraded(){return this.slots.some(s=>s.state!=='live'||s.worker.closed);}
 assertAuthority(){if(!this.authorityAvailable)throw new AuthError('replacement_unavailable','Media authority supervisor unavailable');}
 async reserve(project:string,session:string){
  this.assertAuthority();
  const healthy=this.slots.map((s,index)=>({s,index})).filter(({s})=>s.state==='live'&&!s.worker.closed);
  if(!healthy.length)throw new AuthError('replacement_unavailable','No healthy execution Worker');
  const candidates=healthy.filter(({s})=>s.load<this.options.roomWorkerParticipantLimit!);
  if(!candidates.length){
   if(healthy.length<this.slots.length)throw new AuthError('replacement_unavailable','Execution Worker replacement pending');
   throw new AuthError('room_full','All execution Workers are at participant capacity');
  }
  const roomKey=JSON.stringify([project,session]);
  let loads=this.roomLoads.get(roomKey);
  if(!loads){loads=new Map();this.roomLoads.set(roomKey,loads);}
  const readCpu=this.options.placementMetrics?.cpuPercent;
  if(readCpu)for(const {s,index} of healthy)this.updatePlacementCpu(s.placementCpu,readCpu(index));
  const nonBusy=candidates.filter(({s})=>!s.placementCpu.busy);
  const eligible=nonBusy.length?nonBusy:candidates;
  type Candidate=typeof eligible[number];
  const {workerVideoBudget:budget,placementAssumedTiles:assumed}=this.options;
  const consumption=(index:number,room:string):RoomConsumption=>
   this.options.placementMetrics?.roomConsumption?.(index,room)??this.slots[index].rooms.get(room)??{transports:0,video:0};
  const roomSize=(room:string)=>{
   let size=0;
   const rooms=this.roomLoads.get(room);
   if(rooms)for(const {index} of healthy)size+=rooms.get(index)??0;
   return size;
  };
  const floorTiles=(room:string)=>Math.min(assumed,2*Math.max(1,roomSize(room)-1));
  const costs=new Map<string,number>();
  const joinerCost=(room:string)=>{
   let cost=costs.get(room);
   if(cost===undefined){
    let transports=0,video=0;
    for(const {index} of healthy){const c=consumption(index,room);transports+=c.transports;video+=c.video;}
    cost=Math.max(assumed,transports?Math.ceil(video/transports):0);
    costs.set(room,cost);
   }
   return cost;
  };
  const roomLoad=({index}:Candidate)=>loads.get(index)??0;
  const videoLoad=({s,index}:Candidate)=>this.options.placementMetrics?.videoConsumers?.(index)??s.videoConsumers;
  const effective=new Map<number,number>();
  const effectiveLoad=(worker:Candidate)=>{
   let load=effective.get(worker.index);
   if(load===undefined){
    let endpointVideo=0,floored=0,reserved=0;
    for(const [room,rooms] of this.roomLoads){
     const participants=rooms.get(worker.index)??0;
     if(!participants)continue;
     const c=consumption(worker.index,room);
     endpointVideo+=c.video;
     floored+=Math.max(c.video,c.transports*floorTiles(room));
     reserved+=Math.max(0,participants-c.transports)*joinerCost(room);
    }
    load=Math.max(0,videoLoad(worker)-endpointVideo)+floored+reserved;
    effective.set(worker.index,load);
   }
   return load;
  };
  const lightest=(best:Candidate,current:Candidate)=>{
   const difference=effectiveLoad(current)-effectiveLoad(best)||videoLoad(current)-videoLoad(best)||current.s.load-best.s.load;
   return difference<0?current:best;
  };
  const cost=joinerCost(roomKey);
  const fit=eligible.filter(worker=>effectiveLoad(worker)+cost<=budget);
  const roomHomes=eligible.filter(worker=>roomLoad(worker)>0);
  const smallHome=2*roomSize(roomKey)<assumed&&roomHomes.length===1&&effectiveLoad(roomHomes[0])<=budget?roomHomes[0]:undefined;
  let selected:Candidate;
  if(smallHome&&!fit.includes(smallHome)){
   selected=smallHome;
  }else if(fit.length){
   const homes=fit.filter(worker=>roomLoad(worker)>0);
   if(homes.length){
    selected=homes.reduce((best,current)=>{
     const difference=roomLoad(current)-roomLoad(best);
     if(difference===0)return lightest(best,current);
     return difference>0?current:best;
    });
   }else{
    const routers=fit.filter(({index})=>this.shards.has(JSON.stringify([project,session,index])));
    selected=(routers.length?routers:fit).reduce(lightest);
   }
  }else{
   const lowest=Math.min(...eligible.map(effectiveLoad));
   const homes=eligible.filter(worker=>roomLoad(worker)>0&&effectiveLoad(worker)<=lowest+cost);
   selected=homes.length
    ?homes.reduce(lightest)
    :eligible.reduce((best,current)=>{
     const difference=effectiveLoad(current)-effectiveLoad(best)||roomLoad(current)-roomLoad(best);
     if(difference===0)return lightest(best,current);
     return difference<0?current:best;
    });
  }
  const index=selected.index;
  loads.set(index,(loads.get(index)??0)+1);
  const slot=this.slots[index];slot.load++;
  let released=false;
  const release=()=>{if(!released){released=true;slot.load--;const remaining=loads!.get(index)!-1;if(remaining)loads!.set(index,remaining);else loads!.delete(index);if(!loads!.size)this.roomLoads.delete(roomKey);}};
  const key=JSON.stringify([project,session,index]);
  let pending=this.shards.get(key);
  if(!pending){
   pending=(async()=>{
    const router=await slot.worker.createRouter({mediaCodecs:routerCodecs,appData:{room:roomKey}});
    try{
     const observer=await createStaggeredAudioObserver(router);
     const shard:ExecutionShard={id:String(index),generation:randomUUID(),project,session,worker:slot.worker,rtc:slot.rtc,router,observer,lease:0,index,participants:0};
     await this.renew(shard);this.inventory.add(shard);this.unretired.set(shard.generation,{shard,pid:slot.worker.pid,started:slot.started});return shard;
    }catch(error){router.close();throw error;}
   })();this.shards.set(key,pending);
   void pending.catch(()=>{if(this.shards.get(key)===pending)this.shards.delete(key);});
  }
  try{const shard=await pending;this.assertAuthority();shard.participants++;return {shard,release:()=>{if(!released){shard.participants--;release();}}};}catch(error){release();throw error;}
 }
 async renew(shard:ExecutionShard){
  this.assertAuthority();
  const before=bootMs();
  if(shard.lease&&before>=shard.lease)throw new AuthError('lease_expired','Execution lease expired');
  await this.store.call('lease',{project:shard.project,session:shard.session,generation:shard.generation,node_id:nodeIdentity,worker_id:String(shard.worker.pid),shard_id:shard.id,cohort_id:this.cohort,execution_protocol:2});
  this.assertAuthority();
  if(shard.lease&&bootMs()>=shard.lease)throw new AuthError('lease_expired','Execution lease expired');
  shard.lease=before+(this.options.nativeLeaseMs??60000)-100;
 }
 async retire(shard:ExecutionShard){
  const key=JSON.stringify([shard.project,shard.session,shard.index]);
  shard.router.close();this.inventory.delete(shard);this.shards.delete(key);
  if(!shard.worker.closed){
   try{
    await withChannelTimeout(shard.worker.dump(),this.channelTimeoutMs,'worker.dump',this.pauseGraceMs);
    const slot=this.slots[shard.index];
    if(slot&&slot.worker===shard.worker)slot.consecutiveChannelTimeouts=0;
   }catch(error){
    const slot=this.slots[shard.index];
    if(slot&&slot.worker===shard.worker)await this.verifyChannelOrEvict(shard.index,slot,error);
    throw error;
   }
  }
  else if(!this.stopped.has(shard.generation))throw Error('Native stop proof unavailable');
  await this.store.call('retire',{project:shard.project,session:shard.session,generation:shard.generation});
  this.unretired.delete(shard.generation);
 }
 async dumpOrEvict(shard:ExecutionShard){
  if(shard.worker.closed)throw Error('Native stop proof pending');
  const slot=this.slots[shard.index];
  try{
   await withChannelTimeout(shard.worker.dump(),this.channelTimeoutMs,'worker.dump',this.pauseGraceMs);
   if(slot&&slot.worker===shard.worker)slot.consecutiveChannelTimeouts=0;
  }catch(error){
   if(slot&&slot.worker===shard.worker)await this.verifyChannelOrEvict(shard.index,slot,error);
   throw error;
  }
 }
 activeShards(){return [...this.inventory];}
 placementLoad(){return this.slots.map(s=>({videoConsumers:s.videoConsumers,rooms:Object.fromEntries([...s.rooms].map(([room,c])=>[room,{...c}]))}));}
 unretiredCount(){return this.unretired.size;}
 slotStates(){return this.slots.map((s,index)=>({index,epoch:s.epoch,state:s.state,pid:s.worker.pid,available:s.state==='live'&&!s.worker.closed}));}
 async snapshot(){return Promise.all(this.slots.map(async(s,index)=>{
  const udp={...await udpObservation(s.port,this.options.receive,this.options.send),startup:s.udpStartup};
  const base={observedAt:Date.now(),index,pid:s.worker.pid,port:s.port,participants:s.load,videoConsumers:s.videoConsumers,placementBusy:s.placementCpu.busy,state:s.state,available:s.state==='live'&&!s.worker.closed,udp};
  try{
   const [usage,dumps]=await withChannelTimeout(Promise.all([s.worker.getResourceUsage(),Promise.all(Array.from(this.inventory).flatMap(shard=>shard.worker===s.worker&&!shard.router.closed?[shard.router.dump()]:[]))]),this.channelTimeoutMs,'worker.snapshot',this.pauseGraceMs);
   s.consecutiveChannelTimeouts=0;
   const at=performance.now(),total=usage.ru_utime+usage.ru_stime,previous=this.cpu.get(s.worker.pid);this.cpu.set(s.worker.pid,{at,total});
   return {...base,cpu:{percent:previous&&at>previous.at?100*(total-previous.total)/(at-previous.at):null,userMs:usage.ru_utime,systemMs:usage.ru_stime},maxRssKiB:usage.ru_maxrss,transports:dumps.reduce((n,d)=>n+d.transportIds.length,0),consumers:dumps.reduce((n,d)=>n+d.mapConsumerIdProducerId.length,0),producers:dumps.reduce((n,d)=>n+d.mapProducerIdConsumerIds.length,0)};
  }catch{return {...base,cpu:{percent:null,userMs:null,systemMs:null},maxRssKiB:null,transports:null,consumers:null,producers:null};}
 }));}
 async barrier(){
  await Promise.all(this.slots.map(async(s,index)=>{
   if(s.state!=='live'||s.worker.closed)return;
   try{
    await withChannelTimeout(s.worker.dump(),this.channelTimeoutMs,'worker.barrier',this.pauseGraceMs);
    s.consecutiveChannelTimeouts=0;
   }catch(error){
    await this.verifyChannelOrEvict(index,s,error);
    throw error;
   }
  }));
 }
 private cachedRtpCapabilities?:Promise<mediasoup.types.RtpCapabilities|undefined>;
 rtpCapabilities(){
  if(this.cachedRtpCapabilities)return this.cachedRtpCapabilities;
  const slot=this.slots.find(s=>s.state==='live'&&!s.worker.closed);
  if(!slot)return Promise.resolve(undefined);
  const pending=(async()=>{
   const router=await slot.worker.createRouter({mediaCodecs:routerCodecs});
   try{return router.rtpCapabilities;}
   finally{router.close();}
  })();
  this.cachedRtpCapabilities=pending;
  void pending.catch(()=>{if(this.cachedRtpCapabilities===pending)this.cachedRtpCapabilities=undefined;});
  return pending;
 }
 async close(){
  this.closing=true;
  this.supervisorEpoch++;
  clearInterval(this.placementTimer);
  clearInterval(this.unretiredTimer);
  clearTimeout(this.supervisorRestartTimer);
  for(const wake of Array.from(this.wakeWaiters))wake();
  await this.supervisorRecovery;
  await Promise.all(this.failures);
  await Promise.all(this.slots.map(s=>this.closeWorker(s.worker)));
  await this.supervisor?.close();
 }
}
