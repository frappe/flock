import {randomUUID} from 'node:crypto';
import {AuthError} from '../auth.js';
import {isSilence,oggOpus,opusMs,silence} from './opus.js';
import {decodeOpus} from './pcm.js';

export type CaptureOutputs={video:boolean;transcription:boolean};
export type CaptureRecordingOptions={recording_url:string;connection:string;generation:string};
export type CaptureState={
 outputs?:CaptureOutputs;
 transcription_interrupted?:boolean;
 video_interrupted?:boolean;
 capture:string;
 state:'capturing'|'stopped';
 started_ms:number;
 max_ms:number;
 reason?:string;
};
type Speaker={subject:string;displayName:string;connection?:string;generation?:string};
type CaptureBinding={connection:string;generation?:string;observed?:number};
type CaptureBody={
 run?:string;
 title?:string;
 names?:string[];
 outputs?:CaptureOutputs;
 reason?:string;
 since_stop_ms?:number;
 start_ms?:number;
 end_ms?:number;
 binding?:CaptureBinding|'';
 source?:string;
 speaker_id?:string;
 speaker_name?:string;
 opus?:string;
 samples?:number;
 pcm?:string;
 recording_url?:string;
 connection?:string;
 generation?:string;
};
type Track={
 id:string;
 speaker:()=>Speaker|undefined;
 tap:(packet:(opus:Buffer,at:number)=>void,signal:AbortSignal,
  gap:(start:number,end:number)=>void)=>Promise<()=>void>;
};
type Options={
 call:(action:string,body:CaptureBody)=>Promise<CaptureState>;
 changed:(state:CaptureState)=>void;
 videoReady?:(run:string)=>Promise<boolean>;
 names:()=>string[];
 sources:()=>Iterable<Track>;
};
type OpenTrack={
 abort:AbortController;
 speaker:Speaker;
 packets:Buffer[];
 bytes:number;
 length:number;
 start:number;
 observed?:number;
 next:number;
 tail:Promise<void>;
 pending:number;
 failed:boolean;
 lastGapAt:number;
};
type Active={
 id:string;
 owner?:string;
 outputs?:CaptureOutputs;
 state?:CaptureState;
 started:number;
 tracks:Map<string,OpenTrack>;
 flushes:Set<Promise<void>>;
 heartbeat?:NodeJS.Timeout;
 cap?:NodeJS.Timeout;
 closing?:Promise<void>;
 stopped?:number;
 lost?:boolean;
 touching:boolean;
 sentNames:Set<string>;
 opus?:boolean;
 capGapStart?:number;
};

const SOURCE_MS=10_000;
const SOURCE_BYTES=600_000;
const PAUSE_MS=2000;
const OVERLAP_MS=1000;
const CAP_MS=14_400_000;

export class TranscriptionCapture {
 private active?:Active;
 state?:CaptureState;

 constructor(private options:Options){}

