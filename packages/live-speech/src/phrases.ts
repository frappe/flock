import {randomUUID} from 'node:crypto';
import type {CaptionStatus,CaptionText,Spoken} from '@flock/processing-protocol';
import type {CaptionServer} from './config.js';

type Options={
 server:CaptionServer;
 onTranscript:(text:CaptionText,spoken?:Spoken)=>void;
 onSamples:(samples:number)=>void;
 onFailure:(status:CaptionStatus)=>void;
 onRecovery:()=>void;
 onUpload:(seconds:number)=>void;
 leased:()=>boolean;
 retryMs:()=>number;
 maxPhraseMs?:number;
 againMs?:number;
 draftMs?:number;
};
type Frame={pcm:Buffer;at:number};
const RATE=24000;
const BYTES_PER_MS=RATE*2/1000;
const KEPT_TAIL_BYTES=280*BYTES_PER_MS;
const CUT_BYTES=120*BYTES_PER_MS;
const CUT_WITHIN_BYTES=4000*BYTES_PER_MS;
const MAX_PENDING=8;
const TIMEOUT_MS=10000;
const ECHO_WORDS=4;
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

const joined=(frames:Frame[])=>Buffer.concat(frames.map(({pcm})=>pcm));

function quietest(pcm:Buffer){
 let cut=pcm.length,quiet=Infinity;
 for(let at=pcm.length-CUT_BYTES;at>=Math.max(0,pcm.length-CUT_WITHIN_BYTES);at-=CUT_BYTES/2){
  let level=0;
  for(let i=at;i<at+CUT_BYTES;i+=2)level+=pcm.readInt16LE(i)**2;
  if(level<quiet){quiet=level;cut=at+CUT_BYTES/2;}
 }
 return cut;
}

const words=(text:string)=>text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu)??[];

function echoes(text:string,prompt=''){
 const sample=words(prompt),heard=' '+words(text).join(' ')+' ';
 return sample.some((_,at)=>at+ECHO_WORDS<=sample.length&&heard.includes(' '+sample.slice(at,at+ECHO_WORDS).join(' ')+' '));
}

export class CaptionPhrases {
 readonly connected=false;
 private readonly lifetime=new AbortController();
 private readonly prefix=randomUUID();
 private frames:Frame[]=[];
 private bytes=0;
 private count=0;
 private id=this.next();
 private draft?:AbortController;
 private drafted=0;
 private shown?:string;
 private draftTook=0;
 private pending=0;
 private previous=Promise.resolve();
 private retry?:NodeJS.Timeout;
 constructor(private options:Options){}

 private next(){return this.prefix+':'+(++this.count);}

 append(pcm:Buffer){
  if(this.lifetime.signal.aborted||this.retry||!this.options.leased())return false;
  this.frames.push({pcm:Buffer.from(pcm),at:performance.now()});
  this.bytes+=pcm.length;
  if(this.bytes<(this.options.maxPhraseMs??12000)*BYTES_PER_MS){this.preview();return true;}
  this.end(quietest(joined(this.frames)),false);
  return true;
 }

 private preview(){
  const {draftMs,server,leased,onTranscript}=this.options;
  if(!draftMs||this.draft||this.pending||this.bytes-this.drafted<Math.max(draftMs*BYTES_PER_MS,this.draftTook*3*BYTES_PER_MS,this.drafted/3))return;
  const {id}=this,draft=this.draft=new AbortController(),asked=performance.now();
  this.drafted=this.bytes;
  request(server,wav(joined(this.frames)),draft.signal)
   .then(text=>{if(text&&!echoes(text,server.prompt)&&this.draft===draft&&!this.pending&&leased()){this.shown=id;onTranscript({id,text,final:false});}},()=>{})
   .finally(()=>{this.draftTook=performance.now()-asked;if(this.draft===draft)this.draft=undefined;});
 }

 private endDraft(){
  this.draft?.abort();
  this.draft=undefined;
  this.drafted=0;
 }

 commit(silent=0){
  this.end(this.bytes-Math.min(this.bytes,Math.max(0,silent-KEPT_TAIL_BYTES)),true);
 }

