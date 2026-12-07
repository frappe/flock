import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
test('test-profile join correlates queue and admit timings; production omits them',async()=>{
 for(const measured of [true,false]){
  const app=await start(measured?{port:7853,rtcPort:50122,testParticipantLimit:3}:{port:7853,rtcPort:50122});
  let ws:WebSocket|undefined;
  try{
   const secret=fixture.alpha.secret;
   const grant=await(await fetch('http://127.0.0.1:7853/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room:'timing-'+crypto.randomUUID(),subject:'timing'})})).json();
   ws=new WebSocket('ws://127.0.0.1:7853/signal');await new Promise(r=>ws!.once('open',r));
   const reply=new Promise<any>(r=>ws!.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)r(m)}));
   ws.send(JSON.stringify({id:1,method:'join',data:grant}));const message=await reply;assert.ok(message.result,JSON.stringify(message));
   const timing=message.result.scaleTiming;
   if(measured){assert.ok(timing.queueMs>=0);for(const stage of ['admit']){assert.ok(timing[stage].elapsedMs>=0);assert.match(timing[stage].serverTiming,/project_lock;dur=/)}}else assert.equal(timing,undefined);
  }finally{ws?.terminate();await app.close()}
 }
});
