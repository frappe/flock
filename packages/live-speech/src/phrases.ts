import {randomUUID} from 'node:crypto';
import type {CaptionStatus,CaptionText} from '@flock/processing-protocol';
import type {CaptionServer} from './config.js';

type Options={
 server:CaptionServer;
 onTranscript:(text:CaptionText)=>void;
 onSamples:(samples:number)=>void;
 onFailure:(status:CaptionStatus)=>void;
 onRecovery:()=>void;
 onUpload:(seconds:number)=>void;
 leased:()=>boolean;
 retryMs:()=>number;
 maxPhraseMs?:number;
 againMs?:number;
 timeoutMs?:number;
};
const RATE=24000;
const BYTES_PER_MS=RATE*2/1000;
const KEPT_TAIL_BYTES=280*BYTES_PER_MS;
const CUT_BYTES=120*BYTES_PER_MS;
const CUT_WITHIN_BYTES=2000*BYTES_PER_MS;
const MAX_PENDING=8;
const BUSY=new Set([408,429,500,502,503,504]);

function wav(pcm:Buffer){
 const header=Buffer.alloc(44);
 header.write('RIFF');
 header.writeUInt32LE(36+pcm.length,4);
 header.write('WAVEfmt ',8);
 header.writeUInt32LE(16,16);
 header.writeUInt16LE(1,20);
 header.writeUInt16LE(1,22);
 header.writeUInt32LE(RATE,24);
 header.writeUInt32LE(RATE*2,28);
 header.writeUInt16LE(2,32);
 header.writeUInt16LE(16,34);
 header.write('data',36);
 header.writeUInt32LE(pcm.length,40);
 return Buffer.concat([header,pcm]);
}

function quietest(pcm:Buffer){
 let cut=pcm.length,quiet=Infinity;
 for(let at=pcm.length-CUT_BYTES;at>=Math.max(0,pcm.length-CUT_WITHIN_BYTES);at-=CUT_BYTES/2){
  let level=0;
  for(let i=at;i<at+CUT_BYTES;i+=2)level+=pcm.readInt16LE(i)**2;
  if(level<quiet){quiet=level;cut=at+CUT_BYTES/2;}
 }
 return cut;
}

export class CaptionPhrases {
 readonly connected=false;
 private readonly lifetime=new AbortController();
 private readonly prefix=randomUUID();
 private frames:Buffer[]=[];
 private bytes=0;
 private count=0;
 private pending=0;
 private previous=Promise.resolve();
 private retry?:NodeJS.Timeout;
 constructor(private options:Options){}

 append(pcm:Buffer){
  if(this.lifetime.signal.aborted||this.retry||!this.options.leased())return false;
  this.frames.push(Buffer.from(pcm));
  this.bytes+=pcm.length;
  if(this.bytes<(this.options.maxPhraseMs??6000)*BYTES_PER_MS)return true;
  const held=Buffer.concat(this.frames),cut=quietest(held);
  this.frames=cut<held.length?[held.subarray(cut)]:[];
  this.bytes=held.length-cut;
  this.upload(held.subarray(0,cut));
  return true;
 }

 commit(silent=0){
  const held=Buffer.concat(this.frames);
  this.frames=[];
  this.bytes=0;
  this.upload(held.subarray(0,held.length-Math.min(held.length,Math.max(0,silent-KEPT_TAIL_BYTES))));
 }

 private upload(pcm:Buffer){
  if(!pcm.length||this.lifetime.signal.aborted||this.retry||!this.options.leased())return;
  if(this.pending>=MAX_PENDING){this.fail('overloaded');return;}
  this.pending++;
  for(let left=pcm.length/2;left>0;left-=RATE)this.options.onSamples(Math.min(left,RATE));
  const id=this.prefix+':'+(++this.count),answer=this.transcribe(wav(pcm),pcm.length/2/RATE),before=this.previous;
  this.previous=(async()=>{
   try{
    const [text]=await Promise.all([answer,before]);
    if(text&&!this.lifetime.signal.aborted&&this.options.leased())this.options.onTranscript({id,text,final:true});
   }catch(error){this.fail(error instanceof Refused&&error.status===429?'capacity':'unavailable');}
   finally{this.pending--;}
  })();
 }

 private async transcribe(audio:Buffer,seconds:number){
  for(let attempt=0;;attempt++){
   try{return await this.send(audio,seconds);}
   catch(error){
    if(attempt||this.lifetime.signal.aborted||!(error instanceof Refused&&BUSY.has(error.status)))throw error;
    await new Promise(resolve=>{setTimeout(resolve,this.options.againMs??500).unref();});
   }
  }
 }

 private async send(audio:Buffer,seconds:number){
  const {server,timeoutMs=10000}=this.options;
  const form=new FormData();
  form.set('model',server.model);
  if(server.language)form.set('language',server.language);
  form.set('file',new Blob([new Uint8Array(audio)],{type:'audio/wav'}),'speech.wav');
  const response=await fetch(server.url+'/audio/transcriptions',{
   method:'POST',headers:{authorization:'Bearer '+server.key()},body:form,redirect:'error',
   signal:AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(timeoutMs)]),
  });
  if(!response.ok){
   await response.body?.cancel();
   throw new Refused(response.status);
  }
  this.options.onUpload(seconds);
  const answer:unknown=await response.json();
  if(!answer||typeof answer!=='object'||!('text' in answer)||typeof answer.text!=='string'||answer.text.length>8192)throw Error('Unreadable transcript');
  return answer.text.trim();
 }

 private fail(status:CaptionStatus){
  if(this.lifetime.signal.aborted||this.retry)return;
  this.frames=[];
  this.bytes=0;
  this.retry=setTimeout(()=>{this.retry=undefined;this.options.onRecovery();},this.options.retryMs()).unref();
  this.options.onFailure(status);
 }

 close(){
  this.lifetime.abort();
  clearTimeout(this.retry);
  this.frames=[];
  this.bytes=0;
 }
}

class Refused extends Error {
 constructor(readonly status:number){super('Caption gateway refused a phrase: HTTP '+status);}
}
