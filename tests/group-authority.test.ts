import {nodeControl} from './fixtures/node-control.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
const fixture=await nodeControl(import.meta.url);

test('parallel bans fence two group members while four renew and retain their own transports',async()=>{
 const app=await start({port:0,rtcPort:50591,workerCount:1});
 const base='http://127.0.0.1:'+(app.server.address() as {port:number}).port;
 const room='group-authority-'+randomUUID(),sockets:WebSocket[]=[];
 const post=async(path:string,body:any)=>{const response=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify(body)});return response.json();};
 const grant=(subject:string)=>post('/v1/grants',{room,subject,actions:['subscribe']});
 const client=async()=>{
  const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);let next=0;const pending=new Map<number,(m:any)=>void>();
  ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));pending.get(m.id)?.(m);pending.delete(m.id);});
  ws.on('close',()=>{for(const resolve of pending.values())resolve({error:{code:'socket_closed'}});pending.clear();});
  await new Promise<void>(resolve=>ws.once('open',resolve));
  return {ws,request:(method:string,data:any={})=>new Promise<any>((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' timed out'));},5000);pending.set(id,result=>{clearTimeout(timer);resolve(result);});ws.send(JSON.stringify({id,method,data}));})};
 };
 try{
  const members=await Promise.all(Array.from({length:6},async(_,index)=>{
   const subject='member-'+index,g=await grant(subject),peer=await client();assert.ok((await peer.request('join',g)).result);return {subject,...peer};
  }));
  const stale=await Promise.all(members.slice(0,2).map(m=>grant(m.subject)));
  const closures=members.slice(0,2).map(m=>new Promise<string>(resolve=>m.ws.once('close',(_,reason)=>resolve(String(reason)))));
  const commands=members.slice(0,2).map(m=>({kind:'ban_subject',room,subject:m.subject,operation_id:randomUUID()}));
  const surviving=members.slice(2);
  const [moderation,retained]=await Promise.all([
   Promise.all(commands.map(command=>post('/v1/moderation',command))),
   Promise.all(surviving.map(async member=>{
    const fresh=await grant(member.subject);assert.equal((await member.request('renew',fresh)).result.renewed,true);
    assert.equal((await member.request('renew',fresh)).error.code,'grant_replayed');
    const transport=(await member.request('createTransport',{direction:'recv'})).result;assert.ok(transport.id);
    assert.equal((await member.request('produce',{kind:'audio'})).error.code,'action_denied');return transport.id;
   })),
  ]);
  for(const result of moderation)assert.equal(result.accepted,true);
  assert.deepEqual(await Promise.all(closures),['ban_subject','ban_subject']);
  for(const [index,member] of members.slice(0,2).entries()){
   assert.equal((await grant(member.subject)).code,'subject_banned');
   const replay=await client();assert.equal((await replay.request('join',stale[index])).error.code,'subject_banned');
  }
  const inventories=await Promise.all(surviving.map(m=>m.request('mediaInventory')));
  for(const [index,result] of inventories.entries())assert.deepEqual(result.result.transports.map((t:any)=>t.id),[retained[index]]);
  const roster=(await surviving[0].request('rosterSnapshot',{limit:25})).result;
  assert.deepEqual(roster.items.map((p:any)=>p.subject).sort(),surviving.map(m=>m.subject).sort());
  for(const command of commands){
   let receipt:any;const deadline=Date.now()+5000;
   do{receipt=await(await fetch(base+'/v1/operations/'+command.operation_id,{headers:{authorization:'Bearer '+fixture.alpha.secret}})).json();if(receipt.enforcement?.delivered_at)break;await new Promise(r=>setTimeout(r,50));}while(Date.now()<deadline);
   assert.ok(receipt.enforcement?.enforcement_receipt);
  }
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});
