import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {Spool} from '../packages/server/src/metering/spool.ts';
import {openStore} from '../packages/server/src/store.ts';
if(process.env.FLOCK_BENCH_LOCKED!=='1'){
 const child=spawnSync('flock',[resolve('.dev/throughput-bench.lock'),process.execPath,...process.execArgv,...process.argv.slice(1)],{stdio:'inherit',env:{...process.env,FLOCK_BENCH_LOCKED:'1'}});
 process.exit(child.status??1);
}
const rooms=Number(process.argv[2]??1),perRoom=Number(process.argv[3]??25),ticks=Number(process.env.METER_BENCH_TICKS??5);
assert.ok(Number.isInteger(rooms)&&rooms>0&&rooms<=100);
assert.ok(Number.isInteger(perRoom)&&perRoom>0&&perRoom<=25);
assert.ok(Number.isInteger(ticks)&&ticks>=5&&ticks<=120);
const fixture=JSON.parse(execFileSync(resolve('.dev/control-bench/env/bin/python'),['-c',`
import frappe,json,uuid
from flock_control.authority.operations import insert
from flock_control.authority.grants import issue,consume
from flock_control.authority.enforcement import lease,activate
frappe.init(site='control.localhost',sites_path=${JSON.stringify(resolve('.dev/control-bench/sites'))});frappe.connect()
p='throughput-'+uuid.uuid4().hex;insert('Project',p,status='active',resource_version=0)
connections=[];sessions=[]
for r in range(${rooms}):
 room='bench-'+str(r);generation='bench-owner-'+str(r)
 for i in range(${perRoom}):
  grant=issue(p,dict(room=room,subject='p-'+str(i),ttl=300));c=consume(dict(token=grant['token'],project=p,room=room,protocol=1))
  if i==0:
   lease(dict(project=p,session=c['session'],generation=generation,node_id='throughput-bench',worker_id='w-'+str(r)));sessions.append(c['session'])
  activate(dict(project=p,connection=c['connection'],generation=generation))
  connections.append(dict(project=p,connection=c['connection'],jti=c['jti'],exp=c['exp'],execution_generation=generation))
frappe.db.commit();print(json.dumps(dict(project=p,connections=connections,sessions=sessions)));frappe.destroy()
`],{cwd:resolve('.dev/control-bench/sites'),encoding:'utf8'}));
const id=randomUUID(),directory=resolve('.dev/throughput-bench',id);mkdirSync(directory,{recursive:true});
const spool=new Spool(resolve(directory,'spool.sqlite')),store=openStore(),boot=randomUUID();
const sources=new Set();let previous=Date.now(),observed=0;const start=previous;
try{
 for(let tick=1;tick<=ticks;tick++){
  await delay(500);const now=Date.now(),elapsed=now-previous;assert.ok(elapsed<=1000,'sampler gap exceeds eligible duration');observed+=elapsed;
  const rows=[];
  for(const b of fixture.connections)for(let t=0;t<2;t++)for(const leg of ['sfu_egress','duration']){
   if(leg==='duration'&&t===1)continue;
   const source=b.connection+'-t'+t+'-'+leg;sources.add(source);
   const utc=ms=>new Date(ms).toISOString().replace('T',' ').slice(0,-1);
   rows.push({...b,source_id:source,boot_id:boot,leg_type:leg,cumulative:String(leg==='duration'?observed:tick*100),window_start:utc(leg==='duration'?previous:start),window_end:utc(now)});
  }
  spool.observeMany(rows,false,new Set(tick<=10?fixture.connections.map(b=>b.connection):[]));previous=now;
 }
 for(const source of sources)spool.finish(source);
 const records=spool.health().pending;let calls=0;const timings=[];
 const send=checkpoints=>{calls++;return store.call('usage-checkpoints',{checkpoints},t=>timings.push(t));};
 const began=performance.now();await spool.flushBatch(send,Number(process.env.METER_BENCH_BATCH??128));const seconds=(performance.now()-began)/1000;
 const deliveryCalls=calls,participants=rooms*perRoom,generationRate=participants*(2/4+1/9),deliveryRate=records/seconds;
 await spool.flushBatch(send,Number(process.env.METER_BENCH_BATCH??128));
 let egress=0n,duration=0n;
 for(const session of fixture.sessions){const view=await store.call('usage-evidence',{project:fixture.project,session});egress+=BigInt(view.sfu_egress);duration+=BigInt(view.connected_milliseconds);}
 const result={rooms,ticks,participants,transports:participants*2,project:fixture.project,records,seconds,recordsPerSecond:deliveryRate,generationRecordsPerSecond:generationRate,headroom:deliveryRate/generationRate,deliveryCalls,closeTailCalls:calls-deliveryCalls,observedMilliseconds:observed,egress:String(egress),expectedEgress:String(participants*2*ticks*100),duration:String(duration),expectedDuration:String(participants*observed),health:spool.health(),timings};
 console.log('METERING_THROUGHPUT',JSON.stringify(result));
 assert.equal(egress,BigInt(result.expectedEgress));assert.equal(duration,BigInt(result.expectedDuration));assert.equal(spool.health().pending,0);assert.equal(spool.health().deferred,0);
 assert.ok(deliveryRate>=generationRate*1.5,`delivery ${deliveryRate.toFixed(1)} lacks 50% headroom over generation ${generationRate}`);
}finally{
 spool.close();
 execFileSync(resolve('.dev/control-bench/env/bin/python'),['-m','flock_control.benchmark_cleanup','--project',fixture.project],{stdio:'inherit'});
}
