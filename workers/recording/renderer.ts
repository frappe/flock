import {Device,type types} from 'mediasoup-client';
import {CameraLayer} from './layers.js';

type Member={connection:string;name:string};
type Publication={id:string;connection:string;shard:string;kind:'audio'|'video';source:string};
type ContentShare={title:string;sharer_name:string;kind:string};
type Snapshot={version:1;revision:number;observedMs:number;members:Member[];stage:string[];
 spotlight:string|null;activeSpeaker:string|null;contentShare?:ContentShare|null;publications:Publication[]};
type UnchangedSnapshot=Pick<Snapshot,'version'|'revision'|'observedMs'>&{unchanged:true};
type Frame={snapshot:Snapshot;videos:ReadonlyMap<string,HTMLVideoElement>};

type Feed={consumer:types.Consumer;layer:CameraLayer;video?:HTMLVideoElement;audio?:MediaStreamAudioSourceNode;player?:HTMLAudioElement};
type RecorderRequest={
 (method:'transport',data:{publication:string}):Promise<types.TransportOptions&{routerRtpCapabilities:types.RtpCapabilities}>;
 (method:'connect',data:{transport:string;dtlsParameters:types.DtlsParameters}):Promise<void>;
 (method:'consume',data:{transport:string;publication:string;rtpCapabilities:types.RtpCapabilities}):Promise<types.ConsumerOptions>;
 (method:'resume'|'release',data:{consumer:string}):Promise<void>;
 (method:'setPreferredLayers',data:{layers:{producerId:string;spatialLayer:number;temporalLayer?:number}[]}):Promise<void>;
 (method:'snapshot',data:{since?:number}):Promise<Snapshot|UnchangedSnapshot>;
};
type Renderer={version:1;draw:(context:CanvasRenderingContext2D,frame:Frame)=>void};
declare global {
 interface MediaRecorderOptions {
  videoKeyFrameIntervalDuration?:number;
 }
 interface Window {
  flockRenderer?:Renderer;
  recorderRequest:RecorderRequest;
  recorderSegment:(segment:string)=>Promise<void>;
  flockCapture:{start:()=>Promise<void>;stop:()=>Promise<void>;failure:()=>string|undefined};
 }
}

const H264='video/x-matroska;codecs=avc1,opus';
const encoding=MediaRecorder.isTypeSupported(H264)
 ?{mimeType:H264,videoBitsPerSecond:1_200_000}
 :{mimeType:'video/webm;codecs=vp8,opus',videoBitsPerSecond:550_000};
const FRAME_RATE=30;
const BUDGET_BYTES_PER_MS=(650_000+64_000)/8000;
const BUDGET_HEADROOM_BYTES=64*1024**2;
const MAX_SLOWDOWN=32;

const canvas=document.querySelector('canvas')??document.body.appendChild(document.createElement('canvas'));
canvas.width=1280;
canvas.height=720;
const context=canvas.getContext('2d',{alpha:false})!;
const audio=new AudioContext({sampleRate:48000});
const mix=audio.createDynamicsCompressor();
const destination=audio.createMediaStreamDestination();
mix.connect(destination);
const feeds=new Map<string,Feed>();
const transports=new Map<string,{transport:types.Transport;device:Device}>();
let snapshot:Snapshot|undefined;
let recorder:MediaRecorder|undefined;
let failed:string|undefined;
let stopping=false;
let writes=Promise.resolve();
let pending=0;
let lastLayersKey:string|undefined;
let recordedBytes=0;
let slowdown=1;

type Base64Bytes=Uint8Array&{toBase64?:()=>string};
const probeBytes:Base64Bytes=new Uint8Array(0);
const hasToBase64=typeof probeBytes.toBase64==='function';

async function toBase64(blob:Blob):Promise<string>{
 if(hasToBase64){
  const bytes:Base64Bytes=new Uint8Array(await blob.arrayBuffer());
  return bytes.toBase64!();
 }
 return await new Promise<string>((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>{
   const result=reader.result;
   if(typeof result!=='string'){reject(Error('segment_encode'));return;}
   const comma=result.indexOf(',');
   resolve(comma>=0?result.slice(comma+1):result);
  };
  reader.onerror=()=>reject(reader.error??Error('segment_encode'));
  reader.readAsDataURL(blob);
 });
}

