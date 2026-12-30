import {randomUUID} from 'node:crypto';
import type {LookupAddress} from 'node:dns';
import {lookup} from 'node:dns/promises';
import {access,mkdir,readFile,rm} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {isIP,type LookupFunction} from 'node:net';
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

function parseIpv4(ip:string):[number,number,number,number]|null{
 const parts=ip.split('.');
 if(parts.length!==4)return null;
 const out=parts.map(p=>(/^(?:0|[1-9]\d{0,2})$/.test(p)?Number(p):256));
 return out.every(n=>n<=255)?[out[0]!,out[1]!,out[2]!,out[3]!]:null;
}

function isBlockedIpv4([a,b,c]:[number,number,number,number],allowPrivate:boolean):boolean{
 if(a===0||(a===169&&b===254)||a>=224)return true;
 return !allowPrivate&&(a===10||a===127||(a===100&&b>=64&&b<=127)||(a===172&&b>=16&&b<=31)
  ||(a===192&&b===168)||(a===192&&b===0&&(c===0||c===2))||(a===198&&(b===18||b===19))
  ||(a===198&&b===51&&c===100)||(a===203&&b===0&&c===113));
}

function parseIpv6(ip:string):number[]|null{
 const halves=ip.split('%')[0]!.toLowerCase().split('::');
 if(halves.length>2)return null;
 const parseSide=(side:string):number[]|null=>{
  if(!side)return [];
  const tokens=side.split(':'),out:number[]=[];
  for(let i=0;i<tokens.length;i++){
   const t=tokens[i]!;
   if(t.includes('.')){
    const v4=i===tokens.length-1?parseIpv4(t):null;
    if(!v4)return null;
    out.push((v4[0]<<8)|v4[1],(v4[2]<<8)|v4[3]);
   }else if(/^[0-9a-f]{1,4}$/.test(t))out.push(Number.parseInt(t,16));
   else return null;
  }
  return out;
 };
 const left=parseSide(halves[0]!),right=halves.length===2?parseSide(halves[1]!):[];
 if(!left||!right)return null;
 const missing=8-left.length-right.length;
 return halves.length===1?(missing===0?left:null):missing>=1?[...left,...Array.from({length:missing},()=>0),...right]:null;
}

function embeddedIpv4(g:number[]):[number,number,number,number]|null{
 const pair=(hi:number,lo:number):[number,number,number,number]=>[hi>>8,hi&0xff,lo>>8,lo&0xff];
 const z01=g[0]===0&&g[1]===0,z25=g[2]===0&&g[3]===0&&g[4]===0&&g[5]===0;
 if(z01&&g[2]===0&&g[3]===0&&((g[4]===0&&g[5]===0xffff)||(g[4]===0xffff&&g[5]===0)))return pair(g[6]!,g[7]!);
 if((z01&&z25&&(g[6]!==0||g[7]!>1))||(g[0]===0x0064&&g[1]===0xff9b&&(z25||g[2]===1)))return pair(g[6]!,g[7]!);
 if(g[0]===0x2002)return pair(g[1]!,g[2]!);
 return g[0]===0x2001&&g[1]===0?pair(g[6]!^0xffff,g[7]!^0xffff):null;
}

function isBlockedGatewayIp(raw:string,allowPrivate:boolean):boolean{
 const ip=raw.trim().replace(/^\[|\]$/g,'');
 const v4=parseIpv4(ip);
 if(v4)return isBlockedIpv4(v4,allowPrivate);
 const g=parseIpv6(ip);
 if(!g||g.every(v=>v===0)||(g[0]!&0xffc0)===0xfe80||(g[0]!&0xffc0)===0xfec0||(g[0]!&0xff00)===0xff00)return true;
 if(g[0]===0xfd00&&g[1]===0x0ec2&&g[2]===0&&g[3]===0&&g[4]===0&&g[5]===0&&g[6]===0&&g[7]===0x0254)return true;
 const emb=embeddedIpv4(g);
 if(emb&&isBlockedIpv4(emb,allowPrivate))return true;
 return !allowPrivate&&(
  (g.slice(0,7).every(v=>v===0)&&g[7]===1)||(g[0]!&0xfe00)===0xfc00
  ||(g[0]===0x0100&&g[1]===0&&g[2]===0&&g[3]===0)||(g[0]===0x0064&&g[1]===0xff9b&&g[2]===1)
  ||(g[0]===0x2001&&(g[1]===0||g[1]===0x0db8||(g[1]===2&&g[2]===0)||(g[1]!&0xfff0)===0x0010||(g[1]!&0xfff0)===0x0020))
 );
}

