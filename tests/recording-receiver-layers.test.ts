import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import {setTimeout} from 'node:timers/promises';
import type {types} from 'mediasoup';
import {WebSocket,WebSocketServer} from 'ws';
import {bootMs,createAuthorityWorker} from '../packages/server/src/authority/native.js';
import type {ExecutionShard} from '../packages/server/src/execution.js';
import {acceptRecorder,type RecorderHandle} from '../packages/server/src/recording/receiver.js';

test('recorder setPreferredLayers updates mediasoup consumers, applies pre-set layers on consume, and cleans up on release',async()=>{
 const worker=await createAuthorityWorker();
 let server:WebSocketServer|undefined;
 let handle:RecorderHandle|undefined;
 let layerChanges=0;
 let resolveClosed!:()=>void;
 const recorderClosed=new Promise<void>(r=>{resolveClosed=r;});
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
    {signalUrl:'wss://media.example.com/signal',onLayersChanged:()=>{layerChanges++;},onClose:()=>{resolveClosed();}},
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
   const announced=process.env.RTC_ANNOUNCED_IP;
   process.env.RTC_ANNOUNCED_IP='203.0.113.10';
   const transportReply=await ask('transport',{publication:cam1.id});
   if(announced===undefined)delete process.env.RTC_ANNOUNCED_IP;else process.env.RTC_ANNOUNCED_IP=announced;
   assert.equal(transportReply.error,undefined);
   assert.deepEqual(new Set(transportReply.result.iceCandidates.map((candidate:{ip:string})=>candidate.ip)),new Set(['203.0.113.10']));
   const transportId:string=transportReply.result.id;
   const consume1=await ask('consume',{transport:transportId,publication:cam1.id,rtpCapabilities:router.rtpCapabilities});
   const consume2=await ask('consume',{transport:transportId,publication:cam2.id,rtpCapabilities:router.rtpCapabilities});
   assert.equal(consume1.error,undefined);
   assert.equal(consume2.error,undefined);
   const consumer1=createdConsumers.find(c=>c.id===consume1.result.id);
   const consumer2=createdConsumers.find(c=>c.id===consume2.result.id);
   assert.ok(consumer1&&consumer2);

   await ask('setPreferredLayers',{layers:[{producerId:cam1.id,spatialLayer:9,temporalLayer:-3},{producerId:cam2.id,spatialLayer:-5}]});
   assert.deepEqual(consumer1.preferredLayers,{spatialLayer:2,temporalLayer:0});
   assert.deepEqual(consumer2.preferredLayers,{spatialLayer:0,temporalLayer:2});
   assert.equal(layerChanges,1);

   const priorities:number[]=[];
   Object.defineProperty(consumer2,'setPriority',{value:async(priority:number)=>{priorities.push(priority);}});
   await ask('resume',{consumer:consumer2.id});
   Object.defineProperty(consumer2,'score',{value:{score:10,producerScore:10,producerScores:[10,0,0]}});
   consumer2.emit('score',consumer2.score);
   await setTimeout(150);
   assert.deepEqual(priorities,[2,1]);

   await ask('release',{consumer:consumer1.id});
   assert.equal(handle?.preferredLayer(cam1.id),undefined);
   assert.equal(layerChanges,2);

   await ask('setPreferredLayers',{layers:[{producerId:cam1.id,spatialLayer:1,temporalLayer:0}]});
   const reconsumed=await ask('consume',{transport:transportId,publication:cam1.id,rtpCapabilities:router.rtpCapabilities});
   assert.equal(reconsumed.error,undefined);
   const consumer3=createdConsumers.find(c=>c.id===reconsumed.result.id);
   assert.deepEqual(consumer3?.preferredLayers,{spatialLayer:1,temporalLayer:0});
  }finally{
   if(socket.readyState!==WebSocket.CLOSED){
    socket.close();
    await socketClosed;
   }
  }
  await recorderClosed;
  assert.equal(handle?.wantedLayer(cam2.id,false),undefined);
 }finally{
  if(server)await new Promise<void>(resolve=>server!.close(()=>resolve()));
  worker.close();
 }
});