function tileLayout(state:Snapshot){
 const shares=state.publications.filter(p=>p.source==='screen'&&p.kind==='video');
 const focused=shares.length>0||!!state.contentShare;
 const camera=new Map(state.publications.filter(p=>state.stage.includes(p.id)).map(p=>[p.connection,p.id]));
 const priority=[...new Set([state.spotlight,...state.stage].filter(Boolean))];
 const order=(member:Member)=>{const i=priority.indexOf(camera.get(member.connection)??'');return i<0?priority.length:i;};
 const members=[...state.members].sort((a,b)=>order(a)-order(b));
 const visible=members.slice(0,focused?6:25);
 const columns=visible.length?(focused?1:Math.ceil(Math.sqrt(visible.length))):1;
 const rows=visible.length?Math.ceil(visible.length/columns):1;
 const x=focused?1000:12;
 const w=(1268-x)/columns,h=696/rows;
 return {shares,camera,members,visible,columns,rows,x,w,h};
}

function syncPreferredLayers(state:Snapshot){
 const videoPubs=state.publications.filter(p=>p.kind==='video');
 const layers:{producerId:string;spatialLayer:number}[]=[];
 if(window.flockRenderer){
  for(const pub of videoPubs)layers.push({producerId:pub.id,spatialLayer:2});
 }else{
  const {camera,visible,w,h}=tileLayout(state);
  const visibleCameraIds=new Set(visible.map(member=>camera.get(member.connection)));
  for(const pub of videoPubs){
   if(pub.source==='screen')layers.push({producerId:pub.id,spatialLayer:2});
   else{
    const feed=visibleCameraIds.has(pub.id)?feeds.get(pub.id):undefined;
    layers.push({producerId:pub.id,spatialLayer:feed?.layer.choose(w-8,h-8,feed.video)??0});
   }
  }
 }
 const key=layers.map(l=>`${l.producerId}:${l.spatialLayer}`).sort().join(',');
 if(key===lastLayersKey)return;
 lastLayersKey=key;
 void window.recorderRequest('setPreferredLayers',{layers}).catch(()=>{if(lastLayersKey===key)lastLayersKey=undefined;});
}

const REPAINT_MS=1000;
const SETTLE_MS=100;
const PAGE='#0f0f10',TILE='#1c1c1e',SPEAKER='#6b6b70',INITIAL='#9a9aa0',LABEL='rgba(0,0,0,0.55)',NAME='#e6e6e8';

function drawTile(member:Member,video:HTMLVideoElement|undefined,x:number,y:number,width:number,height:number,highlight:boolean){
 context.fillStyle=highlight?SPEAKER:TILE;
 context.fillRect(x,y,width,height);
 if(highlight){context.fillStyle=TILE;context.fillRect(x+2,y+2,width-4,height-4);}
 if(video?.readyState&&video.videoWidth){
  const scale=Math.min((width-4)/video.videoWidth,(height-4)/video.videoHeight);
  const w=scale*video.videoWidth,h=scale*video.videoHeight;
  context.drawImage(video,x+(width-w)/2,y+(height-h)/2,w,h);
 }else{
  context.fillStyle=INITIAL;
  context.font='38px system-ui';
  context.textAlign='center';
  context.fillText(member.name.slice(0,1).toUpperCase(),x+width/2,y+height/2);
 }
 context.fillStyle=LABEL;
 context.fillRect(x+2,y+height-30,width-4,28);
 context.textAlign='left';
 context.font='16px system-ui';
 context.fillStyle=NAME;
 context.fillText(member.name,x+10,y+height-10,width-20);
}

const painted:{key:string;settleAt:number}[]=[];
let paintedShape='';
let repaintAt=0;

const clipped=new Map<string,string>();
const MAX_CLIPPED_CACHE=256;
const MAX_CLIP_INPUT=512;

function clip(text:string,width:number){
 const bounded=text.length>MAX_CLIP_INPUT?text.slice(0,MAX_CLIP_INPUT):text;
 const key=context.font+'\0'+width+'\0'+bounded;
 let result=clipped.get(key);
 if(result===undefined){
  if(context.measureText(bounded).width<=width){
   result=bounded;
  }else{
   const letters=Array.from(new Intl.Segmenter().segment(bounded),part=>part.segment);
   let lo=0,hi=letters.length;
   while(lo<hi){
    const mid=(lo+hi+1)>>1;
    if(context.measureText(letters.slice(0,mid).join('')+'…').width<=width)lo=mid;
    else hi=mid-1;
   }
   result=letters.slice(0,lo).join('')+'…';
  }
  if(clipped.size>=MAX_CLIPPED_CACHE)clipped.clear();
  clipped.set(key,result);
 }
 return result;
}

