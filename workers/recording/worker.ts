import {randomUUID} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {access,mkdir,readFile,rm} from 'node:fs/promises';
import {isIP} from 'node:net';
import {join,relative,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import {chromium,type Page} from '@playwright/test';
import {WebSocket,type RawData} from 'ws';
import {Segments,finalize,missingTail} from './media.js';

type Status={live:boolean;collect:boolean;ended_ms:number|null;stop_reason:string|null;remaining_ms:number};
type Job=Status&{run:string;attempt:string;credential:string;capture:string;url:string;allowance:number;
 min_free:number;started_ms:number;project:string};
type WorkerFence={run:string;attempt:string;credential:string};
type FinishGap={start_ms:number;end_ms:number;reason:string};
type ControlPayload=Partial<WorkerFence&{duration_ms:number;partial:boolean;gaps:FinishGap[];retry:boolean;captured:boolean}>;

function validateControlUrl(raw:string):URL{
 const url=new URL(raw);
 const loopback=url.hostname==='127.0.0.1'||url.hostname==='[::1]';
 if(!url.hostname||url.username||url.password||url.search||url.hash
  ||!(url.protocol==='https:'||(url.protocol==='http:'&&loopback)))
  throw Error('Recording worker needs https or loopback control');
 return url;
}

const SAFE_HEX=/^[a-f0-9]{16,64}$/;

function assertHexId(value:string,label:string):string{
 if(typeof value!=='string'||!SAFE_HEX.test(value))throw Error('recording_invalid_'+label);
 return value;
}

function captureDirectory(base:string,captureId:string):string{
 const valid=assertHexId(captureId,'capture');
 const target=resolve(base,valid);
 const rel=relative(base,target);
 if(!rel||rel.startsWith('..')||rel.includes('/')||rel.includes('\\'))throw Error('recording_invalid_capture');
 return target;
}

function isBlockedGatewayIp(raw:string):boolean{
 const ip=raw.toLowerCase().replace(/^\[|\]$/g,'').split('%')[0];
 const family=isIP(ip);
 if(!family)return true;
 if(family===4){
  const parts=ip.split('.').map(Number);
  const [a,b]=parts;
  return a===0||a===10||a===127||(a===100&&b>=64&&b<=127)||(a===169&&b===254)
   ||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===198&&(b===18||b===19))||a>=224;
 }
 if(ip==='::'||ip==='::1'||ip==='fd00:ec2::254')return true;
 if(ip.startsWith('::ffff:')){
  const mapped=ip.slice(7);
  if(isIP(mapped)===4)return isBlockedGatewayIp(mapped);
  const hex=mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if(hex){
   const hi=parseInt(hex[1],16),lo=parseInt(hex[2],16);
   return isBlockedGatewayIp(`${hi>>8}.${hi&255}.${lo>>8}.${lo&255}`);
  }
  return true;
 }
 const head=parseInt(ip.split(':')[0]||'0',16);
 return (head&0xfe00)===0xfc00||(head&0xffc0)===0xfe80||(head&0xff00)===0xff00;
}

async function assertSafeGatewayAddress(url:URL):Promise<void>{
 if(url.protocol!=='wss:')return;
 const host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');
 const allowPrivate=process.env.FLOCK_RECORDING_ALLOW_PRIVATE==='1';
 if(isIP(host)){
  if((!allowPrivate&&isBlockedGatewayIp(host))||host.toLowerCase()==='fd00:ec2::254'||host==='169.254.169.254')
   throw Error('recording_gateway');
  return;
 }
 const resolved=await lookup(host,{all:true,verbatim:true});
 if(!resolved.length)throw Error('recording_gateway');
 for(const entry of resolved){
  const addr=entry.address.toLowerCase();
  if(addr==='169.254.169.254'||addr==='fd00:ec2::254'||(!allowPrivate&&isBlockedGatewayIp(addr)))
   throw Error('recording_gateway');
 }
}

function validateGatewayUrl(raw:string):URL{
 const url=new URL(raw);
 const loopback=url.hostname==='127.0.0.1'||url.hostname==='localhost'||url.hostname==='[::1]';
 if(!url.hostname||url.username||url.password||url.search||url.hash||url.pathname!=='/signal'
  ||!(url.protocol==='wss:'||(url.protocol==='ws:'&&loopback)))
  throw Error('recording_gateway');
 return url;
}

