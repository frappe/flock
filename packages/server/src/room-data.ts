import {randomUUID} from 'node:crypto';
import {AuthError,type Grant} from './auth.js';
export type DataValue = null|boolean|number|string|DataValue[]|{[key:string]:DataValue};
export type DataPolicy={mode:'append'|'state';write:'all'|'host'|'self';history?:number;maxLength?:number;values?:DataValue[];once?:boolean;guestWrite?:boolean;presence?:boolean;closed?:boolean};
export type DataEntry={sequence:number;id:string;time:number;subject:string;connection:string;channel:string;key?:string;value:DataValue;clientId?:string;target?:string};
export type DataDelta={sequence:number;entry?:DataEntry;policy?:{channel:string;value:DataPolicy};deleted?:{channel:string;key:string}};
export type DataWrite={channel:string;value:DataValue;key?:string;clientId?:string;target?:string;remove?:boolean};
export class RoomData {
 private sequence=0;
 private channels=new Map<string,{policy:DataPolicy;entries:DataEntry[]}>();
 private deltas:DataDelta[]=[];
 private rates=new Map<string,{at:number;count:number}>();
 private authorize(g:Grant,action:string){if(g.exp<=Date.now()/1000||!g.actions.includes(action))throw new AuthError('action_denied','Room data access denied');}
 private host(g:Grant){this.authorize(g,'manage_data');if(!['host','cohost'].includes(g.role??''))throw new AuthError('action_denied','Host or cohost required');}
 private name(s:unknown):asserts s is string {if(typeof s!=='string'||! /^[a-zA-Z0-9_-]{1,80}$/.test(s))throw new AuthError('invalid_data','Invalid data identity');}
 private record(delta:Omit<DataDelta,'sequence'>){const d={...delta,sequence:++this.sequence};this.deltas.push(d);if(this.deltas.length>512)this.deltas.shift();return structuredClone(d);}
 configure(g:Grant,channel:string,policy:DataPolicy){
  this.host(g);this.name(channel);
  const policyFlags: readonly (keyof DataPolicy)[] = ['once','guestWrite','closed','presence'];
  if(!policy||Object.keys(policy).some(k=>!['mode','write','history','maxLength','values','once','guestWrite','closed','presence'].includes(k))||!['append','state'].includes(policy.mode)||!['all','host','self'].includes(policy.write)||!Number.isInteger(policy.history??200)||(policy.history??200)<1||(policy.history??200)>200||!Number.isInteger(policy.maxLength??2000)||(policy.maxLength??2000)<1||(policy.maxLength??2000)>8192||policyFlags.some(k=>k in policy&&typeof policy[k]!=='boolean')||policy.values!==undefined&&(!Array.isArray(policy.values)||policy.values.length>32)||Buffer.byteLength(JSON.stringify(policy))>8192)throw new AuthError('invalid_data','Invalid channel policy');
  const old=this.channels.get(channel);
  if(!old&&this.channels.size>=32)throw new AuthError('data_limit','Channel limit');
  if(old&&old.policy.mode!==policy.mode)throw new AuthError('invalid_data','Channel mode is immutable');
  if(Buffer.byteLength(JSON.stringify(Array.from(this.channels.entries()).flatMap(([name,c])=>name!==channel?[c.policy]:[])))+Buffer.byteLength(JSON.stringify(policy))>16384)throw new AuthError('data_limit','Room policy capacity reached');
  this.limit(g);this.channels.set(channel,{policy:structuredClone(policy),entries:old?.entries.slice(-(policy.history??200))??[]});
  return this.record({policy:{channel,value:policy}});
 }
 private limit(g:Grant){
  const now=Date.now();for(const [key,r]of this.rates)if(now-r.at>=10000)this.rates.delete(key);
  const key=g.subject,r=this.rates.get(key)??{at:now,count:0};
  if(r.count>=30)throw new AuthError('rate_limited','Maximum 30 room data mutations per ten seconds');
  if(!this.rates.has(key)&&this.rates.size>=4096)throw new AuthError('rate_limited','Room mutation limit');
  r.count++;this.rates.set(key,r);
 }
 write(g:Grant,b:DataWrite):DataEntry{
  this.authorize(g,'send_data');
  if(!b||Object.keys(b).some(k=>!['channel','key','value','clientId','target','remove'].includes(k)))throw new AuthError('invalid_data','Unknown data fields');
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
   if(p.values&&!p.values.some(v=>JSON.stringify(v)===encoded))throw new AuthError('invalid_data','Value is not allowed');
  }
  if(b.clientId&&p.mode==='append'){
   const prior=this.deltas.find(d=>d.entry?.subject===g.subject&&d.entry?.clientId===b.clientId)?.entry;
   if(prior){if(prior.channel!==b.channel||prior.target!==b.target||JSON.stringify(prior.value)!==JSON.stringify(b.value))throw new AuthError('data_conflict','Client ID reused with different content');return structuredClone(prior);}
  }
  const index=key===undefined?-1:channel.entries.findIndex(e=>e.key===key);
  if(p.once&&index>=0)throw new AuthError('data_conflict','Subject has already written');
  if(p.mode==='state'&&index<0&&channel.entries.length>=(p.history??200)&&!b.remove)throw new AuthError('data_limit','State capacity reached');
  const maxBytes=p.write==='host'?98304:98304-16384;
  const projectedBytes=(entries:DataEntry[])=>Buffer.byteLength(JSON.stringify(entries))+Buffer.byteLength(JSON.stringify(b.value))+1024;
  if(!b.remove){
   const otherEntries=[...this.channels.entries()].flatMap(([name,c])=>name===b.channel?c.entries.filter(e=>!(key!==undefined&&e.key===key)):c.entries);
   let evictCount=0;
   if(p.mode==='append'&&projectedBytes(otherEntries)>maxBytes){
    const keep=channel.entries.slice();
    const rest=[...this.channels.entries()].flatMap(([name,c])=>name===b.channel?[]:c.entries);
    while(keep.length>0&&projectedBytes([...rest,...keep])>maxBytes){keep.shift();evictCount++;}
    if(projectedBytes([...rest,...keep])>maxBytes)throw new AuthError('data_limit','Room state capacity reached');
   }else if(projectedBytes(otherEntries)>maxBytes){
    throw new AuthError('data_limit','Room state capacity reached');
   }
   this.limit(g);
   if(evictCount>0)channel.entries.splice(0,evictCount);
  }else{
   this.limit(g);
  }
  const entry:DataEntry={sequence:this.sequence+1,id:randomUUID(),time:Date.now(),subject:g.subject,connection:g.connection,channel:b.channel,value:structuredClone(b.value??null)};
  if(key!==undefined)entry.key=key;
  if(b.clientId)entry.clientId=b.clientId;
  if(b.target)entry.target=b.target;
  if(b.remove){if(index>=0)channel.entries.splice(index,1);this.record({deleted:{channel:b.channel,key:key!}});}
  else {if(index>=0)channel.entries.splice(index,1);channel.entries.push(entry);if(channel.entries.length>(p.history??200))channel.entries.shift();this.record({entry});}
  return structuredClone(entry);
 }
 depart(g:Grant){let changed=false;for(const [channel,c] of this.channels)if(c.policy.presence&&c.policy.write==='self'){const before=c.entries.length;c.entries=c.entries.filter(e=>e.key!==g.subject);if(c.entries.length!==before){this.record({deleted:{channel,key:g.subject}});changed=true;}}return changed;}
 requiresHostWrite(g:Grant,b:DataWrite):boolean{
  if(!b||typeof b.channel!=='string')return false;
  const channel=this.channels.get(b.channel);
  if(!channel)return false;
  if(channel.policy.write==='host')return true;
  return channel.policy.mode==='state'&&channel.policy.write==='self'&&b.remove===true&&b.key!==undefined&&b.key!==g.subject;
 }
 private visible(g:Grant,e:DataEntry){return !e.target||e.target===g.subject||e.subject===g.subject;}
 snapshot(g:Grant){this.authorize(g,'read_data');return structuredClone({sequence:this.sequence,channels:[...this.channels].map(([channel,c])=>({channel,policy:c.policy,entries:c.entries.filter(e=>this.visible(g,e))}))});}
 replay(g:Grant,sequence:number){
  this.authorize(g,'read_data');if(!Number.isSafeInteger(sequence)||sequence<Math.max(0,this.sequence-this.deltas.length)||sequence>this.sequence)throw new AuthError('data_reset','Fresh snapshot required');
  const page=this.deltas.filter(d=>d.sequence>sequence).slice(0,16);return structuredClone({sequence:page.at(-1)?.sequence??sequence,more:(page.at(-1)?.sequence??sequence)<this.sequence,deltas:page.map(d=>d.entry&&!this.visible(g,d.entry)?{sequence:d.sequence}:d)});
 }
}
