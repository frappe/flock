import {execFile} from 'node:child_process';
import {appendFile,open,readFile,rename,rm,statfs} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {promisify} from 'node:util';

const execute=promisify(execFile);

export class Segments {
 readonly source:string;
 readonly index:string;
 private bytes=0;
 private count=0;
 private pending=0;
 private queue:Promise<void>=Promise.resolve();

 constructor(directory:string,private allowance:number,private floor:number){
  this.source=join(directory,'source.webm');
  this.index=join(directory,'segments.jsonl');
 }

 write(encoded:string):Promise<void>{
  if(typeof encoded!=='string'||!encoded.length||encoded.length>2_796_208)return Promise.reject(Error('recording_budget'));
  if(this.pending>=8)return Promise.reject(Error('recording_backpressure'));
  this.pending++;
  const task=this.queue.then(()=>this.writeOne(encoded)).finally(()=>{this.pending--;});
  this.queue=task.catch(()=>{});
  return task;
 }

 private async writeOne(encoded:string){
  const data=Buffer.from(encoded,'base64');
  if(!data.length||data.length>2*1024**2||this.bytes+data.length>this.allowance)throw Error('recording_budget');
  if(this.count===0&&(data.length<4||data[0]!==0x1a||data[1]!==0x45||data[2]!==0xdf||data[3]!==0xa3))
   throw Error('recording_invalid_container');
  const disk=await statfs(dirname(this.source));
  if(disk.bavail*disk.bsize-data.length<this.floor+this.allowance)throw Error('recording_budget');
  const nextBytes=this.bytes+data.length;
  const media=await open(this.source,'a',0o600);
  try{await media.writeFile(data);await media.datasync();}finally{await media.close();}
  this.bytes=nextBytes;
  await appendFile(this.index,JSON.stringify({segment:++this.count,bytes:this.bytes,at:Date.now()})+'\n',{mode:0o600,flush:true});
  if(this.count===1){
   for(const path of [dirname(this.source),dirname(dirname(this.source))])await syncPath(path,'r');
  }
 }

 async recover(){
  const index=await readFile(this.index,'utf8').catch(()=> '');
  const rows=index.split('\n').slice(0,-1);
  if(!rows.length)return false;
  const last=JSON.parse(rows.at(-1)!);
  const media=await open(this.source,'r+');
  try{
   if((await media.stat()).size<last.bytes)throw Error('recording_source_lost');
   await media.truncate(last.bytes);
   await media.datasync();
  }finally{await media.close();}
  return true;
 }
}

async function syncPath(path:string,mode:'r'|'r+'){
 const handle=await open(path,mode);
 try{await (mode==='r+'?handle.datasync():handle.sync());}finally{await handle.close();}
}

function validDimensions(width:unknown,height:unknown):boolean{
 return typeof width==='number'&&typeof height==='number'
  &&width>=2&&width<=1280&&width%2===0&&height>=2&&height<=720&&height%2===0;
}

const PRESETS=new Set(['ultrafast','superfast','veryfast','faster','fast']);

export type FinalizeOptions={threads?:number;preset?:string};

function resolveThreads(value?:number):string{
 if(typeof value!=='number'||!Number.isFinite(value))return '2';
 return String(Math.max(1,Math.min(4,Math.trunc(value))));
}

function resolvePreset(value?:string):string{
 if(value&&PRESETS.has(value))return value;
 const envPreset=process.env.FLOCK_RECORDING_PRESET;
 if(envPreset&&PRESETS.has(envPreset))return envPreset;
 return 'superfast';
}

function playable(stream:unknown):boolean{
 if(typeof stream!=='object'||stream===null||!('codec_name' in stream)||stream.codec_name!=='h264'
  ||!('pix_fmt' in stream)||(stream.pix_fmt!=='yuv420p'&&stream.pix_fmt!=='yuvj420p')
  ||!('width' in stream)||!('height' in stream))return false;
 const {width,height}=stream;
 return validDimensions(width,height);
}

function describe(stream:unknown):string{
 if(typeof stream!=='object'||stream===null)return 'no video stream';
 const fields=new Map(Object.entries(stream));
 return ['codec_name','pix_fmt','width','height'].map(key=>String(fields.get(key))).join(' ');
}

