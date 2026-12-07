import {nodeControl,closeHttp} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
test('queued join returns typed overload before socket timeout and leaves its proof unconsumed',async(t)=>{
 const original=process.env.CONTROL_URL;let release!:()=>void,entered!:()=>void;
 const hold=new Promise<void>(r=>release=r),blocked=new Promise<void>(r=>entered=r);let firstConsume=true;
 const proxy=createServer(async(req,res)=>{
  let body='';for await(const c of req)body+=c;
  if(req.url?.endsWith('/admit')&&firstConsume){firstConsume=false;entered();await new Promise(r=>setTimeout(r,2000))}
  const response=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1'},body});res.statusCode=response.status;if(response.headers.get('server-timing'))res.setHeader('server-timing',response.headers.get('server-timing')!);res.end(await response.text());
 });
 let app:Awaited<ReturnType<typeof start>>|undefined;const sockets:WebSocket[]=[];let timer:NodeJS.Timeout|undefined;
 t.after(async()=>{clearTimeout(timer);release();for(const ws of sockets)ws.terminate();try{await app?.close();}finally{try{await closeHttp(proxy);}finally{if(original===undefined)delete process.env.CONTROL_URL;else process.env.CONTROL_URL=original;}}});
 let first:Promise<any>|undefined;
 await new Promise<void>(r=>proxy.listen(8055,'127.0.0.1',r));process.env.CONTROL_URL='http://127.0.0.1:8055';
 app=await start({port:7855,rtcPort:50124,testParticipantLimit:3,testAdmissionConcurrency:1});
 const secret=fixture.alpha.secret,room='queue-wait-'+crypto.randomUUID();
 const mint=async(subject:string)=>(await(await fetch('http://127.0.0.1:7855/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject})})).json());
 const client=async()=>{const ws=new WebSocket('ws://127.0.0.1:7855/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));return {ws,request:(id:number,method:string,data:any)=>new Promise<any>(r=>{const listener=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===id){ws.off('message',listener);r(m)}};ws.on('message',listener);ws.send(JSON.stringify({id,method,data}))})}};
  const g1=await mint('first'),g2=await mint('second'),c1=await client(),c2=await client();
  first=c1.request(1,'join',g1);await blocked;
  const queuedAt=performance.now();
  const waiting=c2.request(1,'join',g2);
  const response=await Promise.race([waiting,new Promise<any>(r=>{timer=setTimeout(()=>r({error:{code:'timeout'}}),6000)})]);
  assert.equal(response.error?.code,'room_busy');assert.ok(performance.now()-queuedAt<1000,'Queued proof must return to SDK retry pacing within 1000ms');release();assert.ok((await first).result);
  const retry=await client();assert.ok((await retry.request(1,'join',g2)).result,'Expired queued proof must remain usable');
  assert.equal((await c2.request(2,'mediaInventory',{})).error.code,'not_joined','Expired queued call must not allocate later');
});
