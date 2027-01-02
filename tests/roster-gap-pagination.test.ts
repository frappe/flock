import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocketServer,type WebSocket} from 'ws';
import {Call} from '../packages/core/src/engine.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('roster pagination reconciles a known cursor gap before returning members',async()=>{
 const server=new WebSocketServer({port:0});
 await new Promise<void>(resolve=>server.once('listening',resolve));
 let socket!:WebSocket,cursor=2;
 let members=[{connection:'self',subject:'a'},{connection:'old',subject:'b'}];
 server.on('connection',ws=>{socket=ws;ws.on('message',raw=>{
  const message=JSON.parse(decodeRawData(raw));let result:any={};
  if(message.method==='join')result={connection:'self',session:'s',incarnation:1,participants:members,memberCount:2,rosterProtocol:1,actions:[],producers:[],protocol:1};
  if(message.method==='rosterSnapshot')result={items:members,cursor,next:null};
  if(message.method==='rosterDeltas')result={items:[],cursor,more:false};
  ws.send(JSON.stringify({id:message.id,result}));
 });});
 const call=new Call();
 try{
  await call.connect(`ws://127.0.0.1:${(server.address() as any).port}/signal`);
  await call.join({token:'fixture',project:'p',room:'r',session:'s',incarnation:1});
  let removed!:()=>void;const removal=new Promise<void>(resolve=>removed=resolve);
  call.onParticipantDelta=change=>{if(change.removed==='old')removed();};
  members=[{connection:'self',subject:'a'},{connection:'new',subject:'b'}];cursor=4;
  socket.send(JSON.stringify({event:'rosterDelta',data:{cursor:4,participant:members[1]}}));
  socket.send(JSON.stringify({event:'rosterDelta',data:{cursor:3,removed:'old'}}));
  await removal;
  const pages=[];for await(const page of call.participants())pages.push(...page);
  assert.deepEqual(pages.map(p=>p.connection).sort(),['new','self']);
 }finally{
  await call.leave().catch(()=>{});for(const client of server.clients)client.terminate();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
});
