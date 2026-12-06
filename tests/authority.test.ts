import {nodeControl} from './fixtures/node-control.js';
// This isolated control fixture uses a short execution lease so takeover is
// measured in seconds instead of a minute; production defaults stay 60 s/5 s.
const LEASE_SECONDS=2,SKEW_SECONDS=1;
const fixture=await nodeControl(import.meta.url,{env:{FLOCK_EXECUTION_LEASE_SECONDS:String(LEASE_SECONDS),FLOCK_EXECUTION_LEASE_SKEW_SECONDS:String(SKEW_SECONDS)}});
import {test} from 'node:test';
import {supervisorPids} from './fixtures/supervisor-process.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
function client(url:string) {
 const ws=new WebSocket(url); let id=0;
 const waits=new Map<number,(v:any)=>void>();
 ws.on('message',raw=>{const m=JSON.parse(raw.toString()); waits.get(m.id)?.(m);waits.delete(m.id);});
 return {ws,ready:new Promise<void>(r=>ws.once('open',r)),request:(method:string,data:any)=>new Promise<any>((r,j)=>{const n=++id;const timer=setTimeout(()=>j(new Error('timeout: '+method)),5000);waits.set(n,m=>{clearTimeout(timer);r(m);});ws.send(JSON.stringify({id:n,method,data}));})};
}
test('action grants, fresh reconnect, live renewal and typed moderation receipts',async()=>{
 const app=await start({port:7889,rtcPort:50098});const sockets:WebSocket[]=[];
 const secret=fixture.alpha.secret;
 const base='http://127.0.0.1:7889';
 const post=async(path:string,body:any)=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify(body)});return {status:r.status,...await r.json()};};
 try {
  for (const kind of ['remove_participant','ban_subject','end_room']) {
   const room='authority-'+randomUUID();
   const mint=(extra={})=>post('/v1/grants',{room,subject:'alice',...extra});
   const grant=await mint({actions:[]});const c=client(base.replace('http:','ws:')+'/signal');sockets.push(c.ws);await c.ready;
   assert.ok((await c.request('join',{...grant,protocol:1})).result);
   assert.equal((await c.request('produce',{kind:'audio'})).error.code,'action_denied');
   assert.equal((await c.request('consume',{})).error.code,'action_denied');
   const fresh=await mint({actions:[]});assert.equal((await c.request('renew',fresh)).result.renewed,true);
   assert.equal((await c.request('renew',fresh)).error.code,'grant_replayed');
   // Fresh grant replaces the old attachment, including its transports.
   const next=await mint(); const d=client(base.replace('http:','ws:')+'/signal');sockets.push(d.ws);await d.ready;
   const replaced=new Promise<string>(r=>c.ws.once('close',(_,reason)=>r(reason.toString())));
   assert.ok((await d.request('join',{...next,protocol:1})).result);
   assert.equal(await replaced,'attachment_replaced');
   const closed=new Promise<string>(r=>d.ws.once('close',(_,reason)=>r(reason.toString())));
   const operation_id=randomUUID(); const command={kind,room,subject:'alice',operation_id};
   assert.equal((await post('/v1/moderation',command)).accepted,true);
   assert.equal((await post('/v1/moderation',command)).accepted,true);
   assert.equal((await post('/v1/moderation',{...command,subject:'other'})).code,'operation_conflict');
   assert.equal(await closed,kind);
   let result:any;
   for(let i=0;i<30;i++) { result=await (await fetch(base+'/v1/operations/'+operation_id,{headers:{authorization:`Bearer ${secret}`}})).json();if(result.enforcement.delivered_at)break;await new Promise(r=>setTimeout(r,100)); }
   assert.equal(result.status,'accepted');assert.ok(result.enforcement.enforcement_receipt);
   if(kind==='ban_subject')assert.equal((await mint()).code,'subject_banned');
   if(kind==='end_room')assert.equal((await mint()).code,'room_ended');
  }
 }finally {for(const ws of sockets)ws.terminate();await app.close();}
});

