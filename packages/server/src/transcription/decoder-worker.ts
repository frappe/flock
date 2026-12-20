import {AudioTap} from '@flock/live-speech/audio-tap';

export async function runDecoderWorker(payloadType: string, ffmpeg: string) {
 const abort=new AbortController();
 let output=0,failed=false;
 const stop=()=>{
  if(failed)return;
  failed=true;
  abort.abort();
 };
 process.once('disconnect',stop);
 process.once('SIGTERM',stop);
 try{
  const tap=await AudioTap.open(Number(payloadType),stop,abort.signal,{ffmpeg,lowLatency:true});
  tap.subscribe(({pcm})=>{
   if(failed)return;
   if(output+pcm.length>96_000){stop();return;}
   output+=pcm.length;
   process.send?.(pcm,undefined,undefined,error=>{output-=pcm.length;if(error)stop();});
  },stop);
  process.on('message',message=>{
   if(!failed&&Buffer.isBuffer(message)&&message.length>=12&&message.length<=2048)tap.packet(message);
  });
  if(!failed)process.send?.('ready');
  await tap.done;
 }catch{
  stop();
 }
 if(process.connected)process.disconnect();
}