const data=resolve(process.env.FLOCK_DATA_DIR??'.dev/data');
const recordingsRoot=resolve(process.env.FLOCK_RECORDINGS_DIR??join(data,'recordings'));
const control=validateControlUrl(process.env.CONTROL_URL??'http://127.0.0.1:8020');
const keyFile=resolve(process.env.FLOCK_RECORDING_KEY_FILE??join(data,'processing-workers','recording'));
const key=(await readFile(keyFile,'utf8')).trim();
const worker=randomUUID().replaceAll('-','');
const assets=resolve(process.env.FLOCK_RECORDING_ASSETS??'.dev/recording-renderer');
const bundle=await readFile(join(assets,'renderer.js'),'utf8');
const html=await readFile(new URL('./renderer.html',import.meta.url),'utf8');
const tools={ffmpeg:resolve(process.env.FFMPEG_PATH??'.dev/captions/bin/ffmpeg'),
 ffprobe:resolve(process.env.FFPROBE_PATH??'.dev/captions/bin/ffprobe')};
await Promise.all([access(tools.ffmpeg),access(tools.ffprobe)]);
const browserOptions={args:['--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling',
 '--disable-renderer-backgrounding','--disable-background-media-suspend']};
let browser=await chromium.launch(browserOptions);
let stopping=false;
const shutdown=()=>{stopping=true;};
process.once('SIGTERM',shutdown);
process.once('SIGINT',shutdown);

async function call<T>(action:string,payload:ControlPayload={}):Promise<T>{
 const response=await fetch(new URL('/internal/v1/recording-'+action,control),{
  method:'POST',headers:{authorization:'Bearer '+key,'x-flock-protocol':'1','content-type':'application/json'},
  body:JSON.stringify({...payload,pool:'recording',worker}),signal:AbortSignal.timeout(4000),
 });
 if(!response.ok)throw Error('recording_control_'+response.status);
 return await response.json();
}

async function connect(job:Job){
 const url=validateGatewayUrl(job.url);
 await assertSafeGatewayAddress(url);
 const ws=new WebSocket(url,{
  headers:{'X-Flock-Recorder-Run':job.run,'X-Flock-Recorder-Attempt':job.attempt,'X-Flock-Recorder-Credential':job.credential},
  handshakeTimeout:2000,maxPayload:256*1024,
 });
 const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
 let next=0;
 const disconnect=()=>{
  for(const request of pending.values()){clearTimeout(request.timer);request.reject(Error('renderer_disconnected'));}
  pending.clear();
 };
 ws.on('close',disconnect);
 ws.on('error',disconnect);
 ws.on('message',(raw:RawData)=>{
  const text=Buffer.isBuffer(raw)?raw.toString('utf8'):Array.isArray(raw)?Buffer.concat(raw).toString('utf8'):Buffer.from(raw).toString('utf8');
  let parsed:unknown;
  try{parsed=JSON.parse(text);}catch{ws.close(1003,'invalid_json');return;}
  if(!parsed||typeof parsed!=='object'||!('id' in parsed)||typeof parsed.id!=='number')return;
  const request=pending.get(parsed.id);
  if(!request)return;
  pending.delete(parsed.id);
  clearTimeout(request.timer);
  const error='error' in parsed?parsed.error:undefined;
  const result='result' in parsed?parsed.result:undefined;
  if(typeof error==='string'&&error)request.reject(Error(error));
  else if(error)request.reject(Error('renderer_error'));
  else request.resolve(result);
 });
 return {ws,request:(method:string,data:unknown)=>new Promise((resolve,reject)=>{
  if(ws.readyState!==WebSocket.OPEN){reject(Error('renderer_disconnected'));return;}
  const id=++next;
  const timer=setTimeout(()=>{pending.delete(id);reject(Error('renderer_timeout'));},3500);
  pending.set(id,{resolve,reject,timer});
  ws.send(JSON.stringify({id,method,data}));
 })};
}

