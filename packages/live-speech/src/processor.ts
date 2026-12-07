import {WebSocket,type RawData} from 'ws';
import type {CaptionText, CaptionStatus, SpeechHints} from '@flock/processing-protocol';
type RealtimeEvent={
 type?:unknown;
 session?:{expires_at?:unknown};
 error?:{code?:unknown;message?:unknown};
 item_id?:unknown;
 transcript?:unknown;
 delta?:unknown;
};
function rawText(raw:RawData){
 if(Buffer.isBuffer(raw))return raw.toString('utf8');
 if(Array.isArray(raw))return Buffer.concat(raw).toString('utf8');
 return Buffer.from(raw).toString('utf8');
}
function parseRealtimeEvent(raw:RawData):RealtimeEvent|undefined{
 const value:unknown=JSON.parse(rawText(raw));
 if(!value||typeof value!=='object'||Array.isArray(value))return undefined;
 return value;
}
export type ProcessorOptions={url:string;key:string;language?:string;hints:()=>SpeechHints;onTranscript:(event:CaptionText)=>void;onStatus:(status:CaptionStatus)=>void;onSamples:(samples:number)=>void;pingMs?:number;timeoutMs?:number;maxBufferedBytes?:number};
export class CaptionProcessor {
 private socket?:WebSocket;
 private ready=false;
 private lifetime=new AbortController();
 private hintKey?:string;
 private closed=false;
 private bytes=0;
 private commits:NodeJS.Timeout[]=[];
 private sessionExpiry=3590000;
 private text=new Map<string,string>();
 private timers=new Set<NodeJS.Timeout>();
 private rejectConnect?:(error:Error)=>void;
 constructor(private options:ProcessorOptions){}
 private timer(fn:()=>void,ms:number){const t=setTimeout(()=>{this.timers.delete(t);fn();},ms);t.unref();this.timers.add(t);return t;}
 async connect(){
  if(this.closed||this.socket)throw Error('Processor attempt already used');
  this.options.onStatus('connecting');
  const base=new URL(this.options.url);base.protocol=base.protocol==='wss:'?'https:':base.protocol==='ws:'?'http:':base.protocol;base.pathname='/health';base.search='';
  let ping=false;
  try{const health=await fetch(base,{redirect:'error',signal:AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(this.options.timeoutMs??5000)])});if(!health.ok)throw Error('health');ping=health.headers.get('X-STT-Session-Ping')==='1';await health.body?.cancel();}catch{this.fail('unavailable');throw Error('Caption server unavailable');}
  if(this.closed)throw Error('Processor closed');
  base.protocol=base.protocol==='https:'?'wss:':'ws:';base.pathname='/v1/realtime';
  return new Promise<void>((resolve,reject)=>{
   this.rejectConnect=reject;
   const ws=this.socket=new WebSocket(base,{headers:{Authorization:`Bearer ${this.options.key}`},maxPayload:65536,handshakeTimeout:this.options.timeoutMs??5000});
   const timeout=this.timer(()=>this.fail('unavailable'),this.options.timeoutMs??5000);
   ws.on('error',()=>this.fail('unavailable'));
   ws.on('unexpected-response',(_,response)=>{response.resume();this.fail(response.statusCode===429?'capacity':'unavailable');});
   ws.on('close',(code)=>{if(!this.closed)this.fail(code===1013?'capacity':code===1000?'expired':'unavailable');});
   ws.on('message',raw=>{
    if(this.closed)return;
    let e:RealtimeEvent|undefined;try{e=parseRealtimeEvent(raw);}catch{this.fail('unavailable');return;}
    if(!e){this.fail('unavailable');return;}
    if(e.type==='session.created'){
     const expiresAt=e.session?.expires_at;
     if(typeof expiresAt==='number'&&Number.isFinite(expiresAt))this.sessionExpiry=Math.max(1,Math.min(3590000,expiresAt*1000-Date.now()));
     this.updateHints();
    }
    else if(e.type==='session.updated'){
     if(this.ready)return;
     clearTimeout(timeout);this.timers.delete(timeout);this.ready=true;this.rejectConnect=undefined;this.options.onStatus('ready');resolve();
     if(ping){const keepalive=()=>{if(!this.closed){this.send({type:'session.ping'});this.timer(keepalive,this.options.pingMs??15000);}};this.timer(keepalive,this.options.pingMs??15000);}
     this.timer(()=>this.fail('expired'),this.sessionExpiry);
    }else if(e.type==='error')this.fail(/capacity|max_streams|overload/i.test(String(e.error?.code)+' '+String(e.error?.message))?'capacity':/expir/i.test(String(e.error?.code))?'expired':'unavailable');
    else if(e.type==='input_audio_buffer.committed'){const timer=this.commits.shift();if(timer){clearTimeout(timer);this.timers.delete(timer);}}
    else if(typeof e.item_id==='string'&&e.item_id.length<=128){
     if(e.type==='conversation.item.input_audio_transcription.failed'){this.fail('unavailable');return;}
     const final=e.type==='conversation.item.input_audio_transcription.completed';
     if(!final&&e.type!=='conversation.item.input_audio_transcription.delta')return;
     const transcript=typeof e.transcript==='string'?e.transcript:undefined;
     const delta=typeof e.delta==='string'?e.delta:'';
     const text=final?transcript??this.text.get(e.item_id)??'':(this.text.get(e.item_id)??'')+delta;
     if(text.length>8192||(!this.text.has(e.item_id)&&this.text.size>=8)){this.fail('overloaded');return;}
     if(final)this.text.delete(e.item_id);else this.text.set(e.item_id,text);
     this.options.onTranscript({id:e.item_id,text,final});
    }
   });
  });
 }
 private updateHints(){
  const hints=this.options.hints(),key=JSON.stringify(hints);
  if(key===this.hintKey)return true;
  if(!this.send({type:'session.update',session:{type:'transcription',audio:{input:{format:{type:'audio/pcm',rate:24000},transcription:{model:'nemotron-3.5-asr-streaming-0.6b',language:this.options.language??'auto',...hints},turn_detection:null}}}}))return false;
  this.hintKey=key;
  return true;
 }
 private send(event:unknown){
  const ws=this.socket;
  if(this.closed||ws?.readyState!==WebSocket.OPEN)return false;
  if(ws.bufferedAmount>(this.options.maxBufferedBytes??96000)){this.fail('overloaded');return false;}
  ws.send(JSON.stringify(event),error=>{if(error)this.fail('unavailable');});return true;
 }
 append(pcm:Buffer){
  if(!this.ready||this.closed||!pcm.length)return false;
  if(pcm.length%2||pcm.length>48000){this.fail('overloaded');return false;}
  if(this.bytes+pcm.length>2880000)this.commit();
  if(!this.bytes&&!this.updateHints())return false;
  if(!this.send({type:'input_audio_buffer.append',audio:pcm.toString('base64')}))return false;
  this.bytes+=pcm.length;this.options.onSamples(pcm.length/2);return true;
 }
 commit(){
  if(!this.bytes)return;
  if(this.commits.length>=8){this.fail('overloaded');return;}
  if(this.send({type:'input_audio_buffer.commit'})){this.bytes=0;this.commits.push(this.timer(()=>this.fail('unavailable'),30000));}
 }
 private fail(status:CaptionStatus){if(this.closed)return;this.options.onStatus(status);this.close();}
 close(){if(this.closed)return;this.closed=true;this.ready=false;this.lifetime.abort();for(const t of this.timers)clearTimeout(t);this.timers.clear();this.commits=[];this.text.clear();this.rejectConnect?.(Error('Caption processor connection failed'));this.rejectConnect=undefined;this.socket?.terminate();}
}
