import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {createSocket} from 'node:dgram';
import {once} from 'node:events';
const results=[];
function errors(){const lines=readFileSync('/proc/net/snmp','utf8').split('\n').filter(s=>s.startsWith('Udp:'));return Number(lines[1].split(/\s+/)[lines[0].split(/\s+/).indexOf('RcvbufErrors')]);}
for(const requested of [65536,8388608]){
 const child=spawn(process.execPath,['packages/server/dist/index.js'],{env:{...process.env,SERVER_PORT:'7898',RTC_PORT:'50105',RTC_RECV_BUFFER_SIZE:String(requested)},stdio:['ignore','pipe','pipe']});
 let worker;const socket=createSocket('udp4');
 try{
  await new Promise((resolve,reject)=>{child.stdout.on('data',b=>{if(String(b).includes('signaling ready'))resolve();});child.once('exit',()=>reject(Error('Owned gateway exited')));});
  const children=readFileSync(`/proc/${child.pid}/task/${child.pid}/children`,'utf8').trim().split(/\s+/);
  worker=children.find(pid=>readFileSync(`/proc/${pid}/cmdline`,'utf8').includes('mediasoup-worker'));
  if(!worker)throw Error('No owned worker');
  const before=await (await fetch('http://127.0.0.1:7898/health')).json(),hostBefore=errors();
  const cpuBefore=readFileSync(`/proc/${worker}/stat`,'utf8').split(' ').slice(13,15).map(Number);
  process.kill(Number(worker),'SIGSTOP');const start=performance.now();
  const packet=Buffer.alloc(1200);
  for(let batch=0;batch<100;batch++)await Promise.all(Array.from({length:100},()=>new Promise((resolve,reject)=>socket.send(packet,50105,'127.0.0.1',e=>e?reject(e):resolve()))));
  const held=await (await fetch('http://127.0.0.1:7898/health')).json();
  process.kill(Number(worker),'SIGCONT');
  const cpuAfter=readFileSync(`/proc/${worker}/stat`,'utf8').split(' ').slice(13,15).map(Number);
  results.push({requested,before:before.udp,held:held.udp,packets:10000,payloadBytes:1200,elapsedMs:performance.now()-start,hostRcvbufErrors:errors()-hostBefore,cpuTicks:cpuAfter.map((v,i)=>v-cpuBefore[i])});
 }finally{
  if(worker)try{process.kill(Number(worker),'SIGCONT');}catch{}
  socket.close();const done=once(child,'exit');child.kill('SIGTERM');await done;
 }
}
if(!(results[1].held.drops<results[0].held.drops))throw Error('Larger buffer did not reduce measured drops');
writeFileSync('.dev/batch-b-udp-burst.json',JSON.stringify(results,null,2));
console.log(JSON.stringify(results,null,2));
