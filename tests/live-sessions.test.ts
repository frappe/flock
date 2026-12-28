import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('public session ensure and grant issuance reject unsupported E2EE', {timeout:20000}, async(t)=>{
 const app=await start({port:0,rtcPort:50137});
 t.after(()=>app.close());
 const base=`http://127.0.0.1:${(app.server.address() as {port:number}).port}`;
 const post=async(path:string,body:Record<string,unknown>)=>{
  const response=await fetch(base+path,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json()};
 };
 for(const path of ['/v1/sessions/ensure','/v1/grants'])await t.test(path,async()=>{
  const room='e2ee-'+randomUUID();
  const request={room,subject:'alice',operation_id:randomUUID()};
  const rejectFlag=async()=>{
   const denied=await post(path,{...request,e2ee_required:true});
   assert.equal(denied.body.code,'e2ee_unsupported');
   assert.equal(denied.status,422);
  };
  await rejectFlag();
  assert.equal((await post('/v1/sessions/get',{room})).status,404);
  assert.equal((await post(path,{...request,e2ee_required:'true'})).body.code,'invalid_request');
  const accepted=await post(path,{...request,e2ee_required:false});
  assert.equal(accepted.status,200);
  await rejectFlag();
  const selected=await post(path,{...request,operation_id:randomUUID()});
  assert.equal(selected.body.session,accepted.body.session);
  const ended=await post('/v1/sessions/end',{room,session:accepted.body.session,operation_id:randomUUID()});
  assert.equal(ended.status,200);
  await rejectFlag();
  assert.equal((await post('/v1/sessions/get',{room})).body.status,'ended');
 });
});

test('public lifecycle ends native owner, rejoins same room with distinct authority and rejects stale proofs', {timeout:20000}, async()=>{
 const app=await start({port:0,rtcPort:50138});
 const base=`http://127.0.0.1:${(app.server.address() as any).port}`;
 const sockets:WebSocket[]=[];
 const post=async(path:string,b:any)=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(b)});return {...await r.json(),httpStatus:r.status};};
 const room='lifecycle-'+randomUUID();
 const request={room,operation_id:'ensure'};
 const join=async(grant:any)=>{
  const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);
  await new Promise<void>(r=>ws.once('open',r));
  const result=new Promise<any>(r=>{const receive=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===1){ws.off('message',receive);r(m);}};ws.on('message',receive);});
  ws.send(JSON.stringify({id:1,method:'join',data:{...grant,protocol:1}}));return {ws,response:await result};
 };
 try{
  const [first,duplicate]=await Promise.all([post('/v1/sessions/ensure',request),post('/v1/sessions/ensure',request)]);
  assert.deepEqual(first,duplicate);
  assert.equal((await post('/v1/sessions/ensure',{...request,room:'other'})).code,'operation_conflict');
  const mint=(selected:any,subject='alice')=>post('/v1/grants',{room,subject,session:selected.session,incarnation:selected.incarnation});
  const grant=await mint(first);const stale=await mint(first,'bob');
  const live=await join(grant);assert.ok(live.response.result,JSON.stringify(live.response));assert.equal(live.response.result.session,first.session);
  const closed=new Promise<string>(r=>live.ws.once('close',(_,reason)=>r(String(reason))));
  const end={room,session:first.session,operation_id:'end'};
  const [ended,again]=await Promise.all([post('/v1/sessions/end',end),post('/v1/sessions/end',{...end,operation_id:'end-again'})]);
  assert.equal(ended.httpStatus,200);
  assert.deepEqual(again,ended);
  assert.equal(await closed,'end_session');
  let second:any;
  for(let i=0;i<60;i++){
   second=await post('/v1/sessions/ensure',{room,operation_id:'next'});
   if(second.httpStatus===200)break;
   assert.equal(second.code,'session_ending');await new Promise(r=>setTimeout(r,100));
  }
  assert.equal(second.incarnation,2);assert.notEqual(second.session,first.session);
  assert.equal((await join(stale)).response.error.code,'session_ended');
  assert.equal((await post('/v1/moderation',{kind:'spotlight',room,session:first.session,subject:null,operation_id:'stale-moderation'})).code,'scope_mismatch');
  assert.equal((await mint(first)).code,'scope_mismatch');
  assert.equal((await join(await mint(second))).response.result.session,second.session);
  assert.equal((await post('/v1/sessions/end',end)).session,first.session);
  assert.equal((await post('/v1/sessions/get',{room})).session,second.session);
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});

test('successor rejected during retired-owner drain does not prevent old room teardown', {timeout:20000}, async()=>{
 const app=await start({port:0,rtcPort:50139,workerCount:2});
 const base=`http://127.0.0.1:${(app.server.address() as any).port}`;
 const sockets:WebSocket[]=[];
 const post=async(path:string,b:any)=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(b)});return {...await r.json(),httpStatus:r.status};};
 const room='drain-'+randomUUID();
 const join=async(grant:any)=>{
  const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);
  await new Promise<void>(r=>ws.once('open',r));
  const result=new Promise<any>(r=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)r(m);}));
  ws.send(JSON.stringify({id:1,method:'join',data:{...grant,protocol:1}}));return {ws,response:await result};
 };
 const original=app.store.call.bind(app.store);
 let resume!:()=>void,retired!:()=>void;
 const held=new Promise<void>(r=>resume=r),committed=new Promise<void>(r=>retired=r);
 let oldSession:string|undefined,holding=false;
 app.store.call=async(method:string,body:any,observe?:any)=>{
  if(holding&&method==='pending')return [] as any;
  if(holding&&method==='lease'&&body.session===oldSession)await held;
  const value=await original(method,body,observe);
  if(holding&&method==='retire'&&body.session===oldSession){retired();await held;}
  return value;
 };
 try{
  const first=await post('/v1/sessions/ensure',{room,operation_id:room+'-first'});oldSession=first.session;
  const mint=(selected:any)=>post('/v1/grants',{room,subject:'alice',session:selected.session,incarnation:selected.incarnation});
  const old=await join(await mint(first));assert.ok(old.response.result);
  const health=await (await fetch(base+'/health')).json();
  const owner=health.workers.find((w:any)=>w.participants===1);
  assert.ok(owner,'identify only the fixture-owned worker');
  holding=true;process.kill(owner.pid,'SIGKILL');
  await Promise.race([committed,new Promise((_,reject)=>setTimeout(()=>reject(Error('Native retirement did not commit')),5000).unref())]);
  await post('/v1/sessions/end',{room,session:first.session,operation_id:room+'-end'});
  const second=await post('/v1/sessions/ensure',{room,operation_id:room+'-second'});
  assert.equal(second.incarnation,2);
  const successorGrant=await mint(second);
  const blocked=await join(successorGrant);
  assert.equal(blocked.response.error.code,'room_busy','draining map must not consume active successor authority');
  blocked.ws.terminate();
  const closed=new Promise<void>(r=>old.ws.once('close',()=>r()));
  resume();await closed;
  const next=await join(successorGrant);
  assert.equal(next.response.result?.session,second.session,JSON.stringify(next.response));
 }finally{resume();for(const ws of sockets)ws.terminate();await app.close();}
});
