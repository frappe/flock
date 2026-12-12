import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {ExecutionPool} from '../packages/server/src/execution.js';

async function placement(t:TestContext, count=4, extra:{workerVideoBudget?:number;placementAssumedTiles?:number}={}){
 const video=[0,0,0,0], cpu=[0,0,0,0];
 const watching=new Map<string,{transports:number;video:number}>();
 const store={async call<T>():Promise<T>{
  return {execution_protocols:[2],execution_cohorts:true} as T;
 }};
 const options={
  base:58170,count,fixture:true,receive:1048576,send:1048576,
  placementMetrics:{
   videoConsumers:(index:number)=>video[index],
   cpuPercent:(index:number)=>cpu[index],
   roomConsumption:(index:number,room:string)=>watching.get(`${index}|${room}`),
  },
  ...extra,
 };
 const pool=await ExecutionPool.create(store,options);
 t.after(()=>pool.close());
 const watch=(index:number,room:string,viewers:number,tiles:number)=>{
  const key=`${index}|${JSON.stringify(['placement',room])}`,before=watching.get(key)??{transports:0,video:0};
  watching.set(key,{transports:before.transports+viewers,video:before.video+viewers*tiles});
  video[index]+=viewers*tiles;
 };
 const perWorker=()=>{
  const people=Array.from({length:count},()=>0);
  for(const shard of pool.activeShards())people[shard.index]+=shard.participants;
  return people;
 };
 return {pool,video,cpu,watch,perWorker,reserve:(room:string)=>pool.reserve('placement',room)};
}

