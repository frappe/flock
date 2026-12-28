import {scheduleOnce} from '../timers.js';
import {randomUUID} from 'node:crypto';
import {createServer,type IncomingMessage} from 'node:http';
import type {Duplex} from 'node:stream';
import type {types} from 'mediasoup';
import {WebSocketServer,WebSocket,type RawData} from 'ws';
import {
 captionStatuses,MAX_MESSAGE_BYTES,MAX_QUEUED_BYTES,MAX_TRACKS,TRACK_PATH,privateUrl,
 type CaptionStatus,type CaptionText,type RunView,type SpeechHints,type TrackMessage,type WorkerEvent,
} from '@flock/processing-protocol';
import type {openStore} from '../store.js';
import type {ProcessingMeter} from '../metering/processing.js';
import type {CaptionEvents} from './room.js';
import {RtpTap} from './rtp-tap.js';
import {decodeRawData} from '../ws-data.js';

type Store=Pick<ReturnType<typeof openStore>,'call'>;
type Scope={project:string;room:string;session:string};
type Usage=NonNullable<ReturnType<ProcessingMeter['open']>>;
type Track={
 router:types.Router;producer:types.Producer;authorized:()=>boolean;
 hints:()=>SpeechHints;events:CaptionEvents;meter:()=>Usage|undefined;
};
type Stream={
 track:Track;id:number;abort:AbortController;tap?:RtpTap;usage?:Usage;
 status?:CaptionStatus;lastText?:CaptionText;ready:boolean;received:boolean;total:number;startedAt:number;hints?:string;
};
type Channel={socket:WebSocket;attempt:string;until:number;streams:Map<Track,Stream>;byId:Map<number,Stream>;next:number;eventAt:number;events:number;timer?:NodeJS.Timeout};

const id=()=>randomUUID().replaceAll('-','');

export class ProcessingGateway {
 private readonly gateway=id();
 private readonly rooms=new Map<string,LiveSpeechRun>();
 private readonly http=createServer((_req,res)=>{res.writeHead(404).end();});
 private readonly sockets=new WebSocketServer({noServer:true,maxPayload:MAX_MESSAGE_BYTES});
 private verifying=0;
 private url!:string;

 private constructor(private store:Store,private pool:string){
  this.http.on('upgrade',(req,socket,head)=>void this.upgrade(req,socket,head));
 }
 static async start(store:Store,options:{pool:string;port?:number;publicUrl?:string}){
  const {pool,port,publicUrl}=options;
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(pool))throw Error('Invalid processing pool');
  const advertised=publicUrl?privateUrl(publicUrl,'wss:','ws:'):undefined;
  if(advertised&&advertised.pathname!==TRACK_PATH)throw Error('Invalid processing endpoint path');
  const hub=new ProcessingGateway(store,pool);
  try{
   await new Promise<void>((resolve,reject)=>{
    hub.http.once('error',reject);
    hub.http.listen(port??0,'127.0.0.1',resolve);
   });
   const address=hub.http.address();
   if(!address||typeof address==='string')throw Error('Invalid processing endpoint address');
   hub.url=advertised?.href??'ws://127.0.0.1:'+address.port+TRACK_PATH;
   return hub;
  }catch(error){await hub.close();throw error;}
 }
 room(scope:Scope){
  return new LiveSpeechRun(scope,this.store,this.pool,this.gateway,this.url,this.rooms);
 }
 private async upgrade(req:IncomingMessage,socket:Duplex,head:Buffer){
  const reject=()=>{if(!socket.destroyed)socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');};
  const {authorization,'x-flock-run':runId,'x-flock-attempt':attempt}=req.headers;
  const run=typeof runId==='string'?this.rooms.get(runId):undefined;
  if(req.url!==TRACK_PATH||!run||typeof attempt!=='string'||!/^[a-f0-9]{32}$/.test(attempt)
     ||!authorization||!/^Bearer [a-f0-9]{64}$/.test(authorization)||this.verifying>=MAX_TRACKS){reject();return;}
  this.verifying++;
  const error=()=>socket.destroy();
  socket.on('error',error);
  const deadline=setTimeout(error,2000).unref();
  try{
   const until=await run.verify(attempt,authorization.slice(7));
   if(socket.destroyed||!run.canAttach(attempt,until)){reject();return;}
   this.sockets.handleUpgrade(req,socket,head,ws=>run.attach(ws,attempt,until));
  }catch{reject();}
  finally{clearTimeout(deadline);socket.off('error',error);this.verifying--;}
 }
 async close(){
  await Promise.all([...this.rooms.values()].map(run=>run.close()));
  this.sockets.close();
  await new Promise<void>(resolve=>this.http.close(()=>resolve()));
 }
}