 async toggle(enabled:boolean,actor:{role?:string;encrypted?:boolean;title:string;authorized?:()=>boolean;recording?:CaptureRecordingOptions},outputs?:CaptureOutputs){
  if(!['host','cohost'].includes(actor.role??'')||actor.authorized?.()===false)
   throw new AuthError('action_denied','Only hosts and cohosts can control capture');
  if(!enabled){
   await this.stop('host_stop');
   return this.state;
  }
  if(actor.encrypted)throw new AuthError('capture_encrypted','Transcription is unavailable in encrypted sessions');
  if(outputs!==undefined&&(!outputs||typeof outputs.video!=='boolean'||typeof outputs.transcription!=='boolean'||!(outputs.video||outputs.transcription)))
   throw new AuthError('invalid_capture_request','Select at least one capture output');
  if(this.active){
   const active=this.active;
   if(actor.recording && active.owner===actor.recording.connection && !active.closing && this.state===active.state && active.state?.state==='capturing' &&
      active.outputs?.video===outputs?.video && active.outputs?.transcription===outputs?.transcription)return active.state;
   throw new AuthError('capture_busy','Transcription capture is already active');
  }
  const run:Active={owner:actor.recording?.connection,id:randomUUID().replaceAll('-',''),outputs,started:performance.now(),tracks:new Map(),flushes:new Set(),touching:false,sentNames:new Set()};
  this.active=run;
  try{
   const body={title:actor.title,names:outputs?.transcription===false?[]:this.options.names(),
    ...(outputs&&{outputs}),...(outputs?.video&&actor.recording)};
   let started:CaptureState&{audio?:unknown};
   try{started=await this.call(run,'start',body);}
   catch(error){
    if(!(error instanceof AuthError)||error.code!=='control_unavailable')throw error;
    started=await this.call(run,'start',body);
   }
   const {audio,...state}=started;
   run.state=state;
   for(const name of body.names)run.sentNames.add(name);
   run.opus=audio==='opus';
  }catch(error){
   if(this.active===run)this.active=undefined;
   void this.call(run,'stop',{reason:'source_interrupted'}).catch(()=>{});
   throw error;
  }
  if(outputs)run.state={...run.state,outputs};
  if(this.active!==run||run.closing||actor.authorized?.()===false){
   if(this.active!==run||run.closing)await this.call(run,'stop',{reason:'source_interrupted'}).catch(()=>{});
   else await this.stop('source_interrupted');
   throw new AuthError('authority_expired','Capture start authority expired');
  }
  if(outputs?.video&&this.options.videoReady){
   try{
    const until=performance.now()+7000;
    while(!await this.options.videoReady(run.id)){
     if(performance.now()>=until||this.active!==run||run.closing||actor.authorized?.()===false)
      throw new AuthError('recording_unavailable','Recording renderer did not become ready');
     await new Promise(resolve=>setTimeout(resolve,125));
    }
    if(this.active!==run||run.closing||actor.authorized?.()===false)
     throw new AuthError('authority_expired','Capture start authority expired');
   }catch(error){
    await this.stop('source_interrupted');
    throw error;
   }
  }
  run.started=performance.now()-Math.max(0,Date.now()-run.state.started_ms);
  this.publish(run.state);
  run.heartbeat=setInterval(()=>this.tick(run),1000).unref();
  run.cap=setTimeout(()=>void this.stop('capture_cap'),Math.max(0,run.state.max_ms-(Date.now()-run.state.started_ms))).unref();
  this.reconcile();
  return this.state;
 }

 acceptsRecorder(id:string){
  const run=this.active;
  return !!run&&run.id===id&&run.outputs?.video===true&&!run.closing;
 }

 stop(reason:'host_stop'|'last_leave'|'session_ended'|'capture_cap'|'source_interrupted'){
  const run=this.active;
  if(!run)return Promise.resolve();
  if(run.closing)return run.closing;
  clearTimeout(run.cap);
  run.stopped=performance.now();
  run.closing=(async()=>{
   for(const id of run.tracks.keys())this.detach(run,id);
   this.flushCapGap(run);
   await Promise.allSettled(run.flushes);
   clearInterval(run.heartbeat);
   try{
    const state=await this.call(run,'stop',{reason:run.lost?'source_interrupted':reason});
    if(this.active===run&&run.state)this.publish({...state,...(run.outputs&&{outputs:run.outputs})});
   }catch{
    if(this.active===run&&run.state)this.publish({...run.state,state:'stopped',reason:'source_interrupted'});
   }finally{
    if(this.active===run)this.active=undefined;
   }
  })();
  return run.closing;
 }

 get pendingFlushes(){return this.active?.flushes.size??0;}

