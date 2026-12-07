import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import {supervisorPids} from './fixtures/supervisor-process.js';
import assert from 'node:assert/strict';
import {bootMs,deadlines,createAuthorityWorker} from '../packages/server/src/authority/native.js';
test('native verification and gateway startup are independent of cwd',async()=>{
 const {spawn}=await import('node:child_process');
 const entry=new URL('../packages/server/dist/index.js',import.meta.url);
 const child=spawn(process.execPath,[entry.pathname,'--fixture-ports'],{cwd:'/var/tmp',env:{...process.env,SERVER_PORT:'7894',RTC_PORT:'50096'},stdio:['ignore','pipe','pipe']});
 try {
  await new Promise<void>((resolve,reject)=>{
   let error='';child.stderr.on('data',s=>error+=s);
   child.stdout.on('data',s=>{if(s.toString().includes('signaling ready'))resolve();});
   child.once('exit',()=>reject(new Error(error)));
  });
 } finally {if(child.exitCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill('SIGTERM');await exited;}}
});
test('endpoint Consumer origin bounds are terminal independently of its live receiving transport',async()=>{
 const {pipeStreamDeadlines}=await import('../packages/server/src/authority/native.js');
 const worker=await createAuthorityWorker();
 try{
  const router=await worker.createRouter({mediaCodecs:[{kind:'audio',mimeType:'audio/opus',clockRate:48000,channels:2}]});
  const source=await router.createDirectTransport();
  const producer=await source.produce({kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],encodings:[{ssrc:12345}]}});
  const endpoint=await router.createWebRtcTransport({listenInfos:[{protocol:'udp',ip:'127.0.0.1'}]});
  await deadlines(endpoint,bootMs()+5000,bootMs()+5000);
  const consumer=await endpoint.consume({producerId:producer.id,rtpCapabilities:router.rtpCapabilities,paused:true});
  const other=await source.produce({kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],encodings:[{ssrc:23456}]}});
  const neighbour=await endpoint.consume({producerId:other.id,rtpCapabilities:router.rtpCapabilities,paused:true});
  await pipeStreamDeadlines(endpoint,neighbour.id,bootMs()+5000,bootMs()+5000,bootMs()+5000);
  await pipeStreamDeadlines(endpoint,consumer.id,bootMs()+700,bootMs()+5000,bootMs()+5000);
  await new Promise(r=>setTimeout(r,400));
  await assert.rejects(pipeStreamDeadlines(endpoint,consumer.id,bootMs()+5000,bootMs()+5000,bootMs()+5000),/flock_deadline_expired/);
  assert.equal(consumer.closed,true,"The gateway closes the individual expired Consumer");
  assert.equal(neighbour.closed,false,"The live Consumer on the same transport remains available");
  assert.equal(endpoint.closed,false, "The live receiving transport remains available");
 }finally{worker.close();}
});
test('loss of the supervisor closes its Worker and prevents further registration',async()=>{
 const {once}=await import('node:events');
 const existing=new Set(supervisorPids());
 const worker=await createAuthorityWorker();
 try{
  const supervisor=supervisorPids().find(pid=>!existing.has(pid));
  assert.ok(supervisor,'a separate authority supervisor must be running');
  const closed=once(worker,'subprocessclose');
  process.kill(supervisor,'SIGKILL');
  await closed;
  assert.equal(worker.closed,true);
  await assert.rejects(worker.createRouter(),/closed/i);
 }finally{worker.close();}
});

test('a supervisor scheduling delay preserves a Worker when the gateway kept sending heartbeats', {timeout:10000}, async()=>{
 const existing=new Set(supervisorPids());
 const worker=await createAuthorityWorker();
 let paused:number|undefined;
 try{
  const router=await worker.createRouter();
  const transport=await router.createDirectTransport();
  await deadlines(transport,bootMs()+3000,bootMs()+3000);
  const supervisor=supervisorPids().find(pid=>!existing.has(pid));
  assert.ok(supervisor);
  process.kill(supervisor,'SIGSTOP');paused=supervisor;
  await new Promise(r=>setTimeout(r,1250));
  process.kill(supervisor,'SIGCONT');paused=undefined;
  await new Promise(r=>setTimeout(r,125));
  assert.equal(transport.closed,false);
  await worker.dump();
 }finally{
  if(paused)process.kill(paused,'SIGCONT');
  worker.close();
 }
});

test('Worker recovery retries a transient Control retirement timeout', {timeout:10000}, async()=>{
 const {ExecutionPool}=await import('../packages/server/src/execution.js');
 let retirements=0;
 const store={async call<T>(method:string):Promise<T>{
  if(method==='retire'&&++retirements===1)throw new DOMException('Request timed out','TimeoutError');
  return {execution_protocols:[2],execution_cohorts:true} as T;
 }};
 const pool=await ExecutionPool.create(store,{base:50095,count:1,fixture:true,receive:1048576,send:1048576});
 try{
  const {shard,release}=await pool.reserve('test','recovery');
  const original=shard.worker.pid;
  const {once}=await import('node:events');
  const exited=once(shard.worker,'subprocessclose');
  process.kill(original,'SIGKILL');
  await exited;
  release();
  const until=bootMs()+2500;
  let [row]=await pool.snapshot();
  while((row.pid===original||!row.available)&&bootMs()<until){
   await new Promise(r=>setTimeout(r,25));
   [row]=await pool.snapshot();
  }
  assert.equal(retirements,2);
  assert.equal(row.available,true);
  assert.notEqual(row.pid,original);
 }finally{await pool.close();}
});

test('a short gateway scheduling stall preserves live resources before their deadlines', {timeout:10000}, async()=>{
 const worker=await createAuthorityWorker();
 try{
  const router=await worker.createRouter();
  const transport=await router.createDirectTransport();
  await deadlines(transport,bootMs()+3000,bootMs()+3000);
  // Model a scheduling pause longer than the rejected 200 ms heartbeat
  // budget while the independently scheduled supervisor remains active.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,350);
  await worker.dump();
  assert.equal(transport.closed,false);
 }finally{worker.close();}
});

test('a blocked gateway event loop loses only the Worker with an unconfirmed resource close', {timeout:10000}, async()=>{
 const {AuthoritySupervisor}=await import('../packages/server/src/authority/supervisor.js');
 const {once}=await import('node:events');
 const supervisor=await AuthoritySupervisor.start();
 const workers=await Promise.all([createAuthorityWorker({},supervisor),createAuthorityWorker({},supervisor)]);
 try{
  const transports=await Promise.all(workers.map(async worker=>(await worker.createRouter()).createDirectTransport()));
  const now=bootMs();
  await deadlines(transports[0],now+1000,now+1000);
  await deadlines(transports[1],now+5000,now+5000);
  const expired=once(workers[0],'subprocessclose');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1250);
  await expired;
  await workers[1].dump();
  assert.equal(transports[1].closed,false);
 }finally{
  for(const worker of workers)worker.close();
  await supervisor.close();
 }
});
