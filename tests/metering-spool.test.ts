import {DatabaseSync} from 'node:sqlite';
import { test } from 'node:test';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { Spool } from '../packages/server/src/metering/spool.js';
test('batch delivery acknowledges only the committed ordered prefix across restart',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-batch-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'spool.sqlite');let spool=new Spool(path);
 const sample={project:'p',source_id:'source',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 spool.append(sample);spool.append({...sample,cumulative:'999'});spool.append({...sample,cumulative:'1000'});
 await assert.rejects(spool.flushBatch(async rows=>{
  assert.deepEqual(rows.map((r:any)=>r.sequence),['1','2','3']);
  return {results:[{accepted:true}],error:{code:'ambiguous_window'}};
 }),/ambiguous_window/);
 spool.close();spool=new Spool(path);
 try{
  const sent:string[][]=[];
  await assert.rejects(spool.flushBatch(async rows=>{sent.push(rows.map((r:any)=>r.sequence));throw Error('lost response');}),/lost response/);
  await spool.flushBatch(async rows=>{sent.push(rows.map((r:any)=>r.sequence));return {results:rows.map(()=>({accepted:true}))};});
  assert.deepEqual(sent,[['2','3'],['2','3']]);
  await spool.flushBatch(async()=>{throw Error('already acknowledged');});
 }finally{spool.close();}
});
test('batch delivery bounds payloads and preserves Project order without dropping evidence',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-batch-size-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'));
 try{
  for(let i=0;i<35;i++)spool.append({project:i===17?'q':'p',source_id:'source',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:String(i),reason:'x'.repeat(1500)});
  const delivered:any[]=[];let calls=0;
  await spool.flushBatch(async checkpoints=>{
   calls++;assert.ok(checkpoints.length<=128);assert.equal(new Set(checkpoints.map(r=>r.project)).size,1);
   assert.ok(Buffer.byteLength(JSON.stringify({checkpoints}))<=131072);
   delivered.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};
  });
  assert.deepEqual(delivered.map(r=>r.cumulative),Array.from({length:35},(_,i)=>String(i)));
  assert.equal(calls,3);
 }finally{spool.close();}
});
test('durable checkpoint survives restart and unknown acceptance without inflation', async (t) => {
 const path=join(mkdtempSync(join(tmpdir(),'meter-')),'spool.sqlite');
 t.after(()=>rmSync(dirname(path),{recursive:true,force:true}));
 let spool=new Spool(path);
 spool.append({project:'p',source_id:'transport',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'});
 spool.close(); spool=new Spool(path);
 let calls=0;
 await assert.rejects(spool.flush(async b=>{assert.equal(b.sequence,'1');calls++;throw Error('lost response');}));
 spool.close(); spool=new Spool(path);
 await spool.flush(async b=>{assert.equal(b.cumulative,'100');assert.equal(b.sequence,'1');calls++;return {accepted:true};});
 await spool.flush(async ()=>{throw Error('already acknowledged');});
 assert.equal(calls,2);spool.close();
});
test('restart records an explicit zero-charge unprovable tail',async(t)=>{
 const path=join(mkdtempSync(join(tmpdir(),'meter-tail-')),'spool.sqlite');
 t.after(()=>rmSync(dirname(path),{recursive:true,force:true}));
 let spool=new Spool(path);
 spool.append({project:'p',source_id:'t',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100',window_start:'2026-11-06 00:00:00',window_end:'2026-11-06 00:00:01'});
 spool.close();spool=new Spool(path);spool.recover();
 const rows:any[]=[];await spool.flush(async b=>{rows.push(b);return {accepted:true};});
 assert.equal(rows.length,2);assert.equal(rows[1].waived,true);assert.equal(rows[1].reason,'gateway_restart');assert.equal(rows[1].cumulative,'100');spool.close();
});
test('SIGKILL after checkpoint commit preserves exact pending custody and restart tail',async()=>{
 const {spawn}=await import('node:child_process');
 const {rmSync}=await import('node:fs');
 const directory=mkdtempSync(join(process.cwd(),'.dev','spool-crash-'));
 const path=join(directory,'spool.sqlite');
 const module=new URL('../packages/server/src/metering/spool.ts',import.meta.url).href;
 const child=spawn(process.execPath,['--import','tsx','--input-type','module','-e',`import {Spool} from ${JSON.stringify(module)};const spool=new Spool(${JSON.stringify(path)});spool.append({project:'p',source_id:'native',boot_id:'boot',execution_generation:'g',leg_type:'turn',cumulative:'18446744073709551615'});console.log('durable');setInterval(()=>{},1000);`],{stdio:['ignore','pipe','pipe']});
 let spool:Spool|undefined;
 try {
  await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>resolve());child.once('exit',()=>reject(Error('writer exited before commit')));});
  const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  spool=new Spool(path);spool.recover();const records:any[]=[];
  await spool.flush(async body=>{records.push(body);return {accepted:true};});
  assert.equal(records.length,2);
  assert.equal(records[0].sequence,'1');assert.equal(records[0].cumulative,'18446744073709551615');
  assert.equal(records[1].sequence,'2');assert.equal(records[1].waived,true);assert.equal(records[1].reason,'gateway_restart');
 } finally {
  if(child.exitCode===null && child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}
  spool?.close();rmSync(directory,{recursive:true,force:true});
 }
});
test('pending byte capacity rejects unsupported checkpoints without advancing their cursor',async()=>{
 const {rmSync}=await import('node:fs');const dir=mkdtempSync(join(process.cwd(),'.dev','spool-limit-'));
 const spool=new Spool(join(dir,'spool.sqlite'),100,{maxPendingBytes:1024});
 const sample={project:'p',source_id:'t',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 try {
  assert.equal(spool.append(sample).sequence,'1');
  assert.throws(()=>spool.append({...sample,reason:'x'.repeat(2048)}),/metering_spool_full/);
  assert.equal(spool.append(sample).sequence,'2');
  await spool.flush(async()=>({accepted:true}));
  assert.equal(spool.append(sample).sequence,'3');
 } finally {spool.close();rmSync(dir,{recursive:true,force:true});}
});
test('active source capacity permits existing checkpoints and releases a finished source',()=>{
 const {dir,spool}=(()=>{const dir=mkdtempSync(join(process.cwd(),'.dev','spool-active-'));return {dir,spool:new Spool(join(dir,'spool.sqlite'),100,{maxActive:1})};})();
 const sample={project:'p',source_id:'one',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 try {
  spool.append(sample);spool.append({...sample,cumulative:'200'});
  assert.throws(()=>spool.append({...sample,source_id:'two'}),/metering_active_full/);
  spool.finish('one');assert.equal(spool.append({...sample,source_id:'two'}).sequence,'1');
 } finally {spool.close();rmSync(dir,{recursive:true,force:true});}
});
test('finished cursor custody is bounded without reopening an old cumulative source',async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev','spool-cursor-'));
 let spool=new Spool(join(dir,'spool.sqlite'),100,{maxCursors:1});
 const sample={project:'p',source_id:'one',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 try {
  spool.append(sample);spool.finish('one');await spool.flush(async()=>({accepted:true}));
  spool.close();spool=new Spool(join(dir,'spool.sqlite'),100,{maxCursors:1});
  assert.deepEqual(spool.health().cursors,{used:1,limit:1,full:true});
  assert.throws(()=>spool.append({...sample,source_id:'two'}),/metering_cursor_full/);
  assert.equal(spool.append(sample).sequence,'3');
  spool.close();spool=new Spool(join(dir,'spool.sqlite'),100,{maxCursors:2});
  assert.equal(spool.health().cursors.full,false);
  assert.equal(spool.append({...sample,source_id:'two'}).sequence,'1');
  assert.equal(spool.append(sample).sequence,'4');
  await spool.flush(async()=>({accepted:true}));
  assert.equal(spool.health().pending,0);
 } finally {spool.close();rmSync(dir,{recursive:true,force:true});}
});

test('a full spool preserves restart custody until rejected delivery has a durable receipt',async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev','spool-full-recovery-'));
 const path=join(dir,'spool.sqlite');let spool=new Spool(path,1);
 const bad={project:'p',source_id:'old',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'999',window_start:'2026-11-06 00:00:02',window_end:'2026-11-06 00:00:01'};
 try{
  spool.append(bad);spool.close();spool=new Spool(path,1);
  assert.doesNotThrow(()=>spool.recover());
  const rejected:any[]=[];
  await assert.rejects(spool.flush(async b=>{rejected.push(b);throw Error('ambiguous_window');}),/ambiguous_window/);
  assert.equal(rejected[0].sequence,'1');
  const accepted:any[]=[];
  await spool.flush(async b=>{accepted.push(b);return {accepted:true,disposition:'quarantined',receipt:'durable-control-receipt'};});
  await spool.flush(async b=>{accepted.push(b);return {accepted:true};});
  assert.equal(accepted.length,2);assert.equal(accepted[0].sequence,'1');assert.equal(accepted[1].sequence,'2');
  assert.equal(accepted[1].reason,'gateway_restart');assert.equal(accepted[1].waived,true);
  assert.equal(spool.append({...bad,source_id:'new'}).sequence,'1');
 }finally{spool.close();rmSync(dir,{recursive:true,force:true});}
});

test('a rejected FIFO head exposes durable age and reviewed quarantine guidance',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-health-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'spool.sqlite');let spool=new Spool(path);
 spool.append({project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'0',window_start:'2026-11-06 00:00:02',window_end:'2026-11-06 00:00:01'});
 await assert.rejects(spool.flushBatch(async()=>({results:[],error:{code:'reversed_window'}})));
 spool.close();spool=new Spool(path);
 try{const health=spool.health();assert.equal(health.pending,1);assert.equal(health.rejected?.code,'reversed_window');assert.equal(health.rejected?.windowEnd,'2026-11-06 00:00:01');assert.ok(health.rejected!.windowAgeSeconds!>=0);assert.ok(health.rejected!.ageSeconds>=0);assert.match(health.rejected!.quarantineCommand,/quarantine-checkpoint.py/);}
 finally{spool.close();}
});