function drawContentShare(share:ContentShare){
 context.fillStyle=TILE;
 context.fillRect(12,12,978,696);
 context.textAlign='center';
 context.fillStyle=INITIAL;
 context.font='20px system-ui';
 context.fillText('Shared '+share.kind,501,308);
 context.fillStyle=NAME;
 context.font='600 38px system-ui';
 context.fillText(clip(share.title,880),501,364);
 context.fillStyle=INITIAL;
 context.font='20px system-ui';
 context.fillText(clip(share.sharer_name+' is sharing this',880),501,408);
}

function drawDefault(ctx:CanvasRenderingContext2D,{snapshot:state,videos}:Frame){
 const {shares,camera,members,visible,columns,rows,x,w,h}=tileLayout(state);
 const shape=JSON.stringify([shares.length>0,shares.length?null:state.contentShare,visible.length,columns,rows]);
 const now=performance.now();
 const all=shape!==paintedShape||now>=repaintAt;
 if(all){
  paintedShape=shape;
  repaintAt=now+REPAINT_MS;
  painted.length=0;
  ctx.fillStyle=PAGE;
  ctx.fillRect(0,0,1280,720);
 }
 const tile=(slot:number,member:Member,video:HTMLVideoElement|undefined,left:number,top:number,width:number,height:number,highlight:boolean)=>{
  const key=JSON.stringify([member.connection,member.name,highlight,video&&[video.readyState>0,video.videoWidth,video.videoHeight,video.getVideoPlaybackQuality().totalVideoFrames]]);
  const last=painted[slot];
  if(last?.key===key){
   if(now<last.settleAt)return;
   last.settleAt=Infinity;
  }else painted[slot]={key,settleAt:now+SETTLE_MS};
  drawTile(member,video,left,top,width,height,highlight);
 };
 if(shares.length){
  const share=shares.find(p=>p.connection===shares[0].connection&&(videos.get(p.id)?.readyState??0)>=2)??shares[0];
  const owner=members.find(m=>m.connection===share.connection);
  tile(0,{connection:share.connection,name:(owner?.name??'Participant')+' · Screen share'},videos.get(share.id),12,12,978,696,false);
 }else if(state.contentShare&&all)drawContentShare(state.contentShare);
 if(!visible.length)return;
 visible.forEach((member,i)=>tile(i+1,member,videos.get(camera.get(member.connection)??''),x+(i%columns)*w,
  12+Math.floor(i/columns)*h,w-8,h-8,state.activeSpeaker===member.connection));
}

function frame(){
 if(!snapshot)return;
 const videos=new Map<string,HTMLVideoElement>();
 for(const [id,feed] of feeds)if(feed.video)videos.set(id,feed.video);
 const renderer=window.flockRenderer;
 if(renderer&&renderer.version!==1)throw Error('renderer_version');
 if(renderer)renderer.draw(context,{snapshot,videos});
 else drawDefault(context,{snapshot,videos});
}

async function attach(publication:Publication){
 let receiver=transports.get(publication.shard);
 if(!receiver){
  const {routerRtpCapabilities,...parameters}=await window.recorderRequest('transport',{publication:publication.id});
  const device=new Device();
  await device.load({routerRtpCapabilities});
  const transport=device.createRecvTransport(parameters);
  transport.on('connect',({dtlsParameters},ok,error)=>{
   void window.recorderRequest('connect',{transport:transport.id,dtlsParameters}).then(ok,error);
  });
  receiver={device,transport};
  transports.set(publication.shard,receiver);
 }
 const {device,transport}=receiver;
 const options=await window.recorderRequest('consume',{transport:transport.id,publication:publication.id,rtpCapabilities:device.recvRtpCapabilities});
 const consumer=await transport.consume(options);
 const stream=new MediaStream([consumer.track]);
 const feed:Feed={consumer,layer:new CameraLayer()};
 if(publication.kind==='audio'){
  const player=document.createElement('audio');
  player.volume=0;
  player.srcObject=stream;
  void player.play().catch(()=>{});
  feed.player=player;
  feed.audio=audio.createMediaStreamSource(stream);
  feed.audio.connect(mix);
 }else{
  feed.video=document.createElement('video');
  feed.video.muted=true;
  feed.video.playsInline=true;
  feed.video.srcObject=stream;
  void feed.video.play().catch(()=>{});
 }
 feeds.set(publication.id,feed);
 await window.recorderRequest('resume',{consumer:consumer.id});
}

