import {readFileSync,existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {resolve} from 'node:path';
import WebSocket from 'ws';
import {startProxy} from './pilot-share-proxy.js';
import {shareSession} from './pilot-share-session.js';
const base=resolve('.dev/suite-pilot'),file=base+'/share-state.json';
export const tunnelArgs=['tunnel','--url','http://127.0.0.1:18085','--http-host-header','suite-flock-pilot.localhost','--no-autoupdate'];
const args=process.argv.slice(2),dry=args.includes('--dry-run');
const hoursIndex=args.indexOf('--hours'),hours=hoursIndex<0?4:Number(args[hoursIndex+1]);
if(!Number.isFinite(hours)||hours<=0||hours>24)throw Error('--hours must be between 0 and 24');
if(args.some((a,i)=>a!=='--dry-run'&&a!=='--hours'&&!(hoursIndex>=0&&i===hoursIndex+1)))throw Error('Unknown share argument');
const room=JSON.parse(readFileSync(base+'/state.json','utf8')).room;
let stop:(()=>Promise<void>)|undefined,closing=false;
async function finish(code=0){if(closing)return;closing=true;await stop?.();process.exit(code)}
const proxy=startProxy(room);let tunnel:ReturnType<typeof spawn>|undefined;
async function closeResources(){
 if(tunnel?.pid&&tunnel.exitCode===null&&tunnel.signalCode===null){const done=once(tunnel,'exit');tunnel.kill('SIGTERM');const timer=setTimeout(()=>tunnel?.kill('SIGKILL'),3000);await done;clearTimeout(timer)}
 await proxy.close();
}
process.on('SIGTERM',()=>void finish());process.on('SIGINT',()=>void finish());
try{
 stop=await shareSession(file,async()=>{
  try{
   await proxy.listen();let origin='http://127.0.0.1:18085';
   if(!dry){
    const executable=resolve(process.env.HOME!,'.local/bin/cloudflared');if(!existsSync(executable))throw Error('cloudflared missing');
    tunnel=spawn(executable,tunnelArgs,{stdio:['ignore','ignore','pipe']});
    origin=await new Promise<string>((resolve,reject)=>{
     const timer=setTimeout(()=>reject(Error('Tunnel URL deadline exceeded')),45000);let text='';
     tunnel!.once('error',error=>{clearTimeout(timer);reject(error)});tunnel!.once('exit',()=>{clearTimeout(timer);reject(Error('Tunnel exited'))});
     tunnel!.stderr!.on('data',chunk=>{text=(text+chunk.toString()).slice(-8192);const match=text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);if(match){clearTimeout(timer);resolve(match[0])}});
    });
   }
   proxy.setOrigin(origin);return {origin,close:closeResources};
  }catch(e){await closeResources();throw e}
 },async origin=>{
  let verified=false,last='';
  for(let i=0;i<15;i++){
   try{
    const page=await fetch(origin+'/meet/internal-sdk/'+room,{signal:AbortSignal.timeout(5000)});if(!page.ok)throw Error('Room page unavailable');
    await new Promise<void>((resolve,reject)=>{const ws=new WebSocket(origin.replace(/^http/,'ws')+'/signal');const timer=setTimeout(()=>{ws.terminate();reject(Error('Signal deadline exceeded'))},5000);ws.on('error',e=>{clearTimeout(timer);reject(e)});ws.on('open',()=>{clearTimeout(timer);ws.close();resolve()})});verified=true;break;
   }catch(e){last=e instanceof Error?e.message:String(e);await new Promise(r=>setTimeout(r,1000))}
  }
  if(!verified)throw Error('Room or WebSocket verification failed: '+last);
 });
 const state=JSON.parse(readFileSync(file,'utf8'));console.log('PILOT_SHARE_READY',state.origin+'/meet/internal-sdk/'+room);
 tunnel?.on('exit',()=>{if(!closing)void finish(1)});
 setTimeout(()=>void finish(),hours*3600000);
}catch(e){console.error('Pilot share failed; resources rolled back:',e instanceof Error?e.message:e);await closeResources();process.exitCode=1}