export async function finalize(
 source:string,
 target:string,
 tools:{ffmpeg:string;ffprobe:string},
 allowance:number,
 signal?:AbortSignal,
 options?:FinalizeOptions,
){
 const temporary=target+'.tmp';
 const threads=resolveThreads(options?.threads);
 const preset=resolvePreset(options?.preset);
 try{
  const {stdout:inputProbeOut}=await execute(tools.ffprobe,['-v','error','-f','matroska','-protocol_whitelist','file','-show_streams','-of','json',source],{timeout:15000,signal});
  const parsedInput:unknown=JSON.parse(inputProbeOut);
  const rawStreams=typeof parsedInput==='object'&&parsedInput!==null&&'streams' in parsedInput?parsedInput.streams:undefined;
  const hasAudio=Array.isArray(rawStreams)&&rawStreams.some(s=>typeof s==='object'&&s!==null&&'codec_type' in s&&s.codec_type==='audio');
  const videoStream:unknown=Array.isArray(rawStreams)?rawStreams.find(s=>typeof s==='object'&&s!==null&&'codec_type' in s&&s.codec_type==='video'):undefined;
  const copyVideo=playable(videoStream);
  if(!copyVideo)console.error('Recording video is encoded again: '+describe(videoStream));
  const args=['-hide_banner','-v','error','-nostdin','-y','-threads',threads,'-protocol_whitelist','file','-f','matroska','-i',source];
  if(!hasAudio)args.push('-f','lavfi','-i','anullsrc=channel_layout=mono:sample_rate=48000');
  args.push(
   '-map','0:v:0',
   '-map',hasAudio?'0:a:0':'1:a:0',
   ...(copyVideo?['-c:v','copy']:[
    '-vf',"scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
    '-c:v','libx264','-preset',preset,'-b:v','550k',
    '-maxrate','650k','-bufsize','1300k','-pix_fmt','yuv420p','-threads',threads,'-r','30',
   ]),
   '-c:a','aac','-b:a','64k',
   ...(hasAudio?[]:['-shortest']),
   '-t','14460','-fs',String(allowance),'-movflags','+faststart','-f','mp4',temporary,
  );
  await execute(tools.ffmpeg,args,{timeout:copyVideo?900_000:3_600_000,signal});
  const {stdout}=await execute(tools.ffprobe,['-v','error','-protocol_whitelist','file','-show_streams','-show_format','-of','json',temporary],{timeout:15000,signal});
  const probe=JSON.parse(stdout);
  const video=probe.streams.find((s:{codec_name:string})=>s.codec_name==='h264');
  const sound=probe.streams.find((s:{codec_name:string})=>s.codec_name==='aac');
  const duration=Math.round(Number(probe.format.duration)*1000);
  if(!video||!validDimensions(video.width,video.height)||(!copyVideo&&video.r_frame_rate!=='30/1')
   ||!sound||!Number.isSafeInteger(duration)||duration<=0)
   throw Error('invalid_composition');
  await syncPath(temporary,'r+');
  await rename(temporary,target);
  await syncPath(dirname(target),'r');
  return duration;
 }finally{
  await rm(temporary,{force:true});
 }
}

export function missingTail(startedMs:number,beganMs:number,endedMs:number,durationMs:number){
 const end=Math.min(14_400_000,Math.max(0,endedMs-startedMs));
 return {start_ms:Math.min(end,Math.max(0,beganMs-startedMs)+durationMs),end_ms:end};
}

export function wrapRendererBundle(bundle:string,capToken:string,reqBinding:string,segBinding:string,captureKey:string){
 return `(()=>{const __t=${JSON.stringify(capToken)};const __req=globalThis[${JSON.stringify(reqBinding)}];const __seg=globalThis[${JSON.stringify(segBinding)}];delete globalThis[${JSON.stringify(reqBinding)}];delete globalThis[${JSON.stringify(segBinding)}];const recorderRequest=(m,d)=>__req(__t,m,d);const recorderSegment=(s)=>__seg(__t,s);const window=new Proxy(globalThis,{get(t,p){if(p==='recorderRequest')return recorderRequest;if(p==='recorderSegment')return recorderSegment;return Reflect.get(t,p);},set(t,p,v){if(p==='flockCapture'){Object.defineProperty(t,${JSON.stringify(captureKey)},{value:v,configurable:false,writable:false,enumerable:false});return true;}return Reflect.set(t,p,v);}});${bundle}})();`;
}
