import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {nodeControl,closeHttp} from './fixtures/node-control.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
const fixture=await nodeControl(import.meta.url);

test('gateway close waits for its owned connection-release acknowledgement',{timeout:10000},async(t)=>{
 const original=process.env.CONTROL_URL;
 let release!:()=>void,entered!:()=>void;
 const hold=new Promise<void>(r=>release=r),blocked=new Promise<void>(r=>entered=r);
 const proxy=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  if(req.url?.endsWith('/release-connection')){entered();await hold;}
  const response=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1'},body});
  res.statusCode=response.status;res.end(await response.text());
 });
 let app:Awaited<ReturnType<typeof start>>|undefined,ws:WebSocket|undefined,closing:Promise<void>|undefined;
 t.after(async()=>{release();ws?.terminate();try{if(closing)await closing;else await app?.close();}finally{try{await closeHttp(proxy);}finally{process.env.CONTROL_URL=original;}}});
 await new Promise<void>(r=>proxy.listen(0,'127.0.0.1',r));
 process.env.CONTROL_URL=`http://127.0.0.1:${(proxy.address() as {port:number}).port}`;
 app=await start({port:7836,rtcPort:50196});
 const grant=await(await fetch('http://127.0.0.1:7836/v1/grants',{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify({room:'close-'+randomUUID(),subject:'close'})})).json();
 ws=new WebSocket('ws://127.0.0.1:7836/signal');await once(ws,'open');
 const reply=new Promise<any>(r=>{ws!.on('message',raw=>{const message=JSON.parse(decodeRawData(raw));if(message.id===1)r(message);});});ws.send(JSON.stringify({id:1,method:'join',data:grant}));
 const joined=await reply;assert.ok(joined.result,JSON.stringify(joined.error));
 let returned=false;closing=app.close().then(()=>{returned=true;});
 await blocked;
 const early=await Promise.race([closing.then(()=>true),new Promise<boolean>(r=>setTimeout(()=>r(false),100))]);
 console.log('GATEWAY_CLOSE_BARRIER',JSON.stringify({closeReturnedBeforeRelease:returned}));
 assert.equal(early,false,'close must await the already-owned release operation');
 release();await closing;
});
