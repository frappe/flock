import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {resolve} from 'node:path';
import {WebSocket,type RawData} from 'ws';
import {
 MAX_MESSAGE_BYTES,MAX_PACKET_BYTES,MAX_QUEUED_BYTES,MAX_TRACKS,TRACK_PATH,controlUrl,privateUrl,
 type Claim,type RunView,type SpeechHints,type TrackMessage,type WorkerEvent,
} from '@flock/processing-protocol';
import {captionConfig,type CaptionServer} from './config.js';
import {CaptionHealth} from './health.js';
import {LiveSpeechStream,retryBase} from './stream.js';

type Control={
 claim:()=>Promise<Claim|null>;
 heartbeat:(claim:Claim)=>Promise<Extract<RunView,{state:'running'}>>;
};

function options(){
 const server=captionConfig();
 if(!server)throw Error('Live speech requires a caption server');
 const pool=process.env.FLOCK_PROCESSING_POOL;
 if(!pool||!/^[A-Za-z0-9_-]{1,64}$/.test(pool))throw Error('Live speech requires a processing pool');
 const credential=readFileSync(process.env.FLOCK_PROCESSING_KEY_FILE??
  resolve(process.env.FLOCK_DATA_DIR??'.dev/data','processing-workers',pool),'utf8').trim();
 if(!/^(flnd_)?[a-f0-9]{64}$/.test(credential))throw Error('Invalid processing worker key');
 const url=controlUrl(process.env.CONTROL_URL??'http://127.0.0.1:8020');
 const capacity=Number(process.env.FLOCK_PROCESSING_RUNS??4);
 if(!Number.isInteger(capacity)||capacity<1||capacity>MAX_TRACKS)throw Error('Invalid worker capacity');
 async function call<T>(action:string,body:unknown):Promise<T>{
  const result=await fetch(new URL('/internal/v1/processing-'+action,url),{
   method:'POST',headers:{authorization:'Bearer '+credential,'x-flock-protocol':'1','content-type':'application/json'},
   body:JSON.stringify(body),signal:AbortSignal.timeout(1500),redirect:'error',
  });
  if(!result.ok){await result.body?.cancel();throw Error('Processing control refused request');}
  return result.json();
 }
 const control:Control={
  claim:()=>call('claim',{pool}),
  heartbeat:({run,attempt,credential})=>call('heartbeat',{pool,run,attempt,credential}),
 };
 return {control,capacity,server};
}

function sanitizeHints(raw:unknown):SpeechHints{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return {names:[],title:'',vocabulary_version:''};
 const names='names' in raw&&Array.isArray(raw.names)
  ? raw.names.filter((v):v is string=>typeof v==='string').slice(0,100)
  : [];
 const title='title' in raw&&typeof raw.title==='string'?raw.title.slice(0,160):'';
 const vocabulary_version='vocabulary_version' in raw&&typeof raw.vocabulary_version==='string'?raw.vocabulary_version.slice(0,64):'';
 return {names,title,vocabulary_version};
}