async function refresh(){
 const reply=await window.recorderRequest('snapshot',{since:snapshot?.revision});
 if(reply.version!==1||reply.revision<=(snapshot?.revision??0))throw Error('projection_version');
 if('unchanged' in reply&&!snapshot)throw Error('projection_version');
 const next:Snapshot='unchanged' in reply?{...snapshot!,revision:reply.revision,observedMs:reply.observedMs}:reply;
 const live=new Set(next.publications.map(p=>p.id));
 for(const [id,feed] of feeds)if(!live.has(id)){
  feed.audio?.disconnect();
  if(feed.video)feed.video.srcObject=null;
  if(feed.player)feed.player.srcObject=null;
  feed.consumer.close();
  feeds.delete(id);
  await window.recorderRequest('release',{consumer:feed.consumer.id});
 }
 for(const publication of next.publications)if(!feeds.has(publication.id)){
  try{await attach(publication);}
  catch(error){if(!(error instanceof Error&&error.message==='codec_unsupported'))throw error;}
 }
 snapshot=next;
 syncPreferredLayers(next);
}

window.flockCapture={
 async start(){
  await audio.resume();
  await refresh();
  const initial=[...feeds.values()].flatMap(f=>f.video?[f.video]:[]);
  const deadline=performance.now()+2800;
  while(initial.some(video=>video.readyState<2)){
   if(performance.now()>deadline)throw Error('projection_timeout');
   await new Promise(resolve=>setTimeout(resolve,30));
  }
  frame();
  await new Promise(requestAnimationFrame);
  frame();
  if(!window.flockRenderer)canvas.remove();
  const stream=canvas.captureStream(FRAME_RATE);
  stream.addTrack(destination.stream.getAudioTracks()[0]);
  recorder=new MediaRecorder(stream,{mimeType:encoding.mimeType,videoBitsPerSecond:encoding.videoBitsPerSecond,
   audioBitsPerSecond:64_000,videoKeyFrameIntervalDuration:5000});
  recorder.addEventListener('error',()=>{failed='media_recorder';});
  recorder.ondataavailable=({data})=>{
   if(!data.size||failed)return;
   recordedBytes+=data.size;
   const budget=BUDGET_HEADROOM_BYTES+(performance.now()-began)*BUDGET_BYTES_PER_MS;
   slowdown=recordedBytes>budget?Math.min(MAX_SLOWDOWN,slowdown*2):Math.max(1,slowdown/2);
   if(++pending>5){failed='segment_backpressure';return;}
   writes=writes.then(async()=>{
    await window.recorderSegment(await toBase64(data));
   }).catch(()=>{failed='segment_write';}).finally(()=>{pending--;});
  };
  const began=performance.now();
  recorder.start(1000);
  let nextDraw=0;
  const render=(now:number)=>{
   if(stopping)return;
   if(now+2>=nextDraw){
    const frameMs=1000/FRAME_RATE*slowdown;
    nextDraw=now-nextDraw>frameMs*2?now+frameMs:nextDraw+frameMs;
    try{frame();}catch{failed='renderer_draw';}
   }
   requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
  const poll=()=>{
   if(!stopping&&!failed){
    void refresh().catch(error=>{
     failed=error instanceof Error&&['recording_fenced','renderer_timeout','renderer_disconnected','projection_version'].includes(error.message)
      ? error.message : 'projection_update';
    }).then(()=>setTimeout(poll,300));
   }
  };
  setTimeout(poll,300);
 },
 async stop(){
  stopping=true;
  if(recorder&&recorder.state!=='inactive'){
   const complete=new Promise<void>(resolve=>recorder!.addEventListener('stop',()=>resolve(),{once:true}));
   recorder.stop();
   await complete;
  }
  await writes;
 },
 failure:()=>failed,
};
