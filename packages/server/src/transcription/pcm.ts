import {setImmediate as pause} from 'node:timers/promises';

export async function decodeOpus(packets:readonly Buffer[]):Promise<Buffer>{
 const {OpusPcm}=await import('@flock/live-speech/opus-pcm');
 const decoder=await OpusPcm.open(),chunks:Buffer[]=[];
 try{
  for(const [index,packet] of packets.entries()){
   if(index%25===24)await pause();
   chunks.push(decoder.decode(packet));
  }
  return Buffer.concat(chunks);
 }finally{decoder.close();}
}
