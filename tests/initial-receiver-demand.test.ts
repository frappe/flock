import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('initial receiver demand is committed with admission without a full-layer upload pulse',async()=>{
 const app=await start({port:7830,rtcPort:50145,testParticipantLimit:4}),sockets:WebSocket[]=[];
 const room='initial-demand-'+crypto.randomUUID();
 async function client(subject:string,actions:string[],initialReceiverDemand?:unknown){
  const grant=await(await fetch('http://127.0.0.1:7830/v1/grants',{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify({room,subject,actions})})).json();
  const ws=new WebSocket('ws://127.0.0.1:7830/signal');sockets.push(ws);await new Promise<void>(r=>ws.once('open',r));let next=0;const events:any[]=[];
  ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.event)events.push(m)});
  const request=(method:string,data:any={})=>new Promise<any>((resolve,reject)=>{const id=++next;const timer=setTimeout(()=>reject(Error(method+' timeout')),5000);const receive=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===id){clearTimeout(timer);ws.off('message',receive);resolve(m);}};ws.on('message',receive);ws.send(JSON.stringify({id,method,data}));});
  const joinPayload=initialReceiverDemand===undefined?{...grant,protocol:1,receiverDemandProtocol:1}:{...grant,protocol:1,receiverDemandProtocol:1,initialReceiverDemand};
  const joined=await request('join',joinPayload);
  return {joined,request,events};
 }
 try{
  const publisher=await client('publisher',['publish_video','publish_screen']);assert.ok(publisher.joined.result);
  const transport=(await publisher.request('createTransport',{direction:'send'})).result;
  const video=(await publisher.request('produce',{transportId:transport.id,kind:'video',source:'camera',rtpParameters:{codecs:[{mimeType:'video/VP8',payloadType:96,clockRate:90000}],encodings:[{ssrc:345100,scalabilityMode:'L1T3'},{ssrc:345101,scalabilityMode:'L1T3'},{ssrc:345102,scalabilityMode:'L1T3'}],rtcp:{cname:'initial-demand'}}})).result;
  assert.ok(video?.id);await new Promise(r=>setTimeout(r,3300));
  publisher.events.length=0;
  const receiver=await client('receiver',['subscribe'],{revision:1,visible:[],pins:[]});
  assert.equal(receiver.joined.result.producers.find((p:any)=>p.id===video.id).expected,false,'Hidden-at-admission camera must never become default expected media');
  const evidence=(await receiver.request('mediaEvidence')).result;
  assert.equal(evidence.producers.some((p:any)=>p.id===video.id),false,'Hidden source is excluded from expected-media health');
  assert.deepEqual(publisher.events.filter(e=>e.event==='producerDemand'&&e.data.spatialLayer>0),[],'Explicit empty demand must not request a transient full encode');
  console.log('INITIAL_DEMAND_PROOF',JSON.stringify({expected:false,upshiftEvents:0}));
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});
