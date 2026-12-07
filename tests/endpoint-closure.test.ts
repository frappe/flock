import {nodeControl, closeHttp} from './fixtures/node-control.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {decodeRawData} from '../packages/server/src/ws-data.js';
const fixture=await nodeControl(import.meta.url);
function client(url:string){
 const ws=new WebSocket(url);let id=0;const waits=new Map<number,(m:any)=>void>();
 ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));waits.get(m.id)?.(m);waits.delete(m.id);});
 ws.on('close',()=>{for(const reply of waits.values())reply({error:{code:'socket_closed'}});waits.clear();});
 return {ws,ready:new Promise<void>(r=>ws.once('open',r)),request:(method:string,data:any)=>new Promise<any>((resolve,reject)=>{
  const next=++id,timer=setTimeout(()=>reject(Error('Timed out '+method)),8000);
  waits.set(next,m=>{clearTimeout(timer);resolve(m);});ws.send(JSON.stringify({id:next,method,data}));
 })};
}
async function until(check:()=>Promise<boolean>){for(let i=0;i<50;i++){if(await check())return;await new Promise(r=>setTimeout(r,100));}assert.fail('Enforcement did not complete');}
test('closed endpoint permits a fresh rejoin, without accepting any old grant',async()=>{
 const app=await start({port:0,rtcPort:50574,workerCount:1});const sockets:WebSocket[]=[];
 const base='http://127.0.0.1:'+(app.server.address() as any).port;
 const post=async(path:string,body:any)=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify(body)});return r.json();};
 const room='close-'+randomUUID();
 const grant=(subject:string,endpoint:string)=>post('/v1/grants',{room,subject,endpoint,actions:[]});
 const join=async(g:any)=>{const c=client(base.replace('http:','ws:')+'/signal');sockets.push(c.ws);await c.ready;return {c,result:await c.request('join',g)};};
 const receipt=async(id:string)=>{const r=await fetch(base+'/v1/operations/'+id,{headers:{authorization:'Bearer '+fixture.alpha.secret}});return r.json();};
 try{
  const host=await grant('host','host');assert.ok((await join(host)).result.result);
  const first=await grant('member','first'),unused=await grant('member','first');
  const {c}=await join(first);assert.ok((await c.request('leave',{})).result);
  const operation_id=randomUUID();
  assert.equal((await post('/v1/moderation',{room,session:first.session,subject:'member',endpoint:'first',kind:'close_endpoint',operation_id})).accepted,true);
  await until(async()=>!!(await receipt(operation_id)).enforcement?.delivered_at);
  assert.equal((await grant('member','first')).code,'endpoint_closed');
  assert.equal((await join(unused)).result.error.code,'endpoint_closed');
  const fresh=await grant('member','second');assert.equal(fresh.session,first.session);
  assert.ok((await join(fresh)).result.result);
 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});

test('native enforcement receipt fences an admit response held after database commit',async()=>{
 let held=false,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const proxy=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const upstream=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1'},body});
  const result=await upstream.text();
  if(req.url==='/internal/v1/admit'){held=true;await gate;}
  res.writeHead(upstream.status,{'content-type':'application/json'});res.end(result);
 });
 await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));
 process.env.CONTROL_URL='http://127.0.0.1:'+(proxy.address() as any).port;
 const app=await start({port:0,rtcPort:50575,workerCount:1});let c:ReturnType<typeof client>|undefined;
 const base='http://127.0.0.1:'+(app.server.address() as any).port;
 const post=async(path:string,body:any)=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify(body)});return r.json();};
 try{
  const room='race-'+randomUUID(),grant=await post('/v1/grants',{room,subject:'member',endpoint:'first',actions:[]});
  c=client(base.replace('http:','ws:')+'/signal');await c.ready;
  const joining=c.request('join',grant);await until(async()=>held);
  const operation_id=randomUUID();
  assert.equal((await post('/v1/moderation',{room,session:grant.session,subject:'member',endpoint:'first',kind:'close_endpoint',operation_id})).accepted,true);
  await until(async()=>{
   const r=await fetch(base+'/v1/operations/'+operation_id,{headers:{authorization:'Bearer '+fixture.alpha.secret}});
   return !!(await r.json()).enforcement?.delivered_at;
  });
  release();assert.equal((await joining).error.code,'endpoint_closed');
  const health=await (await fetch(base+'/health')).json();
  assert.equal(health.workers.reduce((n:number,w:any)=>n+w.transports,0),0);
 }finally{release();c?.ws.terminate();await app.close();await closeHttp(proxy);process.env.CONTROL_URL=fixture.url;}
});


test('closure waits for native transport creation held before registration',async()=>{
 const Router=createRequire(import.meta.url)(resolve('node_modules/mediasoup/node/lib/Router.js')).RouterImpl;
 const original=Router.prototype.createWebRtcTransport;
 let held=false,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 const app=await start({port:0,rtcPort:50577,workerCount:1});const sockets:WebSocket[]=[];
 const base='http://127.0.0.1:'+(app.server.address() as any).port;
 const post=async(path:string,body:any)=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify(body)});return r.json();};
 const room='native-race-'+randomUUID();
 const observe=async(id:string)=>{const r=await fetch(base+'/v1/operations/'+id,{headers:{authorization:'Bearer '+fixture.alpha.secret}});return r.json();};
 try{
  let target:any,grant:any;
  for(const subject of ['host','member']){
   const g=await post('/v1/grants',{room,subject,endpoint:subject});
   const c=client(base.replace('http:','ws:')+'/signal');sockets.push(c.ws);await c.ready;assert.ok((await c.request('join',g)).result);
   if(subject==='member'){target=c;grant=g;}
  }
  Router.prototype.createWebRtcTransport=async function(options:any){const transport=await original.call(this,options);held=true;await gate;return transport;};
  const creating=target.request('createTransport',{direction:'send'});await until(async()=>held);
  const operation_id=randomUUID();
  await post('/v1/moderation',{kind:'close_endpoint',room,session:grant.session,subject:'member',endpoint:'member',operation_id});
  await new Promise(r=>setTimeout(r,1300));
  assert.equal((await observe(operation_id)).enforcement?.delivered_at,null,'A held native result is not stop proof');
  release();await creating;
  await until(async()=>!!(await observe(operation_id)).enforcement?.delivered_at);
  const health=await (await fetch(base+'/health')).json();
  assert.equal(health.workers.reduce((n:number,w:any)=>n+w.transports,0),0,'Late transport result was closed before the receipt');
 }finally{release();Router.prototype.createWebRtcTransport=original;for(const ws of sockets)ws.terminate();await app.close();}
});
