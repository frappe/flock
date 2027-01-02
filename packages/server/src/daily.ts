import {randomUUID} from 'node:crypto';
import {AuthError,type Grant} from './auth.js';
const REACTIONS=new Set(['👍','👏','❤️','😂','🎉']);
function parseInput(value:unknown,code:string,message:string,allowed?:readonly string[]):Map<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new AuthError(code,message);
 const fields=new Map(Object.entries(value));
 if(allowed)for(const key of fields.keys())if(!allowed.includes(key))throw new AuthError(code,message);
 return fields;
}
function stringField(fields:Map<string,unknown>,key:string):string|undefined{
 const value=fields.get(key);
 return typeof value==='string'?value:undefined;
}
export class Daily {
 private messages:{id:string;connection:string;subject:string;time:number;text:string}[]=[];
 private rates=new Map<string,number[]>();
 private hands=new Map<string,{subject:string;endpoint:string;connection:string;time:number;order:number}>();
 private polls=new Map<string,{id:string;question:string;options:string[];subject:string;connection:string;time:number;closed:boolean;votes:Map<string,number>;tallies:number[]}>();
 private pinned:typeof this.messages[number]|null=null;
 private order=0;
 private revision=0;
 get activityRevision(){return this.revision;}
 private host(g:Grant){if(g.role_policy?!['host','cohost'].includes(g.role??''):!g.actions.includes('moderate_hands'))throw new AuthError('action_denied','Host or cohost required');}
 private pollView(p:NonNullable<ReturnType<typeof this.polls.get>>){const {votes:_votes,...view}=p;return {...view,options:[...p.options],tallies:[...p.tallies]};}
 private getPoll(fields:Map<string,unknown>){
  const pollId=stringField(fields,'poll');
  const poll=pollId?this.polls.get(pollId):undefined;
  if(!poll)throw new AuthError('invalid_poll','Unknown poll');
  return poll;
 }
 createPoll(g:Grant,raw:unknown){
  this.host(g);
  const b=parseInput(raw,'invalid_poll','Provide a question and 2–10 distinct options',['question','options']);
  const question=stringField(b,'question');
  const rawOptions=b.get('options');
  const options:string[]=[];
  if(Array.isArray(rawOptions)){
   for(const option of rawOptions){
    if(typeof option!=='string'||!option.trim()||Buffer.byteLength(option)>256){options.length=0;break;}
    options.push(option);
   }
  }
  if(!question || !question.trim() || Buffer.byteLength(question)>1024 || options.length<2 || options.length>10 || new Set(options).size!==options.length)throw new AuthError('invalid_poll','Provide a question and 2–10 distinct options');
  for(const poll of this.polls.values()){
   if(!poll.closed&&poll.subject===g.subject&&poll.question===question&&poll.options.length===options.length&&
      options.every((option,i)=>poll.options[i]===option))return this.pollView(poll);
  }
  this.limit(g,'poll',3,10000);
  if(this.polls.size>=20){const closed=[...this.polls.values()].find(p=>p.closed);if(!closed)throw new AuthError('poll_limit','Close a poll first');this.polls.delete(closed.id);}
  const poll={id:randomUUID(),question,options,subject:g.subject,connection:g.connection,time:Date.now(),closed:false,votes:new Map<string,number>(),tallies:options.map(()=>0)};
  this.revision++;
  this.polls.set(poll.id,poll);return this.pollView(poll);
 }
 votePoll(g:Grant,raw:unknown){
  const b=parseInput(raw,'invalid_poll','Unknown fields',['poll','option']);
  const poll=this.getPoll(b);
  if(poll.closed)throw new AuthError('poll_closed','Poll is closed');
  const option=b.get('option');
  if(typeof option!=='number'||!Number.isInteger(option)||option<0||option>=poll.options.length)throw new AuthError('invalid_option','Unknown option');
  const previous=poll.votes.get(g.subject);
  if(previous===option)return this.pollView(poll);
  this.limit(g,'vote',10,10000);
  this.revision++;
  if(previous!==undefined)poll.tallies[previous]--;
  poll.votes.set(g.subject,option);
  poll.tallies[option]++;
  return this.pollView(poll);
 }
 closePoll(g:Grant,raw:unknown){this.host(g);const poll=this.getPoll(parseInput(raw,'invalid_poll','Unknown fields',['poll']));if(poll.closed)return this.pollView(poll);this.limit(g,'close_poll',10,10000);this.revision++;poll.closed=true;return this.pollView(poll);}
 pinChat(g:Grant,raw:unknown){this.host(g);const b=parseInput(raw,'invalid_message','Unknown fields',['message']);const messageId=stringField(b,'message');const message=b.get('message')===null?null:messageId?this.messages.find(m=>m.id===messageId):undefined;if(message===undefined)throw new AuthError('invalid_message','Unknown message');if(message===this.pinned)return message;this.limit(g,'pin',10,10000);this.revision++;this.pinned=message;return message;}

