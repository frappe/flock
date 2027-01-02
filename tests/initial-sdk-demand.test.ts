import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocketServer,WebSocket} from 'ws';
import {Call} from '../packages/core/src/engine.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
test('SDK admission retries retain the caller initial demand snapshot',async()=>{
 const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
 const server=new WebSocketServer({port:7831});const seen:any[]=[];
 const initial={revision:1,visible:[] as {producerId:string;spatialLayer:number;temporalLayer:number}[],pins:[]};
 server.on('connection',ws=>ws.on('message',raw=>{
  const m=JSON.parse(decodeRawData(raw));seen.push(m.data.initialReceiverDemand);
  if(seen.length===1){initial.visible.push({producerId:'later-caller-selection',spatialLayer:2,temporalLayer:2});ws.send(JSON.stringify({id:m.id,error:{code:'room_busy'}}));}
  else ws.send(JSON.stringify({id:m.id,result:{actions:[],connection:'presence',session:'s',incarnation:1,receiverDemandRevision:1}}));
 }));
 const call=new Call();
 try{
  await call.connect('ws://127.0.0.1:7831');await call.join({token:'fixture-proof',project:'alpha',room:'snapshot',session:'s',incarnation:1,initialReceiverDemand:initial});
  assert.ok(seen.length>=2);for(const intent of seen)assert.deepEqual(intent,{revision:1,visible:[],pins:[]},'Retry must not acquire a later caller mutation');
  console.log('INITIAL_SDK_DEMAND_PROOF',JSON.stringify({joinAttempts:seen.length,retainedVisible:0}));
 }finally{await call.leave();for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});
