import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {nodeControl,closeHttp} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);

test('bulk connection cleanup leaves an independent admission inside its three-second budget',{timeout:25000},async(t)=>{
 const original=process.env.CONTROL_URL,sockets:WebSocket[]=[];
 let source:Awaited<ReturnType<typeof start>>|undefined,bystander:Awaited<ReturnType<typeof start>>|undefined,closing:Promise<void>|undefined;
 let lane=Promise.resolve(),submitted=0,completed=0,entered!:()=>void;
 const firstRelease=new Promise<void>(ready=>entered=ready);
 // A real control worker behind a FIFO network adapter with a bounded 75-ms
 // release cost. Requests and transactions still reach the real WSGI service.
 const proxy=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const release=req.url?.endsWith('/release-connection');if(release){submitted++;entered();}
  lane=lane.then(async()=>{
   if(release)await new Promise(r=>setTimeout(r,75));
   const response=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1'},body});
   res.writeHead(response.status);res.end(await response.text());if(release)completed++;
  });
 });
 t.after(async()=>{
  for(const socket of sockets)socket.terminate();
  try{if(closing)await closing;else await source?.close();await bystander?.close();await lane;}
  finally{try{await closeHttp(proxy);}finally{process.env.CONTROL_URL=original;}}
 });
 await new Promise<void>(ready=>proxy.listen(0,'127.0.0.1',ready));
 process.env.CONTROL_URL=`http://127.0.0.1:${(proxy.address() as {port:number}).port}`;
 source=await start({port:7826,rtcPort:18241,testParticipantLimit:64});
 bystander=await start({port:7827,rtcPort:18242});
 const room='cleanup-'+randomUUID();
 const grant=async(port:number,room:string,subject:string)=>await(await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify({room,subject})})).json();
 const connect=async(port:number)=>{const socket=new WebSocket(`ws://127.0.0.1:${port}/signal`);sockets.push(socket);await once(socket,'open');return socket;};
 const admit=(socket:WebSocket,token:any,budget=5000)=>new Promise<any>(ready=>{
  const timer=setTimeout(()=>ready({timedOut:true}),budget);
  socket.on('message',raw=>{const message=JSON.parse(String(raw));if(message.id===1){clearTimeout(timer);ready(message);}});
  socket.send(JSON.stringify({id:1,method:'join',data:token}));
 });
 for(let i=0;i<48;i++)assert.ok((await admit(await connect(7826),await grant(7826,room,'peer-'+i))).result);
 const token=await grant(7827,'independent-'+randomUUID(),'newcomer'),socket=await connect(7827);
 closing=source.close();await firstRelease;
 // Let already-owned close callbacks enter the adapter before the independent
 // request. A bounded cleanup sender must leave room for that request.
 await new Promise(r=>setImmediate(r));
 const startAt=performance.now(),reply=await admit(socket,token,3000),elapsedMs=performance.now()-startAt;
 console.log('CLEANUP_ADMISSION_PROOF',JSON.stringify({elapsedMs,submitted,completed,timedOut:!!reply.timedOut,joined:!!reply.result,releaseDelayMs:75}));
 assert.ok(reply.result,'Independent admission exceeded its existing three-second budget during cleanup');
 assert.ok(elapsedMs<3000);
 await closing;
 assert.equal(completed,48,'Close must wait for every owned connection release');
});
