import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
for(const limit of [1,2])test(`one Media Session spills at ${limit} participants and assigns endpoint ports by Worker index`,async()=>{
 const app=await start({port:0,rtcPort:50170,workerCount:2,roomWorkerParticipantLimit:limit,testParticipantLimit:6});
 const port=(app.server.address() as any).port,base=`http://127.0.0.1:${port}`;
 const sockets:WebSocket[]=[];
 const secret=fixture.alpha.secret;
 try{
  const health=await (await fetch(base+'/health')).json();assert.equal(health.workers.length,2);
  const room='placement-'+randomUUID(),homes:string[]=[],ports:number[]=[];
  for(let i=0;i<2*limit+1;i++){
   const grant=await(await fetch(base+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject:'p'+i,actions:['subscribe']})})).json();
   const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));
   const request=(id:number,method:string,data:any)=>new Promise<any>((resolve,reject)=>{const receive=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===id){ws.off('message',receive);if(m.error)reject(Error(JSON.stringify(m.error)));else resolve(m.result);}};ws.on('message',receive);ws.send(JSON.stringify({id,method,data}));});
   if(i===2*limit){
    await assert.rejects(request(1,'join',{...grant,protocol:1}),/room_full/);
    break;
   }
   const joined=await request(1,'join',{...grant,protocol:1});homes.push(joined.execution.shard);
   const transport=await request(2,'createTransport',{direction:'recv'});ports.push(transport.iceCandidates.find((c:any)=>c.protocol==='udp').port);
  }
  let observed=await(await fetch(base+'/health')).json();
  const until=Date.now()+3000;while(observed.workers.some((w:any)=>w.transports!==limit||w.cpu.percent===null)&&Date.now()<until){await new Promise(r=>setTimeout(r,100));observed=await(await fetch(base+'/health')).json();}
  for(const worker of observed.workers){assert.equal(worker.participants,limit);assert.equal(worker.transports,limit);assert.equal(worker.consumers,0);assert.equal(worker.pipes.transports,0);assert.equal(typeof worker.cpu.percent,'number');assert.ok(worker.udp.receive>0);assert.ok(worker.udp.send>0);assert.equal(worker.udp.drops,0);}
  console.log('WORKER_OBSERVABILITY',JSON.stringify(observed.workers));
  assert.deepEqual(ports,limit===1?[50170,50171]:[50170,50170,50171,50171]);
  assert.deepEqual(homes,Array.from({length:2*limit},(_,i)=>String(Math.floor(i/limit))));
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});

test('ordinary 2-, 3- and 10-person rooms stay on one Worker without pipes; new rooms balance',async()=>{
 const app=await start({port:0,rtcPort:50176,workerCount:3,testParticipantLimit:10});
 const base=`http://127.0.0.1:${(app.server.address() as any).port}`,sockets:WebSocket[]=[];
 const secret=fixture.alpha.secret;
 try{
  for(const size of [2,3,10]){
   const room='affinity-'+randomUUID(),homes:string[]=[];
   for(let i=0;i<size;i++){
    const grant=await(await fetch(base+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject:'p'+i,actions:['subscribe']})})).json();
    const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));
    const joined=await new Promise<any>((resolve,reject)=>{ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1){if(m.error)reject(Error(JSON.stringify(m.error)));else resolve(m.result);}});ws.send(JSON.stringify({id:1,method:'join',data:{...grant,protocol:1}}));});
    homes.push(joined.execution.shard);
   }
   assert.equal(new Set(homes).size,1);
   const health=await(await fetch(base+'/health')).json();
   assert.equal(health.pipes.pairs,0);assert.equal(health.pipes.representations,0);
   assert.equal(homes[0],String([2,3,10].indexOf(size)));
   console.log('ROOM_AFFINITY_PROOF',JSON.stringify({size,home:homes[0],workers:health.workers.map((w:any)=>w.participants),pipes:health.pipes}));
  }
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});

test('a spilled room fills its next eligible home before opening another Worker',async()=>{
 const app=await start({port:0,rtcPort:50146,workerCount:3,roomWorkerParticipantLimit:2,testParticipantLimit:6});
 const base=`http://127.0.0.1:${(app.server.address() as any).port}`,sockets:WebSocket[]=[],ports:number[]=[];
 const room='spill-affinity-'+randomUUID();
 try{
  for(let i=0;i<6;i++){
   const grant=await(await fetch(base+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify({room,subject:'p'+i,actions:['subscribe']})})).json();
   const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));let sequence=0;
   const request=(method:string,data:any)=>new Promise<any>((resolve,reject)=>{const id=++sequence;const receive=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===id){ws.off('message',receive);if(m.error)reject(Error(JSON.stringify(m.error)));else resolve(m.result)}};ws.on('message',receive);ws.send(JSON.stringify({id,method,data}));});
   await request('join',{...grant,protocol:1});
   const t=await request('createTransport',{direction:'recv'});ports.push(t.iceCandidates.find((c:any)=>c.protocol==='udp').port);
  }
  console.log('SPILL_AFFINITY_PROOF',JSON.stringify({ports}));
  assert.deepEqual(ports,[50146,50146,50147,50147,50148,50148],'A full first home must not scatter the next receivers over every idle Worker');
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});