test('a sampling batch commits every checkpoint or retains all prior cursors on capacity failure',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-atomic-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 let spool=new Spool(join(dir,'spool.sqlite'),2);t.after(()=>spool.close());
 const sample={project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 assert.throws(()=>spool.appendMany([sample,sample,sample]),/metering_spool_full/);
 assert.equal(spool.health().pending,0);
 const rows=spool.appendMany([sample,{...sample,cumulative:'200'}]);
 assert.deepEqual(rows.map(r=>r.sequence),['1','2']);
 spool.close();spool=new Spool(join(dir,'spool.sqlite'),2);
 const delivered:any[]=[];await spool.flushBatch(async rows=>{delivered.push(...rows);return {results:rows.map(()=>({accepted:true}))};});
 assert.deepEqual(delivered.map(r=>r.cumulative),['100','200']);assert.equal(spool.health().pending,0);
});

test('acknowledged rejection diagnostics cannot follow a reused local record ID',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-health-reuse-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'));t.after(()=>spool.close());
 const sample={project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'0'};
 spool.append(sample);
 await assert.rejects(spool.flushBatch(async()=>({results:[],error:{code:'ambiguous_window'}})));
 assert.equal(spool.health().rejected?.code,'ambiguous_window');
 await spool.flushBatch(async()=>({results:[{accepted:true}]}));
 spool.append({...sample,source_id:'fresh'});
 assert.equal(spool.health().pending,1);
 assert.equal(spool.health().rejected,null,'a fresh checkpoint has never been rejected');
});


