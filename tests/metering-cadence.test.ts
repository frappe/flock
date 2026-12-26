import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {metering} from '../packages/server/src/metering/gateway.js';
import type {MeteringCheckpoint, RetirementCursor} from '../packages/server/src/metering/types.js';
type MeteringCall = Parameters<typeof metering>[0]['call'];
type MeteringCallBody = {checkpoints?: MeteringCheckpoint[]; sources?: RetirementCursor[]};

test('connected duration observations continue while checkpoint acceptance is held',async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/cadence-'));
 const saved=process.env.FLOCK_DATA_DIR;process.env.FLOCK_DATA_DIR=dir;
 let release!:()=>void;const held=new Promise<void>(r=>release=r);const rows:any[]=[];
 let entered!:()=>void;const sending=new Promise<void>(r=>entered=r);
 const transport=Object.assign(new EventEmitter(),{id:'cadence',closed:false,dtlsState:'connected',iceState:'connected',iceSelectedTuple:{remotePort:51000},getStats:async()=>[{bytesSent:1000}]});
 const meter=await metering({call:(async(method:string,body:MeteringCallBody)=>{assert.equal(method,'usage-checkpoints');entered();await held;const checkpoints=body.checkpoints??[];rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};}) as MeteringCall},'cadence');
 try{
  meter.track(transport as any,{project:'p',connection:'c',execution_generation:'g',jti:'j',exp:Math.ceil(Date.now()/1000)+60});
  await sending;await delay(2200);release();await delay(700);
  const duration=rows.filter(r=>r.leg_type==='duration');
  assert.ok(duration.length>=3,`only ${duration.length} duration checkpoints while delivery was held`);
  assert.ok(Number(duration.at(-1).cumulative)>=1500);
 }finally{release();await meter.close();if(saved===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=saved;rmSync(dir,{recursive:true,force:true});}
});


test('an attachment after authority expiry emits no reversed byte window',async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/expired-meter-'));
 const saved=process.env.FLOCK_DATA_DIR;process.env.FLOCK_DATA_DIR=dir;
 const rows:any[]=[];
 const transport=Object.assign(new EventEmitter(),{id:'expired',closed:false,dtlsState:'connected',iceState:'connected',iceSelectedTuple:{remotePort:51000},getStats:async()=>[{bytesSent:1000}]});
 const meter=await metering({call:(async(_:string,body:MeteringCallBody)=>{const checkpoints=body.checkpoints??[];rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};}) as MeteringCall},'expired');
 try{
  meter.track(transport as any,{project:'p',connection:'c',execution_generation:'g',jti:'j',exp:Math.floor(Date.now()/1000)-1});
  await delay(1100);await meter.close();
  assert.ok(rows.every(r=>r.window_end>=r.window_start),JSON.stringify(rows));
  assert.equal(rows.length,0,'no authorized interval exists to checkpoint');
 }finally{if(saved===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=saved;rmSync(dir,{recursive:true,force:true});}
});

test('state changes publish durable evidence without moving the native observation cadence',async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/event-cadence-'));
 const saved=process.env.FLOCK_DATA_DIR;process.env.FLOCK_DATA_DIR=dir;
 let reads=0;
 const transport=Object.assign(new EventEmitter(),{id:'events',closed:false,dtlsState:'connected',iceState:'connected',iceSelectedTuple:{remotePort:51000},getStats:async()=>{reads++;return [{bytesSent:1000}];}});
 const rows:MeteringCheckpoint[]=[];
 const meter=await metering({call:(async(_:string,body:MeteringCallBody)=>{
  rows.push(...(body.checkpoints??[]));
  return {results:(body.checkpoints??[]).map(()=>({accepted:true}))};
 }) as MeteringCall},'events');
 try{
  meter.track(transport as any,{project:'p',connection:'c',execution_generation:'g',jti:'j',exp:Math.ceil(Date.now()/1000)+60});
  transport.emit('iceselectedtuplechange');transport.emit('icestatechange');transport.emit('dtlsstatechange');
  await delay(100);
  assert.equal(reads,0,'state events must not introduce earlier counter baselines or extra eligible duration');
  const stable=Object.assign(new EventEmitter(),{id:'stable',closed:false,dtlsState:'connected',iceState:'connected',iceSelectedTuple:{remotePort:52000},getStats:async()=>[{bytesSent:1000}]});
  meter.track(stable as any,{project:'p',connection:'other',execution_generation:'g',jti:'other',exp:Math.ceil(Date.now()/1000)+60});
  for(let i=0;i<7;i++){await delay(10);await meter.tick();}
  transport.emit('iceselectedtuplechange');
  await delay(10);await meter.tick();
  for(let i=0;i<30 && rows.length<20;i++)await delay(50);
  for(const leg of ['duration','sfu_egress']){
   const count=(connection:string)=>rows.filter(r=>r.connection===connection && r.leg_type===leg).length;
   assert.equal(count('c'),6,'flush staged and current '+leg+' on the changed connection');
   assert.equal(count('other'),4,'keep batching '+leg+' after unrelated ICE changes');
  }
  await delay(10);await meter.tick();
  await meter.checkpoint('c');
  for(let i=0;i<30 && rows.length<22;i++)await delay(50);
  assert.equal(rows.filter(r=>r.connection==='c').length,14,'flush both counters before ICE restart');
  assert.equal(rows.filter(r=>r.connection==='other').length,8,'ICE restart must leave unrelated observations staged');
 }finally{await meter.close();if(saved===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=saved;rmSync(dir,{recursive:true,force:true});}
});

