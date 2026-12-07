import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {ExecutionPool} from '../packages/server/src/execution.js';

async function placement(t:TestContext, count=4){
 const video=[0,0,0,0], cpu=[0,0,0,0];
 const store={async call<T>():Promise<T>{
  return {execution_protocols:[2],execution_cohorts:true} as T;
 }};
 const options={
  base:58170,count,fixture:true,receive:1048576,send:1048576,
  placementMetrics:{
   videoConsumers:(index:number)=>video[index],
   cpuPercent:(index:number)=>cpu[index],
  },
 };
 const pool=await ExecutionPool.create(store,options);
 t.after(()=>pool.close());
 return {pool,video,cpu,reserve:(room:string)=>pool.reserve('placement',room)};
}

test('seven new Rooms spread according to active video Consumer load',async t=>{
 const {reserve,video}=await placement(t);
 const homes:number[]=[];
 for(const [i,load] of [12,6,10,8,3,1,1].entries()){
  const {shard}=await reserve('room-'+i);
  homes.push(shard.index);
  video[shard.index]+=load;
 }
 assert.deepEqual(homes,[0,1,2,3,1,3,1]);
});

test('a small Room keeps its Router while the home Worker has CPU headroom',async t=>{
 const {reserve,video,cpu}=await placement(t);
 cpu[0]=69;
 const first=await reserve('small');
 video[first.shard.index]=12;
 const second=await reserve('small');
 assert.equal(second.shard,first.shard);
});

test('a busy home spills new joins to the least-loaded non-busy Worker and reuses that Router',async t=>{
 const {pool,reserve,video,cpu}=await placement(t);
 const first=await reserve('large');
 video.splice(0,4,60,8,4,0);
 cpu.splice(0,4,100,0,0,100);
 const second=await reserve('large');
 assert.equal(first.shard,second.shard);
 for(let i=0;i<4;i++){
  const spill=await reserve('large');
  assert.equal(spill.shard.index,2);
  video[2]=10;
 }
 assert.deepEqual(pool.activeShards().map(shard=>[shard.index,shard.participants]),[[0,2],[2,4]]);
});

test('when every eligible Worker is busy a Room keeps its original home',async t=>{
 const {reserve,video,cpu}=await placement(t);
 const first=await reserve('busy');
 video[0]=60;
 cpu.fill(100);
 assert.equal((await reserve('busy')).shard,first.shard);
 assert.equal((await reserve('busy')).shard,first.shard);
});

test('the default Worker cap spills at 200 and reports room_full when all Workers fill',async t=>{
 const {reserve}=await placement(t,2);
 for(let i=0;i<400;i++)assert.equal((await reserve('full')).shard.index,Math.floor(i/200));
 await assert.rejects(reserve('full'),{code:'room_full'});
});

test('the busy state holds in the hysteresis band and clears below it',async t=>{
 const {reserve,video,cpu}=await placement(t);
 const first=await reserve('hysteresis');
 await reserve('hysteresis');
 await reserve('hysteresis');
 video[0]=30;
 cpu[0]=100;
 assert.equal((await reserve('hysteresis')).shard.index,0,'one spike is smoothed');
 cpu[0]=100;
 const spill=await reserve('hysteresis');
 assert.equal(spill.shard.index,1);
 cpu[0]=58;
 assert.equal((await reserve('hysteresis')).shard,spill.shard);
 cpu[0]=50;
 assert.equal((await reserve('hysteresis')).shard,first.shard);
});
