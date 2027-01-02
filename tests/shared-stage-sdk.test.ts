import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocketServer,WebSocket} from 'ws';
import {Call} from '../packages/core/src/engine.js';
import {MeetingSession} from '../packages/core/src/session.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('Call tracks the versioned epoch-gated shared stage and MeetingSession exposes it',async()=>{
  const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
  const server=new WebSocketServer({port:7841});
  const stageV3={active:true,version:3,epoch:9,members:['cam-a','cam-b'],spotlight:null};
  const stageFresh={active:false,version:0,epoch:0,members:[],spotlight:null};
  const stageV4={active:true,version:4,epoch:10,members:['cam-c','cam-a','cam-b'],spotlight:'cam-c'};
  server.on('connection',ws=>ws.on('message',raw=>{
    const m=JSON.parse(decodeRawData(raw));
    if(m.method==='leave')ws.send(JSON.stringify({id:m.id,result:{}}));
    if(m.method==='join')ws.send(JSON.stringify({id:m.id,result:{actions:[],connection:'viewer',session:'s',incarnation:1,receiverDemandRevision:0,sharedStage:m.data.room==='new-room'?stageFresh:stageV3}}));
  }));
  const call=new Call() as any;
  const session=new MeetingSession(call);
  try{
    await call.connect('ws://127.0.0.1:7841');
    await call.join({token:'t',project:'p',room:'r',session:'s',incarnation:1});
    assert.deepEqual(call.sharedStage,stageV3,'Call exposes the joined stage snapshot');
    assert.deepEqual(session.getSnapshot().sharedStage,stageV3,'MeetingSession snapshot exposes the stage');
    for(const ws of server.clients){
      ws.send(JSON.stringify({event:'sharedStage',data:stageV4}));
      ws.send(JSON.stringify({event:'sharedStage',data:stageV3}));
    }
    await new Promise(r=>setTimeout(r,200));
    assert.deepEqual(call.sharedStage,stageV4,'stale epoch-gated updates do not rewind the stage');
    assert.deepEqual(session.getSnapshot().sharedStage,stageV4);
    const delayed = call.socket.onmessage;
    await call.leave();
    assert.equal(call.sharedStage, undefined);
    assert.equal(session.getSnapshot().sharedStage, undefined);
    await call.connect('ws://127.0.0.1:7841');
    await call.join({token:'fresh',project:'p',room:'new-room',session:'s',incarnation:1});
    call.applySharedStage({active:true,version:-1,epoch:0,members:['stale'],spotlight:null});
    assert.deepEqual(call.sharedStage,stageFresh,'fresh room accepts lower epoch');
    delayed({data:JSON.stringify({event:'sharedStage',data:{...stageV4,epoch:999,members:['old']}})});
    assert.deepEqual(session.getSnapshot().sharedStage,stageFresh,'old socket callback cannot contaminate new room');
  }finally{await call.leave().catch(()=>{});for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});

for(const mismatch of ['room','incarnation'])test(`recovery rejects a fresh grant for a different ${mismatch} before admission`,async()=>{
 const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
 const server=new WebSocketServer({port:0});await new Promise<void>(r=>server.once('listening',r));
 let joins=0;
 server.on('connection',ws=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.method==='leave')ws.send(JSON.stringify({id:m.id,result:{}}));if(m.method==='join'){joins++;ws.send(JSON.stringify({id:m.id,result:{actions:[],connection:'viewer',session:'first-session',incarnation:1}}));}}));
 const call=new Call({recovery:{freshGrant:async()=>({token:'fresh',project:'p',room:mismatch==='room'?'wrong':'right',session:mismatch==='incarnation'?'second-session':'first-session',incarnation:mismatch==='incarnation'?2:1})}});
 const session=new MeetingSession(call);
 try{
  await session.join(`ws://127.0.0.1:${(server.address() as any).port}`,{token:'first',project:'p',room:'right',session:'first-session',incarnation:1});
  const error=new Promise<Error>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('no terminal recovery error')),3000);session.subscribe(()=>{if(session.getSnapshot().error){clearTimeout(timer);resolve(session.getSnapshot().error!);}});});
  for(const ws of server.clients)ws.close();
  assert.equal((await error as any).code,'scope_mismatch');
  assert.equal(joins,1);
  assert.equal(session.getSnapshot().recovery,'authority_required');
 }finally{await session.leave();for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});

test('session exposes bounded exhausted recovery and leave cancels delayed fresh authority',async()=>{
 const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
 const server=new WebSocketServer({port:0});await new Promise<void>(r=>server.once('listening',r));
 let joins=0;
 server.on('connection',ws=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.method==='join'){joins++;ws.send(JSON.stringify({id:m.id,result:{actions:[],connection:'viewer',session:'s',incarnation:1}}));}}));
 const url=`ws://127.0.0.1:${(server.address() as any).port}`;
 let attempts=0;
 const exhausted=new MeetingSession({recovery:{reconnectBudgetMs:1000,freshGrant:async()=>{attempts++;throw new Error('Backend unavailable');}}});
 let release!:(grant:{token:string;project:string;room:string;session:string;incarnation:number})=>void,requested!:()=>void;
 const waiting=new Promise<void>(r=>{requested=r;});
 const cancelled=new MeetingSession({recovery:{freshGrant:()=>{requested();return new Promise(r=>{release=r;});}}});
 try{
  await exhausted.join(url,{token:'first',project:'p',room:'r',session:'s',incarnation:1});
  const terminal=new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Recovery exceeded existing budget')),5000);exhausted.subscribe(()=>{if(exhausted.getSnapshot().recovery==='exhausted'){clearTimeout(timer);resolve();}});});
  for(const ws of server.clients)ws.close();await terminal;
  assert.ok(attempts>=2 && attempts<=3);assert.equal(exhausted.getSnapshot().state,'closed');
  await cancelled.join(url,{token:'second',project:'p',room:'r',session:'s',incarnation:1});
  for(const ws of server.clients)ws.close();await waiting;
  await cancelled.leave();release({token:'late',project:'p',room:'r',session:'s',incarnation:1});
  await new Promise(r=>setImmediate(r));assert.equal(joins,2);assert.equal(cancelled.getSnapshot().state,'closed');assert.equal(cancelled.getSnapshot().recovery,undefined);
 }finally{await exhausted.leave();await cancelled.leave();for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});

