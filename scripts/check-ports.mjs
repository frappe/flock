import {availableParallelism} from 'node:os';
import {workerPortPlan} from '../packages/server/dist/execution.js';
import net from 'node:net';
import dgram from 'node:dgram';
import {relayPortRange} from './turn-config.mjs';
const env=process.env;
const publicMode=env.FLOCK_PROFILE==='public';
const turn=env.CHECK_TURN==='1';
const turnIP=env.TURN_LISTEN_IP ?? (publicMode?(env.RTC_LISTEN_IP ?? '0.0.0.0'):'127.0.0.1');
const ports=workerPortPlan(Number(env.RTC_PORT),Number(env.FLOCK_WORKERS??Math.max(1,availableParallelism()-1)));
const bindings=[['tcp',env.SERVER_PORT,'127.0.0.1'],['tcp',env.DEMO_PORT,'127.0.0.1'],...ports.map(port=>['udp',port,env.RTC_LISTEN_IP??'127.0.0.1'])];
if(turn){
 bindings.push(['tcp',env.TURN_PORT,turnIP],['udp',env.TURN_PORT,turnIP],['tcp',env.TURN_TLS_PORT,turnIP],['tcp',env.TURN_CLI_PORT??5766,'127.0.0.1']);
 const {min,max}=relayPortRange(env);
 for(let p=min;p<=max;p++)bindings.push(['udp',p,turnIP,false]);
}
if(publicMode)bindings.push(['tcp',env.TUNNEL_METRICS_PORT??7890,'127.0.0.1']);
const held=[];
try {
 for(const [kind,value,ip,retain=true] of bindings){
   const port=Number(value);
   if(!Number.isInteger(port)||port<1024||port>65535)throw Error(`Invalid unprivileged port: ${value}`);
   const socket=kind==='tcp'?net.createServer():dgram.createSocket('udp4');
   held.push(socket);
   await new Promise((resolve,reject)=>{socket.once('error',reject);if(kind==='tcp')socket.listen(port,ip,resolve);else socket.bind(port,ip,resolve);});
  if(!retain){
   held.pop();
   await new Promise(resolve=>socket.close(resolve));
  }
 }
} finally {
 for(const socket of held)try{socket.close();}catch{}
}
