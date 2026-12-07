import {start} from '../../packages/server/src/index.js';
import {createServer,request} from 'node:http';
import {readFileSync} from 'node:fs';
const app=await start({port:7899,rtcPort:50590,workerCount:1});
const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
const proxy=createServer(async(req,res)=>{
 if(req.socket.remoteAddress!=='127.0.0.1'){res.writeHead(403).end();return;}
 try{
  if(req.url==='/grant'){
   let body='';for await(const chunk of req){body+=chunk;if(body.length>8192)throw Error('request too large');}
   const response=await fetch('http://127.0.0.1:7899/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body});
   res.writeHead(response.status,{'content-type':'application/json'}).end(await response.text());
  }else res.writeHead(404).end();
 }catch{res.writeHead(500).end('grant unavailable');}
});
proxy.on('upgrade',(req,socket,head)=>{
 if(req.socket.remoteAddress!=='127.0.0.1'){socket.destroy();return;}
 const upstream=request({host:'127.0.0.1',port:7899,path:'/signal',headers:req.headers});
 upstream.on('upgrade',(response,stream,data)=>{
  socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(response.headers).map(([k,v])=>`${k}: ${Array.isArray(v)?v.join(', '):(v??'')}\r\n`).join('')+'\r\n');
  if(data.length)socket.write(data);if(head.length)stream.write(head);
  socket.pipe(stream);stream.pipe(socket);socket.on('error',()=>stream.destroy());stream.on('error',()=>socket.destroy());
 });
 upstream.on('error',()=>socket.destroy());upstream.end();
});
await new Promise<void>(r=>proxy.listen(7898,'127.0.0.1',r));
console.log('GROUP_HOST_READY',JSON.stringify({pid:process.pid}));
for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>{proxy.close();void app.close().then(()=>process.exit(0));});