 snapshot(){return {polls:[...this.polls.values()].map(p=>this.pollView(p)),pinned:this.pinned,messages:[...this.messages],hands:[...this.hands.values()].sort((a,b)=>a.order-b.order)};}
 private limit(g:Grant,kind:string,count:number,window:number){
  const now=performance.now();
  for(const [k,times] of this.rates){
   if(now-times[times.length-1]<10000)break;
   this.rates.delete(k);
  }
  const key=`${g.subject}\0${g.endpoint}\0${kind}`;
  let times=this.rates.get(key);
  if(times){
   let drop=0;
   while(drop<times.length&&now-times[drop]>=window)drop++;
   if(drop)times.splice(0,drop);
   if(times.length>=count)throw new AuthError('rate_limited',`Maximum ${count} ${kind} events per ${window/1000} seconds`);
   this.rates.delete(key);
  }else times=[];
  times.push(now);
  this.rates.set(key,times);
 }
 private key(g:Grant){return `${g.subject}\0${g.endpoint}`;}
 attach(g:Grant){const hand=this.hands.get(this.key(g));if(!hand||hand.connection===g.connection)return false;hand.connection=g.connection;return true;}
 forget(g:Grant){return this.hands.delete(this.key(g));}
 hand(g:Grant,raw:unknown){
  const b=parseInput(raw,'invalid_hand','Specify raised');
  const raised=b.get('raised');
  if(typeof raised!=='boolean')throw new AuthError('invalid_hand','Specify raised');
  let key=this.key(g);
  const connection=stringField(b,'connection');
  if(connection && connection!==g.connection){
   if(raised || !g.actions.includes('moderate_hands'))throw new AuthError('action_denied','Only hosts can lower another hand');
   const entry=[...this.hands.entries()].find(([,h])=>h.connection===connection);if(entry)key=entry[0];else return this.snapshot().hands;
  }
  if(this.hands.has(key)===raised)return this.snapshot().hands;
  this.limit(g,'hand',10,10000);
  this.revision++;
  if(raised)this.hands.set(key,{subject:g.subject,endpoint:g.endpoint,connection:g.connection,time:Date.now(),order:++this.order});
  else this.hands.delete(key);
  return this.snapshot().hands;
 }
 reaction(g:Grant,raw:unknown){
  const b=parseInput(raw,'invalid_reaction','Choose a supported reaction');
  const emoji=stringField(b,'emoji');
  if(!emoji||!REACTIONS.has(emoji))throw new AuthError('invalid_reaction','Choose a supported reaction');
  this.limit(g,'reaction',3,5000);
  const now=Date.now();
  return {connection:g.connection,subject:g.subject,emoji,time:now,expiresAt:now+3000};
 }
 chat(g:Grant,raw:unknown){
  const b=parseInput(raw,'invalid_message','Send nonempty text only',['text']);
  const text=stringField(b,'text');
  if(!text||!text.trim())throw new AuthError('invalid_message','Send nonempty text only');
  if(Buffer.byteLength(text,'utf8')>4096)throw new AuthError('message_too_large','Maximum chat size is 4096 UTF-8 bytes');
  this.limit(g,'chat',5,10000);
  const message={id:randomUUID(),connection:g.connection,subject:g.subject,time:Date.now(),text};
  this.messages.push(message);if(this.messages.length>100)this.messages.shift();return message;
 }
}
