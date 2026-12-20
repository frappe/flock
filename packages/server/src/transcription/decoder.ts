import {fork,spawn} from 'node:child_process';
import {resolve} from 'node:path';
import {embedded,repoRoot} from '../paths.js';

const MAX_PENDING_BYTES=96_000;

export async function openCaptureDecoder(
 payloadType:number,ffmpeg:string,frame:(pcm:Buffer)=>void,lost:()=>void,signal:AbortSignal,
){
 signal.throwIfAborted();
 const child=embedded
  ? spawn(process.execPath,['--decoder-worker',String(payloadType),ffmpeg],{serialization:'advanced',stdio:['ignore','ignore','ignore','ipc']})
  : fork(resolve(repoRoot,'packages/server/dist/index.js'),
    ['--decoder-worker',String(payloadType),ffmpeg],{serialization:'advanced',stdio:['ignore','ignore','ignore','ipc'],execArgv:[]});
 let pending=0,ended=false,ready=false;
 const close=()=>{
  if(ended)return;
  ended=true;
  if(child.connected)child.disconnect();
  const kill=setTimeout(()=>child.kill('SIGKILL'),1500).unref();
  child.once('exit',()=>clearTimeout(kill));
 };
 const failed=()=>{
  if(ended)return;
  close();
  if(ready)lost();
 };
 signal.addEventListener('abort',close,{once:true});
 child.once('exit',()=>signal.removeEventListener('abort',close));
 child.once('error',failed);
 child.once('exit',failed);
 child.on('message',message=>{
  if(ready&&!ended&&Buffer.isBuffer(message)&&message.length===4800)frame(message);
 });
 try{
  await new Promise<void>((resolve,reject)=>{
   const cleanup=()=>{
    clearTimeout(timeout);
    child.off('message',message);
    child.off('exit',fail);
    child.off('error',fail);
    signal.removeEventListener('abort',fail);
   };
   const fail=()=>{cleanup();reject(Error('Capture decoder unavailable'));};
   const message=(value:unknown)=>{if(value==='ready'){ready=true;cleanup();resolve();}};
   const timeout=setTimeout(fail,2000).unref();
   child.on('message',message);
   child.once('exit',fail);
   child.once('error',fail);
   signal.addEventListener('abort',fail,{once:true});
  });
 }catch(error){close();throw error;}
 return {
  close,
  packet(rtp:Buffer){
   if(ended||!child.connected)return;
   if(pending+rtp.length>MAX_PENDING_BYTES){failed();return;}
   pending+=rtp.length;
   child.send(rtp,error=>{pending-=rtp.length;if(error)failed();});
  },
 };
}
