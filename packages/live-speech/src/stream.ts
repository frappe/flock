import {randomUUID} from 'node:crypto';
import type {CaptionStatus,SpeechHints,WorkerEvent} from '@flock/processing-protocol';
import {AudioTap} from './audio-tap.js';
import {CaptionProcessor} from './processor.js';
import {SpeechGate} from './speech-gate.js';
import {SileroSpeechDetector} from './speech-detector.js';

type Send=(event:WorkerEvent)=>boolean;

// STT reconnect backoff. Production keeps the stock 3s base with up to 1.8s of
// jitter; tests lower the base through the worker env so caption capacity and
// disconnect recovery coverage does not sit out the full production wait.
const retryBase=(()=>{const value=Number(process.env.FLOCK_STT_RETRY_MS);return Number.isFinite(value)&&value>=0?value:3000;})();

/** The stream keeps a single usage counter through upstream reconnects.
 * Each decoder replacement starts with fresh RTP and empty VAD buffers. */
export class LiveSpeechStream {
 private readonly lifetime=new AbortController();
 private readonly transport=new AbortController();
 private tap?:AudioTap;
 private total=0;
 private retry?:NodeJS.Timeout;
 private stopProcessor?:()=>void;
 private readonly opening:Promise<void>;

 constructor(private stream:number,private payloadType:number,private hints:SpeechHints,
             private server:{url:string;key:string;language:string},private send:Send,private leased:()=>boolean){
  this.opening=this.open();
 }
 update(hints:SpeechHints){this.hints=hints;}
 packet(rtp:Buffer){if(!this.lifetime.signal.aborted&&this.leased())this.tap?.packet(rtp);}

 private async open(){
  try{
   this.tap=await AudioTap.open(this.payloadType,()=>{
    this.send({type:'status',stream:this.stream,status:'unavailable'});
    // Decoder failure fences this transport. A fresh room attempt provisions a new tap.
    this.transport.abort();
   },this.lifetime.signal);
   if(this.lifetime.signal.aborted){await this.tap.close();return;}
   this.send({type:'receive',stream:this.stream});
   this.connect();
  }catch{
   if(!this.lifetime.signal.aborted){
    this.send({type:'status',stream:this.stream,status:'unavailable'});
    this.transport.abort();
   }
  }
 }
 get failed(){return this.transport.signal;}

 private connect(){
  if(this.lifetime.signal.aborted)return;
  const prefix=randomUUID();
  let active=true,gate:SpeechGate|undefined,stopTap:(()=>void)|undefined,idle:NodeJS.Timeout|undefined;
  const stop=()=>{
   if(!active)return;
   active=false;
   stopTap?.();
   clearInterval(idle);
   gate?.close();
   processor.close();
  };
  const fail=(status:CaptionStatus)=>{
   if(!active||this.lifetime.signal.aborted)return;
   this.send({type:'status',stream:this.stream,status});
   stop();
   this.retry=setTimeout(()=>this.connect(),status==='expired'?0:retryBase+Math.random()*retryBase*0.6).unref();
  };
  const processor=new CaptionProcessor({
   ...this.server,hints:()=>this.hints,
   onStatus:status=>{
    if(status==='ready'||status==='connecting')this.send({type:'status',stream:this.stream,status});
    else fail(status);
   },
   onSamples:samples=>{this.total+=samples;this.send({type:'samples',stream:this.stream,total:this.total});},
   onTranscript:text=>{this.send({type:'text',stream:this.stream,text:{...text,id:prefix+':'+text.id}});},
  });
  this.stopProcessor=stop;
  void (async()=>{
   try{
    const detector=await SileroSpeechDetector.create();
    if(!active)return;
    await processor.connect();
    if(!active)return;
    gate=new SpeechGate(detector,pcm=>active&&this.leased()&&processor.append(pcm),()=>{if(this.leased())processor.commit();});
    stopTap=this.tap!.subscribe(frame=>gate!.write(frame.pcm),()=>fail('overloaded'));
    idle=setInterval(()=>gate?.idle(),200).unref();
   }catch{fail('unavailable');}
  })();
 }
 async close(){
  this.lifetime.abort();
  clearTimeout(this.retry);
  this.stopProcessor?.();
  await this.opening;
  await this.tap?.close();
 }
}