async function renderer(job:Job,segments:Segments){
 if(!browser.isConnected())browser=await chromium.launch(browserOptions);
 const connection=await connect(job);
 const context=await browser.newContext({viewport:{width:1280,height:720},serviceWorkers:'block'});
 const linked=once(connection.ws,'open');
 void linked.catch(()=>{});
 try{
  const projectUrls=process.env.FLOCK_RECORDING_RENDERERS_FILE;
  const parsedUrls:unknown=projectUrls?JSON.parse(await readFile(projectUrls,'utf8')):undefined;
  let custom:unknown;
  if(parsedUrls&&typeof parsedUrls==='object'&&!Array.isArray(parsedUrls)){
   for(const [projectKey,entry] of Object.entries(parsedUrls)){
    if(projectKey===job.project){custom=entry;break;}
   }
  }
  if(custom!==undefined&&typeof custom!=='string')throw Error('renderer_origin');
  const url=new URL(custom??'http://127.0.0.1/flock-recorder');
  if(url.username||url.password||!(url.protocol==='https:' || url.protocol==='http:'&&url.hostname==='127.0.0.1'))
   throw Error('renderer_origin');
  await context.routeWebSocket(/.*/,ws=>{void ws.close();});
  await context.route('**/*',async route=>{
   const next=new URL(route.request().url());
   if(!custom&&next.href===url.href)return route.fulfill({contentType:'text/html',body:html});
   if(!custom||next.origin!==url.origin)return route.abort();
   try{
    const response=await route.fetch({maxRedirects:0});
    if(response.status()>=300&&response.status()<400)return route.abort();
    return route.fulfill({response});
   }catch{
    return route.abort();
   }
  });
  const page=await context.newPage();
  const main=(source:{page:Page;frame:Page['mainFrame'] extends ()=>infer F?F:never})=>{
   if(source.page!==page||source.frame!==page.mainFrame()||new URL(page.url()).origin!==url.origin)
    throw Error('renderer_origin');
  };
  await page.exposeBinding('recorderRequest',(source,method,data)=>{main(source);return connection.request(method,data);});
  await page.exposeBinding('recorderSegment',(source,segment)=>{main(source);return segments.write(segment);});
  await page.goto(url.href,{timeout:3500,waitUntil:'load'});
  await Promise.race([linked,delay(3500).then(()=>{throw Error('recording_gateway_timeout');})]);
  await page.addScriptTag({content:bundle});
  await page.evaluate(()=>window.flockCapture.start());
  return {
   failure:async()=>connection.ws.readyState!==WebSocket.OPEN?'recorder_disconnected':
    page.evaluate(()=>window.flockCapture.failure()).catch(()=> 'renderer_disconnected'),
   stop:()=>page.evaluate(()=>window.flockCapture.stop()),
   close:async()=>{connection.ws.terminate();await context.close();},
  };
 }catch(error){
  connection.ws.terminate();
  await context.close();
  throw error;
 }
}

const MAX_PENDING_FINALIZATIONS=2;
const STOP_SETTLE_MS=15_000;
let capturing=false;
let pendingFinalizations=0;
let finalizeQueue:Promise<void>=Promise.resolve();

type FinalizeTask={
 job:Job;
 fence:WorkerFence;
 directory:string;
 segments:Segments;
 partial:boolean;
 beganMs:number;
 tookMedia:boolean;
 abort:AbortController;
 heartbeat:Promise<void>;
 getStatus:()=>Status;
};

function enqueueFinalize(task:FinalizeTask){
 pendingFinalizations++;
 finalizeQueue=finalizeQueue.then(async()=>{
  try{
   if(task.abort.signal.aborted)return;
   const recovered=await task.segments.recover();
   if(!recovered){
    await call<void>('finish',task.fence);
    console.log('Recording outcome: failed (no committed media)');
    return;
   }
   for(const file of [task.job.attempt+'.mp4.tmp',task.job.attempt+'.mp4']){
    await rm(join(task.directory,file),{force:true});
   }
   const duration=await finalize(
    task.segments.source,
    join(task.directory,task.job.attempt+'.mp4'),
    tools,
    task.job.allowance,
    task.abort.signal,
    {threads:capturing?1:2},
   );
   const currentStatus=task.getStatus();
   let partial=task.partial;
   partial||=currentStatus.stop_reason==='service_restart'||currentStatus.stop_reason==='source_interrupted';
   const tail=missingTail(task.job.started_ms,task.beganMs,currentStatus.ended_ms??Date.now(),duration);
   partial||=tail.end_ms-tail.start_ms>2000;
   const gaps=partial?[{...tail,reason:'source_interrupted'}]:[];
   const outcome=await call<{state:string}>('finish',{...task.fence,duration_ms:duration,partial,gaps});
   console.log('Recording outcome: '+outcome.state+(partial?` (${Math.round(tail.end_ms-tail.start_ms)} ms missing at the end)`:''));
  }catch(error){
   const detail=error instanceof Error?error.message.match(/recording_[a-z_0-9]+|renderer_[a-z_]+|projection_[a-z_]+/)?.[0]:undefined;
   if(!task.abort.signal.aborted)await call<void>('finish',{...task.fence,retry:task.tookMedia||!task.job.collect}).catch(()=>{});
   console.log('Recording attempt interrupted'+(detail?' ('+detail+')':''));
  }finally{
   task.abort.abort();
   await task.heartbeat;
   pendingFinalizations--;
  }
 });
}