async function handle(claim:Claim,control:Control,speech:{server:CaptionServer;health:CaptionHealth},until:number,
                      signal:AbortSignal,reserve:()=>boolean,release:()=>void){
 const url=privateUrl(claim.url,'wss:','ws:');
 if(url.pathname!==TRACK_PATH||claim.kind!=='live_speech'||!Number.isFinite(until)||signal.aborted||performance.now()>=until)return;
 const ws=new WebSocket(url,{
  headers:{authorization:'Bearer '+claim.credential,'x-flock-run':claim.run,'x-flock-attempt':claim.attempt},
  maxPayload:MAX_MESSAGE_BYTES,handshakeTimeout:1500,
 });
 const tracks=new Map<number,LiveSpeechStream>();
 const cleanup=new Set<Promise<void>>();
 const usage={connections:0,seconds:0};
 const disconnected=(connectedMs:number)=>{usage.connections++;usage.seconds+=Math.ceil(connectedMs/1000);};
 const stop=()=>ws.terminate();
 let timer:NodeJS.Timeout|undefined,renew:NodeJS.Timeout|undefined;
 const fence=()=>{
  clearTimeout(timer);
  timer=setTimeout(stop,Math.max(0,Math.ceil(until-performance.now()))).unref();
 };
 const heartbeat=async()=>{
  const start=performance.now();
  try{
   const view=await control.heartbeat(claim);
   if(ws.readyState!==WebSocket.OPEN)return;
   if(view.attempt!==claim.attempt||view.state!=='running'||!Number.isFinite(view.remaining_ms)||view.remaining_ms<=0||performance.now()>=until){stop();return;}
   until=start+view.remaining_ms;
   fence();
   renew=setTimeout(()=>void heartbeat(),650).unref();
  }catch{stop();}
 };
 const live=()=>ws.readyState===WebSocket.OPEN&&!signal.aborted&&performance.now()<until;
 function send(event:WorkerEvent){
  if(!live())return false;
  if(ws.bufferedAmount>=MAX_QUEUED_BYTES){stop();return false;}
  ws.send(JSON.stringify(event));
  return true;
 }
 function remove(id:number){
  const track=tracks.get(id);
  if(!track)return;
  tracks.delete(id);
  const closing=track.close().finally(()=>{cleanup.delete(closing);release();});
  cleanup.add(closing);
 }
 signal.addEventListener('abort',stop,{once:true});
 fence();
 ws.on('error',stop);
 ws.on('open',()=>void heartbeat());
 ws.on('message',(raw:RawData,binary)=>{
  if(!live())return;
  const bytes=Buffer.isBuffer(raw)?raw:Array.isArray(raw)?Buffer.concat(raw):Buffer.from(raw);
  if(binary){
   if(bytes.length<16||bytes.length>MAX_PACKET_BYTES+4){stop();return;}
   tracks.get(bytes.readUInt32BE(0))?.packet(bytes.subarray(4));
   return;
  }
  let message:TrackMessage;
  try{message=JSON.parse(bytes.toString());}catch{stop();return;}
  if(!message||!Number.isInteger(message.stream)||message.stream<0||message.stream>0xffffffff){stop();return;}
  const track=tracks.get(message.stream);
  if(message.type==='track'){
   if(!Number.isInteger(message.payloadType)||message.payloadType<0||message.payloadType>127){stop();return;}
   if(track||!reserve()){send({type:'status',stream:message.stream,status:'capacity'});stop();return;}
   const stream=new LiveSpeechStream(message.stream,message.payloadType,sanitizeHints(message.hints),{...speech,disconnected},send,live);
   tracks.set(message.stream,stream);
   stream.failed.addEventListener('abort',stop,{once:true});
  }else if(message.type==='close')remove(message.stream);
  else if(message.type==='hints')track?.update(sanitizeHints(message.hints));
  else stop();
 });
 await new Promise<void>(resolve=>ws.once('close',resolve));
 clearTimeout(timer);
 clearTimeout(renew);
 signal.removeEventListener('abort',stop);
 for(const id of tracks.keys())remove(id);
 await Promise.all(cleanup);
 if(usage.connections)console.log(JSON.stringify({captionUsage:{run:claim.run,...usage}}));
}

async function main(){
 const {control,capacity,server}=options();
 const speech={server,health:new CaptionHealth(server,{retryMs:retryBase})};
 const lifetime=new AbortController();
 for(const signal of ['SIGTERM','SIGINT'] as const)process.once(signal,()=>lifetime.abort());
 const running=new Set<Promise<void>>();
 let tracks=0,reported=false;
 const reserve=()=>{if(tracks>=MAX_TRACKS)return false;tracks++;return true;};
 const release=()=>{tracks--;};
 while(!lifetime.signal.aborted){
  if(running.size<capacity&&tracks<MAX_TRACKS){
   const start=performance.now();
   try{
    const claim=await control.claim();
    if(!reported){console.log('Live speech worker ready');reported=true;}
    if(claim&&Number.isFinite(claim.remaining_ms)&&claim.remaining_ms>0&&!lifetime.signal.aborted){
     const active=handle(claim,control,speech,start+claim.remaining_ms,lifetime.signal,reserve,release)
      .catch(()=>console.error('Live speech attempt unavailable')).finally(()=>running.delete(active));
     running.add(active);
     continue;
    }
   }catch{
    if(reported){console.error('Live speech control unavailable');reported=false;}
   }
  }
  await delay(400,undefined,{signal:lifetime.signal}).catch(()=>{});
 }
 await Promise.all(running);
}
void main().catch(()=>{console.error('Live speech worker configuration failed');process.exitCode=1;});