 reconcile(){
  const run=this.active;
  if(!run?.state||run.closing||run.outputs?.transcription===false||run.state.transcription_interrupted)return;
  const MAX_ROOM_TRACKS=16;
  const eligible:{source:Track;speaker:Speaker}[]=[];
  for(const source of this.options.sources()){
   const speaker=source.speaker();
   if(speaker)eligible.push({source,speaker});
  }
  const kept=eligible.filter(item=>run.tracks.has(item.source.id)).slice(0,MAX_ROOM_TRACKS);
  const ready=new Set(kept.map(item=>item.source.id));
  const selected=[...kept];
  for(const item of eligible){
   if(selected.length>=MAX_ROOM_TRACKS)break;
   if(!ready.has(item.source.id)){ready.add(item.source.id);selected.push(item);}
  }
  if(eligible.length>selected.length){
   if(run.capGapStart===undefined){
    run.capGapStart=this.offset(run);
    console.warn(JSON.stringify({event:'transcription_track_cap',run:run.id,active:eligible.length,limit:MAX_ROOM_TRACKS}));
   }
  }else this.flushCapGap(run);
  for(const id of run.tracks.keys())if(!ready.has(id))this.detach(run,id);
  for(const {source,speaker} of selected){
   const existing=run.tracks.get(source.id);
   if(existing){
    if(existing.failed&&existing.pending===0&&!existing.abort.signal.aborted){
     existing.failed=false;
     existing.next=this.offset(run);
    }
    continue;
   }
   const track:OpenTrack={abort:new AbortController(),speaker,packets:[],bytes:0,length:0,start:0,next:this.offset(run),
    tail:Promise.resolve(),pending:0,failed:false,lastGapAt:0};
   run.tracks.set(source.id,track);
   const lost=()=>{
    if(track.abort.signal.aborted||track.failed)return;
    track.failed=true;
    const at=this.offset(run);
    this.flush(run,track);
    this.enqueue(run,track,()=>this.gap(run,Math.min(track.next,at),at+100));
   };
   void source.tap((opus,at)=>{
    if(this.active===run&&!run.closing&&!track.failed&&source.speaker())this.add(run,track,opus,at-run.started);
   },track.abort.signal,(start,end)=>{
    const now=performance.now();
    if(track.failed||track.pending>=2||track.abort.signal.aborted||now-track.lastGapAt<1000)return;
    track.lastGapAt=now;
    this.enqueue(run,track,()=>this.gap(run,Math.max(0,Math.floor(start-run.started)),Math.ceil(end-run.started)));
   }).then(close=>{
    if(track.abort.signal.aborted)close();
    else track.abort.signal.addEventListener('abort',close,{once:true});
   },lost);
  }
 }

 private tick(run:Active){
  this.reconcile();
  if(run.touching)return;
  run.touching=true;
  const names=run.outputs?.transcription===false?[]:this.options.names().filter(name=>!run.sentNames.has(name));
  void this.call(run,'touch',names.length?{names}:{}).then(state=>{
   for(const name of names)run.sentNames.add(name);
   if(this.active===run&&!run.closing&&state.video_interrupted&&!run.state?.video_interrupted){
    run.state={...state,...(run.outputs&&{outputs:run.outputs})};
    this.publish(run.state);
    if(run.outputs?.transcription===false)void this.stop('source_interrupted');
   }
   if(this.active===run&&state.state==='stopped'&&!run.closing){
    this.publish(state);
    void this.stop('session_ended');
   }
  }).catch(()=>{}).finally(()=>{run.touching=false;});
 }

 private call(run:Active,action:string,body:CaptureBody={}){
  return this.options.call(action,{...body,run:run.id,
   ...(run.stopped!==undefined&&{since_stop_ms:Math.round(performance.now()-run.stopped)})});
 }

 private publish(state:CaptureState){
  if(this.state?.capture===state.capture&&this.state.state===state.state&&
     (this.state.reason===state.reason||!state.reason)&&this.state.transcription_interrupted===state.transcription_interrupted&&this.state.video_interrupted===state.video_interrupted)return;
  this.state=state;
  this.options.changed(state);
 }

 private offset(run:Active){
  return Math.min(CAP_MS,Math.max(0,Math.floor(performance.now()-run.started)));
 }

 private flushCapGap(run:Active){
  if(run.capGapStart===undefined)return;
  const start=run.capGapStart,end=Math.min(CAP_MS,Math.max(start+100,this.offset(run)));
  run.capGapStart=undefined;
  const task=this.gap(run,start,end).catch(()=>this.gap(run,start,end)).then(()=>{},()=>{});
  run.flushes.add(task);
  void task.then(()=>run.flushes.delete(task));
 }

