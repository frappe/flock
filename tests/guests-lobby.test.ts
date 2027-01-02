import {nodeControl} from './fixtures/node-control.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {Call} from '../packages/core/src/index.js';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
const fixture=await nodeControl(import.meta.url);
test('restricted lobby fences media, denies stale decisions and permits live cohost admission',async()=>{
 const app=await start({port:0,rtcPort:50651});
 const base='http://127.0.0.1:'+(app.server.address() as any).port,room='lobby-'+randomUUID(),sockets:WebSocket[]=[];
 const issue=async(subject:string,extra:any={})=>(await fetch(base+'/v1/grants',{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify({room,subject,...extra})})).json();
 async function socket(){const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));let id=0;return {ws,rpc:(method:string,data:any={})=>new Promise<any>((resolve,reject)=>{const key=++id,t=setTimeout(()=>reject(Error(method+' timeout')),5000);const on=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===key){clearTimeout(t);ws.off('message',on);resolve(m);}};ws.on('message',on);ws.send(JSON.stringify({id:key,method,data}));})};}
 try{
  assert.equal(typeof new Call().lobbySnapshot,'function');
  const host=await socket(),hg=await issue('host',{role:'host',meeting_type:'restricted'});
  assert.ok((await host.rpc('join',hg)).result);
  const guest=await socket(),gg=await issue('guest',{role:'guest',display_name:'Visitor'});
  const pushed=new Promise<any>(resolve=>host.ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.event==='lobbyChanged')resolve(m);}));
  const waiting=await guest.rpc('enterLobby',gg);assert.equal(waiting.result?.status,'waiting');
  for(const method of ['join','createTransport','consume','rosterSnapshot','dailySnapshot','sendChat']){
   const reply=await guest.rpc(method,method==='join'?gg:{});assert.ok(reply.error,method+' must reject');
  }
  assert.equal((await guest.rpc('decideLobby',{decision:'admit',role:'host'})).error.code,'not_joined');
  await Promise.race([pushed,new Promise((_,reject)=>setTimeout(()=>reject(Error('waiting list was not pushed')),1000))]);
  const snapshot=(await host.rpc('lobbySnapshot')).result;assert.equal(snapshot.waiting.length,1);assert.equal(snapshot.waiting[0].name,'Visitor');
  const target=snapshot.waiting[0];
  assert.ok((await host.rpc('decideLobby',{decision:'deny',entries:[target],operation_id:randomUUID()})).result);
  assert.equal((await host.rpc('decideLobby',{decision:'admit',entries:[target],operation_id:randomUUID()})).error.code,'stale_lobby');
  assert.equal((await guest.rpc('enterLobby',gg)).error.code,'lobby_denied');
  const member=await socket(),mg=await issue('member');await member.rpc('enterLobby',mg);
  const pending=(await host.rpc('lobbySnapshot')).result.waiting;
  assert.ok((await host.rpc('decideLobby',{decision:'admit',entries:pending,operation_id:randomUUID()})).result);
  const joined=(await member.rpc('join',mg)).result;assert.ok(joined);
  assert.ok((await host.rpc('setRole',{subject:'member',role:'cohost',operation_id:randomUUID()})).result);
  assert.ok((await member.rpc('lobbySnapshot')).result);
  const policy=async()=>{const response=await fetch(base+'/v1/rooms/policy',{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify({room,session:hg.session})});assert.equal(response.status,200);return response.json();};
  assert.equal((await policy()).roles.member,'cohost');
  const manage=async(actor:string,action:string,extra:any={})=>fetch(base+'/v1/rooms/manage',{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify({room,session:hg.session,actor,action,operation_id:randomUUID(),...extra})});
  assert.equal((await manage('member','snapshot')).status,200);
  await host.rpc('setRole',{subject:'member',role:'member',operation_id:randomUUID()});
  assert.equal((await policy()).roles.member,'member');
  assert.equal((await manage('member','snapshot')).status,403);
  const denied:[string,unknown][]=[['lobbySnapshot',{}],['decideLobby',{decision:'admit',entries:[],operation_id:randomUUID()}],['moderateParticipant',{subject:'other',kind:'ban_subject',operation_id:randomUUID()}]];
  for(const [method,data] of denied)assert.equal((await member.rpc(method,data)).error.code,'action_denied');
  await host.rpc('setRole',{subject:'member',role:'cohost',operation_id:randomUUID()});
  const other=await socket(),og=await issue('other',{role:'guest'});await other.rpc('enterLobby',og);
  assert.ok((await member.rpc('decideLobby',{decision:'admit',entries:(await member.rpc('lobbySnapshot')).result.waiting,operation_id:randomUUID()})).result);
  assert.ok((await other.rpc('join',og)).result);
  assert.equal((await other.rpc('lobbySnapshot')).error.code,'action_denied');
  assert.equal((await other.rpc('moderateParticipant',{subject:'host',kind:'ban_subject',role:'host',operation_id:randomUUID()})).error.code,'action_denied');
  const banned=await socket(),bg=await issue('banned',{role:'guest'});await banned.rpc('enterLobby',bg);
  const banEntry=(await host.rpc('lobbySnapshot')).result.waiting;
  assert.ok((await host.rpc('moderateParticipant',{subject:'banned',kind:'ban_subject',operation_id:randomUUID()})).result);
  assert.equal((await host.rpc('decideLobby',{decision:'admit',entries:banEntry,operation_id:randomUUID()})).error.code,'subject_banned');

  const packed=new Call();
  try{
   await packed.connect(base.replace('http:','ws:')+'/signal');
   const grant=await issue('packed',{actions:[]});
   const entered=new Promise<void>(resolve=>{packed.onAdmission=state=>{if(state.status==='waiting')resolve();};});
   const joining=packed.join(grant);await entered;
   assert.equal(packed.state,'connected');assert.equal(packed.admission?.status,'waiting');
   const entries=(await member.rpc('lobbySnapshot')).result.waiting;
   await member.rpc('decideLobby',{decision:'admit',entries,operation_id:randomUUID()});
   await joining;assert.equal(packed.state,'joined');assert.equal(packed.admission?.role,'member');
   await host.rpc('setRole',{subject:'packed',role:'cohost',operation_id:randomUUID()});
   assert.ok(await packed.lobbySnapshot());
  }finally{await packed.leave();}

  assert.equal((await host.rpc('setRole',{subject:'other',role:'cohost',operation_id:randomUUID()})).error.code,'action_denied');
  const renewed=await issue('other',{role:'guest'});
  assert.ok((await other.rpc('renew',renewed)).result,'admitted guest must renew without returning to the lobby');

  const five=[];for(let i=0;i<5;i++){const participant=await socket(),grant=await issue('batch'+i);await participant.rpc('enterLobby',grant);five.push({participant,grant});}
  const batch=(await host.rpc('lobbySnapshot')).result.waiting;assert.equal(batch.length,5);
  assert.ok((await host.rpc('decideLobby',{decision:'admit',entries:batch,operation_id:randomUUID()})).result);
  for(const {participant,grant} of five)assert.ok((await participant.rpc('join',grant)).result);
  const leaving=await socket(),lg=await issue('leaving');await leaving.rpc('enterLobby',lg);
  const closed=new Promise(r=>leaving.ws.once('close',r));leaving.ws.close();await closed;
  for(let attempt=0;attempt<20;attempt++){const current=(await host.rpc('lobbySnapshot')).result.waiting;if(!current.length)break;await new Promise(r=>setTimeout(r,25));}
  assert.equal((await host.rpc('lobbySnapshot')).result.waiting.length,0);

 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});

