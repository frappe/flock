import {createServer,request} from 'node:http';
const target='103.48.90.155';
export const server=createServer((req,res)=>{
 const upstream=request({host:target,port:7898,path:req.url,method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res)});
 upstream.on('error',()=>res.writeHead(502).end());req.pipe(upstream);
});
server.on('upgrade',(req,socket,head)=>{
 const upstream=request({host:target,port:7898,path:'/signal',headers:req.headers});
 upstream.on('upgrade',(reply,stream,data)=>{socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(reply.headers).map(([k,v])=>`${k}: ${Array.isArray(v)?v.join(', '):(v??'')}\r\n`).join('')+'\r\n');if(data.length)socket.write(data);if(head.length)stream.write(head);socket.pipe(stream);stream.pipe(socket);socket.on('error',()=>stream.destroy());stream.on('error',()=>socket.destroy())});
 upstream.on('error',()=>socket.destroy());upstream.end();
});
server.listen(17898,'127.0.0.1');
console.log('PUBLISHER_PROXY_READY');
