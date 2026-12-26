import type {Socket} from 'node:net';
import {WebSocket,type RawData} from 'ws';
import type {CaptionText, CaptionStatus, SpeechHints} from '@flock/processing-protocol';
import type {CaptionServer} from './config.js';
import type {WarmSocket} from './warm-socket.js';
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
type ProcessorOptions={server:CaptionServer;warm?:Pick<WarmSocket,'take'>;hints:()=>SpeechHints;onTranscript:(event:CaptionText)=>void;onStatus:(status:CaptionStatus)=>void;onSamples:(samples:number)=>void;onSettled?:()=>void;onDisconnect?:(connectedMs:number)=>void;timeoutMs?:number;maxBufferedBytes?:number};
export class CaptionProcessor {
 private socket?:WebSocket;
 private ready=false;
 private hintKey?:string;
 private closed=false;
 private bytes=0;
 private commits:NodeJS.Timeout[]=[];
 private openedAt?:number;
 connectedMs=0;
 private sessionExpiry=3590000;
 private text=new Map<string,string>();
 private timers=new Set<NodeJS.Timeout>();
 private rejectConnect?:(error:Error)=>void;
 constructor(private options:ProcessorOptions){}
 private timer(fn:()=>void,ms:number){const t=setTimeout(()=>{this.timers.delete(t);fn();},ms);t.unref();this.timers.add(t);return t;}
 async connect(){
  if(this.closed||this.socket)throw Error('Processor attempt already used');
  this.options.onStatus('connecting');
  const {server}=this.options;
  const address=new URL(server.url+'/realtime');
  address.protocol=address.protocol==='https:'?'wss:':'ws:';
  address.searchParams.set('intent','transcription');
  address.searchParams.set('model',server.model);
  return new Promise<void>((resolve,reject)=>{
   this.rejectConnect=reject;
   const timeoutMs=this.options.timeoutMs??5000;
   const timeout=this.timer(()=>this.fail('unavailable'),timeoutMs);
   const open=(reused?:Socket)=>{
    const ws=this.socket=new WebSocket(address,{headers:{Authorization:`Bearer ${server.key()}`},maxPayload:65536,handshakeTimeout:timeoutMs,...(reused&&{createConnection:()=>reused})});
    ws.on('open',()=>{this.openedAt=performance.now();});
    ws.on('error',()=>{
     if(this.closed||this.socket!==ws)return;
     if(!reused||this.openedAt!==undefined){this.fail('unavailable');return;}
     try{open();}catch{this.fail('unavailable');}
    });
    ws.on('unexpected-response',(_,response)=>{response.resume();console.error('Caption gateway refused a session: HTTP '+response.statusCode);this.fail(response.statusCode===429?'capacity':'unavailable');});
    ws.on('close',(code)=>{if(!this.closed&&this.socket===ws)this.fail(code===1013?'capacity':code===1000?'expired':'unavailable');});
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
      this.timer(()=>this.fail('expired'),this.sessionExpiry);
     }else if(e.type==='error')this.fail(/capacity|max_streams|overload/i.test(String(e.error?.code)+' '+String(e.error?.message))?'capacity':/expir/i.test(String(e.error?.code))?'expired':'unavailable');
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
      if(final)this.settle();
     }
    });
   };
   open(this.options.warm?.take());
  });
 }
 private settle(){
  const timer=this.commits.shift();
  if(timer){clearTimeout(timer);this.timers.delete(timer);}
  if(!this.closed&&!this.commits.length&&!this.bytes)this.options.onSettled?.();
 }
 private updateHints(){
  const hints=this.options.hints(),key=JSON.stringify(hints);
  if(key===this.hintKey)return true;
  if(!this.send({type:'session.update',session:{type:'transcription',audio:{input:{format:{type:'audio/pcm',rate:24000},transcription:{language:this.options.server.language,...hints},turn_detection:null}}}}))return false;
  this.hintKey=key;
  return true;
 }
 private send(event:unknown){
  const ws=this.socket;
  if(this.closed||ws?.readyState!==WebSocket.OPEN)return false;
  if(ws.bufferedAmount>(this.options.maxBufferedBytes??1048576)){this.fail('overloaded');return false;}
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
 private fail(status:CaptionStatus){if(this.closed)return;this.close();this.options.onStatus(status);}
 close(){if(this.closed)return;this.closed=true;this.ready=false;if(this.openedAt!==undefined){this.connectedMs=performance.now()-this.openedAt;this.options.onDisconnect?.(this.connectedMs);}for(const t of this.timers)clearTimeout(t);this.timers.clear();this.commits=[];this.text.clear();this.rejectConnect?.(Error('Caption processor connection failed'));this.rejectConnect=undefined;this.socket?.terminate();}
}
