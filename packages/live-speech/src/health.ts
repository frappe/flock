import type {CaptionServer} from './config.js';

export class CaptionHealth {
 private listeners=new Set<()=>void>();
 private state?:boolean;
 private failures=0;
 private timer?:NodeJS.Timeout;
 private flight?:AbortController;
 constructor(private server:CaptionServer,private options:{intervalMs?:number;retryMs?:number;timeoutMs?:number}={}){}

 get available(){return this.state;}

 subscribe(listener:()=>void){
  this.listeners.add(listener);
  if(this.listeners.size===1)void this.check();
  return ()=>{
   if(!this.listeners.delete(listener)||this.listeners.size)return;
   clearTimeout(this.timer);
   this.flight?.abort();
   this.flight=undefined;
   this.state=undefined;
   this.failures=0;
  };
 }

 refresh(){
  if(!this.listeners.size)return;
  clearTimeout(this.timer);
  this.flight?.abort();
  void this.check();
 }

 private async check(){
  const flight=this.flight=new AbortController();
  const healthy=await this.probe(flight.signal);
  if(this.flight!==flight)return;
  this.failures=healthy?0:this.failures+1;
  const state=healthy||(this.state===true&&this.failures<2);
  this.timer=setTimeout(()=>void this.check(),healthy?this.options.intervalMs??10000:this.options.retryMs??3000).unref();
  if(state===this.state)return;
  this.state=state;
  for(const listener of this.listeners)listener();
 }

 private async probe(signal:AbortSignal){
  try{
   const response=await fetch(this.server.url+'/models',{
    headers:{authorization:'Bearer '+this.server.key()},redirect:'error',
    signal:AbortSignal.any([signal,AbortSignal.timeout(this.options.timeoutMs??5000)]),
   });
   if(!response.ok){await response.body?.cancel();return false;}
   const body:unknown=await response.json();
   return !!body&&typeof body==='object'&&'data' in body&&Array.isArray(body.data)
    &&body.data.some((entry:unknown)=>!!entry&&typeof entry==='object'&&'id' in entry&&entry.id===this.server.model);
  }catch{return false;}
 }
}
