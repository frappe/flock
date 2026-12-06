import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Spool } from '../packages/server/src/metering/spool.js';
const sample={project:'p',source_id:'s',boot_id:'b',execution_generation:'g',leg_type:'direct',cumulative:'100'};
const accepted=async(rows:any[])=>({results:rows.map(()=>({accepted:true}))});
test('1000 sequential closed sources reconcile without exhausting a 50-source budget',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'retirement-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spool=new Spool(join(dir,'spool.sqlite'),100,{maxCursors:50});t.after(()=>spool.close());
 let total=0n;
 for(let i=0;i<1000;i++){
  spool.append({...sample,source_id:String(i)});spool.finish(String(i));
  await spool.flushBatch(async rows=>{for(const row of rows)if(!row.waived)total+=BigInt(row.cumulative);return accepted(rows);});
  await spool.retire(async(rows:any[])=>({retired:rows}));
 }
 assert.equal(total,100000n);assert.equal(spool.health().pending,0);assert.equal(spool.health().cursors.used,0);
});

function fixture(t:any,maxPending=100,maxCursors=50){
 const dir=mkdtempSync(join(tmpdir(),'retirement-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'spool.sqlite');const spool=new Spool(path,maxPending,{maxCursors});t.after(()=>{try{spool.close();}catch(error){if((error as Error).message!=='database is not open')throw error;}});return {spool,path};
}
const approve=async(rows:any[])=>({retired:rows});
test('retirement requires control confirmation of the terminal acknowledgement',async t=>{
 const {spool}=fixture(t);spool.append(sample);spool.finish('s');await spool.flushBatch(accepted);
 await spool.retire(async()=>({retired:[]}));assert.equal(spool.health().cursors.used,1);
});
test('active source remains in the cursor budget even after its checkpoints drain',async t=>{
 const {spool}=fixture(t);spool.append(sample);await spool.flushBatch(accepted);
 await spool.retire(async()=>{assert.fail('active identity proposed');});assert.equal(spool.health().cursors.used,1);
});
test('pending terminal checkpoint prevents retirement',async t=>{
 const {spool}=fixture(t);spool.append(sample);spool.finish('s');
 await spool.retire(async()=>{assert.fail('pending identity proposed');});assert.equal(spool.health().pending,2);
});
test('deferred observations prevent retirement while an acknowledgement is in flight',async t=>{
 const {spool}=fixture(t,1);spool.append(sample);spool.finish('s');await spool.flushBatch(accepted);
 await spool.retire(async rows=>{spool.append({...sample,source_id:'other'});spool.retainMany([sample]);return approve(rows);});
 assert.equal(spool.health().cursors.used,2);assert.equal(spool.health().deferred,1);
});
test('staged observations prevent retirement while an acknowledgement is in flight',async t=>{
 const {spool}=fixture(t);spool.append(sample);spool.finish('s');await spool.flushBatch(accepted);
 await spool.retire(async rows=>{spool.observeMany([sample]);return approve(rows);});assert.equal(spool.health().cursors.used,1);
});
test('restart tails retain custody until ordinary delivery acknowledges them',async t=>{
 const {spool,path}=fixture(t,1);spool.append(sample);spool.close();
 const recovered=new Spool(path,1);t.after(()=>recovered.close());recovered.recover();
 await recovered.retire(async()=>{assert.fail('restart identity proposed');});
 const sent:any[]=[];await recovered.flushBatch(async rows=>{sent.push(...rows);return accepted(rows);});
 assert.deepEqual(sent.map(r=>r.sequence),['1','2']);assert.equal(sent[1].reason,'gateway_restart');
 await recovered.retire(approve);assert.equal(recovered.health().cursors.used,0);
});
test('rejected head prevents retirement and preserves its exact pending payload',async t=>{
 const {spool}=fixture(t);spool.append(sample);spool.finish('s');
 await assert.rejects(spool.flushBatch(async()=>({results:[],error:{code:'reversed_window'}})));
 await spool.retire(async()=>{assert.fail('rejected identity proposed');});assert.equal(spool.health().rejected?.code,'reversed_window');assert.equal(spool.health().pending,2);
});
test('retirement receipt cannot retire a changed sequence',async t=>{
 const {spool}=fixture(t);spool.append(sample);spool.finish('s');await spool.flushBatch(accepted);
 await spool.retire(async rows=>{spool.append(sample);spool.finish('s');await spool.flushBatch(accepted);return approve(rows);});
 assert.equal(spool.health().cursors.used,1);
});
test('retired identity is fenced through append, staging, deferred admission and reopening',async t=>{
 const {spool,path}=fixture(t,1);spool.append(sample);spool.finish('s');await spool.flushBatch(accepted);await spool.retire(approve);
 assert.equal(spool.health().cursors.used,0);assert.throws(()=>spool.append(sample),/metering_source_retired/);
 assert.throws(()=>spool.observeMany([sample]),/metering_source_retired/);
 spool.append({...sample,source_id:'other'});assert.throws(()=>spool.retainMany([sample]),/metering_source_retired/);
 spool.close();const reopened=new Spool(path);t.after(()=>reopened.close());assert.throws(()=>reopened.append(sample),/metering_source_retired/);
});
test('unknown control outcome leaves the cursor in custody across restart',async t=>{
 const {spool,path}=fixture(t);spool.append(sample);spool.finish('s');await spool.flushBatch(accepted);
 await assert.rejects(spool.retire(async()=>{throw Error('response lost');}));spool.close();
 const reopened=new Spool(path);t.after(()=>reopened.close());assert.equal(reopened.health().cursors.used,1);await reopened.retire(approve);assert.equal(reopened.health().cursors.used,0);
});
test('invalid retirement receipt rolls back deletion and fences atomically',async t=>{
 const {spool}=fixture(t);spool.append(sample);spool.finish('s');await spool.flushBatch(accepted);
 await assert.rejects(spool.retire(async rows=>({retired:[...rows,{identity:'unrequested',sequence:'1'}]})),/invalid_retirement_receipt/);
 assert.equal(spool.health().cursors.used,1);assert.equal(spool.append(sample).sequence,'3');
});

for(const boundary of ['receipt','commit'])test(`SIGKILL at retirement ${boundary} preserves either cursor or durable fence`,async t=>{
 const {spawn}=await import('node:child_process');const {once}=await import('node:events');
 const dir=mkdtempSync(join(tmpdir(),'retirement-crash-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'spool.sqlite');
 const module=new URL('../packages/server/src/metering/spool.ts',import.meta.url).href;
 const child=spawn(process.execPath,['--import','tsx','--input-type','module','-e',`import {Spool} from ${JSON.stringify(module)};const spool=new Spool(${JSON.stringify(path)});spool.append(${JSON.stringify(sample)});spool.finish('s');await spool.flushBatch(async rows=>({results:rows.map(()=>({accepted:true}))}));await spool.retire(async rows=>{${boundary==='receipt'?"console.log('boundary');await new Promise(()=>{});":''}return {retired:rows};});console.log('boundary');setInterval(()=>{},1000);`],{stdio:['ignore','pipe','pipe']});
 await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>resolve());child.once('exit',()=>reject(Error('writer exited before boundary')));});
 const exited=once(child,'exit');child.kill('SIGKILL');await exited;
 const spool=new Spool(path);t.after(()=>spool.close());assert.equal(spool.health().pending,0);
 if(boundary==='receipt'){assert.equal(spool.health().cursors.used,1);await spool.retire(approve);}
 assert.equal(spool.health().cursors.used,0);assert.throws(()=>spool.append(sample),/metering_source_retired/);
});

import {ConnectionDuration} from '../packages/server/src/metering/duration.js';
test('resumed duration keeps its cumulative counter but uses a fresh identity after a terminal tail',async t=>{
 const {spool}=fixture(t);const counter=new ConnectionDuration();
 const boot=()=>counter.boot;
 const first=counter.observe(0,500)!;const oldBoot=boot();
 spool.append({...sample,leg_type:'duration',boot_id:oldBoot,cumulative:first.cumulative});spool.finish('s');await spool.flushBatch(accepted);await spool.retire(approve);
 counter.rotateGeneration();
 assert.notEqual(boot(),oldBoot,'resumption must not reuse the closed identity');
 const next=counter.observe(5000,5500)!;assert.equal(next.cumulative,'1000');
 assert.equal(spool.append({...sample,leg_type:'duration',boot_id:boot(),cumulative:next.cumulative}).sequence,'1');
 assert.throws(()=>spool.append({...sample,leg_type:'duration',boot_id:oldBoot}),/metering_source_retired/);
});
test('an acknowledged terminal with only a null staging entry cannot retire until finish removes that entry',async t=>{
 const {spool}=fixture(t);spool.observeMany([{...sample,waived:true,reason:'unprovable_close_tail'}]);await spool.flushBatch(accepted);
 await spool.retire(async()=>{assert.fail('null staging entry still owns this identity');});assert.equal(spool.health().cursors.used,1);
 spool.finish('s');await spool.retire(approve);assert.equal(spool.health().cursors.used,0);
});


test('full cursor capacity preserves deferred custody through delivery and recovery until retirement frees capacity',async t=>{
 const {spool,path}=fixture(t,1,1);const delivered:any[]=[];
 const send=async(rows:any[])=>{delivered.push(...rows);return accepted(rows);};
 spool.append(sample);spool.finish('s');spool.retainMany([{...sample,source_id:'next'}]);
 await spool.flushBatch(send);
 assert.equal(spool.health().pending,0);assert.equal(spool.health().deferred,1);assert.equal(spool.health().cursors.full,true);
 spool.close();const recovered=new Spool(path,1,{maxCursors:1});t.after(()=>recovered.close());
 assert.doesNotThrow(()=>recovered.recover());
 await recovered.retire(approve);await recovered.flushBatch(send);await recovered.retire(approve);
 assert.deepEqual(delivered.map(r=>[r.source_id,r.sequence,r.reason]),[['s','1',undefined],['s','2','unprovable_close_tail'],['next','1',undefined],['next','2','gateway_restart']]);
 assert.equal(recovered.health().pending,0);assert.equal(recovered.health().deferred,0);assert.equal(recovered.health().cursors.used,0);
 assert.throws(()=>recovered.append(sample),/metering_source_retired/);
});

test('a completed transcription source survives spool restart and handoff replay',async t=>{
 const {spool,path}=fixture(t);
 const source={...sample,leg_type:'transcription',cumulative:'24000'};
 spool.complete(source);
 spool.close();
 const replacement=new Spool(path);t.after(()=>replacement.close());
 replacement.recover();
 replacement.complete(source);
 const delivered:any[]=[];
 await replacement.flushBatch(async rows=>{delivered.push(...rows);return accepted(rows);});
 assert.deepEqual(delivered.map(row=>[row.sequence,row.cumulative,!!row.waived]),
  [['1','24000',false],['2','24000',true]]);
 await replacement.retire(approve);
 replacement.complete(source);
 assert.equal(replacement.health().pending,0);
});
