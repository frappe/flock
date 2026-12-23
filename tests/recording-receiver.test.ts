import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import type {types} from 'mediasoup';
import {WebSocket,WebSocketServer} from 'ws';
import {bootMs} from '../packages/server/src/authority/supervisor.js';
import type {ExecutionShard} from '../packages/server/src/execution.js';
import {acceptRecorder,recorderIceAddress,type RecorderHandle} from '../packages/server/src/recording/receiver.js';

test('recorder ICE candidate maps wildcard bind addresses to loopback',()=>{
 assert.equal(recorderIceAddress(undefined),'127.0.0.1');
 assert.equal(recorderIceAddress('0.0.0.0'),'127.0.0.1');
 assert.equal(recorderIceAddress('::'),'::1');
 assert.equal(recorderIceAddress('127.0.0.2'),'127.0.0.2');
});

test('recorder ICE address supports remote announced IP while preserving loopback default',()=>{
 assert.equal(recorderIceAddress('0.0.0.0','203.0.113.10',undefined,undefined),'127.0.0.1');
 assert.equal(recorderIceAddress('0.0.0.0','203.0.113.10',undefined,'wss://127.0.0.1:8300/signal'),'127.0.0.1');
 assert.equal(recorderIceAddress('0.0.0.0','203.0.113.10',undefined,'wss://[::1]:8300/signal'),'127.0.0.1');
 assert.equal(recorderIceAddress('0.0.0.0','203.0.113.10',undefined,'ws://sfu.example.com/signal'),'127.0.0.1');
 assert.equal(recorderIceAddress('0.0.0.0','203.0.113.10',undefined,'wss://sfu.example.com/signal'),'203.0.113.10');
 assert.equal(recorderIceAddress('0.0.0.0','203.0.113.10','198.51.100.20',undefined),'198.51.100.20');
 assert.equal(recorderIceAddress('0.0.0.0',undefined,'198.51.100.20','wss://127.0.0.1:8300/signal'),'198.51.100.20');
});

test('a media gateway gives the recorder on another host its public address',()=>{
 const names=['FLOCK_GATEWAY_MODE','FLOCK_SIGNALING_URL','FLOCK_RECORDING_SIGNAL_URL'] as const;
 const previous=names.map(name=>process.env[name]);
 try{
  process.env.FLOCK_SIGNALING_URL='wss://media.example.com/signal';
  delete process.env.FLOCK_RECORDING_SIGNAL_URL;
  delete process.env.FLOCK_GATEWAY_MODE;
  assert.equal(recorderIceAddress('0.0.0.0','203.0.113.10'),'127.0.0.1');
  process.env.FLOCK_GATEWAY_MODE='media';
  assert.equal(recorderIceAddress('0.0.0.0','203.0.113.10'),'203.0.113.10');
 }finally{
  names.forEach((name,index)=>{const value=previous[index];if(value===undefined)delete process.env[name];else process.env[name]=value;});
 }
});

