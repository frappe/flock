import {rtpPayload} from '@flock/processing-protocol';
import {OpusPcm,PCM_RATE} from './opus-pcm.js';

const MAX_TAPS=32;
const FRAME_BYTES=4800;
const MAX_SINK_BYTES=96000;
export type PcmFrame={pcm:Buffer;sample:number;rate:24000};
type Sink={write:(frame:PcmFrame)=>Promise<void>|void;failed:()=>void;queue:PcmFrame[];bytes:number;busy:boolean;active:boolean};
export class AudioTap {
 private static active=0;
 readonly startedAt=performance.timeOrigin+performance.now();
 private sinks=new Set<Sink>();
 private stopped=false;
 private sample=0;
 private tail=Buffer.alloc(0);
 private sequence?:number;
 private finish!:()=>void;
 readonly done=new Promise<void>(resolve=>{this.finish=resolve;});
 private constructor(private payloadType:number,private decoder:OpusPcm,private failure:()=>void){}
 static async open(payloadType:number,failure:()=>void,signal?:AbortSignal){
  if(AudioTap.active>=MAX_TAPS)throw Error('Decoder capacity reached');
  if(!Number.isInteger(payloadType)||payloadType<0||payloadType>127)throw Error('Invalid RTP payload type');
  AudioTap.active++;
  let tap:AudioTap|undefined;
  try{
   const decoder=await OpusPcm.open();
   if(signal?.aborted){decoder.close();throw Error('Audio tap cancelled');}
   const opened=tap=new AudioTap(payloadType,decoder,failure);
   const stop=()=>void opened.close();
   signal?.addEventListener('abort',stop,{once:true});
   void opened.done.then(()=>signal?.removeEventListener('abort',stop));
   return opened;
  }finally{if(!tap)AudioTap.active--;}
 }
 packet(rtp:Buffer){
  if(this.stopped||rtp.length<12||(rtp[1]&127)!==this.payloadType)return;
  const sequence=rtp.readUInt16BE(2),step=((sequence-(this.sequence??sequence-1))+65536)%65536;
  if(!step||step>=32768)return;
  this.sequence=sequence;
  const payload=rtpPayload(rtp);
  if(!payload)return;
  try{this.decoded(this.decoder.decode(payload));}
  catch{this.failure();void this.close();}
 }
 subscribe(write:Sink['write'],failed:()=>void){
  if(this.stopped)throw Error('Audio tap closed');
  const sink:Sink={write,failed,queue:[],bytes:0,busy:false,active:true};this.sinks.add(sink);
  return()=>{sink.active=false;sink.queue=[];sink.bytes=0;this.sinks.delete(sink);};
 }
 private decoded(chunk:Buffer){
  this.tail=Buffer.concat([this.tail,chunk]);
  while(this.tail.length>=FRAME_BYTES){
   const frame={pcm:Buffer.from(this.tail.subarray(0,FRAME_BYTES)),sample:this.sample,rate:PCM_RATE};
   this.sample+=FRAME_BYTES/2;
   this.tail=this.tail.subarray(FRAME_BYTES);
   for(const sink of this.sinks){
    if(sink.bytes+FRAME_BYTES>MAX_SINK_BYTES){sink.active=false;sink.queue=[];sink.bytes=0;this.sinks.delete(sink);sink.failed();continue;}
    sink.queue.push(frame);sink.bytes+=FRAME_BYTES;void this.drain(sink);
   }
  }
 }
 private async drain(sink:Sink){
  if(sink.busy)return;sink.busy=true;
  try{while(sink.active&&sink.queue.length){const frame=sink.queue.shift()!;await sink.write(frame);sink.bytes-=frame.pcm.length;}}
  catch{sink.active=false;this.sinks.delete(sink);sink.queue=[];sink.failed();}
  finally{sink.busy=false;}
 }
 async close(){
  if(this.stopped)return this.done;
  this.stopped=true;
  for(const sink of this.sinks){sink.active=false;sink.queue=[];}
  this.sinks.clear();
  this.tail=Buffer.alloc(0);
  this.decoder.close();
  AudioTap.active--;
  this.finish();
 }
}
