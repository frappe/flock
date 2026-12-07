import {nodeControl,closeHttp} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('a stalled room admission does not stall an independent Room',async(t)=>{
 const port=Number(process.env.TEST_ADMISSION_PORT??7869),rtcPort=Number(process.env.TEST_ADMISSION_RTC_PORT??50119);
 const base=`http://127.0.0.1:${port}`;
 const original=process.env.CONTROL_URL;let release!:()=>void,entered!:()=>void;
 const enteredPromise=new Promise<void>(r=>entered=r),hold=new Promise<void>(r=>release=r);
 const slow='slow-'+randomUUID();
 const proxy=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  if(req.url?.endsWith('/admit')&&JSON.parse(raw).room===slow){entered();await hold;}
  const response=await fetch(fixture.url+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1','content-type':'application/json'},body:raw});
  res.statusCode=response.status;res.end(await response.text());
 });
 let app:Awaited<ReturnType<typeof start>>|undefined;const sockets:WebSocket[]=[];
 t.after(async()=>{release();for(const ws of sockets)ws.terminate();try{await app?.close();}finally{try{await closeHttp(proxy);}finally{if(original===undefined)delete process.env.CONTROL_URL;else process.env.CONTROL_URL=original;}}});
 await new Promise<void>(r=>proxy.listen(Number(process.env.TEST_ADMISSION_PROXY_PORT??8069),'127.0.0.1',r));process.env.CONTROL_URL=`http://127.0.0.1:${(proxy.address() as {port:number}).port}`;
 app=await start({port,rtcPort});
 const secret=fixture.alpha.secret;
 const join=async(room:string)=>{
  const g=await(await fetch(base+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject:'alice'})})).json();
  const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));
  return new Promise<any>(r=>{ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)r(m);});ws.send(JSON.stringify({id:1,method:'join',data:{...g,protocol:1}}));});
 };
 try{
  const first=join(slow);await enteredPromise;
  let timer:NodeJS.Timeout|undefined;
  try{assert.ok((await Promise.race([join('fast-'+randomUUID()),new Promise<any>((_,j)=>{timer=setTimeout(()=>j(Error('unrelated room blocked')),1500);})])).result);}finally{clearTimeout(timer);release();await first;}
 }finally{release();}
});
