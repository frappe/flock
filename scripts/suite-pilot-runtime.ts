import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {configureOwnedTurn,suitePilotTurn} from './turn-config.mjs';
import {start} from '../packages/server/src/index.js';
const root=process.cwd(),base=resolve('.dev/suite-pilot');
const children:ReturnType<typeof spawn>[]=[];
process.env.FLOCK_DATA_DIR=base+'/data';
process.env.FLOCK_RECORDING_REALM??='pilot';
process.env.CONTROL_URL='http://127.0.0.1:18084';
const listenIp=process.env.RTC_LISTEN_IP ?? '127.0.0.1';
const publicIp=process.env.PUBLIC_IP ?? '127.0.0.1';
process.env.RTC_LISTEN_IP=listenIp;process.env.RTC_ANNOUNCED_IP=publicIp;
process.env.TURN_SECRET_FILE=base+'/data/turn-secret';
process.env.TURN_HEALTH_FILE=base+'/turn-health.json';
const cliPort=15766, cliPassword=base+'/data/turn-cli-password';
const {urls,minPort,maxPort,userQuota,totalQuota}=suitePilotTurn;
process.env.TURN_URLS=urls.join(',');
if(!existsSync(process.env.TURN_SECRET_FILE))writeFileSync(process.env.TURN_SECRET_FILE,randomBytes(32).toString('hex'),{mode:0o600});
const turnLines=[`listening-ip=${listenIp}`,`relay-ip=${listenIp}`,`external-ip=${publicIp}/${listenIp}`,'listening-port=13479',`min-port=${minPort}`,`max-port=${maxPort}`,'realm=suite-local-pilot','fingerprint','use-auth-secret','static-auth-secret='+readFileSync(process.env.TURN_SECRET_FILE,'utf8').trim(),'no-tls','no-dtls','no-multicast-peers','no-tcp-relay',`user-quota=${userQuota}`,`total-quota=${totalQuota}`,'relay-threads=1','log-file=stdout','simple-log','pidfile='+base+'/turn.pid',`allowed-peer-ip=${listenIp}`,`allowed-peer-ip=${publicIp}`,'denied-peer-ip=0.0.0.0-255.255.255.255','denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'];
configureOwnedTurn(base+'/turn.conf',cliPassword,cliPort,turnLines,totalQuota+64);
const gunicorn=resolve('.dev/control-bench/env/bin/gunicorn');
let app:Awaited<ReturnType<typeof start>>|undefined,closing=false;
async function close(){
 if(closing)return;closing=true;
 await app?.close();
 await Promise.all(children.map(async child=>{
  if(child.exitCode!==null||child.signalCode!==null)return;
  const done=once(child,'exit');child.kill('SIGTERM');
  const timer=setTimeout(()=>child.kill('SIGKILL'),7000);
  try{await done;}finally{clearTimeout(timer);}
 }));
}
process.on('SIGTERM',()=>void close().then(()=>process.exit(0)));
process.on('SIGINT',()=>void close().then(()=>process.exit(0)));
try{
 const control=spawn(gunicorn,['--chdir',root+'/.dev/control-bench/sites','--workers','2','--bind','127.0.0.1:18084','flock_control.api:application'],{env:process.env,stdio:'inherit'});
 children.push(control);
 const fleet=readFileSync(base+'/data/fleet-secret','utf8').trim();let ready=false;
 for(let i=0;i<50;i++){
  if(control.exitCode!==null)throw Error('Pilot control exited');
  try{const r=await fetch(process.env.CONTROL_URL+'/internal/v1/health',{method:'POST',headers:{authorization:'Bearer '+fleet,'x-flock-protocol':'1'},signal:AbortSignal.timeout(1000)});if(r.ok){ready=true;break;}}catch{}
  await new Promise(r=>setTimeout(r,100));
 }
 if(!ready)throw Error('Pilot control unavailable');
 app=await start({port:18083,rtcPort:50576,workerCount:1});
 const env={...process.env,PYTHONPATH:[base+'/source',root+'/.dev/suite-adapter/python-deps',root+'/.dev/control-bench/apps/frappe',base+'/bench'].join(':')};
 const suite=spawn(gunicorn,['--bind','127.0.0.1:18082','--chdir',base+'/bench/sites','pilot_wsgi:application'],{cwd:base+'/bench',env,stdio:'inherit'});
 children.push(suite);
 for(const child of children)child.on('exit',()=>{if(!closing)void close().then(()=>process.exit(1));});
 const turn=spawn('python3',[resolve('scripts/turn-session-supervisor.py'),'run',String(cliPort),cliPassword,process.env.TURN_HEALTH_FILE,resolve('.dev/turn/bin/turnserver'),base+'/turn.conf'],{stdio:'inherit'});
 children.push(turn);
 turn.on('error',error=>console.error('Pilot TURN launcher failed:',error.name));
 console.log('LOCAL_SUITE_PILOT_READY',JSON.parse(readFileSync(base+'/state.json','utf8')).url);
}catch(error){await close();throw error;}
