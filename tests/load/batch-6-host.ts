import {start} from '../../packages/server/src/index.js';
import {createServer,request} from 'node:http';
import {readFileSync} from 'node:fs';
const app=await start({port:7899,rtcPort:50109,testParticipantLimit:1004,workerCount:12,roomWorkerParticipantLimit:4});
const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
const room=`batch6-${Date.now()}`;
const allowed=(ip:string|undefined)=>['127.0.0.1','103.48.90.246'].includes((ip??'').replace('::ffff:',''));
const server=createServer(async(req,res)=>{
 if(!allowed(req.socket.remoteAddress)){res.writeHead(403).end();return;}
 try {
  if(req.url==='/grant'){
   let body='';for await(const c of req){body+=c;if(body.length>8192)throw Error('body');}
   const result=await fetch('http://127.0.0.1:7899/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body});res.statusCode=result.status;res.end(await result.text());
  }else if(req.url==='/probe.js'){res.setHeader('Content-Type','text/javascript');res.end(readFileSync('.dev/scale-batch-1/probe.js'));}
  else if(req.url==='/room')res.end(room);
  else if(req.url==='/health'){const r=await fetch('http://127.0.0.1:7899/health');const data=await r.json();data.hostMetrics={observedAt:Date.now(),network:Object.fromEntries(['dev','snmp','udp','softnet_stat'].map(k=>[k,readFileSync('/proc/net/'+k,'utf8')])),stat:readFileSync('/proc/stat','utf8'),meminfo:readFileSync('/proc/meminfo','utf8'),pressure:Object.fromEntries(['cpu','memory','io'].map(k=>[k,readFileSync('/proc/pressure/'+k,'utf8')]))};res.setHeader('Content-Type','application/json');res.end(JSON.stringify(data));}
  else res.end('<script type="module" src="/probe.js"></script>');
 }catch(e){res.statusCode=500;res.end(String(e));}
});
server.on('upgrade',(req,socket,head)=>{
 if(!allowed(req.socket.remoteAddress)){socket.destroy();return;}
 const upstream=request({host:'127.0.0.1',port:7899,path:'/signal',headers:req.headers});
 upstream.on('upgrade',(response,stream,data)=>{socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(response.headers).map(([k,v])=>`${k}: ${Array.isArray(v)?v.join(', '):(v??'')}\r\n`).join('')+'\r\n');if(data.length)socket.write(data);if(head.length)stream.write(head);socket.pipe(stream);stream.pipe(socket);socket.on('error',()=>stream.destroy());stream.on('error',()=>socket.destroy());});
 upstream.on('error',()=>socket.destroy());upstream.end();
});
server.listen(7898,'0.0.0.0');
for(const sig of ['SIGINT','SIGTERM'] as const)process.on(sig,()=>{server.close();void app.close().then(()=>process.exit());});
console.log('BATCH6_HOST_READY',room,JSON.stringify({workers:12,affinityThreshold:4,participantTestLimit:1004}));