 private end(cut:number,paused:boolean){
  const spoken:Frame[]=[],rest:Frame[]=[];
  let start=0;
  for(const frame of this.frames){
   const {pcm,at}=frame,inside=cut-start;
   if(inside>=pcm.length)spoken.push(frame);
   else if(inside<=0)rest.push(frame);
   else{
    spoken.push({pcm:pcm.subarray(0,inside),at:at-(pcm.length-inside)/BYTES_PER_MS});
    rest.push({pcm:pcm.subarray(inside),at});
   }
   start+=pcm.length;
  }
  this.frames=paused?[]:rest;
  this.bytes=paused?0:start-cut;
  this.upload(spoken,paused);
 }

 private upload(frames:Frame[],paused:boolean){
  this.endDraft();
  const [first]=frames,last=frames.at(-1);
  if(!last||this.lifetime.signal.aborted||this.retry||!this.options.leased())return;
  if(this.pending>=MAX_PENDING){this.fail('overloaded');return;}
  this.pending++;
  const pcm=joined(frames);
  for(let left=pcm.length/2;left>0;left-=RATE)this.options.onSamples(Math.min(left,RATE));
  const {id}=this,started=first.at-first.pcm.length/BYTES_PER_MS;
  this.id=this.next();
  const answer=this.transcribe(wav(pcm),pcm.length/2/RATE),before=this.previous;
  this.previous=(async()=>{
   try{
    const [text]=await Promise.all([answer,before]);
    if((text||this.shown===id)&&!this.lifetime.signal.aborted&&this.options.leased()){
     const now=performance.now();
     this.options.onTranscript({id,text,final:true},{startedMsAgo:now-started,endedMsAgo:now-last.at,paused});
    }
   }catch(error){this.fail(error instanceof Refused&&error.status===429?'capacity':'unavailable');}
   finally{this.pending--;}
  })();
 }

 private async transcribe(audio:Buffer,seconds:number){
  for(let attempt=0;;attempt++){
   try{
    const {server,onUpload}=this.options,text=await request(server,audio,this.lifetime.signal);
    onUpload(seconds);
    if(!echoes(text,server.prompt))return text;
    const plain=await request({...server,prompt:undefined},audio,this.lifetime.signal);
    onUpload(seconds);
    return plain;
   }
   catch(error){
    if(attempt||this.lifetime.signal.aborted||!(error instanceof Refused&&BUSY.has(error.status)))throw error;
    await new Promise(resolve=>{setTimeout(resolve,this.options.againMs??500).unref();});
   }
  }
 }

 private fail(status:CaptionStatus){
  if(this.lifetime.signal.aborted||this.retry)return;
  this.endDraft();
  this.frames=[];
  this.bytes=0;
  this.retry=setTimeout(()=>{this.retry=undefined;this.options.onRecovery();},this.options.retryMs()).unref();
  this.options.onFailure(status);
 }

 close(){
  this.lifetime.abort();
  this.endDraft();
  clearTimeout(this.retry);
  this.frames=[];
  this.bytes=0;
 }
}

class Refused extends Error {
 constructor(readonly status:number){super('Caption gateway refused a phrase: HTTP '+status);}
}

async function request(server:CaptionServer,audio:Buffer,signal:AbortSignal){
 const form=new FormData();
 form.set('model',server.model);
 if(server.language)form.set('language',server.language);
 if(server.prompt)form.set('prompt',server.prompt);
 form.set('file',new Blob([new Uint8Array(audio)],{type:'audio/wav'}),'speech.wav');
 const response=await fetch(server.url+'/audio/transcriptions',{
  method:'POST',headers:{authorization:'Bearer '+server.key()},body:form,redirect:'error',
  signal:AbortSignal.any([signal,AbortSignal.timeout(TIMEOUT_MS)]),
 });
 if(!response.ok){
  await response.body?.cancel();
  throw new Refused(response.status);
 }
 const answer:unknown=await response.json();
 if(!answer||typeof answer!=='object'||!('text' in answer)||typeof answer.text!=='string'||answer.text.length>8192)throw Error('Unreadable transcript');
 return answer.text.trim();
}
