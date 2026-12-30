import {AuthError} from '../auth.js';
import type {SpokenPhrase} from '../transcription/captioned.js';
import type {CaptionStatus,CaptionText} from '@flock/processing-protocol';

type Speaker={connection:string;subject:string;displayName:string};
export type CaptionSource={id:string;speaker:()=>Speaker|undefined};
export type CaptionEvent=
 | {type:'subscription';enabled:boolean}
 | {type:'status';producerId:string;status:CaptionStatus}
 | {type:'text';caption:CaptionText&Speaker&{producerId:string}};
export type CaptionEvents={spoken?:(phrase:SpokenPhrase)=>void;text:(value:CaptionText)=>void;status:(value:CaptionStatus)=>void};
type Subscription={stop:()=>void;status:CaptionStatus};
type Options<S>={
 encrypted?:boolean;
 available?:boolean;
 sources:()=>Iterable<S>;
 authorized:(connection:string)=>boolean;
 deliver:(connection:string,event:CaptionEvent)=>void;
 process:(source:S,events:CaptionEvents)=>()=>void;
 demand?:(enabled:boolean)=>void;
};

export function selectCaptionSources<T extends {producerId:string}>(
 all:readonly T[],
 activeIds:readonly string[],
 lastActive:ReadonlyMap<string,number>,
 limit:number,
):T[]{
 if(all.length<=limit)return [...all];
 if(limit<=0)return [];
 const byId=new Map<string,T>();
 for(const item of all)if(!byId.has(item.producerId))byId.set(item.producerId,item);
 const selected:T[]=[];
 const picked=new Set<string>();
 const take=(item:T)=>{
  if(selected.length>=limit||picked.has(item.producerId))return;
  picked.add(item.producerId);
  selected.push(item);
 };
 for(const id of activeIds){const item=byId.get(id);if(item)take(item);}
 if(selected.length<limit){
  const recent=all.filter(item=>!picked.has(item.producerId)&&lastActive.has(item.producerId));
  recent.sort((a,b)=>(lastActive.get(b.producerId)??0)-(lastActive.get(a.producerId)??0));
  for(const item of recent)take(item);
 }
 if(selected.length<limit){
  for(const item of all)take(item);
 }
 return selected;
}

export function withMutedSources<T>(speaking:readonly T[],known:readonly T[],mutedAt:(source:T)=>number,limit:number):T[]{
 const muted=known.filter(source=>!speaking.includes(source)).sort((a,b)=>mutedAt(b)-mutedAt(a));
 return [...speaking,...muted.slice(0,Math.max(0,limit-1-speaking.length))];
}

export class CaptionRoom<S extends CaptionSource> {
 private subscribers=new Set<string>();
 private streams=new Map<string,Subscription>();
 private timer?:NodeJS.Timeout;
 private closed=false;

 constructor(private options:Options<S>){}

 toggle(connection:string,enabled:boolean){
  if(this.closed||!this.options.authorized(connection))throw new AuthError('action_denied','use_captions');
  if(enabled&&this.options.encrypted)throw new AuthError('captions_encrypted','Captions are unavailable in encrypted sessions');
  if(enabled&&this.options.available===false)throw new AuthError('captions_unavailable','Caption processing is unavailable');
  if(this.subscribers.has(connection)===enabled)return {enabled};
  if(enabled){
   const first=!this.subscribers.size;
   this.subscribers.add(connection);
   if(first)this.options.demand?.(true);
   this.options.deliver(connection,{type:'subscription',enabled:true});
   for(const [producerId,stream] of this.streams)this.options.deliver(connection,{type:'status',producerId,status:stream.status});
   this.timer??=setInterval(()=>this.reconcile(),500).unref();
  }else this.remove(connection);
  this.reconcile();
  return {enabled};
 }

 remove(connection:string,notify=true){
  if(!this.subscribers.delete(connection))return;
  if(notify)this.options.deliver(connection,{type:'subscription',enabled:false});
  if(!this.subscribers.size){
   clearInterval(this.timer);this.timer=undefined;
   this.options.demand?.(false);
   for(const id of this.streams.keys())this.stop(id);
  }
 }

 authorityChanged(connection:string){
  if(!this.options.authorized(connection))this.remove(connection);
 }

 hasAuthorizedSubscribers(){
  for(const id of this.subscribers)if(this.options.authorized(id))return true;
  return false;
 }

 reconcile(){
  for(const connection of this.subscribers)this.authorityChanged(connection);
  if(!this.subscribers.size)return;
  const desired=new Map<string,S>();
  for(const source of this.options.sources())if(source.speaker())desired.set(source.id,source);
  for(const id of this.streams.keys())if(!desired.has(id))this.stop(id,true);
  for(const [id,source] of desired){
   if(!this.subscribers.size)break;
   if(!this.streams.has(id))this.start(source);
  }
 }

 private start(source:S){
  const {id}=source;
  const stream:Subscription={status:'connecting',stop:()=>{}};
  this.streams.set(id,stream);
  const status=(value:CaptionStatus)=>{
   if(this.streams.get(id)!==stream)return;
   stream.status=value;
   this.broadcast({type:'status',producerId:id,status:value});
  };
  status('connecting');
  if(this.streams.get(id)!==stream)return;
  try{
   stream.stop=this.options.process(source,{
    status,
    text:value=>{
     if(this.streams.get(id)!==stream)return;
     const speaker=source.speaker();
     if(speaker)this.broadcast({type:'text',caption:{...value,...speaker,producerId:id}});
    },
   });
  }catch{status('unavailable');}
 }

 private broadcast(event:CaptionEvent){
  for(const connection of this.subscribers){
   this.authorityChanged(connection);
   if(this.subscribers.has(connection))this.options.deliver(connection,event);
  }
 }

 private stop(id:string,notify=false){
  const stream=this.streams.get(id);
  if(!stream)return;
  this.streams.delete(id);
  stream.stop();
  if(notify)this.broadcast({type:'status',producerId:id,status:'closed'});
 }

 close(){
  this.closed=true;
  for(const connection of this.subscribers)this.remove(connection,false);
 }
}