test('one delivery pass drains a backlog beyond the old 100-row tick bound',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-throughput-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'));t.after(()=>spool.close());
 spool.appendMany(Array.from({length:300},(_,i)=>({project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:String(i)})));
 let calls=0;const rows:any[]=[];
 await spool.flushBatch(async checkpoints=>{calls++;rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};});
 assert.equal(rows.length,300);assert.ok(calls<=10);assert.equal(spool.health().pending,0);
});

test('opening a legacy spool counts existing deferred checkpoints before delivery',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-upgrade-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'spool.sqlite');
 const db=new DatabaseSync(path);
 db.exec('CREATE TABLE deferred(id INTEGER PRIMARY KEY,body TEXT NOT NULL)');
 db.prepare('INSERT INTO deferred(body) VALUES(?)').run(JSON.stringify({project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'}));
 db.close();
 const spool=new Spool(path);
 try{
  assert.equal(spool.health().deferred,1);
  await spool.flushBatch(async rows=>({results:rows.map(()=>({accepted:true}))}));
  assert.equal(spool.health().deferred,0);
 }finally{spool.close();}
});

test('full sampling custody survives restart with exact duration windows and FIFO replay',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-overflow-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'spool.sqlite');let spool=new Spool(path,1);
 const sample={project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'duration',cumulative:'500',window_start:'2026-11-06 00:00:00.000',window_end:'2026-11-06 00:00:00.500'};
 try{
  spool.retainMany([sample]);
  spool.retainMany([{...sample,cumulative:'1000',window_start:sample.window_end,window_end:'2026-11-06 00:00:01.000'}]);
  assert.equal(spool.health().deferred,1);
  spool.close();spool=new Spool(path,1);spool.recover();
  const rows:any[]=[];
  await spool.flushBatch(async checkpoints=>{rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};});
  assert.deepEqual(rows.map(r=>r.sequence),['1','2','3']);
  assert.equal(rows[1].window_start,sample.window_end);assert.equal(rows[1].cumulative,'1000');
  assert.equal(rows[2].reason,'gateway_restart');assert.equal(spool.health().deferred,0);
 }finally{spool.close();}
});

