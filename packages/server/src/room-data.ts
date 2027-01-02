import {isDeepStrictEqual} from 'node:util';
import {randomUUID} from 'node:crypto';
import {AuthError,type Grant} from './auth.js';
export type DataValue = null|boolean|number|string|DataValue[]|{[key:string]:DataValue};
export type DataPolicy={mode:'append'|'state';write:'all'|'host'|'self';history?:number;maxLength?:number;values?:DataValue[];once?:boolean;guestWrite?:boolean;presence?:boolean;closed?:boolean};
export type DataEntry={sequence:number;id:string;time:number;subject:string;connection:string;channel:string;key?:string;value:DataValue;clientId?:string;target?:string};
export type DataDelta={sequence:number;entry?:DataEntry;policy?:{channel:string;value:DataPolicy};deleted?:{channel:string;key:string}};
export type DataWrite={channel:string;value:DataValue;key?:string;clientId?:string;target?:string;remove?:boolean};
const cloneValue=(v:DataValue):DataValue=>v!==null&&typeof v==='object'?structuredClone(v):v;
const cloneEntry=(e:DataEntry):DataEntry=>({...e,value:cloneValue(e.value)});
const WRITE_FIELDS=new Set(['channel','key','value','clientId','target','remove']);
const POLICY_FIELDS=new Set(['mode','write','history','maxLength','values','once','guestWrite','closed','presence']);
export class RoomData {
 private sequence=0;
 get revision(){return this.sequence;}
 private channels=new Map<string,{configured:number;policy:DataPolicy;entries:DataEntry[];encodedValues?:Set<string>}>();
 private entryBytes=new WeakMap<DataEntry,number>();
 private totalBytes=0;
 private deltas:(DataDelta|undefined)[]=[];
 private deltaHead=0;
 private clientIds=new Map<string,DataEntry[]>();
 private rates=new Map<string,{at:number;count:number}>();
 private authorize(g:Grant,action:string){if(g.exp<=Date.now()/1000||!g.actions.includes(action))throw new AuthError('action_denied','Room data access denied');}
 private host(g:Grant){this.authorize(g,'manage_data');if(!['host','cohost'].includes(g.role??''))throw new AuthError('action_denied','Host or cohost required');}
 private name(s:unknown):asserts s is string {if(typeof s!=='string'||! /^[a-zA-Z0-9_-]{1,80}$/.test(s))throw new AuthError('invalid_data','Invalid data identity');}
 private sizeOf(entry:DataEntry):number{let bytes=this.entryBytes.get(entry);if(bytes===undefined){bytes=Buffer.byteLength(JSON.stringify(entry))+1;this.entryBytes.set(entry,bytes);}return bytes;}
 private dropEntry(entry:DataEntry){this.totalBytes=Math.max(0,this.totalBytes-this.sizeOf(entry));}
 private addEntry(entry:DataEntry){this.totalBytes+=this.sizeOf(entry);}
 private pushDelta(delta:Omit<DataDelta,'sequence'>):DataDelta{
  const d={...delta,sequence:++this.sequence};
  this.deltas.push(d);
  if(d.entry?.clientId){
   const ck=`${d.entry.subject}\0${d.entry.clientId}`;
   const list=this.clientIds.get(ck);
   if(list)list.push(d.entry);
   else this.clientIds.set(ck,[d.entry]);
  }
  if(this.deltas.length-this.deltaHead>512){
   const dropped=this.deltas[this.deltaHead];
   this.deltas[this.deltaHead]=undefined;
   this.deltaHead++;
   if(dropped?.entry?.clientId){
    const ck=`${dropped.entry.subject}\0${dropped.entry.clientId}`;
    const list=this.clientIds.get(ck);
    if(list&&list[0]===dropped.entry){
     list.shift();
     if(list.length===0)this.clientIds.delete(ck);
    }
   }
   if(this.deltaHead>=256){this.deltas=this.deltas.slice(this.deltaHead);this.deltaHead=0;}
  }
  return d;
 }
 private record(delta:Omit<DataDelta,'sequence'>){return structuredClone(this.pushDelta(delta));}
 configure(g:Grant,channel:string,policy:DataPolicy){
  this.host(g);this.name(channel);
  const policyFlags: readonly (keyof DataPolicy)[] = ['once','guestWrite','closed','presence'];
  let badPolicyKey=false;
  if(policy&&typeof policy==='object')for(const k in policy)if(Object.hasOwn(policy,k)&&!POLICY_FIELDS.has(k)){badPolicyKey=true;break;}
  if(!policy||badPolicyKey||!['append','state'].includes(policy.mode)||!['all','host','self'].includes(policy.write)||!Number.isInteger(policy.history??200)||(policy.history??200)<1||(policy.history??200)>200||!Number.isInteger(policy.maxLength??2000)||(policy.maxLength??2000)<1||(policy.maxLength??2000)>8192||policyFlags.some(k=>k in policy&&typeof policy[k]!=='boolean')||policy.values!==undefined&&(!Array.isArray(policy.values)||policy.values.length>32)||Buffer.byteLength(JSON.stringify(policy))>8192)throw new AuthError('invalid_data','Invalid channel policy');
  const old=this.channels.get(channel);
  if(old&&isDeepStrictEqual(old.policy,policy))return {sequence:old.configured,policy:{channel,value:structuredClone(policy)}};
  if(!old&&this.channels.size>=32)throw new AuthError('data_limit','Channel limit');
  if(old&&old.policy.mode!==policy.mode)throw new AuthError('invalid_data','Channel mode is immutable');
  if(Buffer.byteLength(JSON.stringify(Array.from(this.channels.entries()).flatMap(([name,c])=>name!==channel?[c.policy]:[])))+Buffer.byteLength(JSON.stringify(policy))>16384)throw new AuthError('data_limit','Room policy capacity reached');
  this.limit(g);
  const keepLimit=policy.history??200;
  const trimmed=old?old.entries.slice(0,Math.max(0,old.entries.length-keepLimit)):[];
  for(const dropped of trimmed)this.dropEntry(dropped);
  const encodedValues=policy.values?new Set(policy.values.map(v=>JSON.stringify(v))):undefined;
  this.channels.set(channel,{configured:this.sequence+1,policy:structuredClone(policy),entries:old?.entries.slice(-keepLimit)??[],encodedValues});
  return this.record({policy:{channel,value:policy}});
 }
 private limit(g:Grant){
  const now=performance.now();
  for(const [k,r] of this.rates){
   if(now-r.at<10000)break;
   this.rates.delete(k);
  }
  const key=g.subject,existing=this.rates.get(key);
  if(existing){
   if(existing.count>=30)throw new AuthError('rate_limited','Maximum 30 room data mutations per ten seconds');
   existing.count++;
   return;
  }
  if(this.rates.size>=4096)throw new AuthError('rate_limited','Room mutation limit');
  this.rates.set(key,{at:now,count:1});
 }
 write(g:Grant,b:DataWrite):DataEntry{
  this.authorize(g,'send_data');
  if(!b||typeof b!=='object')throw new AuthError('invalid_data','Unknown data fields');
  for(const k in b)if(Object.hasOwn(b,k)&&!WRITE_FIELDS.has(k))throw new AuthError('invalid_data','Unknown data fields');
  if(b.remove!==undefined&&typeof b.remove!=='boolean')throw new AuthError('invalid_data','Invalid remove flag');
  if(b.target!==undefined&&(b.key!==undefined||b.remove))throw new AuthError('invalid_data','Targeted delivery requires append');
  this.name(b.channel);if(b.clientId!==undefined)this.name(b.clientId);if(b.target!==undefined)this.name(b.target);
  const channel=this.channels.get(b.channel);if(!channel)throw new AuthError('invalid_data','Channel not configured');
  if(b.target!==undefined&&channel.policy.mode!=='append')throw new AuthError('invalid_data','Targeted delivery requires append');
  const p=channel.policy,isHost=g.actions.includes('manage_data')&&['host','cohost'].includes(g.role??'');
  if(p.closed||p.write==='host'&&!isHost||g.role==='guest'&&!p.guestWrite)throw new AuthError('action_denied','Channel write denied');
  let key=b.key;
  if(p.mode==='state'){
   if(p.write==='self')key=key??g.subject;
   this.name(key);
   if(p.write==='self'&&key!==g.subject&&(!isHost||!b.remove))throw new AuthError('action_denied','Only hosts may remove another subject state');
  }else if(key!==undefined||b.remove)throw new AuthError('invalid_data','Append channel has no keys');
  if(b.remove&&p.once)throw new AuthError('action_denied','Write-once state cannot be removed');
  if(!b.remove){
   let encoded:string;try{encoded=JSON.stringify(b.value);}catch{throw new AuthError('invalid_data','JSON value required');}
   if(encoded===undefined||Buffer.byteLength(encoded)>8192||typeof b.value==='string'&&b.value.length>(p.maxLength??2000)||typeof b.value==='string'&&!b.value.trim())throw new AuthError('invalid_data','Data value exceeds channel bounds');
   if(channel.encodedValues&&!channel.encodedValues.has(encoded))throw new AuthError('invalid_data','Value is not allowed');
  }
  if(b.clientId&&p.mode==='append'){
   const prior=this.clientIds.get(`${g.subject}\0${b.clientId}`)?.[0];
   if(prior){if(prior.channel!==b.channel||prior.target!==b.target||JSON.stringify(prior.value)!==JSON.stringify(b.value))throw new AuthError('data_conflict','Client ID reused with different content');return structuredClone(prior);}
  }
  const index=key===undefined?-1:channel.entries.findIndex(e=>e.key===key);
  const existing=channel.entries[index];
  if(existing&&!b.remove&&existing.subject===g.subject&&existing.connection===g.connection&&existing.clientId===b.clientId&&isDeepStrictEqual(existing.value,b.value))
   return structuredClone(existing);
  if(p.once&&index>=0)throw new AuthError('data_conflict','Subject has already written');
  if(p.mode==='state'&&index<0&&channel.entries.length>=(p.history??200)&&!b.remove)throw new AuthError('data_limit','State capacity reached');
  this.limit(g);
  const entry:DataEntry={sequence:this.sequence+1,id:randomUUID(),time:Date.now(),subject:g.subject,connection:g.connection,channel:b.channel,value:cloneValue(b.value??null)};
  if(key!==undefined)entry.key=key;
  if(b.clientId)entry.clientId=b.clientId;
  if(b.target)entry.target=b.target;
  if(!b.remove){
   const maxBytes=p.write==='host'?98304:98304-16384;
   const replacedBytes=index>=0?this.sizeOf(channel.entries[index]!):0;
   const shiftCandidate=p.mode==='append'&&channel.entries.length>=(p.history??200)?this.sizeOf(channel.entries[0]!):0;
   const nextBytes=this.totalBytes-replacedBytes-shiftCandidate+this.sizeOf(entry)+1024;
   if(nextBytes>maxBytes)throw new AuthError('data_limit','Room state capacity reached');
  }
  if(b.remove){
   if(index>=0){const [removed]=channel.entries.splice(index,1);if(removed)this.dropEntry(removed);}
   this.pushDelta({deleted:{channel:b.channel,key:key!}});
  }else{
   if(index>=0){const [removed]=channel.entries.splice(index,1);if(removed)this.dropEntry(removed);}
   channel.entries.push(entry);this.addEntry(entry);
   if(channel.entries.length>(p.history??200)){const dropped=channel.entries.shift();if(dropped)this.dropEntry(dropped);}
   this.pushDelta({entry});
  }
  return cloneEntry(entry);
 }
 depart(g:Grant){let changed=false;for(const [channel,c] of this.channels)if(c.policy.presence&&c.policy.write==='self'){const kept:DataEntry[]=[];for(const e of c.entries){if(e.key===g.subject)this.dropEntry(e);else kept.push(e);}if(kept.length!==c.entries.length){c.entries=kept;this.pushDelta({deleted:{channel,key:g.subject}});changed=true;}}return changed;}
 requiresHostWrite(g:Grant,b:DataWrite):boolean{
  if(!b||typeof b.channel!=='string')return false;
  const channel=this.channels.get(b.channel);
  if(!channel)return false;
  if(channel.policy.write==='host')return true;
  return channel.policy.mode==='state'&&channel.policy.write==='self'&&Boolean(b.remove)&&b.key!==undefined&&b.key!==g.subject;
 }
 private visible(g:Grant,e:DataEntry){return !e.target||e.target===g.subject||e.subject===g.subject;}
 snapshot(g:Grant){this.authorize(g,'read_data');return structuredClone({sequence:this.sequence,channels:[...this.channels].map(([channel,c])=>({channel,policy:c.policy,entries:c.entries.filter(e=>this.visible(g,e))}))});}
 replay(g:Grant,sequence:number){
  const len=this.deltas.length-this.deltaHead;
  this.authorize(g,'read_data');if(!Number.isSafeInteger(sequence)||sequence<Math.max(0,this.sequence-len)||sequence>this.sequence)throw new AuthError('data_reset','Fresh snapshot required');
  const oldest=len?this.deltas[this.deltaHead]!.sequence:this.sequence+1;
  const start=this.deltaHead+Math.max(0,sequence-oldest+1);
  const end=Math.min(this.deltas.length,start+16);
  const deltas:DataDelta[]=[];
  for(let i=start;i<end;i++){
   const d=this.deltas[i]!;
   deltas.push(d.entry&&!this.visible(g,d.entry)?{sequence:d.sequence}:d);
  }
  const lastSeq=end>start?this.deltas[end-1]!.sequence:sequence;
  return structuredClone({sequence:lastSeq,more:lastSeq<this.sequence,deltas});
 }
}
