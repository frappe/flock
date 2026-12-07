import {createServer} from 'node:http';
import {readFileSync,mkdtempSync,symlinkSync} from 'node:fs';
import {resolve} from 'node:path';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {freePort,freeRtcBase} from './free-ports';

// Real gateways and WSGI transactions behind one bounded-latency control lane.
// This fixture owns both gateways and restores the runner environment on exit.
export async function cleanupControl(){
 const original=process.env.CONTROL_URL,originalData=process.env.FLOCK_DATA_DIR,originalTurn=process.env.TURN_SECRET_FILE,originalUrls=process.env.TURN_URLS;
 const upstream=original??'http://127.0.0.1:8020';
 const directory=mkdtempSync(resolve('.dev/cleanup-control-'));
 symlinkSync(resolve('.dev/data/fleet-secret'),resolve(directory,'fleet-secret'));
 const credential=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 let lane=Promise.resolve(),submitted=0,completed=0;
 const proxy=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const release=req.url?.endsWith('/release-connection');if(release)submitted++;
  lane=lane.then(async()=>{
   if(release)await new Promise(r=>setTimeout(r,75));
   const response=await fetch(upstream+req.url,{method:'POST',headers:{authorization:String(req.headers.authorization),'x-flock-protocol':'1'},body});
   res.writeHead(response.status);res.end(await response.text());if(release)completed++;
  }).catch(error=>{res.writeHead(502);res.end(JSON.stringify({code:'owned_control_failure',message:String(error)}));});
 });
 const sockets:WebSocket[]=[];let source:any,target:any,closing:Promise<void>|undefined;
 const close=async()=>{
  for(const socket of sockets)socket.terminate();
  try{
   const outcomes=await Promise.allSettled([closing??source?.close(),target?.close()]);await lane;
   const failed=outcomes.find(result=>result.status==='rejected');if(failed?.status==='rejected')throw failed.reason;
  }
  finally{
   try{await new Promise<void>((ready,reject)=>{proxy.close(error=>error&&error.code!=='ERR_SERVER_NOT_RUNNING'?reject(error):ready());proxy.closeIdleConnections();});}
   finally{
   if(original===undefined)delete process.env.CONTROL_URL;else process.env.CONTROL_URL=original;
   if(originalData===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=originalData;
   if(originalTurn===undefined)delete process.env.TURN_SECRET_FILE;else process.env.TURN_SECRET_FILE=originalTurn;
   if(originalUrls===undefined)delete process.env.TURN_URLS;else process.env.TURN_URLS=originalUrls;
   }
  }
 };
 const grant=async(port:number,body:any)=>{
  const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:'Bearer '+credential},body:JSON.stringify(body)});
  return {status:response.status,body:await response.text()};
 };
 try{
  await new Promise<void>(ready=>proxy.listen(0,'127.0.0.1',ready));
  process.env.CONTROL_URL=`http://127.0.0.1:${(proxy.address() as {port:number}).port}`;process.env.FLOCK_DATA_DIR=directory;
  process.env.TURN_SECRET_FILE=resolve('.dev/data/turn-secret');process.env.TURN_URLS='turn:127.0.0.1:3478?transport=udp';
  const {start}=await import('../../packages/server/dist/index.js');
  const sourcePort=await freePort(),targetPort=await freePort();
  source=await start({port:sourcePort,rtcPort:await freeRtcBase(1),testParticipantLimit:64});
  target=await start({port:targetPort,rtcPort:await freeRtcBase(1)});
  const room='cleanup-source-'+randomUUID();
  for(let i=0;i<48;i++){
   const token=JSON.parse((await grant(sourcePort,{room,subject:'peer-'+i})).body);
   const socket=new WebSocket(`ws://127.0.0.1:${sourcePort}/signal`);sockets.push(socket);await once(socket,'open');
   const joined=new Promise<any>(ready=>socket.on('message',raw=>{const m=JSON.parse(String(raw));if(m.id===1)ready(m);}));
   socket.send(JSON.stringify({id:1,method:'join',data:token}));
   if(!(await joined).result)throw Error('Cleanup source admission failed');
  }
  return {signaling:`ws://127.0.0.1:${targetPort}/signal`,grant:(body:any)=>grant(targetPort,body),
   begin:()=>{closing??=source.close();return closing;},close,
   state:()=>({submitted,completed,releaseDelayMs:75})};
 }catch(error){await close();throw error;}
}