async function resolveSafeGatewayAddresses(url:URL):Promise<LookupAddress[]|undefined>{
 if(url.protocol!=='wss:')return undefined;
 const host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');
 const allowPrivate=process.env.FLOCK_RECORDING_ALLOW_PRIVATE==='1';
 const literalFamily=isIP(host);
 if(literalFamily){
  if(isBlockedGatewayIp(host,allowPrivate))throw Error('recording_gateway');
  return [{address:host,family:literalFamily}];
 }
 const resolved=await lookup(host,{all:true,verbatim:true});
 if(!resolved.length)throw Error('recording_gateway');
 for(const entry of resolved){
  if(isBlockedGatewayIp(entry.address,allowPrivate))throw Error('recording_gateway');
 }
 return resolved;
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
 const pinned:LookupFunction=(_h,options,cb)=>options.all
  ?cb(null,addresses.map(e=>({address:e.address,family:e.family})))
  :cb(null,addresses[0]!.address,addresses[0]!.family);
 const reqOpts={
  protocol:url.protocol,hostname:host,port:url.port||undefined,path:`${url.pathname}${url.search}`,
  method,lookup:pinned,signal:AbortSignal.timeout(3500),
 };
 return new Promise((resolve,reject)=>{
  const req=url.protocol==='https:'
   ?httpsRequest({...reqOpts,servername:isIP(host)===0?host:undefined},onRes)
   :httpRequest(reqOpts,onRes);
  function onRes(res:{statusCode?:number;headers:Record<string,string|string[]|undefined>;on:(e:string,cb:(arg?:unknown)=>void)=>void;destroy:()=>void}){
   const status=res.statusCode??502;
   if(status>=300&&status<400){res.destroy();reject(Error('renderer_redirect'));return;}
   const chunks:Buffer[]=[];
   let size=0;
   res.on('data',(chunk:unknown)=>{
    const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(String(chunk));
    size+=buf.length;
    budget.remaining-=buf.length;
    if(size>MAX_CUSTOM_ASSET_BYTES||budget.remaining<0){res.destroy();reject(Error('renderer_asset_too_large'));return;}
    chunks.push(buf);
   });
   res.on('end',()=>{
    const rawCt=res.headers['content-type'];
    const contentType=Array.isArray(rawCt)?rawCt[0]??'application/octet-stream':rawCt??'application/octet-stream';
    resolve({status,contentType,body:Buffer.concat(chunks)});
   });
   res.on('error',()=>reject(Error('renderer_fetch_failed')));
  }
  req.on('error',()=>reject(Error('renderer_fetch_failed')));
  req.end();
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
 const pinnedLookup:LookupFunction|undefined=addresses
  ?(_host,options,cb)=>options.all?cb(null,addresses.map(a=>({address:a.address,family:a.family}))):cb(null,addresses[0]!.address,addresses[0]!.family)
  :undefined;
 const ws=new WebSocket(url,{
  headers:{'X-Flock-Recorder-Run':job.run,'X-Flock-Recorder-Attempt':job.attempt,'X-Flock-Recorder-Credential':job.credential},
  handshakeTimeout:2000,maxPayload:256*1024,lookup:pinnedLookup,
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
  let customAddresses:LookupAddress[]|undefined;
  if(custom){
   if(url.protocol==='https:'){
    customAddresses=await resolveSafeGatewayAddresses(url);
   }else{
    customAddresses=[{address:'127.0.0.1',family:4}];
   }
  }
  const customBudget={remaining:MAX_CUSTOM_JOB_BYTES};
  await context.routeWebSocket(/.*/,ws=>{void ws.close();});
  await context.route('**/*',async route=>{
   const next=new URL(route.request().url());
   if(!custom&&next.href===url.href)return route.fulfill({contentType:'text/html',body:html});
   if(!custom||!customAddresses||next.origin!==url.origin)return route.abort();
   const reqMethod=route.request().method().toUpperCase();
   if(reqMethod!=='GET'&&reqMethod!=='HEAD')return route.abort();
   try{
    const asset=await fetchPinnedAsset(next,reqMethod,customAddresses,customBudget);
    return route.fulfill({status:asset.status,contentType:asset.contentType,body:asset.body});
   }catch{
    return route.abort();
   }
  });
  const page=await context.newPage();
  const main=(source:{page:Page;frame:Page['mainFrame'] extends ()=>infer F?F:never})=>{
   if(source.page!==page||source.frame!==page.mainFrame()||new URL(page.url()).origin!==url.origin)
    throw Error('renderer_origin');
  };
  await page.goto(url.href,{timeout:3500,waitUntil:'load'});
  await Promise.race([linked,delay(3500).then(()=>{throw Error('recording_gateway_timeout');})]);
  const capToken=randomUUID();
  const reqBinding='__flockReq_'+randomUUID().replaceAll('-','');
  const segBinding='__flockSeg_'+randomUUID().replaceAll('-','');
  await page.exposeBinding(reqBinding,(source,token,method,data)=>{
   main(source);
   if(token!==capToken||typeof method!=='string'||!ALLOWED_RECORDER_METHODS.has(method))throw Error('renderer_origin');
   if(data!==undefined&&(typeof data!=='object'||data===null||Array.isArray(data)||JSON.stringify(data).length>32_768))
    throw Error('renderer_origin');
   return connection.request(method,data);
  });
  await page.exposeBinding(segBinding,(source,token,segment)=>{
   main(source);
   if(token!==capToken||typeof segment!=='string')throw Error('renderer_origin');
   return segments.write(segment);
  });
  const captureKey='__flockCap_'+randomUUID().replaceAll('-','');
  const wrappedBundle=`(()=>{const __t=${JSON.stringify(capToken)};const __req=window[${JSON.stringify(reqBinding)}];const __seg=window[${JSON.stringify(segBinding)}];delete window[${JSON.stringify(reqBinding)}];delete window[${JSON.stringify(segBinding)}];const recorderRequest=(m,d)=>__req(__t,m,d);const recorderSegment=(s)=>__seg(__t,s);const window=new Proxy(globalThis,{get(t,p){if(p==='recorderRequest')return recorderRequest;if(p==='recorderSegment')return recorderSegment;const v=Reflect.get(t,p);return typeof v==='function'?v.bind(t):v;},set(t,p,v){if(p==='flockCapture'){Object.defineProperty(t,${JSON.stringify(captureKey)},{value:v,configurable:false,writable:false,enumerable:false});return true;}return Reflect.set(t,p,v);}});${bundle}})();`;
  await raceTimeout(page.addScriptTag({content:wrappedBundle}),5000,signal,'renderer_load_timeout');
  await raceTimeout(page.evaluate(key=>{
   const cap:unknown=Object.getOwnPropertyDescriptor(globalThis,key)?.value;
   if(!cap||typeof cap!=='object'||!('start' in cap)||typeof cap.start!=='function')throw Error('renderer_missing_capture');
   return cap.start();
  },captureKey),10_000,signal,'renderer_start_timeout');
  return {
   failure:async()=>connection.ws.readyState!==WebSocket.OPEN?'recorder_disconnected':
    raceTimeout(page.evaluate(key=>{
     const cap:unknown=Object.getOwnPropertyDescriptor(globalThis,key)?.value;
     if(!cap||typeof cap!=='object'||!('failure' in cap)||typeof cap.failure!=='function')return 'renderer_disconnected';
     const out:unknown=cap.failure();
     return typeof out==='string'?out:undefined;
    },captureKey),3000,signal,'renderer_hung').catch(()=>'renderer_disconnected'),
   stop:()=>raceTimeout(page.evaluate(key=>{
    const cap:unknown=Object.getOwnPropertyDescriptor(globalThis,key)?.value;
    if(!cap||typeof cap!=='object'||!('stop' in cap)||typeof cap.stop!=='function')return Promise.resolve();
    return cap.stop();
   },captureKey),10_000,signal,'renderer_stop_timeout'),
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
