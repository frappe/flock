import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import {WebSocket,WebSocketServer} from 'ws';
import {acceptRecorder,recorderIceAddress} from '../packages/server/src/recording/receiver.js';

test('recorder ICE candidate maps wildcard bind addresses to loopback',()=>{
 assert.equal(recorderIceAddress(undefined),'127.0.0.1');
 assert.equal(recorderIceAddress('0.0.0.0'),'127.0.0.1');
 assert.equal(recorderIceAddress('::'),'::1');
 assert.equal(recorderIceAddress('127.0.0.2'),'127.0.0.2');
});

test('recorder is scoped to its authorized projection and has no participant mutations',async()=>{
 const server=new WebSocketServer({port:0,host:'127.0.0.1'});
 let attached=0;
 server.on('connection',ws=>acceptRecorder(ws,async action=>{
  if(action==='attach')attached++;
  return {capture:'capture',project:'project',room:'authorized-room',session:'session',remaining_ms:3000};
 },grant=>{
  assert.equal(grant.room,'authorized-room');
  assert.equal(grant.capture,'capture');
  return {members:[{connection:'human',name:'Host'}],spotlight:null,activeSpeaker:null,stage:[],publications:[]};
 }));
 await once(server,'listening');
 const socket=new WebSocket('ws://127.0.0.1:'+(server.address() as {port:number}).port);
 let id=0;
 const ask=async(method:string,data={})=>{
  const reply=once(socket,'message');
  socket.send(JSON.stringify({id:++id,method,data}));
  return JSON.parse(String((await reply)[0]));
 };
 try{
  await once(socket,'open');
  const snapshot=await ask('snapshot',{room:'different-room'});
  assert.deepEqual(snapshot.result.members,[{connection:'human',name:'Host'}]);
  assert.equal(attached,1);
  for(const method of ['join','produce','roomDataWrite','moderate','toggleCapture'])
   assert.equal((await ask(method)).error,'action_denied');
  assert.equal((await ask('transport',{publication:'other-room-producer'})).error,'recording_fenced');
 }finally{
  socket.close();
  await once(socket,'close');
  await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
});
