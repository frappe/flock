import {nodeControl,closeHttp} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('a large-room storm gets room_busy before joining an unbounded control queue',async(t)=>{
 const original=process.env.CONTROL_URL;let release!:()=>void,entered!:()=>void;
 const hold=new Promise<void>(r=>release=r),blocked=new Promise<void>(r=>entered=r);
 const proxy=createServer(async(req,res)=>{
  let body='';for await(const c of req)body+=c;
  if(req.url?.endsWith('/admit')){entered();await hold;}
  const result=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1'},body});res.statusCode=result.status;if(result.headers.get('server-timing'))res.setHeader('server-timing',result.headers.get('server-timing')!);res.end(await result.text());
 });
 let app:Awaited<ReturnType<typeof start>>|undefined;const sockets:WebSocket[]=[];let timer:NodeJS.Timeout|undefined;
 t.after(async()=>{clearTimeout(timer);release();for(const ws of sockets)ws.terminate();try{await app?.close();}finally{try{await closeHttp(proxy);}finally{if(original===undefined)delete process.env.CONTROL_URL;else process.env.CONTROL_URL=original;}}});
 await new Promise<void>(r=>proxy.listen(8052,'127.0.0.1',r));process.env.CONTROL_URL='http://127.0.0.1:8052';
 app=await start({port:7852,rtcPort:50121,testParticipantLimit:1004});
 const secret=fixture.alpha.secret;
 const room='storm-'+randomUUID();
 const grant=await(await fetch('http://127.0.0.1:7852/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject:'alice'})})).json();
 const join=async()=>{const ws=new WebSocket('ws://127.0.0.1:7852/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));return new Promise<any>(r=>{ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)r(m)});ws.send(JSON.stringify({id:1,method:'join',data:grant}));});};
  const first=join();await blocked;
  const queued=Array.from({length:32},()=>join());
  const result=await Promise.race([Promise.any(queued.map(p=>p.then(m=>{if(m.error?.code!=='room_busy')throw Error(JSON.stringify(m));return m;}))),new Promise<any>(r=>{timer=setTimeout(()=>r({error:{code:'timeout'}}),500)})]);
  assert.equal(result.error.code,'room_busy');release();await first;
});
