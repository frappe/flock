import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { runFlushBatch, runRetire, type FlushBatchSender, type MeteringCheckpoint, type MeteringSample, type NextBatch, type RetirementCursor } from './types.js';
export class Spool {
 private db: DatabaseSync;
 private stmts = new Map<string, ReturnType<DatabaseSync['prepare']>>();
 private batching=false;
 private batchCap?:{pending:number;bytes:number;active:number};
 private retirementAfter='';
 private delivered=0;
 private deferredBlocked=false;
 private lastBatch:{records:number;requestMs:number;ackMs:number}|undefined;
 private deliveryStarted=Date.now();
 private cursorCount?:number;
 private obsCount?:number;
 private retiredCount?:number;
 private hasRejections?:boolean;
 private stmtCursorGet!:ReturnType<DatabaseSync['prepare']>;
 private stmtCursorUpsert!:ReturnType<DatabaseSync['prepare']>;
 private stmtRecordInsert!:ReturnType<DatabaseSync['prepare']>;
 private stmtActiveHas!:ReturnType<DatabaseSync['prepare']>;
 private stmtActiveUpsert!:ReturnType<DatabaseSync['prepare']>;
 private stmtActiveDelete!:ReturnType<DatabaseSync['prepare']>;
 private stmtRestartDelete!:ReturnType<DatabaseSync['prepare']>;
 private stmtObsGet!:ReturnType<DatabaseSync['prepare']>;
 private stmtObsUpsert!:ReturnType<DatabaseSync['prepare']>;
 private stmtDefInsert!:ReturnType<DatabaseSync['prepare']>;
 private stmtAckDelete!:ReturnType<DatabaseSync['prepare']>;
 private invalidateCaches(){
  this.cursorCount=undefined;
  this.obsCount=undefined;
  this.retiredCount=undefined;
 }
 private cursorsCount(){return (this.cursorCount??=this.row<{n:number}>('SELECT COUNT(*) AS n FROM cursors')?.n??0);}
 private observationsCount(){return (this.obsCount??=this.row<{n:number}>('SELECT COUNT(*) AS n FROM observations')?.n??0);}
 private retiredTotal(){return (this.retiredCount??=this.row<{n:number}>('SELECT COUNT(*) AS n FROM retired_sources')?.n??0);}
 private stmt(sql: string) {
  let statement = this.stmts.get(sql);
  if (!statement) {
   statement = this.db.prepare(sql);
   this.stmts.set(sql, statement);
  }
  return statement;
 }
 private row<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
  // SAFETY: Callers select exact columns matching T from SQLite.
  return this.stmt(sql).get(...params) as T | undefined;
 }
 private rows<T>(sql: string, ...params: SQLInputValue[]): T[] {
  // SAFETY: Callers select exact columns matching T from SQLite.
  return this.stmt(sql).all(...params) as T[];
 }
 private iterateRows<T>(sql: string): IterableIterator<T> {
  // SAFETY: Callers select exact columns matching T from SQLite.
  return this.stmt(sql).iterate() as IterableIterator<T>;
 }
 private parseSample(json: string): MeteringSample {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== 'object') throw Error('invalid_spool_sample');
  // SAFETY: Spool JSON columns serialize only MeteringSample payloads.
  return parsed as MeteringSample;
 }
 private parseCheckpoint(json: string): MeteringCheckpoint {
  const sample = this.parseSample(json);
  if (typeof sample.sequence !== 'string') throw Error('invalid_spool_checkpoint');
  // SAFETY: Validated sequence ensures persisted record is a MeteringCheckpoint.
  return sample as MeteringCheckpoint;
 }
 constructor(path:string, private maxPending=100000, private limits:{maxPendingBytes?:number;maxActive?:number;maxCursors?:number}={}) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  this.db=new DatabaseSync(path);
  this.db.exec('PRAGMA busy_timeout = 5000;');
  this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS observations(identity TEXT PRIMARY KEY, body TEXT NOT NULL, emitted INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY, body TEXT NOT NULL, ack INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX IF NOT EXISTS records_pending ON records(ack,id);
   CREATE TABLE IF NOT EXISTS delivery_rejection(id INTEGER PRIMARY KEY, code TEXT NOT NULL, since INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS active(identity TEXT PRIMARY KEY, body TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS deferred(id INTEGER PRIMARY KEY, body TEXT NOT NULL);
   BEGIN IMMEDIATE;
   CREATE TABLE IF NOT EXISTS deferred_capacity(id INTEGER PRIMARY KEY CHECK(id=1), total INTEGER NOT NULL CHECK(total>=0));
   INSERT INTO deferred_capacity SELECT 1,(SELECT COUNT(*) FROM deferred) WHERE NOT EXISTS(SELECT 1 FROM deferred_capacity);
   CREATE TRIGGER IF NOT EXISTS deferred_insert AFTER INSERT ON deferred BEGIN
    UPDATE deferred_capacity SET total=total+1 WHERE id=1; END;
   CREATE TRIGGER IF NOT EXISTS deferred_delete AFTER DELETE ON deferred BEGIN
    UPDATE deferred_capacity SET total=total-1 WHERE id=1; END;
   COMMIT;
   CREATE INDEX IF NOT EXISTS deferred_source ON deferred(json_extract(body,'$.source_id'),id);
   CREATE INDEX IF NOT EXISTS active_source ON active(json_extract(body,'$.source_id'));
   CREATE TABLE IF NOT EXISTS restart_tails(identity TEXT PRIMARY KEY, body TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS retired_sources(identity TEXT PRIMARY KEY);
   CREATE TABLE IF NOT EXISTS cursors(identity TEXT PRIMARY KEY, sequence TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS capacity(id INTEGER PRIMARY KEY CHECK(id=1), pending INTEGER NOT NULL, bytes INTEGER NOT NULL, active INTEGER NOT NULL);
   INSERT OR IGNORE INTO capacity SELECT 1, COUNT(*), COALESCE(SUM(length(CAST(body AS BLOB))),0), (SELECT COUNT(*) FROM active) FROM records WHERE ack=0;
   CREATE TRIGGER IF NOT EXISTS rejection_ack AFTER UPDATE OF ack ON records WHEN OLD.ack=0 AND NEW.ack=1 BEGIN
    DELETE FROM delivery_rejection WHERE id=NEW.id; END;
   CREATE TRIGGER IF NOT EXISTS rejection_delete AFTER DELETE ON records BEGIN
    DELETE FROM delivery_rejection WHERE id=OLD.id; END;
   CREATE TRIGGER IF NOT EXISTS record_insert AFTER INSERT ON records WHEN NEW.ack=0 BEGIN
    UPDATE capacity SET pending=pending+1, bytes=bytes+length(CAST(NEW.body AS BLOB)) WHERE id=1; END;
   CREATE TRIGGER IF NOT EXISTS record_ack AFTER UPDATE OF ack ON records WHEN OLD.ack=0 AND NEW.ack=1 BEGIN
    UPDATE capacity SET pending=pending-1, bytes=bytes-length(CAST(OLD.body AS BLOB)) WHERE id=1; END;
   CREATE TRIGGER IF NOT EXISTS record_delete AFTER DELETE ON records WHEN OLD.ack=0 BEGIN
    UPDATE capacity SET pending=pending-1, bytes=bytes-length(CAST(OLD.body AS BLOB)) WHERE id=1; END;
   CREATE TRIGGER IF NOT EXISTS active_insert AFTER INSERT ON active BEGIN UPDATE capacity SET active=active+1 WHERE id=1; END;
   CREATE TRIGGER IF NOT EXISTS active_delete AFTER DELETE ON active BEGIN UPDATE capacity SET active=active-1 WHERE id=1; END;
   DELETE FROM records WHERE ack=1;`);
  for(const table of ['records','deferred'])this.db.exec(`CREATE INDEX IF NOT EXISTS ${table}_identity ON ${table}(json_array(json_extract(body,'$.project'),json_extract(body,'$.source_id'),json_extract(body,'$.boot_id'),json_extract(body,'$.execution_generation'),json_extract(body,'$.leg_type'))${table==='records'?',ack':''});`);
  this.stmtCursorGet=this.db.prepare('SELECT sequence FROM cursors WHERE identity=?');
  this.stmtCursorUpsert=this.db.prepare('INSERT INTO cursors(identity,sequence) VALUES(?,?) ON CONFLICT(identity) DO UPDATE SET sequence=excluded.sequence');
  this.stmtRecordInsert=this.db.prepare('INSERT INTO records(body) VALUES(?)');
  this.stmtActiveHas=this.db.prepare('SELECT 1 FROM active WHERE identity=?');
  this.stmtActiveUpsert=this.db.prepare('INSERT INTO active VALUES(?,?) ON CONFLICT(identity) DO UPDATE SET body=excluded.body');
  this.stmtActiveDelete=this.db.prepare('DELETE FROM active WHERE identity=?');
  this.stmtRestartDelete=this.db.prepare('DELETE FROM restart_tails WHERE identity=?');
  this.stmtObsGet=this.db.prepare('SELECT body,emitted FROM observations WHERE identity=?');
  this.stmtObsUpsert=this.db.prepare('INSERT INTO observations VALUES(?,?,?) ON CONFLICT(identity) DO UPDATE SET body=excluded.body,emitted=excluded.emitted');
  this.stmtDefInsert=this.db.prepare('INSERT INTO deferred(body) VALUES(?)');
  this.stmtAckDelete=this.db.prepare('DELETE FROM records WHERE id IN (SELECT value FROM json_each(?))');
 }
 private tx<T>(fn:()=>T, resetCursor=false, batch=false):T{
  this.db.exec('BEGIN IMMEDIATE');
  try{
   if(batch){
    this.batching=true;
    const cap=this.row<{pending:number;bytes:number;active:number}>('SELECT pending,bytes,active FROM capacity WHERE id=1');
    this.batchCap={pending:cap?.pending??0,bytes:cap?.bytes??0,active:cap?.active??0};
   }
   const value=fn();
   this.db.exec('COMMIT');
   return value;
  }
  catch(error){if(resetCursor)this.invalidateCaches();this.db.exec('ROLLBACK');throw error;}
  finally{if(batch){this.batching=false;this.batchCap=undefined;}}
 }
 append(sample:MeteringSample,knownIdentity?:string):MeteringCheckpoint {
  const identity=knownIdentity??this.identity(sample);
  const run=()=>{
   this.assertUnretired(identity);
   // SAFETY: Primary-key point lookup returns exact {sequence: string} row or undefined.
   const prior=this.stmtCursorGet.get(identity) as {sequence:string}|undefined;
   if(!prior && this.cursorsCount()>=(this.limits.maxCursors??100000)) throw Error('metering_cursor_full');
   const sequence=(BigInt(prior?.sequence??'0')+1n).toString();
   const body:MeteringCheckpoint={...sample,sequence};
   const serialized=JSON.stringify(body);
   const serializedBytes=Buffer.byteLength(serialized);
   const isActive=Boolean(this.stmtActiveHas.get(identity));
   const cap=this.batchCap??this.row<{pending:number;bytes:number;active:number}>('SELECT pending,bytes,active FROM capacity WHERE id=1')??{pending:0,bytes:0,active:0};
   if(!isActive && cap.active>=(this.limits.maxActive??10000)) throw Error('metering_active_full');
   if(cap.pending>=this.maxPending || cap.bytes+serializedBytes>(this.limits.maxPendingBytes??64*1024*1024)) throw Error('metering_spool_full');
   this.stmtCursorUpsert.run(identity,sequence);
   if(!prior && this.cursorCount!==undefined)this.cursorCount++;
   this.stmtRecordInsert.run(serialized);
   this.stmtActiveUpsert.run(identity,serialized);
   if(this.batchCap){
    this.batchCap.pending++;
    this.batchCap.bytes+=serializedBytes;
    if(!isActive)this.batchCap.active++;
   }
   if(sample.waived===true && ['gateway_restart','unprovable_close_tail'].includes(String(sample.reason))){
    const removed=Number(this.stmtActiveDelete.run(identity).changes);
    if(this.batchCap&&removed)this.batchCap.active-=removed;
    this.stmtRestartDelete.run(identity);
   }
   return body;
  };
  return this.batching ? run() : this.tx(run, true);
 }
 appendMany(samples:MeteringSample[]){
  if(!samples.length)return [];
  return this.tx(()=>samples.map(sample=>this.append(sample)), true, true);
 }
 complete(sample:MeteringSample){
  const identity=this.identity(sample);
  if(this.stmt('SELECT 1 FROM cursors WHERE identity=? UNION SELECT 1 FROM retired_sources WHERE identity=?').get(identity,identity))return;
  this.appendMany([sample,{...sample,waived:true,reason:'unprovable_close_tail'}]);
 }
 retainMany(samples:MeteringSample[]){
  if(!samples.length)return;
  if(!(this.stmt('SELECT 1 FROM deferred LIMIT 1').get())){
   try{this.appendMany(samples);return;}
   catch(error){if(!(error instanceof Error)||error.message!=='metering_spool_full')throw error;}
  }
  this.tx(()=>{
   for(const sample of samples){this.assertUnretired(this.identity(sample));this.stmtDefInsert.run(JSON.stringify(sample));}
  });
 }
 observeMany(samples:MeteringSample[],force=false,promptConnections:ReadonlySet<string>=new Set(),changedConnections:ReadonlySet<string>=new Set()){
  let hasDeferred=false,blocked=false;
  this.tx(()=>{
   hasDeferred=Boolean(this.stmt('SELECT 1 FROM deferred LIMIT 1').get());
   const maxActive=this.limits.maxActive??10000;
   for(let i=0;i<samples.length;i++){
    const sample=samples[i]!;
    const identity=this.identity(sample);
    this.assertUnretired(identity);
    // SAFETY: Primary-key point lookup returns exact {body: string, emitted: number} row or undefined.
    const prior=this.stmtObsGet.get(identity) as {body:string;emitted:number}|undefined;
    let body:MeteringSample|null={...sample};let emitted=prior?.emitted??0;
    const old=prior?.body&&prior.body!=='null'?this.parseSample(prior.body):undefined;
    const duration=sample.leg_type==='duration';
    const publish=(value:MeteringSample)=>{
     if(!hasDeferred){
      try{this.append(value,identity);return;}
      catch(error){
       if(error instanceof Error&&['metering_spool_full','metering_cursor_full'].includes(error.message)){hasDeferred=true;blocked=true;}
       else if(error instanceof Error&&error.message==='metering_active_full'){hasDeferred=true;}
       else throw error;
      }
     }
     this.stmtDefInsert.run(JSON.stringify(value));
    };
    if(old && duration && (old.window_end!==sample.window_start || Date.parse(String(sample.window_end))-Date.parse(String(old.window_start))>10000)){publish(old);emitted++;}
    else if(old){
     if(duration)body={...body,window_start:old.window_start,observations:[...(old.observations??[old.window_start??'',old.window_end??'']),sample.window_end??'']};
    }
    const start=duration?body.window_start:(old?.checkpoint_start??sample.window_end);
    if(!duration)body.checkpoint_start=start;
    if(force || changedConnections.has(String(sample.connection)) || (duration&&(body.observations?.length??0)>=32) || (!duration&&promptConnections.has(String(sample.connection))) || emitted<4 || Date.parse(String(body.window_end))-Date.parse(String(start))>=(duration?9000:4000)){
     const {checkpoint_start:_checkpointStart,...checkpoint}=body;publish(checkpoint);body=null;emitted++;
    }
    if(!prior){
     if(this.observationsCount()>=maxActive)throw Error('metering_active_full');
     this.obsCount=(this.obsCount??0)+1;
    }
    this.stmtObsUpsert.run(identity,body===null?'null':JSON.stringify(body),emitted);
   }
  }, true, true);
  if(hasDeferred){
   if(!blocked)this.drainDeferred();
   else this.deferredBlocked=true;
  }else this.deferredBlocked=false;
 }
 checkpoint(connections?:string[]){return this.flushObservations(undefined,false,connections && new Set(connections));}
 private flushObservations(source?:string,retire=true,connections?:ReadonlySet<string>){
  let changed=0;
  this.tx(()=>{
   const rows=this.rows<{identity:string;body:string}>(retire?"SELECT identity,body FROM observations":"SELECT identity,body FROM observations WHERE body!='null'");
   for(const row of rows){
    const body=row.body==='null'?null:this.parseSample(row.body);
    if(connections && (!body?.connection || !connections.has(body.connection)))continue;
    const identityValues:unknown=JSON.parse(row.identity);
    const identitySource=Array.isArray(identityValues)?identityValues[1]:undefined;
    if(source && body?.source_id!==source && identitySource!==source)continue;
    if(body){const {checkpoint_start:_checkpointStart,...checkpoint}=body;this.stmtDefInsert.run(JSON.stringify(checkpoint));changed++;}
    if(retire){
     const removed=Number(this.stmt('DELETE FROM observations WHERE identity=?').run(row.identity).changes);
     if(this.obsCount!==undefined)this.obsCount-=removed;
    }else{
     this.stmt("UPDATE observations SET body='null' WHERE identity=?").run(row.identity);
    }
   }
  }, true);
  return changed+this.drainDeferred();
 }
 private drainDeferred(maxRows=2048){
  let applied=0,blocked=false;
  while(applied<maxRows){
   const limit=Math.min(256,maxRows-applied),rows=this.rows<{id:number;body:string}>('SELECT id,body FROM deferred ORDER BY id LIMIT ?',limit);
   if(!rows.length)break;
   this.tx(()=>{
    for(const row of rows){
     try{this.append(this.parseSample(row.body));}
     catch(error){if(error instanceof Error&&['metering_spool_full','metering_cursor_full'].includes(error.message)){blocked=true;break;}throw error;}
     this.stmt('DELETE FROM deferred WHERE id=?').run(row.id);applied++;
    }
   }, true, true);
   if(blocked||rows.length<limit)break;
  }
  this.deferredBlocked=blocked;
  return applied;
 }
 async flush(send:(body:MeteringCheckpoint)=>Promise<{accepted:boolean}>) {
  for(const row of this.rows<{id:number;body:string}>('SELECT id,body FROM records WHERE ack=0 ORDER BY id LIMIT 100')) {
   const result=await send(this.parseCheckpoint(row.body));
   if(result.accepted!==true) throw Error('usage_not_accepted');
   this.stmt('DELETE FROM records WHERE id=?').run(row.id);
  }
  this.drainRestartTails();
 }
 nextBatch(maxBatch=128):NextBatch|null {
  let drainedOnce=false;
  for(;;){
   const pending=this.rows<{id:number;body:string}>('SELECT id,body FROM records WHERE ack=0 ORDER BY id LIMIT 128');
   if(!pending.length){
    if(drainedOnce)return null;
    drainedOnce=true;
    this.drainRestartTails();
    if(this.row<{pending:number}>('SELECT pending FROM capacity WHERE id=1')?.pending)continue;
    return null;
   }
   const ids:number[]=[],checkpoints:MeteringCheckpoint[]=[];
   let project:string|undefined,bytes=Buffer.byteLength('{"checkpoints":[]}');
   for(const row of pending){
    if(ids.length===maxBatch)break;
    const checkpoint=this.parseCheckpoint(row.body);
    if((project??=checkpoint.project)!==checkpoint.project)break;
    const added=Buffer.byteLength(row.body)+(ids.length?1:0);
    if(bytes+added>131072)break;
    bytes+=added;ids.push(row.id);checkpoints.push(checkpoint);
   }
   if(!ids.length)throw Error('usage_checkpoint_too_large');
   return {ids,checkpoints};
  }
 }
 ackBatch(ids:number[],acceptedCount:number,requestMs:number,errorCode?:string){
  const started=performance.now();
  if(acceptedCount>0||errorCode){
   this.tx(()=>{
    if(acceptedCount>0){
     this.stmtAckDelete.run(JSON.stringify(ids.slice(0,acceptedCount)));
     if(this.hasRejections)this.hasRejections=undefined;
    }
    if(errorCode){
     const head=ids[acceptedCount];
     if(head!==undefined){
      this.stmt('INSERT INTO delivery_rejection VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET code=excluded.code').run(head,errorCode,Date.now());
      this.hasRejections=true;
     }
    }
   });
  }
  this.lastBatch={records:acceptedCount,requestMs,ackMs:performance.now()-started};
  this.delivered+=acceptedCount;
 }
 retirementCandidates(){
  const rows=this.rows<RetirementCursor>('SELECT identity,sequence FROM cursors WHERE identity>? ORDER BY identity LIMIT 128',this.retirementAfter);
  this.retirementAfter=rows.length===128?rows[127].identity:'';
  return rows.filter(row=>!this.referenced(row.identity));
 }
 commitRetirement(candidates:RetirementCursor[],retired:RetirementCursor[]){
  const allowed=new Set(candidates.map(c=>`${c.identity}\0${c.sequence}`));
  this.tx(()=>{
   for(const row of retired){
    if(!allowed.has(`${row.identity}\0${row.sequence}`))throw Error('invalid_retirement_receipt');
    const current=this.row<{sequence:string}>('SELECT sequence FROM cursors WHERE identity=?',row.identity);
    if(current?.sequence!==row.sequence || this.referenced(row.identity))continue;
    const inserted=Number(this.stmt('INSERT OR IGNORE INTO retired_sources VALUES(?)').run(row.identity).changes);
    if(this.retiredCount!==undefined)this.retiredCount+=inserted;
    const {changes}=this.stmt('DELETE FROM cursors WHERE identity=? AND sequence=?').run(row.identity,row.sequence);
    if(Number(changes)){
     if(this.cursorCount!==undefined)this.cursorCount-=Number(changes);
    }
   }
  }, true);
 }
 flushBatch(send:FlushBatchSender, maxBatch=128, keepGoing=()=>true) {
  return runFlushBatch(
   ()=>this.nextBatch(maxBatch),
   (ids,accepted,requestMs,errorCode)=>this.ackBatch(ids,accepted,requestMs,errorCode),
   send,
   keepGoing,
   ()=>this.drainRestartTails(),
  );
 }
 recover(){
  this.flushObservations();
  this.tx(()=>{
   this.db.exec('INSERT OR IGNORE INTO restart_tails SELECT identity,body FROM active; DELETE FROM active;');
   for(const row of this.iterateRows<{body:string}>('SELECT body FROM deferred ORDER BY id')){
    const b=this.parseSample(row.body),identity=this.identity(b);
    if(b.waived)this.stmt('DELETE FROM restart_tails WHERE identity=?').run(identity);
    else this.stmt('INSERT OR REPLACE INTO restart_tails VALUES(?,?)').run(identity,row.body);
   }
  }, true);
  this.drainRestartTails();
 }
 private identity(sample:MeteringSample){return JSON.stringify([sample.project,sample.source_id,sample.boot_id,sample.execution_generation,sample.leg_type]);}
 private assertUnretired(identity:string){
  if(this.retiredTotal()===0)return;
  if(this.stmt('SELECT 1 FROM retired_sources WHERE identity=?').get(identity))throw Error('metering_source_retired');
 }
 private referenced(identity:string){
  for(const table of ['active','restart_tails','observations'])if(this.stmt(`SELECT 1 FROM ${table} WHERE identity=?`).get(identity))return true;
  for(const table of ['records','deferred'])if(this.stmt(`SELECT 1 FROM ${table} WHERE json_array(json_extract(body,'$.project'),json_extract(body,'$.source_id'),json_extract(body,'$.boot_id'),json_extract(body,'$.execution_generation'),json_extract(body,'$.leg_type'))=? ${table==='records'?'AND ack=0':''} LIMIT 1`).get(identity))return true;
  return false;
 }
 retire(confirm:(sources:RetirementCursor[])=>Promise<{retired:RetirementCursor[]}>){
  return runRetire(()=>this.retirementCandidates(),(candidates,retired)=>this.commitRetirement(candidates,retired),confirm);
 }
 private drainRestartTails(){
  this.drainDeferred(8192);
  if(this.stmt('SELECT 1 FROM deferred LIMIT 1').get())return;
  const rows=this.rows<{body:string}>('SELECT body FROM restart_tails');
  if(!rows.length)return;
  this.tx(()=>{
   for(const row of rows){
    try{this.append({...this.parseSample(row.body),waived:true,reason:'gateway_restart'});}
    catch(error){if(error instanceof Error&&error.message==='metering_spool_full')break;throw error;}
   }
  }, true, true);
 }
 finish(source:string){
  this.flushObservations(source);
  const latest=new Map<string,MeteringSample>();
  for(const row of [...this.rows<{body:string}>("SELECT body FROM active WHERE json_extract(body,'$.source_id')=?",source),
   ...this.rows<{body:string}>(`SELECT body FROM deferred WHERE id IN (
    SELECT MAX(id) FROM deferred WHERE json_extract(body,'$.source_id')=? GROUP BY
    json_extract(body,'$.project'),json_extract(body,'$.boot_id'),
    json_extract(body,'$.execution_generation'),json_extract(body,'$.leg_type')) ORDER BY id`,source)]){
   const b=this.parseSample(row.body);if(b.source_id===source)latest.set(this.identity(b),b);
  }
  this.retainMany(Array.from(latest.values()).flatMap(b=>!b.waived?[{...b,waived:true,reason:'unprovable_close_tail'}]:[]));
 }
 health(){
  const parseTs=(value:string|null|undefined)=>typeof value==='string'?Date.parse(value.replace(' ','T')+(/(?:Z|[+-]\d\d:\d\d)$/.test(value)?'':'Z')):NaN;
  const pending=this.row<{pending:number}>('SELECT pending FROM capacity WHERE id=1')?.pending??0;
  let row:{id:number;code:string;since:number;windowEnd:string|null}|undefined;
  let oldest:{end:string|null}|undefined;
  if(pending>0){
   if(this.hasRejections!==false){
    row=this.row<{id:number;code:string;since:number;windowEnd:string|null}>("SELECT d.*,json_extract(r.body,'$.window_end') AS windowEnd FROM delivery_rejection d CROSS JOIN records r ON r.id=d.id WHERE r.ack=0 ORDER BY d.id LIMIT 1");
    this.hasRejections=Boolean(row);
   }
   oldest=this.row<{end:string|null}>("SELECT json_extract(body,'$.window_end') AS end FROM records WHERE ack=0 ORDER BY id LIMIT 1");
  }
  const end=parseTs(row?.windowEnd);
  const oldestMs=parseTs(oldest?.end);
  const used=this.cursorsCount();
  const limit=this.limits.maxCursors??100000;
  const deferred=this.row<{n:number}>('SELECT total AS n FROM deferred_capacity WHERE id=1')?.n??0;
  return {pending,cursors:{used,limit,full:used>=limit},lastBatch:this.lastBatch,deferred,deferredBlocked:this.deferredBlocked,oldestPendingAgeSeconds:Number.isFinite(oldestMs)?Math.max(0,(Date.now()-oldestMs)/1000):null,deliveryRecordsPerSecond:this.delivered/Math.max(1,(Date.now()-this.deliveryStarted)/1000),rejected:row?{id:row.id,code:row.code,windowEnd:row.windowEnd,windowAgeSeconds:Number.isFinite(end)?Math.max(0,(Date.now()-end)/1000):undefined,ageSeconds:Math.max(0,(Date.now()-row.since)/1000),quarantineCommand:'python3 scripts/quarantine-checkpoint.py --checkpoint <reviewed-exact-head.json> --reason <reviewed-reason> --operator-credential-file <private-file>'}:null};
 }
 close(){this.stmts.clear();this.db.close();}
}
