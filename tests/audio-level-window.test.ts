import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Worker} from 'node:worker_threads';
import * as mediasoup from 'mediasoup';

import {audioObserverInterval} from '../packages/server/src/execution.js';

const pacedSender=`
 const {parentPort,workerData}=require('node:worker_threads');
 const {createSocket}=require('node:dgram');
 const socket=createSocket('udp4');
 socket.on('error',error=>{parentPort.postMessage({type:'error',message:error.message});socket.close();parentPort.close();});
 socket.connect(workerData.port,'127.0.0.1',()=>{
  parentPort.once('message',()=>{
   const pause=new Int32Array(new SharedArrayBuffer(4)),began=Date.now(),sends=[];
   for(let i=0;i<(workerData.count??40);i++){
    const packet=Buffer.alloc(23);packet[0]=0x90;packet[1]=111;packet.writeUInt16BE(i,2);packet.writeUInt32BE(i*48*(workerData.ptime??20),4);packet.writeUInt32BE(workerData.ssrc??234567,8);packet.writeUInt16BE(0xbede,12);packet.writeUInt16BE(1,14);packet[16]=0x10;packet[17]=0x8a;packet.set([0xf8,0xff,0xfe],20);
    socket.send(packet);sends.push(Date.now()-began);
    Atomics.wait(pause,0,0,Math.max(0,began+(i+1)*(workerData.ptime??20)-Date.now()));
   }
   parentPort.postMessage({type:'done',sends});socket.close();parentPort.close();
  });
  parentPort.postMessage({type:'ready'});
 });
`;
const interval = 250;
for(const stall of [0,350])test(`native audio observations honor the ${interval} ms window with 20 ms RTP${stall?' while the observer event loop is blocked':''}`,async()=>{
 const worker=await mediasoup.createWorker({logLevel:'error'});
 let sender:Worker|undefined,block:ReturnType<typeof setTimeout>|undefined,sourceTimeout:ReturnType<typeof setTimeout>|undefined;
 try{
  const router=await worker.createRouter({mediaCodecs:[{kind:'audio',mimeType:'audio/opus',clockRate:48000,channels:2}]});
  const transport=await router.createPlainTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1'},rtcpMux:true,comedia:true});
  const producer=await transport.produce({kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],headerExtensions:[{uri:'urn:ietf:params:rtp-hdrext:ssrc-audio-level',id:1}],encodings:[{ssrc:234567}],rtcp:{cname:'level-window'}}});
  const observer=await router.createAudioLevelObserver({maxEntries:1,threshold:-80,interval});await observer.addProducer({producerId:producer.id});
  const reports:number[]=[];observer.on('volumes',rows=>{if(rows.some(r=>r.producer.id===producer.id))reports.push(Date.now());});
  sender=new Worker(pacedSender,{eval:true,workerData:{port:transport.tuple.localPort}});
  let ready!:()=>void,readyFailed!:(error:Error)=>void,done!:(value:number[])=>void,failed!:(error:Error)=>void;let finished=false;
  const started=new Promise<void>((resolve,reject)=>{ready=resolve;readyFailed=reject;});
  const completed=new Promise<number[]>((resolve,reject)=>{done=resolve;failed=reject;});
  void completed.catch(()=>{});
  const fail=(error:Error)=>{readyFailed(error);failed(error);};
  sender.once('error',fail);sender.once('exit',code=>{if(!finished)fail(Error(`RTP source exited early: ${code}`));});
  sourceTimeout=setTimeout(()=>fail(Error('RTP source exceeded its startup/input budget')),5000);
  sender.on('message',message=>{if(message.type==='ready')ready();else if(message.type==='done'){finished=true;clearTimeout(sourceTimeout);done(message.sends);}else if(message.type==='error')fail(Error(message.message));});
  await started;const began=Date.now();sender.postMessage('start');
  if(stall)block=setTimeout(()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,stall),500);
  const sends=await completed;
  await worker.dump();
  console.log('LEVEL_WINDOW',JSON.stringify({interval,stall,reports:reports.map(at=>at-began),sends}));
  assert.equal(sends.length,40);
  assert.ok(reports.length>=2,`only ${reports.length} observations in 800ms`);
  assert.ok(reports.length<=4,'observer reports must follow the 250 ms cadence');
 }finally{clearTimeout(block);clearTimeout(sourceTimeout);await sender?.terminate();worker.close();}
});

for(const ptime of [40,60] as const)test(`native audio observations emit reliably with ${ptime} ms RTP at the gateway interval`,async()=>{
 assert.equal(audioObserverInterval(ptime),ptime===40?460:700);
 const worker=await mediasoup.createWorker({logLevel:'error'});
 let sender:Worker|undefined,sourceTimeout:ReturnType<typeof setTimeout>|undefined;
 try{
  const router=await worker.createRouter({mediaCodecs:[{kind:'audio',mimeType:'audio/opus',clockRate:48000,channels:2}]});
  const transport=await router.createPlainTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1'},rtcpMux:true,comedia:true});
  const producer=await transport.produce({kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],headerExtensions:[{uri:'urn:ietf:params:rtp-hdrext:ssrc-audio-level',id:1}],encodings:[{ssrc:234568}],rtcp:{cname:`level-window-${ptime}`}}});
  const observer=await router.createAudioLevelObserver({maxEntries:1,threshold:-80,interval:audioObserverInterval(ptime)});await observer.addProducer({producerId:producer.id});
  const reports:number[]=[];observer.on('volumes',rows=>{if(rows.some(r=>r.producer.id===producer.id))reports.push(Date.now());});
  sender=new Worker(pacedSender,{eval:true,workerData:{port:transport.tuple.localPort,ptime,count:48,ssrc:234568}});
  let ready!:()=>void,readyFailed!:(error:Error)=>void,done!:(value:number[])=>void,failed!:(error:Error)=>void;let finished=false;
  const started=new Promise<void>((resolve,reject)=>{ready=resolve;readyFailed=reject;});
  const completed=new Promise<number[]>((resolve,reject)=>{done=resolve;failed=reject;});
  void completed.catch(()=>{});
  const fail=(error:Error)=>{readyFailed(error);failed(error);};
  sender.once('error',fail);sender.once('exit',code=>{if(!finished)fail(Error(`RTP source exited early: ${code}`));});
  sourceTimeout=setTimeout(()=>fail(Error('RTP source exceeded its startup/input budget')),5000);
  sender.on('message',message=>{if(message.type==='ready')ready();else if(message.type==='done'){finished=true;clearTimeout(sourceTimeout);done(message.sends);}else if(message.type==='error')fail(Error(message.message));});
  await started;sender.postMessage('start');
  const sends=await completed;
  await worker.dump();
  assert.equal(sends.length,48);
  assert.ok(reports.length>=2,`only ${reports.length} observations in ${48*ptime}ms`);
 }finally{clearTimeout(sourceTimeout);await sender?.terminate();worker.close();}
});
