import {OpusDecoder} from 'opus-decoder';
import {opusSamples} from '@flock/processing-protocol';

export const PCM_RATE=24000 as const;

export class OpusPcm {
 private constructor(private decoder:OpusDecoder<24000>){}
 static async open(){
  const decoder=new OpusDecoder({sampleRate:PCM_RATE,channels:1,streamCount:1,coupledStreamCount:0,channelMappingTable:[0]});
  await decoder.ready;
  return new OpusPcm(decoder);
 }
 decode(packet:Buffer):Buffer{
  if(!opusSamples(packet))return Buffer.alloc(0);
  const {channelData:[samples]}=this.decoder.decodeFrame(packet);
  const pcm=Buffer.allocUnsafe(samples.length*2);
  for(let i=0;i<samples.length;i++)
   pcm.writeInt16LE(Math.max(-32768,Math.min(32767,Math.round(samples[i]*32768))),2*i);
  return pcm;
 }
 close(){this.decoder.free();}
}