test('malformed and incomplete acknowledgements retain the unacknowledged suffix',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-receipt-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'));t.after(()=>spool.close());
 const sample={project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 spool.appendMany([sample,sample]);
 await assert.rejects(spool.flushBatch(async()=>({results:[{accepted:false}]})),/usage_not_accepted/);
 assert.equal(spool.health().pending,2);
 await assert.rejects(spool.flushBatch(async()=>({results:[{accepted:true}]})),/usage_not_accepted/);
 assert.equal(spool.health().pending,1);
 const sent:any[]=[];await spool.flushBatch(async rows=>{sent.push(...rows);return {results:rows.map(()=>({accepted:true}))};});
 assert.deepEqual(sent.map(r=>r.sequence),['2']);
});

test('close during saturation retains its exact tail after the deferred observation',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-close-overflow-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'spool.sqlite');let spool=new Spool(path,1);
 const sample={project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 try{
  spool.retainMany([sample]);spool.retainMany([{...sample,cumulative:'200'}]);spool.finish('s');
  spool.close();spool=new Spool(path,1);spool.recover();
  const rows:any[]=[];await spool.flushBatch(async checkpoints=>{rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};});
  assert.deepEqual(rows.map(r=>[r.sequence,r.cumulative,r.reason]),[['1','100',undefined],['2','200',undefined],['3','200','unprovable_close_tail']]);
 }finally{spool.close();}
});

test('a stopped delivery pass promotes only one bounded deferred batch',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-promotion-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'),1000);t.after(()=>spool.close());
 const sample={project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 spool.retainMany(Array.from({length:1000},()=>sample));
 spool.retainMany(Array.from({length:1000},()=>sample));
 let delivered=0;
 await spool.flushBatch(async rows=>{delivered+=rows.length;return {results:rows.map(()=>({accepted:true}))};},32,()=>delivered<1000);
 assert.equal(delivered,1000);
 assert.ok(spool.health().pending<=32,`${spool.health().pending} observations promoted after delivery stopped`);
 assert.equal(spool.health().pending+spool.health().deferred,1000);
});

