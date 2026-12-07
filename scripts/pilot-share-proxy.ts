import http from 'node:http';
import type {Socket} from 'node:net';
const site='suite-flock-pilot.localhost';
const methods=new Set(['join','fresh_grant','leave','participants','moderate','approve','end','next_call']);
export function startProxy(room:string,port=18085,upstreamPorts={suite:18082,call:18083}){
 let origin=`http://127.0.0.1:${port}`;
 const sockets=new Set<Socket>(),attempts=new Map<string,{at:number;count:number}>();
 const allowed=(path:string,method:string)=>{
  if(method==='GET'&&(path==='/login'||path===`/meet/internal-sdk/${room}`||path==='/favicon.ico'||path==='/website_script.js'||/^\/(assets|frontend)\/[a-zA-Z0-9_./-]+$/.test(path)))return true;
  if(['GET','POST'].includes(method)&&['/api/method/suite.mail.api.account.get_user_info','/api/method/suite.api.account.get_logged_in_user','/api/method/frappe.translate.get_boot_translations'].includes(path))return true;
  if(method==='POST'&&['/api/method/login','/api/method/logout'].includes(path))return true;
  const match=path.match(/^\/api\/v2\/method\/suite.meet.api.internal_sdk\.([a-z_]+)$/);
  return method==='POST'&&!!match&&methods.has(match[1]);
 };
 const headers=(req:http.IncomingMessage)=>{
  const h:http.IncomingHttpHeaders={...req.headers,host:site,'x-frappe-site-name':site,'x-pilot-origin':origin,'x-forwarded-proto':origin.startsWith('https:')?'https':'http','x-forwarded-host':new URL(origin).host};
  delete h['forwarded'];delete h['x-forwarded-for'];return h;
 };
 const server=http.createServer(async(req,res)=>{
  let path:string;try{path=new URL(req.url!,'http://local').pathname}catch{res.writeHead(400).end();return}
  if(!allowed(path,req.method!)){res.writeHead(403).end('Pilot endpoint unavailable');return}
  if(new URL(req.url!,'http://local').searchParams.has('cmd')){res.writeHead(403).end();return}
  let body=Buffer.alloc(0);
  try{
   for await(const chunk of req){body=Buffer.concat([body,chunk]);if(body.length>65536){res.writeHead(413).end();return}}
   if(body.length){
    const type=String(req.headers['content-type']??'').split(';')[0];let data;
    if(type==='application/json')data=JSON.parse(body.toString());
    else if(type==='application/x-www-form-urlencoded')data=Object.fromEntries(new URLSearchParams(body.toString()));
    else {res.writeHead(415).end();return}
    if(data&&Object.hasOwn(data,'cmd')){res.writeHead(403).end();return}
   }
  }catch{res.writeHead(400).end();return}

  if(path==='/api/method/login'){
   const key=origin.startsWith('https:')?String(req.headers['cf-connecting-ip']??'unknown'):'loopback';
   const now=Date.now();for(const [k,v] of attempts)if(now-v.at>60000)attempts.delete(k);
   const row=attempts.get(key)??{at:now,count:0};attempts.set(key,row);
   if(++row.count>10||attempts.size>10000){res.writeHead(429,{'retry-after':'60'}).end('Try again later');return}
  }
  const upstream=http.request({host:'127.0.0.1',port:upstreamPorts.suite,path:req.url,method:req.method,headers:headers(req)},response=>{
   const out={...response.headers,'cache-control':'no-store','referrer-policy':'same-origin','content-security-policy':`connect-src 'self' ${origin.replace(/^http/,'ws')}`};
   if(origin.startsWith('https:')&&out['set-cookie'])out['set-cookie']=out['set-cookie'].map(c=>c.replace(/;\s*Domain=[^;]+/ig,'')+( /;\s*Secure/i.test(c)?'':'; Secure')+(/;\s*SameSite=/i.test(c)?'':'; SameSite=Lax'));
   if(out.location?.startsWith('http://127.0.0.1:18082'))out.location=out.location.replace('http://127.0.0.1:18082',origin);
   res.writeHead(response.statusCode??502,out);response.pipe(res);
  });upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()});upstream.end(body);
 });
 server.requestTimeout=15000;server.headersTimeout=10000;
 server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket))});
 server.on('upgrade',(req,socket,head)=>{
  if(req.url!=='/signal'){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return}
  const upstream=http.request({host:'127.0.0.1',port:upstreamPorts.call,path:'/signal',headers:headers(req)});
  upstream.on('upgrade',(response,peer,rest)=>{
   sockets.add(peer);peer.on('close',()=>sockets.delete(peer));
   socket.write('HTTP/1.1 101 Switching Protocols\r\n'+Object.entries(response.headers).map(([k,v])=>`${k}: ${Array.isArray(v)?v.join(', '):(v??'')}`).join('\r\n')+'\r\n\r\n');
   if(rest.length)socket.write(rest);if(head.length)peer.write(head);socket.pipe(peer).pipe(socket);socket.on('error',()=>peer.destroy());peer.on('error',()=>socket.destroy());socket.on('close',()=>peer.destroy());peer.on('close',()=>socket.destroy());
  });upstream.on('response',r=>{socket.end(`HTTP/1.1 ${r.statusCode} Rejected\r\n\r\n`);r.resume()});upstream.on('error',()=>socket.destroy());upstream.end();
 });
 return {server,setOrigin:(value:string)=>{origin=value},listen:()=>new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve)}),close:async()=>{for(const s of sockets)s.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()))}};
}