async function work(job:Job){
 const safeAttempt=assertHexId(job.attempt,'attempt');
 const directory=captureDirectory(recordingsRoot,job.capture);
 const fence={run:job.run,attempt:safeAttempt,credential:job.credential};
 let status:Status=job, lastLease=performance.now()+job.remaining_ms;
 const abort=new AbortController();
 const heartbeat=(async()=>{
  while(!abort.signal.aborted){
   try{
    await delay(400,undefined,{signal:abort.signal});
    const began=performance.now();
    status=await call('heartbeat',fence);
    lastLease=began+status.remaining_ms;
   }catch{
    if(performance.now()>=lastLease)abort.abort();
   }
  }
 })();
 const segments=new Segments(directory,job.allowance,job.min_free);
 let capture:Awaited<ReturnType<typeof renderer>>|undefined;
 let partial=!job.collect;
 let tookMedia=false;
 let beganMs=job.started_ms;
 let handedOff=false;
 try{
  await mkdir(directory,{recursive:true,mode:0o770});
  if(job.collect){
   capturing=true;
   try{
    capture=await renderer(job,segments);
    const rendererReady=performance.now();
    const ready=await call<{began_ms?:number}>('ready',fence);
    if(ready.began_ms!==undefined)beganMs=Math.floor(ready.began_ms-(performance.now()-rendererReady));
    tookMedia=true;
    while(status.live&&!stopping&&!abort.signal.aborted){
     const failure=await capture.failure();
     if(failure){
      if(failure!=='recording_fenced'&&failure!=='recorder_disconnected'){
       try{
        const began=performance.now();
        status=await call<Status>('heartbeat',fence);
        lastLease=began+status.remaining_ms;
       }catch{}
       partial||=status.live;
       if(partial)console.log('Recording collection interrupted ('+failure+')');
      }
      break;
     }
     await delay(250);
    }
    await capture.stop().catch(()=>{partial=true;});
    const until=performance.now()+STOP_SETTLE_MS;
    while(!partial&&!status.ended_ms&&!stopping&&!abort.signal.aborted&&performance.now()<until)await delay(100);
    if(stopping||!status.ended_ms)partial=true;
    await capture.close();
    capture=undefined;
   }finally{
    capturing=false;
   }
  }
  if(abort.signal.aborted)return;
  const began=performance.now();
  status=await call<Status>('heartbeat',{...fence,captured:true});
  lastLease=began+status.remaining_ms;
  if(abort.signal.aborted)return;
  enqueueFinalize({job,fence,directory,segments,partial,beganMs,tookMedia,abort,heartbeat,getStatus:()=>status});
  handedOff=true;
 }catch(error){
  const detail=error instanceof Error?error.message.match(/recording_[a-z_0-9]+|renderer_[a-z_]+|projection_[a-z_]+/)?.[0]:undefined;
  if(!abort.signal.aborted)await call<void>('finish',{...fence,retry:tookMedia||!job.collect}).catch(()=>{});
  console.log('Recording attempt interrupted'+(detail?' ('+detail+')':''));
 }finally{
  capturing=false;
  await capture?.close().catch(()=>{});
  if(!handedOff){
   abort.abort();
   await heartbeat;
  }
 }
}

console.log('Recording worker ready');
while(!stopping){
 if(pendingFinalizations>=MAX_PENDING_FINALIZATIONS){
  await delay(250);
  continue;
 }
 try{
  const job:Job|null=await call('claim');
  if(job)await work(job);
  else await delay(350);
 }catch{
  await delay(1000);
 }
}
await finalizeQueue;
await browser.close();
