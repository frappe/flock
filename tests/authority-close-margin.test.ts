import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bootMs,deadlines,createAuthorityWorker} from '../packages/server/src/authority/native.js';

const sleepUntil=(at:number)=>new Promise(r=>setTimeout(r,Math.max(0,at-bootMs())));

// A loaded gateway stalls for tens of milliseconds at a time (GC, large
// broadcasts). An expiry that lands in such a stall must close only the expired
// resource; stopping the Worker would drop every room on it (ADR 0036).
test('a gateway stall at expiry closes the expired transport without losing its Worker', {timeout:10000}, async()=>{
 const worker=await createAuthorityWorker();
 try{
  const router=await worker.createRouter();
  const [expiring,live]=await Promise.all([router.createDirectTransport(),router.createDirectTransport()]);
  const deadline=bootMs()+1500;
  await deadlines(expiring,deadline,deadline);
  await deadlines(live,bootMs()+5000,bootMs()+5000);
  await sleepUntil(deadline-150);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250);
  await new Promise(r=>setTimeout(r,100));
  assert.equal(expiring.closed,true,'the expired transport is closed');
  assert.equal(worker.closed,false,'the Worker survives');
  await worker.dump();
  assert.equal(live.closed,false,'the live transport keeps flowing');
 }finally{worker.close();}
});