test('recorder is scoped to its authorized projection and has no participant mutations',async()=>{
 const server=new WebSocketServer({port:0,host:'127.0.0.1'});
 let attached=0;
 let contentShare:{title:string;sharer_name:string;kind:string}|null={title:'Plan',sharer_name:'Ana',kind:'document'};
 server.on('connection',ws=>acceptRecorder(ws,async action=>{
  if(action==='attach')attached++;
  return {capture:'capture',project:'project',room:'authorized-room',session:'session',remaining_ms:3000,
   content_share:contentShare};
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
  assert.deepEqual(snapshot.result.contentShare,{title:'Plan',sharer_name:'Ana',kind:'document'});
  assert.equal(attached,1);
  contentShare=null;
  const deadline=Date.now()+5000;
  while((await ask('snapshot')).result.contentShare!==null){
   assert.ok(Date.now()<deadline,'the removed card stayed');
   await new Promise(resolve=>setTimeout(resolve,50));
  }
  for(const method of ['join','produce','roomDataWrite','moderate','toggleCapture'])
   assert.equal((await ask(method)).error,'action_denied');
  assert.equal((await ask('transport',{publication:'other-room-producer'})).error,'recording_fenced');
 }finally{
  socket.close();
  await once(socket,'close');
  await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
});

test('recorder setPreferredLayers validates, clamps, updates wantedLayer, and clears on close',async()=>{
 const server=new WebSocketServer({port:0,host:'127.0.0.1'});
 let handle:RecorderHandle|undefined;
 let layerChanges=0;
 let resolveClosed!:()=>void;
 const recorderClosed=new Promise<void>(r=>{resolveClosed=r;});
 const cam1:types.Producer={id:'cam-1',kind:'video',closed:false,paused:false,appData:{source:'camera'}} as never;
 const cam2:types.Producer={id:'cam-2',kind:'video',closed:false,paused:false,appData:{source:'camera'}} as never;
 const shard:ExecutionShard={id:'s1',generation:'g1',project:'project',session:'session',lease:bootMs()+60_000,index:0,participants:1} as never;
 server.on('connection',ws=>{
  handle=acceptRecorder(
   ws,
   async()=>({capture:'capture',project:'project',room:'authorized-room',session:'session',remaining_ms:30_000}),
   ()=>({
    members:[{connection:'human',name:'Host'}],
    spotlight:null,
    activeSpeaker:null,
    stage:[cam1.id,cam2.id],
    publications:[
     {producer:cam1,shard,connection:'human',authority:bootMs()+60_000},
     {producer:cam2,shard,connection:'human',authority:bootMs()+60_000},
    ],
   }),
   {onLayersChanged:()=>{layerChanges++;},onClose:()=>{resolveClosed();}},
  );
 });
 await once(server,'listening');
 const address=server.address();
 assert.ok(address&&typeof address!=='string');
 const socket=new WebSocket('ws://127.0.0.1:'+address.port);
 const socketClosed=once(socket,'close');
 let id=0;
 const ask=async(method:string,data:Record<string,unknown>={})=>{
  const reply=Promise.race([
   once(socket,'message').then(([raw])=>JSON.parse(String(raw))),
   socketClosed.then(()=>{throw new Error('socket_closed_before_reply:'+method);}),
  ]);
  socket.send(JSON.stringify({id:++id,method,data}));
  return await reply;
 };
 try{
  await once(socket,'open');
  const snap=await ask('snapshot');
  assert.equal(snap.error,undefined);
  assert.equal(handle?.wantedLayer(cam1.id,false),2);

  const bad=await ask('setPreferredLayers',{layers:'nope'});
  assert.equal(bad.error,'invalid_request');

  const first=await ask('setPreferredLayers',{
   layers:[
    {producerId:cam1.id,spatialLayer:9,temporalLayer:-3},
    {producerId:cam2.id,spatialLayer:-5},
    {producerId:'unknown-producer',spatialLayer:1},
   ],
  });
  assert.deepEqual(first.result,{ok:true});
  assert.equal(handle?.preferredLayer(cam1.id),2);
  assert.equal(handle?.preferredLayer(cam2.id),0);
  assert.equal(handle?.wantedLayer(cam2.id,false),0);
  assert.equal(handle?.preferredLayer('unknown-producer'),undefined);
  assert.equal(layerChanges,1);

  const unchanged=await ask('setPreferredLayers',{
   layers:[
    {producerId:cam1.id,spatialLayer:2,temporalLayer:1},
    {producerId:cam2.id,spatialLayer:0,temporalLayer:2},
   ],
  });
  assert.deepEqual(unchanged.result,{ok:true});
  assert.equal(layerChanges,1);

  const cleared=await ask('setPreferredLayers',{layers:[]});
  assert.deepEqual(cleared.result,{ok:true});
  assert.equal(handle?.wantedLayer(cam1.id,false),undefined);
  assert.equal(handle?.wantedLayer(cam1.id,true),2);
  assert.equal(layerChanges,2);
 }finally{
  if(socket.readyState!==WebSocket.CLOSED){
   socket.close();
   await socketClosed;
  }
  await recorderClosed;
  await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
 assert.equal(handle?.preferredLayer(cam2.id),undefined);
 assert.equal(handle?.wantedLayer(cam2.id,false),undefined);
 assert.equal(handle?.wantedLayer(cam2.id,true),undefined);
 assert.equal(layerChanges,2);
});
