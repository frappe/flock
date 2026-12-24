import type {CaptionStatus,CaptionText,SpeechHints,Spoken,WorkerEvent} from '@flock/processing-protocol';
import {AudioTap} from './audio-tap.js';
import type {CaptionServer} from './config.js';
import {CaptionConnection} from './connection.js';
import type {CaptionHealth} from './health.js';
import {CaptionPhrases} from './phrases.js';
import type {WarmSocket} from './warm-socket.js';
import {SpeechGate} from './speech-gate.js';
import {SileroSpeechDetector} from './speech-detector.js';

type Send=(event:WorkerEvent)=>boolean;
export type Speech={server:CaptionServer;health:CaptionHealth;warm:WarmSocket;billed:(seconds:number)=>void};

export const retryBase=(()=>{const value=Number(process.env.FLOCK_STT_RETRY_MS);return Number.isFinite(value)&&value>0?value:3000;})();
const idleMs=(()=>{const value=Number(process.env.FLOCK_STT_IDLE_MS);return Number.isFinite(value)&&value>0?value:3000;})();
const draftMs=(()=>{const value=Number(process.env.FLOCK_CAPTION_DRAFT_MS);return Number.isFinite(value)&&value>0?value:undefined;})();
const retryMs=()=>retryBase+Math.random()*retryBase*0.6;

export class LiveSpeechStream {
 private readonly lifetime=new AbortController();
 private readonly transport=new AbortController();
 private readonly connection:CaptionConnection|CaptionPhrases;
 private readonly stopHealth:()=>void;
 private readonly releaseWarm:()=>void;
 private tap?:AudioTap;
 private total=0;
 private status?:CaptionStatus;
 private failure=false;
 private restart?:NodeJS.Timeout;
 private stopListening?:()=>void;
 private readonly opening:Promise<void>;

 constructor(private stream:number,private payloadType:number,private hints:SpeechHints,
             private speech:Speech,private send:Send,private leased:()=>boolean){
  const events={
   server:speech.server,retryMs,leased,
   onSamples:samples=>{this.total+=samples;this.send({type:'samples',stream:this.stream,total:this.total});},
   onTranscript:(text:CaptionText,spoken?:Spoken)=>{this.send({type:'text',stream:this.stream,text,spoken});},
   onFailure:status=>{this.failure=true;this.report(status);},
   onRecovery:()=>{this.failure=false;this.settle();},
  } satisfies Partial<ConstructorParameters<typeof CaptionPhrases>[0]>;
  this.connection=speech.server.phrases
   ?new CaptionPhrases({...events,onUpload:speech.billed,draftMs})
   :new CaptionConnection({...events,warm:speech.warm,hints:()=>this.hints,idleMs,
    onDisconnect:connectedMs=>speech.billed(Math.ceil(connectedMs/1000))});
  this.stopHealth=speech.health.subscribe(()=>this.settle());
  this.releaseWarm=speech.server.phrases?()=>{}:speech.warm.hold();
  this.opening=this.open();
 }
 update(hints:SpeechHints){this.hints=hints;}
 packet(rtp:Buffer){if(!this.lifetime.signal.aborted&&this.leased())this.tap?.packet(rtp);}

 private async open(){
  try{
   this.tap=await AudioTap.open(this.payloadType,()=>{
    this.report('unavailable');
    this.transport.abort();
   },this.lifetime.signal);
   if(this.lifetime.signal.aborted){await this.tap.close();return;}
   this.send({type:'receive',stream:this.stream});
   void this.listen();
  }catch{
   if(!this.lifetime.signal.aborted){
    this.report('unavailable');
    this.transport.abort();
   }
  }
 }
 get failed(){return this.transport.signal;}

 private report(status:CaptionStatus){
  if(this.lifetime.signal.aborted||this.status===status)return;
  this.status=status;
  this.send({type:'status',stream:this.stream,status});
 }
 private settle(){
  const available=this.connection.connected||this.speech.health.available;
  if(this.stopListening&&!this.failure&&available!==undefined)this.report(available?'ready':'unavailable');
 }

 private async listen(){
  const retry=(status:CaptionStatus)=>{
   if(this.lifetime.signal.aborted)return;
   this.stopListening?.();
   this.stopListening=undefined;
   this.report(status);
   this.restart=setTimeout(()=>void this.listen(),retryMs()).unref();
  };
  try{
   const detector=await SileroSpeechDetector.create();
   if(this.lifetime.signal.aborted)return;
   const gate=new SpeechGate(detector,
    pcm=>this.connection.append(pcm),silent=>this.connection.commit(silent));
   const stopTap=this.tap!.subscribe(frame=>gate.write(frame.pcm),()=>retry('overloaded'));
   const idle=setInterval(()=>gate.idle(),200).unref();
   this.stopListening=()=>{clearInterval(idle);stopTap();gate.close();};
   this.settle();
  }catch{retry('unavailable');}
 }
 async close(){
  this.lifetime.abort();
  clearTimeout(this.restart);
  this.stopHealth();
  this.releaseWarm();
  this.connection.close();
  this.stopListening?.();
  await this.opening;
  await this.tap?.close();
 }
}