class LiveSpeechRun {
 private active?:{run:string;registered:boolean;timer?:NodeJS.Timeout;flight?:Promise<void>;status:CaptionStatus;cancel?:Promise<void>};
 private channel?:Channel;
 private lastAttempt?:string;
 private tracks=new Set<Track>();

 constructor(private scope:Scope,private store:Store,private pool:string,private gateway:string,
             private url:string,private rooms:Map<string,LiveSpeechRun>){}

 setDemand(enabled:boolean):void{
  if(!enabled){void this.stop();return;}
  if(this.active)return;
  const active=this.active={run:id(),registered:false,status:'connecting'};
  this.rooms.set(active.run,this);
  this.poll();
 }
 track(track:Track){
  if(this.tracks.size>=MAX_TRACKS){track.events.status('capacity');return ()=>{};}
  this.tracks.add(track);
  const channel=this.channel;
  if(channel)this.add(channel,track);
  else if(this.active)track.events.status(this.active.status);
  return ()=>{
   this.tracks.delete(track);
   const current=this.channel;
   const stream=current?.streams.get(track);
   if(current&&stream)this.drop(current,stream,true);
  };
 }
 private body(run:string){return {run,pool:this.pool,gateway:this.gateway};}
 private poll(){
  const active=this.active;
  if(!active)return;
  const channelAtRequest=this.channel;
  const started=performance.now();
  let delay=500;
  active.flight=(async()=>{
   try{
    const result=active.registered
     ? await this.store.call<RunView>('processing-touch',this.body(active.run))
     : await this.store.call<RunView>('processing-start',{...this.body(active.run),...this.scope,url:this.url});
    if(this.active!==active)return;
    active.registered=true;
    const ended=result.state==='cancelled'&&result.reason==='speech_limit'?'capacity':'unavailable';
    const channel=this.channel;
    if(channel&&channel===channelAtRequest){
     if(result.state==='running'&&result.attempt===channel.attempt){
      this.fenceAt(channel,started+result.remaining_ms);
      for(const track of this.tracks){
       const stream=channel.streams.get(track);
       if(!stream)this.add(channel,track);
       else this.updateHints(channel,stream);
      }
     }else this.detach(channel,ended);
    }
    if(result.state==='cancelled'){
     this.status(ended);
     void this.stop();
     this.setDemand(true);
    }
   }catch(error){
    if(this.active!==active)return;
    if(this.channel)this.detach(this.channel);
    const code=typeof error==='object'&&error!==null&&'code' in error?error.code:undefined;
    if(code==='project_speech_limit')delay=5000;
    this.status(code==='processing_capacity'||code==='project_speech_limit'?'capacity':'unavailable');
   }finally{
    if(this.active===active)active.timer=scheduleOnce(()=>{if(this.active===active)this.poll();},delay).unref();
   }
  })();
 }
 private status(value:CaptionStatus){
  if(!this.active||this.active.status===value)return;
  this.active.status=value;
  for(const track of this.tracks)track.events.status(value);
 }
 async verify(attempt:string,credential:string){
  const active=this.active;
  if(!active)throw Error('Run inactive');
  const started=performance.now();
  const view=await this.store.call<RunView>('processing-verify',{...this.body(active.run),attempt,credential});
  if(this.active!==active||view.state!=='running'||view.attempt!==attempt)throw Error('Run fenced');
  return started+view.remaining_ms;
 }
 canAttach(attempt:string,until:number){
  return !!this.active&&attempt!==this.lastAttempt&&until>performance.now();
 }
 attach(socket:WebSocket,attempt:string,until:number){
  if(!this.canAttach(attempt,until)){socket.terminate();return;}
  if(this.channel)this.detach(this.channel);
  const channel=this.channel={socket,attempt,until,streams:new Map(),byId:new Map(),next:0,eventAt:performance.now(),events:0};
  this.lastAttempt=attempt;
  socket.on('error',()=>this.detach(channel));
  socket.on('close',()=>this.detach(channel));
  socket.on('message',(raw,binary)=>this.event(channel,raw,binary));
  this.fenceAt(channel,until);
  this.status('connecting');
  for(const track of this.tracks)this.add(channel,track);
 }
 private fenceAt(channel:Channel,until:number){
  if(this.channel!==channel)return;
  clearTimeout(channel.timer);
  channel.until=until;
  if(until<=performance.now()){this.detach(channel);return;}
  channel.timer=setTimeout(()=>this.detach(channel),Math.ceil(until-performance.now())).unref();
 }
 private live(channel:Channel){
  return this.channel===channel&&performance.now()<channel.until&&channel.socket.readyState===WebSocket.OPEN;
 }
 private send(channel:Channel,message:TrackMessage|Buffer){
  if(!this.live(channel))return false;
  if(channel.socket.bufferedAmount>=MAX_QUEUED_BYTES){this.detach(channel,'overloaded');return false;}
  channel.socket.send(Buffer.isBuffer(message)?message:JSON.stringify(message));
  return true;
 }
 private add(channel:Channel,track:Track){
  if(!this.live(channel)||!track.authorized()||channel.streams.has(track))return;
  const stream:Stream={track,id:++channel.next,abort:new AbortController(),ready:false,received:false,total:0,startedAt:performance.now()};
  channel.streams.set(track,stream);
  channel.byId.set(stream.id,stream);
  track.events.status('connecting');
  void (async()=>{
   try{
    const tap=await RtpTap.open(track.router,track.producer,rtp=>{
     if(!stream.received||!this.live(channel)||!track.authorized())return;
     const frame=Buffer.allocUnsafe(4+rtp.length);
     frame.writeUInt32BE(stream.id);
     rtp.copy(frame,4);
     this.send(channel,frame);
    },stream.abort.signal);
    if(stream.abort.signal.aborted||!this.live(channel)||!track.authorized()){tap.close();return;}
    stream.tap=tap;
    stream.usage=track.meter();
    if(!stream.usage)throw Error('Meter capacity reached');
    const hints=track.hints();
    stream.hints=JSON.stringify(hints);
    this.send(channel,{type:'track',stream:stream.id,payloadType:tap.payloadType,hints});
   }catch{
    if(!stream.abort.signal.aborted){this.drop(channel,stream,false);track.events.status('capacity');}
   }
  })();
 }
 private updateHints(channel:Channel,stream:Stream){
  if(stream.hints===undefined||!stream.track.authorized())return;
  const hints=stream.track.hints(),serialized=JSON.stringify(hints);
  if(serialized!==stream.hints&&this.send(channel,{type:'hints',stream:stream.id,hints}))stream.hints=serialized;
 }
 private event(channel:Channel,raw:RawData,binary:boolean){
  if(!this.live(channel))return;
  const now=performance.now();
  if(now-channel.eventAt>=1000){channel.eventAt=now;channel.events=0;}
  if(++channel.events>4000){this.detach(channel,'overloaded');return;}
  let event:WorkerEvent;
  try{event=JSON.parse(decodeRawData(raw));}catch{this.detach(channel);return;}
  if(binary||!event||!Number.isSafeInteger(event.stream)){this.detach(channel);return;}
  const stream=channel.byId.get(event.stream);
  if(!stream||!stream.track.authorized())return;
  const {track}=stream;
  switch(event.type){
   case 'receive':
    if(!stream.tap||stream.received)return;
    stream.received=true;
    void stream.tap.resume().catch(()=>this.detach(channel));
    break;
   case 'status':
    if(!captionStatuses.includes(event.status))return;
    if(stream.status===event.status)return;
    stream.status=event.status;
    stream.ready=event.status==='ready';
    track.events.status(event.status);
    break;
   case 'samples': {
    const delta=event.total-stream.total;
    if(!stream.received||!Number.isSafeInteger(event.total)||delta<=0||delta>24000)return;
    const maxSamples=Math.ceil(((now-stream.startedAt)/1000+12)*24000);
    if(event.total>maxSamples)return;
    if(!stream.usage?.ready()){this.detach(channel,'overloaded');return;}
    stream.total=event.total;
    stream.usage.samples(delta);
    break;
   }
   case 'text': {
    const line=event.text;
    if(!stream.received||!stream.ready||!line||typeof line.id!=='string'||line.id.length>200||
       typeof line.text!=='string'||line.text.length>8192||typeof line.final!=='boolean')return;
    const previous=stream.lastText;
    if(previous?.id===line.id && previous.text===line.text && previous.final===line.final)return;
    stream.lastText={id:line.id,text:line.text,final:line.final};
    track.events.text({id:channel.attempt+':'+line.id,text:line.text,final:line.final});
    break;
   }
   default:this.detach(channel);
  }
 }
 private drop(channel:Channel,stream:Stream,notify:boolean){
  channel.streams.delete(stream.track);
  channel.byId.delete(stream.id);
  stream.abort.abort();
  stream.tap?.close();
  stream.usage?.close();
  if(notify)this.send(channel,{type:'close',stream:stream.id});
 }
 private detach(channel:Channel,status:CaptionStatus='unavailable'){
  if(this.channel!==channel)return;
  this.channel=undefined;
  clearTimeout(channel.timer);
  channel.socket.terminate();
  for(const stream of channel.streams.values())this.drop(channel,stream,false);
  this.status(status);
 }
 private stop(){
  const active=this.active;
  if(!active)return;
  this.active=undefined;
  this.lastAttempt=undefined;
  this.rooms.delete(active.run);
  clearTimeout(active.timer);
  if(this.channel)this.detach(this.channel);
  active.cancel=active.flight?.then(()=>this.store.call('processing-cancel',this.body(active.run))).then(()=>{},()=>{});
  return active.cancel;
 }
 async close(){await this.stop();}
}
