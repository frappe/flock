import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
test('receiver demand removes hidden video and ignores obsolete revisions',async()=>{
 const app=await start({port:7865,rtcPort:50125,testDemandDownshiftMs:200});const sockets:WebSocket[]=[];
 const secret=fixture.alpha.secret,room='cleanup-'+randomUUID();
 async function client(subject:string){
  const grant=await (await fetch('http://127.0.0.1:7865/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject})})).json();
  const ws=new WebSocket('ws://127.0.0.1:7865/signal');sockets.push(ws);await new Promise<void>(r=>ws.once('open',r));const events:any[]=[];ws.on('message',raw=>{const m=JSON.parse(String(raw));if(m.event)events.push(m)});let sequence=0;
  const request=(method:string,data:unknown={})=>new Promise<any>((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{ws.off('message',receive);reject(new Error(method+' timed out'));},5000);function receive(raw:Buffer){const m=JSON.parse(String(raw));if(m.id===id){clearTimeout(timer);ws.off('message',receive);resolve(m);}}ws.on('message',receive);ws.send(JSON.stringify({id,method,data}));});
  const joined=await request('join',{...grant,protocol:1});assert.ok(joined.result);return {request,joined:joined.result,events};
 }
 try{
  const a=await client('a'),b=await client('b');
  const send=(await a.request('createTransport',{direction:'send'})).result;
  const recv=(await b.request('createTransport',{direction:'recv'})).result;
  const producer=(await a.request('produce',{transportId:send.id,kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],encodings:[{ssrc:123456}],rtcp:{cname:'lifecycle'}}})).result;
  assert.ok(producer?.id);
  const video=(await a.request('produce',{transportId:send.id,kind:'video',source:'camera',rtpParameters:{codecs:[{mimeType:'video/VP8',payloadType:96,clockRate:90000}],encodings:[{ssrc:223456}],rtcp:{cname:'demand'}}})).result;
  assert.ok(video?.id);
  const replace=(revision:number,visible:any[])=>b.request('setReceiverDemand',{revision,visible,pins:[]});
  const hidden=await replace(1,[]);assert.ok(hidden.result,'gateway must accept versioned demand');
  assert.equal((await b.request('consume',{transportId:recv.id,producerId:video.id,rtpCapabilities:b.joined.rtpCapabilities})).error?.code,'policy_paused');
  assert.ok((await replace(2,[{producerId:video.id,spatialLayer:0,temporalLayer:0}])).result);
  const c=(await b.request('consume',{transportId:recv.id,producerId:video.id,rtpCapabilities:b.joined.rtpCapabilities})).result;assert.ok(c?.id);
  await b.request('resume',{consumerId:c.id});
  await replace(3,[]);
  assert.deepEqual((await b.request('mediaInventory')).result.consumers,[]);
  await replace(2,[{producerId:video.id,spatialLayer:0,temporalLayer:0}]);
  assert.equal((await b.request('consume',{transportId:recv.id,producerId:video.id,rtpCapabilities:b.joined.rtpCapabilities})).error?.code,'policy_paused');
  // The downshift debounce is shortened for this fixture; poll its evidence.
  const layerDown=Date.now()+1500;
  while(Date.now()<layerDown&&a.events.filter(e=>e.event==='producerDemand'&&e.data.producerId===video.id).at(-1)?.data.spatialLayer!==0)
   await new Promise(r=>setTimeout(r,25));
  assert.equal(a.events.filter(e=>e.event==='producerDemand'&&e.data.producerId===video.id).at(-1)?.data.spatialLayer,0,'unused video keeps only base layer');
  assert.equal((await replace(4,Array.from({length:26},(_,i)=>({producerId:String(i),spatialLayer:0,temporalLayer:0})))).error?.code,'invalid_demand');

 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});