test('renew rejects another incarnation of the same room before sending authority',async()=>{
 const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
 const server=new WebSocketServer({port:0});await new Promise<void>(r=>server.once('listening',r));
 let renews=0;
 server.on('connection',ws=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.method==='renew')renews++;ws.send(JSON.stringify({id:m.id,result:{actions:[],connection:'c',session:'first',incarnation:1}}));}));
 const call=new Call({recovery:{freshGrant:async()=>({token:'new',project:'p',room:'r',session:'second',incarnation:2})}});
 try{
  await call.connect(`ws://127.0.0.1:${(server.address() as any).port}`);
  await call.join({token:'initial',project:'p',room:'r',session:'first',incarnation:1});
  await assert.rejects(call.renew(),{code:'scope_mismatch'});assert.equal(renews,0);assert.equal(call.state,'closed');
 }finally{await call.leave();for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});

for(const reply of [{}, {session:'other',incarnation:2}])test(`bound SDK join rejects unsupported gateway identity ${JSON.stringify(reply)}`,async()=>{
 const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
 const server=new WebSocketServer({port:0});await new Promise<void>(r=>server.once('listening',r));
 server.on('connection',ws=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));ws.send(JSON.stringify({id:m.id,result:{...reply,actions:[],connection:'c'}}));}));
 const call=new Call();
 try{
  await call.connect(`ws://127.0.0.1:${(server.address() as any).port}`);
  await assert.rejects(call.join({token:'t',project:'p',room:'r',session:'selected',incarnation:1}),{code:'scope_mismatch'});
  assert.equal(call.state,'closed');
 }finally{await call.leave();for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});

test('a delayed grant from a previous call cannot block recovery after rejoining', {timeout: 10000}, async () => {
 const server=new WebSocketServer({port:0});
 await new Promise<void>(resolve=>server.once('listening',resolve));
 const url='ws://127.0.0.1:'+(server.address() as {port:number}).port;
 const grant={token:'test',project:'project',room:'room',session:'s',incarnation:1};
 let joins=0;
 server.on('connection',socket=>socket.on('message',raw=>{
  const message=JSON.parse(decodeRawData(raw));
  if(message.method==='join')joins++;
  socket.send(JSON.stringify({id:message.id,result:{actions:[],connection:'viewer',session:'s',incarnation:1}}));
 }));
 const oldGrant=Promise.withResolvers<typeof grant>();
 const firstAttempt=Promise.withResolvers<void>();
 const recovered=Promise.withResolvers<void>();
 let attempts=0;
 const call=new Call({recovery:{freshGrant:async()=>{
  if(++attempts===1){firstAttempt.resolve();return oldGrant.promise;}
  return grant;
 }}});
 call.onRecoveryChange=phase=>{if(phase==='media_pending')recovered.resolve();};
 try{
  await call.connect(url);await call.join(grant);
  for(const socket of server.clients)socket.close();
  await firstAttempt.promise;
  await call.leave();
  await call.connect(url);await call.join(grant);
  for(const socket of server.clients)socket.close();
  await recovered.promise;
  oldGrant.resolve(grant);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(call.state,'joined');assert.equal(joins,3);assert.equal(attempts,2);
 }finally{
  oldGrant.resolve(grant);
  await call.leave();
  for(const socket of server.clients)socket.terminate();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
});

for (const stop of ['deadline', 'leave'] as const) test(`a stalled fresh grant is aborted on ${stop}`, {timeout:4000}, async () => {
 const server = new WebSocketServer({port:0});
 await new Promise<void>(resolve => server.once('listening', resolve));
 const grant = {token:'initial', project:'p', room:'r', session:'s', incarnation:1};
 const pending = Promise.withResolvers<typeof grant>();
 const started = Promise.withResolvers<AbortSignal>();
 const exhausted = Promise.withResolvers<void>();
 let joins = 0;
 server.on('connection', socket => socket.on('message', raw => {
  const m = JSON.parse(decodeRawData(raw));
  if (m.method === 'join') joins++;
  socket.send(JSON.stringify({id:m.id, result:{actions:[], connection:'viewer', session:'s', incarnation:1}}));
 }));
 const call = new Call({recovery:{reconnectBudgetMs:700, freshGrant:async (_reason, signal) => {
  started.resolve(signal!);
  return pending.promise;
 }}});
 call.onRecoveryChange = state => { if (state === 'exhausted') exhausted.resolve(); };
 try {
  await call.connect('ws://127.0.0.1:' + (server.address() as {port:number}).port);
  await call.join(grant);
  for (const socket of server.clients) socket.close();
  const signal = await started.promise;
  if (stop === 'deadline') await exhausted.promise;
  else await call.leave();
  assert.ok(signal.aborted);
  pending.resolve(grant);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(call.state, 'closed');
  assert.equal(joins, 1);
 } finally {
  pending.resolve(grant);
  await call.leave();
  for (const socket of server.clients) socket.terminate();
  await new Promise<void>(resolve => server.close(() => resolve()));
 }
});
