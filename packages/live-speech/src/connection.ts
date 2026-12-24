import {randomUUID} from 'node:crypto';
import type {CaptionStatus,CaptionText,SpeechHints} from '@flock/processing-protocol';
import type {CaptionServer} from './config.js';
import {CaptionProcessor} from './processor.js';
import type {WarmSocket} from './warm-socket.js';

type Options={
 server:CaptionServer;
 warm?:Pick<WarmSocket,'take'>;
 hints:()=>SpeechHints;
 onTranscript:(text:CaptionText)=>void;
 onSamples:(samples:number)=>void;
 onFailure:(status:CaptionStatus)=>void;
 onRecovery:()=>void;
 leased:()=>boolean;
 onDisconnect:(connectedMs:number)=>void;
 retryMs:()=>number;
 idleMs?:number;
 paddingMs?:number;
 maxQueuedBytes?:number;
 timeoutMs?:number;
};
const STABLE_MS=60000;
const PCM_BYTES_PER_MS=48;
const UTTERANCE_PADDING_MS=900;

export class CaptionConnection {
 private processor?:CaptionProcessor;
 private ready=false;
 private closed=false;
 private queue:(Buffer|'commit')[]=[];
 private queued=0;
 private spoken=0;
 private utterance=0;
 private idle?:NodeJS.Timeout;
 private retry?:NodeJS.Timeout;
 constructor(private options:Options){}
 get connected(){return this.ready;}

 append(pcm:Buffer){
  if(this.closed||this.retry||!this.options.leased())return false;
  clearTimeout(this.idle);
  this.spoken+=pcm.length;
  if(this.ready&&this.processor)return this.processor.append(pcm);
  if(this.queued+pcm.length>(this.options.maxQueuedBytes??480000)){this.fail('overloaded');return false;}
  this.queue.push(pcm);
  this.queued+=pcm.length;
  if(!this.processor)this.open();
  return true;
 }

 commit(_silent?:number){
  this.utterance=this.spoken/PCM_BYTES_PER_MS;
  this.spoken=0;
  if(!this.options.leased())return;
  if(this.ready)this.processor?.commit();
  else if(this.queue.length)this.queue.push('commit');
 }

 private open(){
  const prefix=randomUUID();
  const {server,warm,hints,onSamples,timeoutMs}=this.options;
  const processor:CaptionProcessor=this.processor=new CaptionProcessor({
   server,warm,hints,onSamples,timeoutMs,
   onTranscript:text=>{if(this.processor===processor)this.options.onTranscript({...text,id:prefix+':'+text.id});},
   onStatus:status=>{if(this.processor===processor&&status!=='connecting'&&status!=='ready')this.fail(status);},
   onSettled:()=>{if(this.processor===processor)this.rest();},
   onDisconnect:this.options.onDisconnect,
  });
  processor.connect().then(()=>this.flush(processor),()=>{if(this.processor===processor)this.fail('unavailable');});
 }

 private flush(processor:CaptionProcessor){
  if(this.processor!==processor)return;
  if(!this.options.leased()){this.release();return;}
  const pending=this.queue;
  this.queue=[];
  this.queued=0;
  this.ready=true;
  this.options.onRecovery();
  for(const item of pending){
   if(this.processor!==processor)return;
   if(!this.options.leased()){this.release();return;}
   if(item==='commit')processor.commit();
   else processor.append(item);
  }
 }

 private rest(){
  clearTimeout(this.idle);
  const {idleMs=3000,paddingMs=UTTERANCE_PADDING_MS}=this.options;
  const wait=Math.min(idleMs,Math.max(0,this.utterance-paddingMs));
  this.idle=setTimeout(()=>{this.release();this.options.onRecovery();},wait).unref();
 }

 private release(){
  clearTimeout(this.idle);
  const processor=this.processor;
  this.processor=undefined;
  this.ready=false;
  this.queue=[];
  this.queued=0;
  processor?.close();
  return processor;
 }

 private fail(status:CaptionStatus){
  if(this.closed)return;
  const dropped=this.ready,processor=this.release();
  if(status==='expired'&&processor&&processor.connectedMs>=STABLE_MS){this.options.onRecovery();return;}
  this.retry=setTimeout(()=>{this.retry=undefined;if(dropped)this.options.onRecovery();},this.options.retryMs()).unref();
  this.options.onFailure(status);
 }

 close(){
  this.closed=true;
  clearTimeout(this.retry);
  this.release();
 }
}