 private detach(run:Active,id:string){
  const track=run.tracks.get(id);
  if(!track)return;
  run.tracks.delete(id);
  track.abort.abort();
  this.flush(run,track);
  if(track.failed)this.enqueue(run,track,()=>this.gap(run,track.next,this.offset(run)));
 }

 private enqueue(run:Active,track:OpenTrack,work:()=>Promise<unknown>){
  track.pending++;
  const task=track.tail=track.tail.then(work).then(()=>{},()=>{
   if(run.outputs?.video)return this.interruptAudio(run);
   run.lost=true;
   queueMicrotask(()=>void this.stop('source_interrupted'));
  }).finally(()=>{track.pending--;});
  run.flushes.add(task);
  void task.then(()=>run.flushes.delete(task));
 }

 private add(run:Active,track:OpenTrack,opus:Buffer,at:number){
  const silent=!opusMs(opus)||isSilence(opus),last=track.packets.at(-1);
  if(last){
   const missing=at-track.start-track.length;
   if(missing<-OVERLAP_MS)return;
   if(missing>PAUSE_MS)this.flush(run,track);
   else if(!silent)for(const packet of silence(last,missing))this.push(track,packet);
  }
  if(silent||track.failed)return;
  if(!track.packets.length){
   track.start=Math.max(track.next,Math.floor(at));
   track.observed=Date.now();
  }
  this.push(track,opus);
  if(track.length>=SOURCE_MS||track.bytes>=SOURCE_BYTES)this.flush(run,track);
 }

 private push(track:OpenTrack,packet:Buffer){
  track.packets.push(packet);
  track.bytes+=packet.length;
  track.length+=opusMs(packet);
 }

 private async audio(run:Active,packets:readonly Buffer[],ms:number):Promise<{opus:string;samples:number}|{pcm:string}>{
  if(run.opus)return {opus:oggOpus(packets).toString('hex'),samples:ms*24};
  return {pcm:(await decodeOpus(packets)).subarray(0,ms*48).toString('hex')};
 }

 private async interruptAudio(run:Active){
  if(!run.state||run.state.transcription_interrupted)return;
  run.state={...run.state,transcription_interrupted:true};
  for(const track of run.tracks.values())track.abort.abort();
  run.tracks.clear();
  if(!run.closing)this.publish(run.state);
  await this.call(run,'audio-interrupted',{start_ms:this.offset(run)}).catch(()=>{run.lost=true;});
 }

 private gap(run:Active,start:number,end:number){
  return this.call(run,'gap',{start_ms:Math.min(start,CAP_MS),end_ms:Math.min(end,CAP_MS)});
 }

 private flush(run:Active,track:OpenTrack){
  const {packets,start,observed}=track;
  if(!packets.length)return;
  const ms=Math.min(Math.floor(track.length),CAP_MS-start);
  track.next=start+Math.max(0,ms);
  track.packets=[];
  track.bytes=track.length=0;
  if(ms<=0)return;
  if(track.pending>=2){
   track.failed=true;
   this.enqueue(run,track,()=>this.gap(run,start,track.next));
   return;
  }
  const binding=track.speaker.connection&&{connection:track.speaker.connection,generation:track.speaker.generation,observed};
  const source={binding,source:randomUUID().replaceAll('-',''),start_ms:start,
   speaker_id:track.speaker.subject,speaker_name:track.speaker.displayName};
  this.enqueue(run,track,async()=>{
   const payload={...source,...await this.audio(run,packets,ms)};
   let state:CaptureState;
   try{state=await this.append(run,payload);}
   catch(error){
    if(!(error instanceof AuthError)||error.code!=='invalid_capture_request')throw error;
    await this.gap(run,start,start+ms);
    return;
   }
   if(state.transcription_interrupted)await this.interruptAudio(run);
   if(state.state==='stopped'&&this.active===run&&!run.closing){
    this.publish(state);
    queueMicrotask(()=>void this.stop('source_interrupted'));
   }
  });
 }

 private async append(run:Active,payload:CaptureBody){
  try{return await this.call(run,'append',payload);}
  catch(error){
   if(error instanceof AuthError&&error.code==='invalid_capture_request')throw error;
   return await this.call(run,'append',payload);
  }
 }
}