test('transport replacement keeps the connection duration cumulative monotonic',async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/replacement-cadence-'));
 const saved=process.env.FLOCK_DATA_DIR;process.env.FLOCK_DATA_DIR=dir;
 const rows:any[]=[];
 const transport=(id:string)=>Object.assign(new EventEmitter(),{id,closed:false,dtlsState:'connected',iceState:'connected',iceSelectedTuple:{remotePort:51000},getStats:async()=>[{bytesSent:1000}]});
 const a=transport('old'),b=transport('new');
 const meter=await metering({call:(async(_:string,body:MeteringCallBody)=>{const checkpoints=body.checkpoints??[];rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};}) as MeteringCall},'replacement');
 const binding={project:'p',connection:'c',execution_generation:'g',jti:'j',exp:Math.ceil(Date.now()/1000)+60};
 try{
  meter.track(a as any,binding);await delay(1700);a.closed=true;await delay(700);
  meter.track(b as any,binding);await delay(1700);await meter.close();
  const duration=rows.filter(r=>r.leg_type==='duration');assert.ok(duration.length>=4);
  for(let i=1;i<duration.length;i++)assert.ok(BigInt(duration[i].cumulative)>=BigInt(duration[i-1].cumulative),'replacement reused a source identity with a reset counter');
 }finally{if(saved===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=saved;rmSync(dir,{recursive:true,force:true});}
});

test('one sampler pass stages one contiguous connection interval across overlapping native transports',{timeout:10000},async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/union-cadence-'));
 const saved=process.env.FLOCK_DATA_DIR;process.env.FLOCK_DATA_DIR=dir;
 let resolve!: (rows:any[])=>void;const observed=new Promise<any[]>(r=>resolve=r);
 const transport=(id:string)=>Object.assign(new EventEmitter(),{id,closed:false,dtlsState:'connected',iceState:'connected',iceSelectedTuple:{remotePort:51000},getStats:async()=>{await delay(2);return [{bytesSent:1000}];}});
 const meter=await metering({call:(async(_:string,body:MeteringCallBody)=>{const checkpoints=body.checkpoints??[];const duration=checkpoints.filter((r)=>r.leg_type==='duration');if(duration.length)resolve(duration);return {results:checkpoints.map(()=>({accepted:true}))};}) as MeteringCall},'union-cadence');
 const binding={project:'p',connection:'c',execution_generation:'g',jti:'j',exp:Math.ceil(Date.now()/1000)+60};
 try{
  meter.track(transport('a') as any,binding);meter.track(transport('b') as any,binding);
  const duration=await observed;
  assert.equal(duration.length,1,'the two overlapping transports belong to one connection observation in this pass');
  assert.equal(duration[0].source_id.startsWith('connection-c-duration-'),true);
 }finally{await meter.close();if(saved===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=saved;rmSync(dir,{recursive:true,force:true});}
});

