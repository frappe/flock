import {spawn} from 'node:child_process';

const TIMEOUT_MS=10_000;
const MAX_OUTPUT_BYTES=1024**2;

export function opusEncoder(ffmpeg:string){
 return (pcm:Buffer)=>new Promise<Buffer>((resolve,reject)=>{
  const child=spawn(ffmpeg,['-nostdin','-v','error','-f','s16le','-ar','24000','-ac','1','-i','pipe:0',
   '-c:a','libopus','-b:a','32k','-application','voip','-f','ogg','pipe:1'],{stdio:['pipe','pipe','ignore']});
  const chunks:Buffer[]=[];
  let bytes=0;
  const timeout=setTimeout(()=>child.kill('SIGKILL'),TIMEOUT_MS);
  child.stdout.on('data',(chunk:Buffer)=>{
   bytes+=chunk.length;
   if(bytes>MAX_OUTPUT_BYTES)child.kill('SIGKILL');
   else chunks.push(chunk);
  });
  child.once('error',error=>{clearTimeout(timeout);reject(error);});
  child.once('close',code=>{
   clearTimeout(timeout);
   if(code===0&&bytes>0&&bytes<=MAX_OUTPUT_BYTES)resolve(Buffer.concat(chunks));
   else reject(Error('Opus encoding failed'));
  });
  child.stdin.on('error',()=>{});
  child.stdin.end(pcm);
 });
}
