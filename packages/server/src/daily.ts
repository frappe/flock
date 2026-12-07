import {randomUUID} from 'node:crypto';
import {AuthError,type Grant} from './auth.js';
export class Daily {
 private messages:{id:string;connection:string;subject:string;time:number;text:string}[]=[];
 private rates=new Map<string,number[]>();
 private hands=new Map<string,{subject:string;endpoint:string;connection:string;time:number;order:number}>();
 private polls=new Map<string,{id:string;question:string;options:string[];subject:string;connection:string;time:number;closed:boolean;votes:Map<string,number>}>();
 private pinned:typeof this.messages[number]|null=null;
 private order=0;
 private host(g:Grant){if(g.role_policy?!['host','cohost'].includes(g.role??''):!g.actions.includes('moderate_hands'))throw new AuthError('action_denied','Host or cohost required');}
 private pollView(p:NonNullable<ReturnType<typeof this.polls.get>>){const {votes,...view}=p;return {...view,options:[...p.options],tallies:p.options.map((_,i)=>[...votes.values()].filter(v=>v===i).length)};}
 createPoll(g:Grant,b:any){
  this.host(g);
  if(Object.keys(b).some(k=>!['question','options'].includes(k)) || typeof b.question!=='string' || !b.question.trim() || Buffer.byteLength(b.question)>1024 || !Array.isArray(b.options) || b.options.length<2 || b.options.length>10 || b.options.some((o:any)=>typeof o!=='string'||!o.trim()||Buffer.byteLength(o)>256) || new Set(b.options).size!==b.options.length)throw new AuthError('invalid_poll','Provide a question and 2–10 distinct options');
  this.limit(g,'poll',3,10000);
  if(this.polls.size>=20){const closed=[...this.polls.values()].find(p=>p.closed);if(!closed)throw new AuthError('poll_limit','Close a poll first');this.polls.delete(closed.id);}
  const poll={id:randomUUID(),question:b.question,options:[...b.options] as string[],subject:g.subject,connection:g.connection,time:Date.now(),closed:false,votes:new Map<string,number>()};
  this.polls.set(poll.id,poll);return this.pollView(poll);
 }
 votePoll(g:Grant,b:any){
  if(Object.keys(b).some(k=>!['poll','option'].includes(k)))throw new AuthError('invalid_poll','Unknown fields');
  const poll=this.polls.get(b.poll);if(!poll)throw new AuthError('invalid_poll','Unknown poll');
  if(poll.closed)throw new AuthError('poll_closed','Poll is closed');
  if(!Number.isInteger(b.option)||b.option<0||b.option>=poll.options.length)throw new AuthError('invalid_option','Unknown option');
  this.limit(g,'vote',10,10000);poll.votes.set(g.subject,b.option);return this.pollView(poll);
 }
 closePoll(g:Grant,b:any){this.host(g);if(Object.keys(b).some(k=>k!=='poll'))throw new AuthError('invalid_poll','Unknown fields');const poll=this.polls.get(b.poll);if(!poll)throw new AuthError('invalid_poll','Unknown poll');this.limit(g,'close_poll',10,10000);poll.closed=true;return this.pollView(poll);}
 pinChat(g:Grant,b:any){this.host(g);if(Object.keys(b).some(k=>k!=='message'))throw new AuthError('invalid_message','Unknown fields');const message=b.message===null?null:this.messages.find(m=>m.id===b.message);if(message===undefined)throw new AuthError('invalid_message','Unknown message');this.limit(g,'pin',10,10000);this.pinned=message;return message;}

 snapshot(){return {polls:[...this.polls.values()].map(p=>this.pollView(p)),pinned:this.pinned,messages:[...this.messages],hands:[...this.hands.values()].sort((a,b)=>a.order-b.order)};}
 private limit(g:Grant,kind:string,count:number,window:number){
  for(const [key,times] of this.rates)if(!times.some(t=>Date.now()-t<10000))this.rates.delete(key);
  const key=JSON.stringify([g.subject,g.endpoint,kind]),now=Date.now();
  const times=(this.rates.get(key)??[]).filter(t=>now-t<window);
  if(times.length>=count)throw new AuthError('rate_limited',`Maximum ${count} ${kind} events per ${window/1000} seconds`);
  times.push(now);this.rates.set(key,times);
 }
 private key(g:Grant){return JSON.stringify([g.subject,g.endpoint]);}
 attach(g:Grant){const hand=this.hands.get(this.key(g));if(hand)hand.connection=g.connection;}
 forget(g:Grant){return this.hands.delete(this.key(g));}
 hand(g:Grant,b:any){
  if(typeof b.raised!=='boolean')throw new AuthError('invalid_hand','Specify raised');
  let key=this.key(g);
  if(b.connection && b.connection!==g.connection){
   if(b.raised || !g.actions.includes('moderate_hands'))throw new AuthError('action_denied','Only hosts can lower another hand');
   const entry=[...this.hands.entries()].find(([,h])=>h.connection===b.connection);if(entry)key=entry[0];else return this.snapshot().hands;
  }
  this.limit(g,'hand',10,10000);
  if(b.raised){if(!this.hands.has(key))this.hands.set(key,{subject:g.subject,endpoint:g.endpoint,connection:g.connection,time:Date.now(),order:++this.order});}
  else this.hands.delete(key);
  return this.snapshot().hands;
 }
 reaction(g:Grant,b:any){
  if(!['👍','👏','❤️','😂','🎉'].includes(b.emoji))throw new AuthError('invalid_reaction','Choose a supported reaction');
  this.limit(g,'reaction',3,5000);
  return {connection:g.connection,subject:g.subject,emoji:b.emoji,time:Date.now(),expiresAt:Date.now()+3000};
 }
 chat(g:Grant,b:any){
  if(Object.keys(b).some(k=>k!=='text')||typeof b.text!=='string'||!b.text.trim())throw new AuthError('invalid_message','Send nonempty text only');
  if(Buffer.byteLength(b.text,'utf8')>4096)throw new AuthError('message_too_large','Maximum chat size is 4096 UTF-8 bytes');
  this.limit(g,'chat',5,10000);
  const message={id:randomUUID(),connection:g.connection,subject:g.subject,time:Date.now(),text:b.text};
  this.messages.push(message);if(this.messages.length>100)this.messages.shift();return message;
 }
}