test('finishing one source retains each boot identity and its latest deferred counter',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-finish-identities-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'),1);t.after(()=>spool.close());
 const sample={project:'p',source_id:'s',boot_id:'a',execution_generation:'g',leg_type:'direct',cumulative:'100'};
 spool.retainMany([sample]);
 spool.retainMany([{...sample,boot_id:'b'},{...sample,cumulative:'200'},{...sample,boot_id:'b',cumulative:'300'}]);
 spool.finish('s');
 const rows:any[]=[];await spool.flushBatch(async checkpoints=>{rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};});
 assert.deepEqual(rows.flatMap(r=>r.reason==='unprovable_close_tail'?[[r.boot_id,r.sequence,r.cumulative]]:[]),[['a','3','200'],['b','3','300']]);
 assert.equal(rows.length,6);
});

test('UTF-8 payload bytes bound large batches without truncating or reordering checkpoints',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-utf8-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'));t.after(()=>spool.close());
 const sample={project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100',padding:'µ'.repeat(40000)};
 spool.appendMany([sample,sample,sample]);const sent:string[]=[];let calls=0;
 await spool.flushBatch(async rows=>{calls++;assert.ok(Buffer.byteLength(JSON.stringify({checkpoints:rows}))<=131072);for(const r of rows){assert.equal('padding'in r?r.padding:undefined,sample.padding);sent.push(r.sequence);}return {results:rows.map(()=>({accepted:true}))};},128);
 assert.equal(calls,3);assert.deepEqual(sent,['1','2','3']);assert.equal(spool.health().pending,0);
});

test('deferred drain exceeds 256 rows per pass while preserving capacity limits, cursor rollback and rejection cleanup',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-deferred-fast-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'),300,{maxCursors:301,maxActive:400});t.after(()=>spool.close());
 const mk=(i:number)=>({project:'p',source_id:`s${i}`,boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:String(i)});
 spool.observeMany(Array.from({length:300},(_,i)=>mk(i)),true);
 assert.deepEqual([spool.health().pending,spool.health().deferred,spool.health().cursors.used],[300,0,300]);
 spool.retainMany([mk(300),mk(301)]);assert.equal(spool.health().deferred,2);
 await assert.rejects(spool.flushBatch(async()=>({results:[],error:{code:'ambiguous_window'}})),/ambiguous_window/);
 assert.equal(spool.health().rejected?.code,'ambiguous_window');
 const delivered:string[]=[];
 await spool.flushBatch(async rows=>{delivered.push(...rows.map(r=>r.source_id));return {results:rows.map(()=>({accepted:true}))};});
 assert.deepEqual([delivered.length,spool.health().pending,spool.health().deferred,spool.health().deferredBlocked,spool.health().cursors.used,spool.health().rejected],[301,0,1,true,301,null]);
 const bounded=new Spool(join(dir,'rollback.sqlite'),2,{maxCursors:2});t.after(()=>bounded.close());
 assert.throws(()=>bounded.appendMany([mk(1),mk(2),mk(2)]),/metering_spool_full/);assert.equal(bounded.health().cursors.used,0);
 assert.throws(()=>bounded.appendMany([mk(1),mk(2),mk(3)]),/metering_cursor_full/);assert.equal(bounded.health().cursors.used,0);
 assert.equal(bounded.appendMany([mk(1),mk(2)]).length,2);assert.equal(bounded.health().cursors.used,2);
 assert.throws(()=>bounded.append(mk(3)),/metering_cursor_full/);
});

test('observeMany retains deferred evidence under active-source saturation until an active source closes',async(t)=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-active-defer-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'),100,{maxActive:1});t.after(()=>spool.close());
 const s1={project:'p',source_id:'one',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100',window_start:'2026-11-06 00:00:00.000',window_end:'2026-11-06 00:00:00.500'};
 const s2={...s1,source_id:'two',cumulative:'200'};
 spool.append(s1);
 assert.throws(()=>spool.observeMany([s2],true),/metering_active_full/);
 assert.equal(spool.health().deferred,1);
 spool.append({...s1,waived:true,reason:'unprovable_close_tail'});
 const delivered:string[]=[];
 await spool.flushBatch(async rows=>{delivered.push(...rows.map(r=>`${r.source_id}:${r.sequence}:${r.reason??''}`));return {results:rows.map(()=>({accepted:true}))};});
 assert.deepEqual(delivered,['one:1:','one:2:unprovable_close_tail','two:1:']);
 assert.equal(spool.health().deferred,0);
});
