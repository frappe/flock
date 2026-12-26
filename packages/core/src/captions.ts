export type Caption=Readonly<{
 id:string;text:string;final:boolean;producerId:string;connection:string;subject:string;displayName:string;
}>;
export type CaptionStatus='connecting'|'ready'|'unavailable'|'capacity'|'overloaded'|'expired'|'closed';
export type CaptionEvent=
 | Readonly<{type:'subscription';enabled:boolean}>
 | Readonly<{type:'status';producerId:string;status:CaptionStatus}>
 | Readonly<{type:'text';caption:Caption}>;
export type CaptionsState=Readonly<{
 enabled:boolean;
 items:readonly Caption[];
 sources:Readonly<Record<string,CaptionStatus>>;
}>;
export const CAPTIONS_OFF:CaptionsState=Object.freeze({
 enabled:false,items:Object.freeze([]),sources:Object.freeze({}),
});

const CAPTION_STATUSES:ReadonlySet<string>=new Set<CaptionStatus>(['connecting','ready','unavailable','capacity','overloaded','expired','closed']);
const FORBIDDEN_KEYS=new Set(['__proto__','constructor','prototype']);

export function applyCaptionEvent(state:CaptionsState,event:CaptionEvent):CaptionsState{
 if(event.type==='subscription')return event.enabled?Object.freeze({...state,enabled:true}):CAPTIONS_OFF;
 if(!state.enabled)return state;
 if(event.type==='text'){
  if(!event.caption||typeof event.caption.id!=='string')return state;
  const items=state.items.filter(c=>c.id!==event.caption.id);
  return Object.freeze({...state,items:Object.freeze([...items,Object.freeze({...event.caption})].slice(-32))});
 }
 if(!event.producerId||FORBIDDEN_KEYS.has(event.producerId)||!CAPTION_STATUSES.has(event.status))return state;
 const sources:Record<string,CaptionStatus>={};
 for(const [key,value] of Object.entries(state.sources)){
  if(!FORBIDDEN_KEYS.has(key))Object.defineProperty(sources,key,{value,enumerable:true,writable:true,configurable:true});
 }
 if(event.status==='closed')delete sources[event.producerId];
 else Object.defineProperty(sources,event.producerId,{value:event.status,enumerable:true,writable:true,configurable:true});
 const interrupted=event.status!=='connecting'&&event.status!=='ready';
 const items=interrupted?Object.freeze(state.items.filter(c=>c.producerId!==event.producerId||c.final)):state.items;
 return Object.freeze({...state,items,sources:Object.freeze(sources)});
}