test('gateway restart mid-call refuses replacement before margin and rejoins after it', {timeout:30000}, async()=>{
 const {spawn}=await import('node:child_process');
 const {once}=await import('node:events');
 const secret=fixture.alpha.secret;
 let port=0,base='';
 let child:any;
 const sockets:WebSocket[]=[];
 const launch=async()=>{
  child=spawn(process.execPath,['packages/server/dist/index.js','--fixture-ports'],{env:{...process.env,SERVER_PORT:String(port),RTC_PORT:'50097',FLOCK_TEST_NATIVE_LEASE_MS:String(LEASE_SECONDS*1000)},stdio:['ignore','pipe','pipe']});
  child.stderr.pipe(process.stderr);
  await new Promise<void>((resolve,reject)=>{let output='';child.stdout.on('data',(s:Buffer)=>{output+=s;const ready=output.match(/Flock signaling ready on (\{[^\n]+\}); UDP/);if(ready){port=JSON.parse(ready[1]).port;base=`http://127.0.0.1:${port}`;resolve();}});child.once('exit',()=>reject(new Error('gateway exited')));});
 };
 const room='restart-'+randomUUID();
 const join=async()=>{
  const grant=await (await fetch(base+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject:'restart'})})).json();
  const c=client(base.replace('http:','ws:')+'/signal');sockets.push(c.ws);await c.ready;
  return {c,grant};
 };
 try {
  await launch(); const first=await join();
  const started=Date.now();
  assert.ok((await first.c.request('join',first.grant)).result);
  const leasedAt=Date.now();
  assert.ok((await first.c.request('createTransport',{direction:'send'})).result);
  const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  await launch();const refused=await join();
  const closed=new Promise<string>(r=>refused.c.ws.once('close',(_,reason)=>r(reason.toString())));
  void refused.c.request('join',refused.grant).catch(()=>{});
  assert.equal(await closed,'replacement_unavailable');
  // Still inside the execution lease, so a fresh owner cannot take over yet.
  await new Promise(r=>setTimeout(r,Math.max(0,leasedAt+(LEASE_SECONDS*1000)-Date.now())));
  const inside=await join();
  const insideClosed=new Promise<string>(r=>inside.c.ws.once('close',(_,reason)=>r(reason.toString())));
  void inside.c.request('join',inside.grant).catch(()=>{});
  assert.equal(await insideClosed,'replacement_unavailable');
  // After lease plus skew the same replacement is accepted.
  await new Promise(r=>setTimeout(r,Math.max(0,leasedAt+(LEASE_SECONDS+SKEW_SECONDS+0.5)*1000-Date.now())));
  console.log('restart recovery after',Date.now()-started);
  const recovered=await join();assert.ok((await recovered.c.request('join',recovered.grant)).result);
 } finally {
  for(const ws of sockets)ws.terminate();
  if(child && child.exitCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}
 }
});

test('supervisor exit closes active authority and refuses admission and renewal', {timeout:15000}, async()=>{
 const {once}=await import('node:events');
 const existing=new Set(supervisorPids());
 const app=await start({port:0,rtcPort:50098});
 const sockets:WebSocket[]=[];
 const port=(app.server.address() as {port:number}).port;
 const base='http://127.0.0.1:'+port;
 const room='supervisor-'+randomUUID();
 const mint=async(subject:string)=> (await fetch(base+'/v1/grants',{method:'POST',
  headers:{authorization:`Bearer ${fixture.alpha.secret}`},
  body:JSON.stringify({room,subject})})).json();
 try{
  const member=client(base.replace('http:','ws:')+'/signal');sockets.push(member.ws);
  await member.ready;
  assert.ok((await member.request('join',{...await mint('member'),protocol:1})).result);
  assert.ok((await member.request('createTransport',{direction:'send'})).result);
  const renewed=await member.request('renew',await mint('member'));
  assert.equal(renewed.result?.renewed,true,renewed.error?.code+': '+renewed.error?.message);
  const fresh=await mint('new-member');
  const supervisor=supervisorPids().find(pid=>!existing.has(pid));
  assert.ok(supervisor);
  const closed=once(member.ws,'close');
  process.kill(supervisor,'SIGKILL');
  const [code,reason]=await closed;
  assert.equal(code,4003);
  assert.equal(reason.toString(),'replacement_unavailable');
  assert.equal((await fetch(base+'/health')).status,503);
  const newcomer=client(base.replace('http:','ws:')+'/signal');sockets.push(newcomer.ws);
  await newcomer.ready;
  assert.equal((await newcomer.request('join',{...fresh,protocol:1})).error?.code,'replacement_unavailable');
  assert.equal((await newcomer.request('renew',fresh)).error?.code,'replacement_unavailable');
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});