test('removal revokes retained admission until a host explicitly approves reentry',async()=>{
 const app=await start({port:0,rtcPort:50652});
 const base='http://127.0.0.1:'+(app.server.address() as any).port,room='readmit-'+randomUUID(),sockets:WebSocket[]=[];
 const post=async(path:string,body:any)=>fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify({room,...body})});
 const issue=async(subject:string,extra:any={})=>(await post('/v1/grants',{subject,...extra})).json();
 async function socket(){const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));let id=0;return {rpc:(method:string,data:any)=>new Promise<any>((resolve,reject)=>{const key=++id,t=setTimeout(()=>reject(Error(method+' timeout')),5000);const on=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===key){clearTimeout(t);ws.off('message',on);resolve(m);}};ws.on('message',on);ws.send(JSON.stringify({id:key,method,data}));})};}
 try{
  const host=await socket(),hg=await issue('host',{role:'host',meeting_type:'restricted'});
  assert.ok((await host.rpc('join',hg)).result);
  const member=await socket(),mg=await issue('member',{approved:true});assert.ok((await member.rpc('join',mg)).result);
  const session=hg.session;
  assert.equal((await post('/v1/moderation',{session,subject:'member',kind:'remove_participant',operation_id:randomUUID()})).status,200);
  const policy=await (await post('/v1/rooms/policy',{session})).json();
  assert.equal(policy.approved.includes('member'),false,'removed membership must not be restored by policy projection');
  const fresh=await issue('member',{approved:false,endpoint:randomUUID()}),returning=await socket();
  assert.equal((await returning.rpc('enterLobby',fresh)).result.status,'waiting');
  assert.equal((await post('/v1/rooms/manage',{session,actor:'host',action:'approve',subject:'member',operation_id:randomUUID()})).status,200);
  assert.equal((await returning.rpc('enterLobby',fresh)).result.status,'admitted');
  assert.ok((await returning.rpc('join',fresh)).result);
  assert.equal((await post('/v1/rooms/manage',{session,actor:'member',action:'approve',subject:'member',operation_id:randomUUID()})).status,403);
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});
