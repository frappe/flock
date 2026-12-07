import {nodeControl,closeHttp} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('two concurrent admissions survive cold execution startup within the join budget',async(t)=>{
 const original=process.env.CONTROL_URL;let entered!:()=>void;
 const blocked=new Promise<void>(r=>entered=r);let first=true;
 const proxy=createServer(async(req,res)=>{
  let body='';for await(const c of req)body+=c;
  if(req.url?.endsWith('/admit')&&first){first=false;entered();await new Promise(r=>setTimeout(r,350));}
  const response=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1'},body});
  res.statusCode=response.status;if(response.headers.get('server-timing'))res.setHeader('server-timing',response.headers.get('server-timing')!);res.end(await response.text());
 });
 let app:Awaited<ReturnType<typeof start>>|undefined;const sockets:WebSocket[]=[];
 t.after(async()=>{for(const ws of sockets)ws.terminate();try{await app?.close();}finally{try{await closeHttp(proxy);}finally{if(original===undefined)delete process.env.CONTROL_URL;else process.env.CONTROL_URL=original;}}});
 await new Promise<void>(r=>proxy.listen(8056,'127.0.0.1',r));process.env.CONTROL_URL='http://127.0.0.1:8056';
 app=await start({port:7856,rtcPort:50127});
 const secret=fixture.alpha.secret,room='cold-admission-'+crypto.randomUUID();
 const mint=async(subject:string)=>(await(await fetch('http://127.0.0.1:7856/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject})})).json());
 const connect=async()=>{const ws=new WebSocket('ws://127.0.0.1:7856/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));return {join:(grant:any)=>new Promise<any>(r=>{ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)r(m)});ws.send(JSON.stringify({id:1,method:'join',data:{...grant,protocol:1}}));})};};
  const grants=await Promise.all([mint('first'),mint('second')]),clients=await Promise.all([connect(),connect()]);
  const began=performance.now(),firstJoin=clients[0].join(grants[0]);await blocked;
  const responses=await Promise.all([firstJoin,clients[1].join(grants[1])]);
  console.log('COLD_ADMISSION',JSON.stringify({elapsedMs:performance.now()-began,admitted:responses.filter(r=>r.result).length,errors:responses.filter(r=>r.error).map(r=>r.error.code)}));
  assert.equal(responses.filter(r=>r.result).length,2,'Cold first admission must leave time for the second reserved connection');
  assert.ok(performance.now()-began<3000);
});