test('one SFU egress counter follows the transport across direct and relay paths',async t=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/sfu-egress-'));
 const saved=process.env.FLOCK_DATA_DIR;process.env.FLOCK_DATA_DIR=dir;
 t.mock.timers.enable({apis:['Date','setInterval'],now:Date.UTC(2026,10,14)});
 let sent=100;
 const transport=Object.assign(new EventEmitter(),{id:'send',closed:false,dtlsState:'connected',iceState:'connected',iceSelectedTuple:{remotePort:51000},getStats:async()=>[{bytesSent:sent}]});
 const rows:any[]=[];
 const meter=await metering({call:(async(method:string,body:MeteringCallBody)=>{
  if(method==='usage-retirement')return {retired:[]};
  const checkpoints=body.checkpoints??[];
  rows.push(...checkpoints);
  return {results:checkpoints.map(()=>({accepted:true}))};
 }) as MeteringCall},'sfu-egress');
 const sample=async(bytes:number)=>{
  sent=bytes;t.mock.timers.tick(500);await meter.tick();
 };
 try{
  meter.track(transport as any,{project:'p',connection:'c',execution_generation:'g',jti:'j',exp:Math.floor(Date.now()/1000)+60});
  await sample(100);await sample(170);
  const turnConfig=readFileSync('.dev/turnserver.conf','utf8');
  transport.iceSelectedTuple.remotePort=Number(turnConfig.match(/^min-port=(\d+)/m)![1]);
  transport.emit('iceselectedtuplechange');
  await sample(220);await sample(300);
  transport.iceSelectedTuple.remotePort=51000;
  transport.emit('iceselectedtuplechange');
  await sample(340);
  await meter.close();
  assert.equal(rows.filter(r=>r.leg_type==='sfu_egress').at(-1)?.cumulative,'240');
  assert.equal(rows.filter(r=>['direct','turn'].includes(r.leg_type)).length,0);
 }finally{
  if(saved===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=saved;
  rmSync(dir,{recursive:true,force:true});
 }
});

test('renewal extends SFU egress for both transports sharing a grant',async t=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/renewed-egress-'));
 const saved=process.env.FLOCK_DATA_DIR;process.env.FLOCK_DATA_DIR=dir;
 t.mock.timers.enable({apis:['Date','setInterval'],now:Date.UTC(2026,10,14)});
 let sent=100;
 const transport=(id:string)=>Object.assign(new EventEmitter(),{id,closed:false,dtlsState:'connected',iceState:'connected',iceSelectedTuple:{remotePort:51000},getStats:async()=>[{bytesSent:sent}]});
 const rows:any[]=[];
 const meter=await metering({call:(async(method:string,body:MeteringCallBody)=>{
  if(method==='usage-retirement')return {retired:[]};
  const checkpoints=body.checkpoints??[];
  rows.push(...checkpoints);
  return {results:checkpoints.map(()=>({accepted:true}))};
 }) as MeteringCall},'renewed-egress');
 const sample=async()=>{t.mock.timers.tick(500);await meter.tick();};
 const exp=Math.floor(Date.now()/1000)+1;
 const binding={project:'p',connection:'c',execution_generation:'g',jti:'j',exp};
 try{
  meter.track(transport('send') as any,{...binding});
  meter.track(transport('receive') as any,{...binding});
  await sample();
  meter.renew('c',exp+60);
  sent=220;await sample();await meter.close();
  for(const id of ['send','receive']){
   const last=rows.filter(r=>r.leg_type==='sfu_egress'&&r.source_id.startsWith(id+'-')).at(-1);
   assert.equal(last?.cumulative,'120',id+' transport crossed the original grant expiry');
  }
 }finally{
  if(saved===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=saved;
  rmSync(dir,{recursive:true,force:true});
 }
});

test('a rejected head is probed alone with growing gaps and full batches resume once Control accepts it',async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/rejected-cadence-'));
 const saved=process.env.FLOCK_DATA_DIR;process.env.FLOCK_DATA_DIR=dir;
 let blocked=true;
 const sizes:number[]=[],delivered:MeteringCheckpoint[]=[];
 const meter=await metering({call:(async(method:string,body:MeteringCallBody)=>{
  if(method==='usage-retirement')return {retired:[]};
  const checkpoints=body.checkpoints??[];
  sizes.push(checkpoints.length);
  if(blocked)return {results:[],error:{code:'source_closed'}};
  delivered.push(...checkpoints);
  return {results:checkpoints.map(()=>({accepted:true}))};
 }) as MeteringCall},'rejected');
 try{
  for(let i=0;i<20;i++)await meter.completeProcessing({project:'p',source_id:`s-${i}`,boot_id:'b',execution_generation:'g',leg_type:'sfu_egress',cumulative:'1',window_start:'2026-01-01 00:00:00.000',window_end:'2026-01-01 00:00:01.000'});
  await delay(5200);
  assert.ok(sizes.length>=3&&sizes.length<=5,`${sizes.length} attempts in 5.2 s`);
  assert.ok(sizes.slice(1).every(size=>size===1),JSON.stringify(sizes));
  blocked=false;
  await delay(5000);
  assert.equal(delivered.length,40);
  assert.equal(new Set(delivered.map(row=>row.source_id)).size,20);
  assert.ok(Math.max(...sizes.slice(-2))>1,JSON.stringify(sizes));
 }finally{await meter.close();if(saved===undefined)delete process.env.FLOCK_DATA_DIR;else process.env.FLOCK_DATA_DIR=saved;rmSync(dir,{recursive:true,force:true});}
});
