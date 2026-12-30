import {randomUUID} from 'node:crypto';
import type {LookupAddress} from 'node:dns';
import {access,mkdir,readFile,rm} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {isIP} from 'node:net';
import {join,relative,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import {chromium,type Page} from '@playwright/test';
import {pinnedEndpointLookup,resolveSafeEndpointAddresses} from '@flock/processing-protocol';
import {WebSocket,type RawData} from 'ws';
import {Segments,finalize,missingTail} from './media.js';

type Status={live:boolean;collect:boolean;ended_ms:number|null;stop_reason:string|null;remaining_ms:number};
type Job=Status&{run:string;attempt:string;credential:string;capture:string;url:string;allowance:number;
 min_free:number;started_ms:number;project:string};
type WorkerFence={run:string;attempt:string;credential:string};
type FinishGap={start_ms:number;end_ms:number;reason:string};
type ControlPayload=Partial<WorkerFence&{duration_ms:number;partial:boolean;gaps:FinishGap[];retry:boolean;captured:boolean}>;

function validateUrl(raw:string,tls:string,local:string,hosts:readonly string[],message:string,pathname?:string):URL{
 const url=new URL(raw);
 if(!url.hostname||url.username||url.password||url.search||url.hash
  ||(pathname!==undefined&&url.pathname!==pathname)
  ||!(url.protocol===tls||(url.protocol===local&&hosts.includes(url.hostname))))
  throw Error(message);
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

async function resolveSafeGatewayAddresses(url:URL):Promise<LookupAddress[]|undefined>{
 if(url.protocol!=='wss:'&&url.protocol!=='https:')return undefined;
 return resolveSafeEndpointAddresses(url,process.env.FLOCK_RECORDING_ALLOW_PRIVATE==='1','recording_gateway');
}

const validateControlUrl=(raw:string)=>validateUrl(raw,'https:','http:',['127.0.0.1','[::1]'],'Recording worker needs https or loopback control');
const validateGatewayUrl=(raw:string)=>validateUrl(raw,'wss:','ws:',['127.0.0.1','[::1]'],'recording_gateway','/signal');
const ALLOWED_RECORDER_METHODS=new Set(['snapshot','transport','connect','consume','resume','release','setPreferredLayers']);
const MAX_CUSTOM_ASSET_BYTES=4*1024*1024;
const MAX_CUSTOM_JOB_BYTES=16*1024*1024;

function raceTimeout<T>(task:Promise<T>,ms:number,signal?:AbortSignal,reason='renderer_timeout'):Promise<T>{
 if(signal?.aborted)return Promise.reject(Error(reason));
 return new Promise<T>((resolve,reject)=>{
  let settled=false;
  const finish=(fn:()=>void)=>{if(!settled){settled=true;clearTimeout(timer);signal?.removeEventListener('abort',onAbort);fn();}};
  const onAbort=()=>finish(()=>reject(Error(reason)));
  const timer=setTimeout(()=>finish(()=>reject(Error(reason))),ms);
  timer.unref?.();
  signal?.addEventListener('abort',onAbort,{once:true});
  task.then(v=>finish(()=>resolve(v)),e=>finish(()=>reject(e)));
 });
}

function fetchPinnedAsset(url:URL,method:string,addresses:readonly LookupAddress[],budget:{remaining:number}):Promise<{status:number;contentType:string;body:Buffer}>{
 const host=url.hostname.replace(/^\[|\]$/g,'');
 const opts={protocol:url.protocol,hostname:host,port:url.port||undefined,path:`${url.pathname}${url.search}`,
  method,lookup:pinnedEndpointLookup(addresses),signal:AbortSignal.timeout(3500)};
 return new Promise((resolve,reject)=>{
  const onRes=(res:{statusCode?:number;headers:Record<string,string|string[]|undefined>;on:(e:string,cb:(arg?:unknown)=>void)=>void;destroy:()=>void})=>{
   const status=res.statusCode??502;
   if(status>=300&&status<400){res.destroy();reject(Error('renderer_redirect'));return;}
   const chunks:Buffer[]=[];
   let size=0;
   res.on('data',(c:unknown)=>{
    const buf=Buffer.isBuffer(c)?c:Buffer.from(String(c));
    size+=buf.length;budget.remaining-=buf.length;
    if(size>MAX_CUSTOM_ASSET_BYTES||budget.remaining<0){res.destroy();reject(Error('renderer_asset_too_large'));return;}
    chunks.push(buf);
   });
   res.on('end',()=>{const ct=res.headers['content-type'];resolve({status,contentType:Array.isArray(ct)?ct[0]??'application/octet-stream':ct??'application/octet-stream',body:Buffer.concat(chunks)});});
   res.on('error',()=>reject(Error('renderer_fetch_failed')));
  };
  const req=url.protocol==='https:'?httpsRequest({...opts,servername:isIP(host)===0?host:undefined},onRes):httpRequest(opts,onRes);
  req.on('error',()=>reject(Error('renderer_fetch_failed')));req.end();
 });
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

function openGatewaySocket(url:URL,job:Job,addresses?:LookupAddress[]){
 const ws=new WebSocket(url,{
  headers:{'X-Flock-Recorder-Run':job.run,'X-Flock-Recorder-Attempt':job.attempt,'X-Flock-Recorder-Credential':job.credential},
  handshakeTimeout:2000,maxPayload:256*1024,lookup:addresses?pinnedEndpointLookup(addresses):undefined,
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

async function renderer(job:Job,segments:Segments,signal:AbortSignal){
 const gatewayUrl=validateGatewayUrl(job.url);
 const addresses=await resolveSafeGatewayAddresses(gatewayUrl);
 if(!browser.isConnected())browser=await chromium.launch(browserOptions);
 const context=await browser.newContext({viewport:{width:1280,height:720},serviceWorkers:'block'});
 const connection=openGatewaySocket(gatewayUrl,job,addresses);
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
  const allowPrivateCustom=process.env.FLOCK_RECORDING_ALLOW_PRIVATE==='1';
  const url=new URL(custom??'http://127.0.0.1/flock-recorder');
  if(url.username||url.password||!(url.protocol==='https:' || (url.protocol==='http:'&&url.hostname==='127.0.0.1'&&(!custom||allowPrivateCustom))))
   throw Error('renderer_origin');
  const customAddresses=custom?(url.protocol==='https:'?await resolveSafeGatewayAddresses(url):[{address:'127.0.0.1',family:4}]):undefined;
  const customBudget={remaining:MAX_CUSTOM_JOB_BYTES};
  await context.routeWebSocket(/.*/,ws=>{void ws.close();});
  await context.route('**/*',async route=>{
   const next=new URL(route.request().url()),reqMethod=route.request().method().toUpperCase();
   if(!custom&&next.href===url.href)return route.fulfill({contentType:'text/html',body:html});
   if(!custom||!customAddresses||next.origin!==url.origin||(reqMethod!=='GET'&&reqMethod!=='HEAD'))return route.abort();
   try{return route.fulfill(await fetchPinnedAsset(next,reqMethod,customAddresses,customBudget));}
   catch{return route.abort();}
  });
  const page=await context.newPage();
  const main=(source:{page:Page;frame:Page['mainFrame'] extends ()=>infer F?F:never})=>{
   if(source.page!==page||source.frame!==page.mainFrame()||new URL(page.url()).origin!==url.origin)throw Error('renderer_origin');
  };
  await page.goto(url.href,{timeout:3500,waitUntil:'load'});
  await Promise.race([linked,delay(3500).then(()=>{throw Error('recording_gateway_timeout');})]);
  const capToken=randomUUID(),reqBinding='__flockReq_'+randomUUID().replaceAll('-',''),segBinding='__flockSeg_'+randomUUID().replaceAll('-',''),captureKey='__flockCap_'+randomUUID().replaceAll('-','');
  await page.exposeBinding(reqBinding,(source,token,method,data)=>{
   main(source);
   if(token!==capToken||typeof method!=='string'||!ALLOWED_RECORDER_METHODS.has(method))throw Error('renderer_origin');
   if(data!==undefined&&(typeof data!=='object'||data===null||Array.isArray(data)||JSON.stringify(data).length>32_768))throw Error('renderer_origin');
   return connection.request(method,data);
  });
  await page.exposeBinding(segBinding,(source,token,segment)=>{
   main(source);
   if(token!==capToken||typeof segment!=='string')throw Error('renderer_origin');
   return segments.write(segment);
  });
  const wrappedBundle=`(()=>{const __t=${JSON.stringify(capToken)};const __req=window[${JSON.stringify(reqBinding)}];const __seg=window[${JSON.stringify(segBinding)}];delete window[${JSON.stringify(reqBinding)}];delete window[${JSON.stringify(segBinding)}];const recorderRequest=(m,d)=>__req(__t,m,d);const recorderSegment=(s)=>__seg(__t,s);const window=new Proxy(globalThis,{get(t,p){if(p==='recorderRequest')return recorderRequest;if(p==='recorderSegment')return recorderSegment;const v=Reflect.get(t,p);return typeof v==='function'?v.bind(t):v;},set(t,p,v){if(p==='flockCapture'){Object.defineProperty(t,${JSON.stringify(captureKey)},{value:v,configurable:false,writable:false,enumerable:false});return true;}return Reflect.set(t,p,v);}});${bundle}})();`;
  const callCapture=(op:'start'|'failure'|'stop',ms:number,reason:string)=>raceTimeout(page.evaluate(({key,op})=>{
   const cap:unknown=Object.getOwnPropertyDescriptor(globalThis,key)?.value;
   const fn:unknown=cap&&typeof cap==='object'?Object.getOwnPropertyDescriptor(cap,op)?.value:undefined;
   if(typeof fn!=='function'){if(op==='start')throw Error('renderer_missing_capture');return op==='failure'?'renderer_disconnected':undefined;}
   return fn.call(cap);
  },{key:captureKey,op}),ms,signal,reason);
  await raceTimeout(page.addScriptTag({content:wrappedBundle}),5000,signal,'renderer_load_timeout');
  await callCapture('start',10_000,'renderer_start_timeout');
  return {
   failure:async()=>connection.ws.readyState!==WebSocket.OPEN?'recorder_disconnected':
    callCapture('failure',3000,'renderer_hung').then(out=>typeof out==='string'?out:undefined).catch(()=>'renderer_disconnected'),
   stop:async()=>{await callCapture('stop',10_000,'renderer_stop_timeout');},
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

async function reportInterrupted(error:unknown,fence:WorkerFence,signal:AbortSignal,retry:boolean){
 const detail=error instanceof Error?error.message.match(/recording_[a-z_0-9]+|renderer_[a-z_]+|projection_[a-z_]+/)?.[0]:undefined;
 if(!signal.aborted)await call<void>('finish',{...fence,retry}).catch(()=>{});
 console.log('Recording attempt interrupted'+(detail?' ('+detail+')':''));
}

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
   await reportInterrupted(error,task.fence,task.abort.signal,task.tookMedia||!task.job.collect);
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
 const beat=async(extra?:ControlPayload)=>{
  const began=performance.now();
  status=await call<Status>('heartbeat',extra?{...fence,...extra}:fence);
  lastLease=began+status.remaining_ms;
 };
 const abort=new AbortController();
 const heartbeat=(async()=>{
  while(!abort.signal.aborted){
   try{
    await delay(400,undefined,{signal:abort.signal});
    await beat();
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
    capture=await renderer(job,segments,abort.signal);
    const rendererReady=performance.now();
    const ready=await call<{began_ms?:number}>('ready',fence);
    if(ready.began_ms!==undefined)beganMs=Math.floor(ready.began_ms-(performance.now()-rendererReady));
    tookMedia=true;
    while(status.live&&!stopping&&!abort.signal.aborted){
     const failure=await capture.failure();
     if(failure){
      if(failure!=='recording_fenced'&&failure!=='recorder_disconnected'){
       try{await beat();}catch{}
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
  await beat({captured:true});
  if(abort.signal.aborted)return;
  enqueueFinalize({job,fence,directory,segments,partial,beganMs,tookMedia,abort,heartbeat,getStatus:()=>status});
  handedOff=true;
 }catch(error){
  await reportInterrupted(error,fence,abort.signal,tookMedia||!job.collect);
 }finally{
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
