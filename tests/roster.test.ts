import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url,{workers:4});
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {createServer} from 'node:http';
import {start} from '../packages/server/src/index.js';

test('roster pages are bounded and cursor deltas recover missed joins and leaves',async()=>{
 const app=await start({port:7896,rtcPort:18236,testParticipantLimit:4,testRtcTcp:true});
 const sockets:WebSocket[]=[];
 const secret=fixture.alpha.secret;
 const room='roster-'+randomUUID();
 async function connect(subject:string){
  const grant=await(await fetch('http://127.0.0.1:7896/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject})})).json();
  const ws=new WebSocket('ws://127.0.0.1:7896/signal');sockets.push(ws);
  const events:any[]=[];let id=0;const pending=new Map<number,(m:any)=>void>();
  ws.on('message',raw=>{const m=JSON.parse(String(raw));if(m.event)events.push(m);else {pending.get(m.id)?.(m);pending.delete(m.id);}});
  await new Promise(r=>ws.once('open',r));
  const request=(method:string,data:any={})=>new Promise<any>((resolve,reject)=>{const n=++id;const t=setTimeout(()=>reject(Error(method+' timeout')),5000);pending.set(n,m=>{clearTimeout(t);m.error?reject(Error(m.error.code)):resolve(m.result);});ws.send(JSON.stringify({id:n,method,data}));});
  const joined=await request('join',{...grant,protocol:1});return {ws,request,joined,events};
 }
 try {
  const a=await connect('a');
  const transport=await a.request('createTransport',{direction:'recv'});
  assert.ok(transport.iceCandidates.some((c:any)=>c.protocol==='tcp'));
  const initial=await a.request('rosterSnapshot',{limit:1});
  assert.equal(initial.items.length,1);assert.equal(initial.next,null);
  const b=await connect('b');const c=await connect('c');
  const changes=await a.request('rosterDeltas',{cursor:initial.cursor,limit:1});
  assert.equal(changes.items.length,1);assert.equal(changes.items[0].participant.subject,'b');assert.equal(changes.more,true);
  const rest=await a.request('rosterDeltas',{cursor:changes.cursor});assert.equal(rest.items[0].participant.subject,'c');
  const page=await a.request('rosterSnapshot',{limit:1});assert.ok(page.next);
  await b.request('leave');
  const page2=await a.request('rosterSnapshot',{next:page.next,limit:1});
  assert.equal(page2.items[0].subject,'b'); // snapshot is stable across departure
  const gone=await a.request('rosterDeltas',{cursor:page.cursor});assert.equal(gone.items[0].removed,b.joined.connection);
  assert.equal(a.events.some(e=>e.event==='participants'),false);
  assert.ok(c.joined.participants.length<=1);
  await assert.rejects(a.request('rosterDeltas',{cursor:999999}),/roster_reset/);
 }finally{for(const s of sockets)s.terminate();await app.close();}
});

test('a full room spans Workers and rejects the next participant',async()=>{
 const limit=200;
 const app=await start({port:7868,rtcPort:18230,workerCount:6,roomWorkerParticipantLimit:40,testParticipantLimit:limit,testAdmissionConcurrency:16});const sockets:WebSocket[]=[];
 const secret=fixture.alpha.secret;
 const room='storm-'+randomUUID();
 const mint=(subject:string,target=room)=>fetch('http://127.0.0.1:7868/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room:target,subject,ttl:300})}).then(r=>r.json());
 const join=async(g:any)=>{
  const ws=new WebSocket('ws://127.0.0.1:7868/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));
  return new Promise<any>(r=>{ws.on('message',raw=>{const m=JSON.parse(String(raw));if(m.id===1)r(m);});ws.send(JSON.stringify({id:1,method:'join',data:{...g,protocol:1}}));});
 };
 try {
  // Mint and admit in one pipelined pool sized to the configured admission
  // lane: each worker mints its next grant while earlier joins are admitted.
  // Mint and join share the control room/session lock, so idle barriers would
  // only add latency; the pool keeps the bounded lane full.
  const subjects=Array.from({length:limit},(_,i)=>String(i));
  const results:any[]=[];let next=0;
  const worker=async()=>{
   while(next<subjects.length){
    const subject=subjects[next++];
    const grant=await mint(subject);
    results.push(await join(grant));
   }
  };
  await Promise.all(Array.from({length:16},worker));
  for(const [index,joined] of results.entries())
   assert.ok(joined.result,`participant ${index+1}: ${joined.error?.code}`);
  assert.equal(results.filter(r=>r.result).length,limit);
  const placements=results.map(r=>r.result.execution.shard);
  const participants=['0','1','2','3','4','5'].map(shard=>placements.filter(value=>value===shard).length);
  assert.ok(participants.filter(Boolean).length>=5);
  assert.ok(participants.every(count=>count<=40));
  const full=await join(await mint('overflow'));
  assert.equal(full.error.code,'room_full');
  assert.match(full.error.message,new RegExp(`${limit} participants`));
  console.log('ROOM_CAPACITY',JSON.stringify({limit,participants,admitted:placements.length,overflow:full.error.code}));
  assert.ok((await join(await mint('other','independent-'+randomUUID()))).result, 'a different room still admits after a full room');
 }finally{for(const s of sockets)s.terminate();await app.close();}
});

test('signaling flood closes the connection with the defined slow-consumer policy',{timeout:3000},async(t)=>{
 const original=process.env.CONTROL_URL;
 const control=original??`http://127.0.0.1:${process.env.CONTROL_PORT??8020}`;
 let release!:()=>void,entered!:()=>void;
 const hold=new Promise<void>(r=>release=r),blocked=new Promise<void>(r=>entered=r);
 const proxy=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  if(req.url?.endsWith('/admit')){
   entered();await hold;
   res.writeHead(403,{'content-type':'application/json'});
   res.end(JSON.stringify({code:'invalid_grant'}));return;
  }
  const result=await fetch(control+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1'},body});
  res.statusCode=result.status;res.end(await result.text());
 });
 let app:Awaited<ReturnType<typeof start>>|undefined,ws:WebSocket|undefined;
 t.after(async()=>{
  release();ws?.terminate();await app?.close();
  await new Promise<void>(r=>proxy.close(()=>r()));
  if(original===undefined)delete process.env.CONTROL_URL;else process.env.CONTROL_URL=original;
 });
 await new Promise<void>(r=>proxy.listen(0,'127.0.0.1',r));
 const address=proxy.address();assert.ok(address&&typeof address!=='string');
 process.env.CONTROL_URL=`http://127.0.0.1:${address.port}`;
 app=await start({port:7868,rtcPort:50117});
 // A real grant reaches the held admit call: placement reserves on the valid
 // session, then the single admit transaction stays pending at the boundary.
 const secret=fixture.alpha.secret;
 const grant=await(await fetch('http://127.0.0.1:7868/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room:'flood-'+randomUUID(),subject:'flood'})})).json();
 ws=new WebSocket('ws://127.0.0.1:7868/signal');
 await new Promise<void>((resolve,reject)=>{ws!.once('open',resolve);ws!.once('error',reject);});
 const closed=new Promise<any>(r=>ws!.once('close',(code,reason)=>r({code,reason:String(reason)})));
 // Keep one real handler pending at the control boundary. Corking writes cannot
 // guarantee a backlog: TCP may split them across receive turns that drain it.
 ws.send(JSON.stringify({id:0,method:'join',data:{...grant,protocol:1}}));
 await blocked;
 // Deliberately yield between batches: even segmented delivery must hit 65
 // pending handlers while admit is held. The grant stays unconsumed meanwhile.
 for(let i=1;i<=64;i++){
  ws.send(JSON.stringify({id:i,method:'unknown'}));
  if(i%16===0)await new Promise(r=>setImmediate(r));
 }
 assert.deepEqual(await closed,{code:4008,reason:'slow_consumer'});
});
