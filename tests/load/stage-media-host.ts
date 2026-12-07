import {start} from '../../packages/server/src/index.js';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {request as httpRequest} from 'node:http';
const app=await start({port:7899,rtcPort:50500,workerCount:6,testParticipantLimit:1004,
  roomWorkerParticipantLimit:Number(process.env.FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT??8)});
const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
const server=createServer(async(req,res)=>{
 try{
  if(req.url==='/grant'){
   let body='';for await(const c of req){body+=c;if(body.length>8192)throw Error('body');}
   const result=await fetch('http://127.0.0.1:7899/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body});res.end(await result.text());
  }else res.end('stage-media-host');
 }catch(e){res.statusCode=500;res.end(String(e));}
});
server.on('upgrade',(req,socket,head)=>{
 const upstream=httpRequest({host:'127.0.0.1',port:7899,path:'/signal',headers:req.headers});
 upstream.on('upgrade',(response,stream,data)=>{socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(response.headers).map(([k,v])=>`${k}: ${Array.isArray(v)?v.join(', '):(v??'')}\r\n`).join('')+'\r\n');if(data.length)socket.write(data);if(head.length)stream.write(head);socket.pipe(stream);stream.pipe(socket);socket.on('error',()=>stream.destroy());stream.on('error',()=>socket.destroy());});
 upstream.on('error',()=>socket.destroy());upstream.end();
});
server.listen(7898,'127.0.0.1');
for(const sig of ['SIGINT','SIGTERM'] as const)process.on(sig,()=>{server.close();void app.close().then(()=>process.exit());});
console.log('STAGE_MEDIA_HOST_READY');
