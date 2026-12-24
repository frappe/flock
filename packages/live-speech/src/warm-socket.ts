import {connect as netConnect,isIP,type Socket} from 'node:net';
import {connect as tlsConnect} from 'node:tls';

export class WarmSocket {
 private readonly secure:boolean;
 private readonly host:string;
 private readonly port:number;
 private holders=0;
 private socket?:Socket;
 private ready=false;
 private detach=()=>{};
 private timer?:NodeJS.Timeout;
 constructor(url:string,private options:{maxAgeMs?:number;retryMs?:number;timeoutMs?:number}={}){
  const {protocol,hostname,port}=new URL(url);
  this.secure=protocol==='https:';
  this.host=hostname.replace(/^\[|\]$/g,'');
  this.port=Number(port)||(this.secure?443:80);
 }

 hold(){
  let held=true;
  if(++this.holders===1)this.open();
  return ()=>{
   if(!held)return;
   held=false;
   if(!--this.holders)this.drop();
  };
 }

 take(){
  const {socket,ready}=this;
  if(!socket||!ready||socket.destroyed||!socket.writable||socket.readableLength)return undefined;
  this.detach();
  socket.ref();
  this.socket=undefined;
  this.ready=false;
  if(this.holders)this.open();
  return socket;
 }

 private open(){
  clearTimeout(this.timer);
  const target={host:this.host,port:this.port};
  const socket:Socket=this.socket=this.secure
   ?tlsConnect({...target,...(!isIP(this.host)&&{servername:this.host})})
   :netConnect(target);
  const lost=()=>{
   if(this.socket!==socket)return;
   this.drop();
   if(this.holders)this.timer=setTimeout(()=>this.open(),this.options.retryMs??5000).unref();
  };
  socket.setNoDelay(true);
  socket.setTimeout(this.options.timeoutMs??5000);
  const connected=()=>{
   socket.setTimeout(0);
   if(this.socket!==socket)return;
   this.ready=true;
   socket.unref();
   this.timer=setTimeout(()=>{this.drop();if(this.holders)this.open();},this.options.maxAgeMs??30000).unref();
  };
  const connect=this.secure?'secureConnect':'connect',losses=['error','close','end','data','timeout'];
  socket.once(connect,connected);
  for(const event of losses)socket.on(event,lost);
  this.detach=()=>{
   socket.off(connect,connected);
   for(const event of losses)socket.off(event,lost);
  };
 }

 private drop(){
  clearTimeout(this.timer);
  const {socket}=this;
  this.socket=undefined;
  this.ready=false;
  if(!socket)return;
  this.detach();
  socket.on('error',()=>{});
  socket.destroy();
 }
}
