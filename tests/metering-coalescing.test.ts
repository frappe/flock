import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Spool} from '../packages/server/src/metering/spool.js';
import {ProcessingMeter} from '../packages/server/src/metering/processing.js';
test('coalesced observations preserve exact octets, contiguous milliseconds and restart custody',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'coalesce-')),path=join(dir,'spool.sqlite');let spool=new Spool(path);
 const base={project:'p',connection:'c',boot_id:'b',execution_generation:'g'};
 const utc=(ms:number)=>new Date(Date.UTC(2026,10,14)+ms).toISOString().replace('T',' ').slice(0,-1);
 const rows:any[]=[];
 try{
  for(let tick=1;tick<=24;tick++){
   spool.observeMany([
    {...base,source_id:'bytes',leg_type:'direct',cumulative:String(tick*101),window_start:utc(0),window_end:utc(tick*500)},
    {...base,source_id:'duration',leg_type:'duration',cumulative:String(tick*500),window_start:utc((tick-1)*500),window_end:utc(tick*500)},
   ]);
  }
  spool.close();spool=new Spool(path);spool.recover();
  await spool.flushBatch(async checkpoints=>{rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};});
  const bytes=rows.filter(r=>r.leg_type==='direct'&&!r.waived),duration=rows.filter(r=>r.leg_type==='duration'&&!r.waived);
  assert.ok(bytes.length<=7,`${bytes.length} byte records`);
  assert.equal(bytes.at(-1).cumulative,'2424');
  assert.equal(duration.reduce((sum,r)=>sum+Date.parse(r.window_end)-Date.parse(r.window_start),0),12000);
  assert.equal(duration.at(-1).cumulative,'12000');
  assert.ok(duration.some(r=>r.observations?.length>2));
  assert.equal(rows.filter(r=>r.waived&&r.reason==='gateway_restart').length,2);
  assert.equal(spool.health().pending,0);
 }finally{spool.close();rmSync(dir,{recursive:true,force:true});}
});

import {ConnectionDuration} from '../packages/server/src/metering/duration.js';
test('connection duration union preserves native intervals across overlap, ICE gaps and path changes',()=>{
 const union=new ConnectionDuration();
 assert.deepEqual(union.observe(100,600),{start:100,end:600,cumulative:'500'});
 assert.deepEqual(union.observe(120,630),{start:600,end:630,cumulative:'530'});
 assert.deepEqual(union.observe(600,1100),{start:630,end:1100,cumulative:'1000'});
 assert.deepEqual(union.observe(630,1140),{start:1100,end:1140,cumulative:'1040'});
 assert.equal(union.observe(630,1140),undefined);
 // Neither the native restart gap nor the failed setup interval is invented.
 assert.deepEqual(union.observe(3000,3500),{start:3000,end:3500,cumulative:'1540'});
 assert.equal(union.total,1540n);
});

test('media activation keeps billable byte progression visible promptly after idle setup',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'meter-startup-')),spool=new Spool(join(dir,'spool.sqlite'));
 const rows:any[]=[];const utc=(tick:number)=>new Date(Date.UTC(2026,10,14)+tick*500).toISOString().replace('T',' ').slice(0,-1);
 const sample={project:'p',connection:'c',source_id:'transport',boot_id:'b',execution_generation:'g',leg_type:'direct',window_start:utc(0)};
 try{
  for(let tick=1;tick<=25;tick++){
   spool.observeMany([{...sample,cumulative:String(Math.max(0,tick-20)*10000),window_end:utc(tick)}],false,new Set(tick>20?['c']:[]));
   await spool.flushBatch(async checkpoints=>{rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};});
  }
  assert.equal(rows.at(-1).cumulative,'50000','startup setup must not spend the fast-checkpoint budget before any billable bytes');
 }finally{spool.close();rmSync(dir,{recursive:true,force:true});}
});

test('overlapping native transport observations stay within control liveness bounds without losing duration',async()=>{
 const dir=mkdtempSync(join(process.cwd(),'.dev/dense-duration-')),spool=new Spool(join(dir,'spool.sqlite'));
 const union=new ConnectionDuration(),rows:any[]=[];
 const utc=(ms:number)=>new Date(Date.UTC(2026,10,14)+ms).toISOString().replace('T',' ').slice(0,-1);
 try{
  for(let tick=1;tick<=40;tick++)for(const offset of [0,1]){
   const interval=union.observe((tick-1)*500+offset,tick*500+offset);
   if(interval)spool.observeMany([{project:'p',connection:'c',source_id:'duration',boot_id:'b',execution_generation:'g',leg_type:'duration',cumulative:interval.cumulative,window_start:utc(interval.start),window_end:utc(interval.end)}]);
  }
  spool.finish('duration');
  await spool.flushBatch(async checkpoints=>{rows.push(...checkpoints);return {results:checkpoints.map(()=>({accepted:true}))};});
  const measured=rows.filter(r=>r.leg_type==='duration'&&!r.waived);
  for(const row of measured){
   const points=row.observations??[row.window_start,row.window_end];
   assert.ok(points.length<=32,`${points.length} observation points exceed control's bound`);
   for(let i=1;i<points.length;i++)assert.ok(Date.parse(points[i])-Date.parse(points[i-1])>0&&Date.parse(points[i])-Date.parse(points[i-1])<=1000);
  }
  assert.equal(measured.reduce((sum,r)=>sum+Date.parse(r.window_end)-Date.parse(r.window_start),0),20001);
  assert.equal(measured.at(-1).cumulative,'20001');
  assert.equal(spool.health().pending,0);
 }finally{spool.close();rmSync(dir,{recursive:true,force:true});}
});

test('final processing checkpoint re-observes a row that changes during close',async()=>{
 const observations:any[]=[],finishes:string[]=[];
 let mutate=()=>{};
 const meter=new ProcessingMeter({observeMany:async rows=>{observations.push(...rows);mutate();},finish:async source=>{finishes.push(source);}},'boot');
 const producer=meter.open(()=>({project:'p',connection:'c',execution_generation:'g',jti:'j',exp:Math.floor(Date.now()/1000)+60}),'producer');
 producer.ready();
 producer.samples(10);
 mutate=()=>{producer.ready();producer.samples(5);mutate=()=>{};};
 await meter.checkpoint(true);
 assert.equal(observations.length,2);
 assert.equal(observations[0].cumulative,'10');
 assert.equal(observations[1].cumulative,'15');
 assert.equal(finishes.length,1);
});
