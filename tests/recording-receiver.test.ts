import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import type {types} from 'mediasoup';
import {WebSocket,WebSocketServer} from 'ws';
import {bootMs,createAuthorityWorker} from '../packages/server/src/authority/native.js';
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

test('recorder setPreferredLayers clamps layers, updates consumers, and cleans up on release and close',async()=>{
 const worker=await createAuthorityWorker();
 let server:WebSocketServer|undefined;
 let handle:RecorderHandle|undefined;
 let layerChanges=0;
 const createdConsumers:types.Consumer[]=[];
 try{
  const rtc=await worker.createWebRtcServer({listenInfos:[{protocol:'udp',ip:'127.0.0.1'}]});
  const router=await worker.createRouter({mediaCodecs:[{kind:'video',mimeType:'video/VP8',clockRate:90000}]});
  const observer=await router.createAudioLevelObserver();
  router.observer.on('newtransport',transport=>{
   transport.observer.on('newconsumer',consumer=>{createdConsumers.push(consumer);});
  });
  const source=await router.createDirectTransport();
  const makeVideoProducer=async(mid:string,ssrcBase:number)=>source.produce({
   kind:'video',
   rtpParameters:{
    mid,
    codecs:[{mimeType:'video/VP8',payloadType:96,clockRate:90000}],
    encodings:[
     {ssrc:ssrcBase,rid:'r0',scalabilityMode:'L1T3'},
     {ssrc:ssrcBase+1,rid:'r1',scalabilityMode:'L1T3'},
     {ssrc:ssrcBase+2,rid:'r2',scalabilityMode:'L1T3'},
    ],
   },
   appData:{source:'camera'},
  });
  const cam1=await makeVideoProducer('v1',10000);
  const cam2=await makeVideoProducer('v2',20000);
  const shard:ExecutionShard={
   id:'shard-1',generation:'gen-1',project:'project',session:'session',
   worker,rtc,router,observer,lease:bootMs()+60_000,index:0,participants:1,
  };
  server=new WebSocketServer({port:0,host:'127.0.0.1'});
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
    {onLayersChanged:()=>{layerChanges++;}},
   );
  });
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const socket=new WebSocket('ws://127.0.0.1:'+address.port);
  let id=0;
  const ask=async(method:string,data:Record<string,unknown>={})=>{
   const reply=Promise.race([
    once(socket,'message').then(([raw])=>JSON.parse(String(raw))),
    once(socket,'close').then(()=>{throw new Error('socket_closed_before_reply:'+method);}),
   ]);
   socket.send(JSON.stringify({id:++id,method,data}));
   return await reply;
  };
  try{
   await once(socket,'open');
   const transportReply=await ask('transport',{publication:cam1.id});
   assert.equal(transportReply.error,undefined);
   const transportId:string=transportReply.result.id;
   const consume1=await ask('consume',{transport:transportId,publication:cam1.id,rtpCapabilities:router.rtpCapabilities});
   assert.equal(consume1.error,undefined);
   const consume2=await ask('consume',{transport:transportId,publication:cam2.id,rtpCapabilities:router.rtpCapabilities});
   assert.equal(consume2.error,undefined);
   assert.equal(createdConsumers.length,2);
   const consumer1=createdConsumers.find(c=>c.id===consume1.result.id);
   const consumer2=createdConsumers.find(c=>c.id===consume2.result.id);
   assert.ok(consumer1&&consumer2);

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
   assert.deepEqual(consumer1.preferredLayers,{spatialLayer:2,temporalLayer:0});
   assert.deepEqual(consumer2.preferredLayers,{spatialLayer:0,temporalLayer:2});
   assert.equal(layerChanges,1);

   const unchanged=await ask('setPreferredLayers',{
    layers:[
     {producerId:cam1.id,spatialLayer:2,temporalLayer:1},
     {producerId:cam2.id,spatialLayer:0,temporalLayer:2},
    ],
   });
   assert.deepEqual(unchanged.result,{ok:true});
   assert.equal(layerChanges,1);
   assert.deepEqual(consumer1.preferredLayers,{spatialLayer:2,temporalLayer:1});

   await ask('release',{consumer:consumer1.id});
   assert.equal(handle?.preferredLayer(cam1.id),undefined);
   assert.equal(handle?.wantedLayer(cam1.id,false),undefined);
   assert.equal(handle?.wantedLayer(cam1.id,true),2);
   assert.equal(handle?.preferredLayer(cam2.id),0);
   assert.equal(layerChanges,2);

   await ask('setPreferredLayers',{layers:[{producerId:cam1.id,spatialLayer:1,temporalLayer:0}]});
   const reconsumed=await ask('consume',{transport:transportId,publication:cam1.id,rtpCapabilities:router.rtpCapabilities});
   assert.equal(reconsumed.error,undefined);
   const consumer3=createdConsumers.find(c=>c.id===reconsumed.result.id);
   assert.deepEqual(consumer3?.preferredLayers,{spatialLayer:1,temporalLayer:0});

   await ask('setPreferredLayers',{layers:[]});
   assert.equal(handle?.wantedLayer(cam1.id,false),undefined);
   assert.equal(handle?.wantedLayer(cam1.id,true),2);
   assert.equal(layerChanges,4);
  }finally{
   if(socket.readyState!==WebSocket.CLOSED){
    const closed=once(socket,'close');
    socket.close();
    await closed;
   }
  }
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(handle?.preferredLayer(cam2.id),undefined);
  assert.equal(handle?.wantedLayer(cam2.id,false),undefined);
  assert.equal(handle?.wantedLayer(cam2.id,true),undefined);
  assert.equal(layerChanges,4);
 }finally{
  if(server)await new Promise<void>(resolve=>server!.close(()=>resolve()));
  worker.close();
 }
});