test('seven new Rooms spread according to active video Consumer load',async t=>{
 const {reserve,watch}=await placement(t);
 const homes:number[]=[];
 for(const [i,tiles] of [36,18,30,24,9,3,3].entries()){
  const {shard}=await reserve('room-'+i);
  homes.push(shard.index);
  watch(shard.index,'room-'+i,1,tiles);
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

test('a burst of joins spreads before video Consumers or CPU samples appear',async t=>{
 const {reserve,pool}=await placement(t);
 const joins=await Promise.all(Array.from({length:100},()=>reserve('burst')));
 const participants=()=>pool.activeShards().map(s=>s.participants).sort((a,b)=>a-b);
 assert.deepEqual(participants(),[25,25,25,25]);
 assert.equal(new Set(joins.slice(0,25).map(r=>r.shard)).size,1);
 const departed=joins[12];
 departed.release();
 assert.equal((await reserve('burst')).shard,departed.shard);
 await Promise.all(Array.from({length:8},()=>reserve('burst')));
 assert.deepEqual(participants(),[27,27,27,27]);
});

test('a large Room prefers available video headroom and skips busy Workers',async t=>{
 const {reserve,video,cpu}=await placement(t);
 for(let i=0;i<25;i++)await reserve('large');
 video.splice(0,4,0,20,3,0);
 cpu[3]=100;
 await reserve('other');
 const spill=await reserve('large');
 assert.equal(spill.shard.index,2);
 assert.equal((await reserve('large')).shard,spill.shard);
});

test('the affinity target is per Room and never strands capacity on a single Worker',async t=>{
 const {reserve,pool}=await placement(t,1);
 for(let i=0;i<100;i++)await reserve('one');
 for(let i=0;i<100;i++)await reserve('two');
 assert.deepEqual(pool.activeShards().map(s=>s.participants),[100,100]);
 await assert.rejects(reserve('three'),{code:'room_full'});
});

test('the default hard cap still admits 200 per Worker before room_full',async t=>{
 const {pool,reserve}=await placement(t,2);
 for(let i=0;i<400;i++)await reserve('full');
 assert.deepEqual(pool.activeShards().map(s=>s.participants),[200,200]);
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

test('another Room\'s viewers count against a shared Worker before this Room fills it',async t=>{
 const {reserve,video,watch,perWorker}=await placement(t);
 video.splice(0,4,0,250,250,250);
 for(let i=0;i<20;i++)assert.equal((await reserve('a')).shard.index,0);
 assert.equal((await reserve('b')).shard.index,0);
 video.splice(0,4,0,0,0,0);
 watch(0,'a',20,12);
 for(let i=0;i<24;i++)await reserve('b');
 assert.deepEqual(perWorker(),[26,19,0,0]);
});

test('joiners to a 16-tile Room reserve 16 streams each',async t=>{
 const {reserve,watch,perWorker}=await placement(t);
 for(let i=0;i<18;i++)await reserve('wide');
 watch(0,'wide',18,16);
 for(let i=0;i<19;i++)await reserve('wide');
 assert.deepEqual(perWorker(),[18,18,1,0]);
});

test('viewers watching few tiles still reserve the assumed tiles',async t=>{
 const {reserve,watch,perWorker}=await placement(t);
 for(let i=0;i<25;i++)await reserve('light');
 watch(0,'light',25,4);
 assert.equal((await reserve('light')).shard.index,1);
 assert.deepEqual(perWorker(),[25,1,0,0]);
});

test('the video budget and assumed tiles are configurable',async t=>{
 const {reserve,perWorker}=await placement(t,4,{workerVideoBudget:160,placementAssumedTiles:16});
 for(let i=0;i<20;i++)await reserve('tuned');
 assert.deepEqual(perWorker(),[10,10,0,0]);
});

test('invalid placement settings are refused',async()=>{
 const store={async call<T>():Promise<T>{return {execution_protocols:[2],execution_cohorts:true} as T;}};
 const base={base:58170,count:1,fixture:true,receive:1048576,send:1048576};
 for(const [name,value] of [['FLOCK_WORKER_VIDEO_CONSUMER_BUDGET','0'],['FLOCK_PLACEMENT_ASSUMED_TILES','1.5']] as const){
  const before=process.env[name];
  process.env[name]=value;
  try{await assert.rejects(ExecutionPool.create(store,base),new RegExp(name));}
  finally{if(before===undefined)delete process.env[name];else process.env[name]=before;}
 }
 await assert.rejects(ExecutionPool.create(store,{...base,workerVideoBudget:10,placementAssumedTiles:12}),/must not exceed/);
 await assert.rejects(ExecutionPool.create(store,{...base,workerVideoBudget:0}),/positive safe integer/);
 await assert.rejects(ExecutionPool.create(store,{...base,placementAssumedTiles:1.5}),/positive safe integer/);
});

test('a 1:1 call stays on one Worker when every Worker is past its budget',async t=>{
 const {reserve,watch}=await placement(t);
 for(let i=0;i<100;i++)await reserve('busy-host');
 for(let index=0;index<4;index++)watch(index,'busy-host',25,12);
 const first=await reserve('pair');
 assert.equal((await reserve('pair')).shard,first.shard);
});

test('a 1:1 call stays together when its home is at the budget edge and another Worker fits',async t=>{
 const {reserve,watch,perWorker}=await placement(t);
 for(let index=0;index<4;index++){
  for(let i=0;i<24;i++)assert.equal((await reserve('base-'+index)).shard.index,index);
  watch(index,'base-'+index,24,12);
 }
 const first=await reserve('pair');
 assert.equal((await reserve('pair')).shard,first.shard);
 assert.deepEqual(perWorker(),[26,24,24,24]);
});

test('only one small Room at a time may overshoot a home at the budget edge',async t=>{
 const {reserve,watch}=await placement(t);
 for(let index=0;index<4;index++){
  for(let i=0;i<24;i++)await reserve('base-'+index);
  watch(index,'base-'+index,24,12);
 }
 const first=await reserve('one');
 const second=await reserve('two');
 assert.equal(first.shard.index,0);
 assert.equal(second.shard.index,1);
 assert.equal((await reserve('one')).shard.index,0);
 assert.notEqual((await reserve('two')).shard.index,0);
});

test('each Room keeps its own floor even beside pipe and other untracked video',async t=>{
 const {reserve,video,watch}=await placement(t);
 for(let i=0;i<20;i++)assert.equal((await reserve('low')).shard.index,0);
 watch(0,'low',20,4);
 video[0]+=60;
 assert.equal((await reserve('low')).shard.index,1);
});

test('watching viewers in small Rooms reserve only what those Rooms can show',async t=>{
 const {reserve,video,watch}=await placement(t,2);
 video[1]=1000;
 for(let pair=0;pair<30;pair++){
  assert.equal((await reserve('pair-'+pair)).shard.index,0);
  assert.equal((await reserve('pair-'+pair)).shard.index,0);
 }
 video[1]=200;
 for(let pair=0;pair<30;pair++)watch(0,'pair-'+pair,2,1);
 assert.equal((await reserve('next')).shard.index,0);
});

test('real mediasoup Consumers drive per-Room accounting on participant transports only',async t=>{
 const pool=await ExecutionPool.create({async call<T>():Promise<T>{return {execution_protocols:[2],execution_cohorts:true} as T;}},
  {base:58190,count:1,fixture:true,receive:1048576,send:1048576});
 t.after(()=>pool.close());
 const {shard}=await pool.reserve('placement','real');
 const room=JSON.stringify(['placement','real']);
 const load=()=>{const [slot]=pool.placementLoad();return {total:slot.videoConsumers,room:slot.rooms[room]??{transports:0,video:0}};};
 const settles=async(expected:ReturnType<typeof load>)=>{
  for(let i=0;i<100&&JSON.stringify(load())!==JSON.stringify(expected);i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(load(),expected);
 };
 const source=await shard.router.createPlainTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1'},comedia:true});
 const producer=await source.produce({kind:'video',rtpParameters:{codecs:[{mimeType:'video/VP8',payloadType:101,clockRate:90000}],encodings:[{ssrc:1111}]}});
 const consume=(transport:{consume:typeof source.consume},paused=false)=>transport.consume({producerId:producer.id,rtpCapabilities:shard.router.rtpCapabilities,paused});
 const viewer=await shard.router.createWebRtcTransport({webRtcServer:shard.rtc,appData:{participant:true}});
 const voice=await source.produce({kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],encodings:[{ssrc:2222}]}});
 await viewer.consume({producerId:voice.id,rtpCapabilities:shard.router.rtpCapabilities});
 const first=await consume(viewer,true);
 assert.deepEqual(load(),{total:0,room:{transports:0,video:0}});
 await first.resume();
 const second=await consume(viewer);
 assert.deepEqual(load(),{total:2,room:{transports:1,video:2}});
 const snapshot=load();
 await producer.pause();
 await settles({total:0,room:{transports:0,video:0}});
 assert.deepEqual(snapshot,{total:2,room:{transports:1,video:2}});
 await producer.resume();
 await settles({total:2,room:{transports:1,video:2}});
 await first.pause();
 assert.deepEqual(load(),{total:1,room:{transports:1,video:1}});
 first.close();
 assert.deepEqual(load(),{total:1,room:{transports:1,video:1}});
 const recorder=await shard.router.createWebRtcTransport({webRtcServer:shard.rtc});
 await consume(recorder);
 const pipe=await shard.router.createPipeTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1'}});
 await consume(pipe);
 assert.deepEqual(load(),{total:3,room:{transports:1,video:1}});
 const racing=await consume(viewer,true);
 let lateResume=false;
 racing.observer.on('resume',()=>{lateResume=racing.closed;});
 const resumed=racing.resume().catch(()=>undefined);
 racing.close();
 await resumed;
 assert.equal(lateResume,true,'mediasoup still announces a resume that lands after close');
 second.close();
 assert.deepEqual(load(),{total:2,room:{transports:0,video:0}});
 const other=await shard.router.createWebRtcTransport({webRtcServer:shard.rtc,appData:{participant:true}});
 await consume(other);
 other.close();
 recorder.close();
 pipe.close();
 assert.deepEqual(load(),{total:0,room:{transports:0,video:0}});
});
