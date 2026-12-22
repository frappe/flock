import {nodeControl,closeHttp} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('bounded lane admits concurrent joins through slow control without overload',async(t)=>{
  const original=process.env.CONTROL_URL;let inflight=0,peak=0,release=()=>{};const overlap=new Promise<void>(r=>{release=r;});
  const proxy=createServer(async(req,res)=>{
    let body='';for await(const c of req)body+=c;
    if(req.url?.endsWith('/admit')){peak=Math.max(peak,++inflight);if(inflight===1)setTimeout(release,2000).unref();if(inflight===4)release();await overlap;inflight--;}
    const response=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1','content-type':'application/json'},body});
    res.statusCode=response.status;res.end(await response.text());
  });
  let app:Awaited<ReturnType<typeof start>>|undefined;const sockets:WebSocket[]=[];
  t.after(async()=>{for(const ws of sockets)ws.terminate();try{await app?.close();}finally{try{await closeHttp(proxy);}finally{if(original===undefined)delete process.env.CONTROL_URL;else process.env.CONTROL_URL=original;}}});
  await new Promise<void>(r=>proxy.listen(8070,'127.0.0.1',r));process.env.CONTROL_URL='http://127.0.0.1:8070';
  app=await start({port:7883,rtcPort:50183,testParticipantLimit:64,testAdmissionConcurrency:4});
  const secret=fixture.alpha.secret,room='lane-'+randomUUID();
  const join=async(subject:string)=>{
    const grant=await(await fetch('http://127.0.0.1:7883/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject})})).json();
    const ws=new WebSocket('ws://127.0.0.1:7883/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));
    const reply=await new Promise<any>(r=>{ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)r(m);});ws.send(JSON.stringify({id:1,method:'join',data:{...grant,protocol:1}}));});
    return {grant,reply};
  };
  const results=await Promise.all(['a','b','c','d'].map(join));
  for(const {reply} of results)assert.ok(reply.result,'concurrent join admitted: '+JSON.stringify(reply.error));
  assert.equal(peak,4,'four held admits overlap in the lane');
  const [first]=results;
  assert.equal(typeof first.reply.result.connection,'string');
  const census=await join('census');
  assert.ok(census.reply.result);
  const censusRoom=await(await fetch(`http://127.0.0.1:7883/v1/projects/${census.grant.project}/rooms/${room}`,{headers:{authorization:`Bearer ${secret}`}})).json();
  assert.equal(censusRoom.participants,5,'concurrent first joins converge on one room');
});

test('concurrent lane keeps grant single-use',async(t)=>{
  const original=process.env.CONTROL_URL;
  const proxy=createServer(async(req,res)=>{
    let body='';for await(const c of req)body+=c;
    if(req.url?.endsWith('/admit'))await new Promise(r=>setTimeout(r,150));
    const response=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1','content-type':'application/json'},body});
    res.statusCode=response.status;res.end(await response.text());
  });
  let app:Awaited<ReturnType<typeof start>>|undefined;const sockets:WebSocket[]=[];
  t.after(async()=>{for(const ws of sockets)ws.terminate();try{await app?.close();}finally{try{await closeHttp(proxy);}finally{if(original===undefined)delete process.env.CONTROL_URL;else process.env.CONTROL_URL=original;}}});
  await new Promise<void>(r=>proxy.listen(8071,'127.0.0.1',r));process.env.CONTROL_URL='http://127.0.0.1:8071';
  app=await start({port:7884,rtcPort:50184,testParticipantLimit:64,testAdmissionConcurrency:4});
  const secret=fixture.alpha.secret,room='single-use-'+randomUUID();
  const grant=await(await fetch('http://127.0.0.1:7884/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject:'once'})})).json();
  const joinWith=async()=>{
    const ws=new WebSocket('ws://127.0.0.1:7884/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));
    return new Promise<any>(r=>{ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)r(m);});ws.send(JSON.stringify({id:1,method:'join',data:{...grant,protocol:1}}));});
  };
  const [first,second]=await Promise.all([joinWith(),joinWith()]);
  const admitted=[first,second].filter(m=>m.result),rejected=[first,second].filter(m=>m.error);
  assert.equal(admitted.length,1,'exactly one concurrent attach consumes the proof');
  assert.equal(rejected.length,1);
  assert.equal(rejected[0].error.code,'grant_replayed');
  assert.ok(admitted[0].result);
});
