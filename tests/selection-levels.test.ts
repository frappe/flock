import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AudioSelection} from '../packages/server/src/selection.js';

test('one omitted level report cannot evict a fresh speaker for a quieter challenger',()=>{
 const selection=new AudioSelection(0),ids=['a','b','c','quiet'];
 selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'c',db:-30},{id:'quiet',db:-60}],0);
 assert.deepEqual(selection.select('receiver',ids,0),['a','b','c']);
 selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'quiet',db:-60}],250);
 assert.deepEqual(selection.select('receiver',ids,250),['a','b','c']);
 selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'quiet',db:-15}],500);
 assert.deepEqual(selection.select('receiver',ids,500),['a','b','quiet'],'a real 6 dB challenger still switches immediately');
});

test('ordinary windows allow a 3 dB challenger while the larger-room margin stays 6 dB',()=>{
 const ordinary=new AudioSelection(0,3),larger=new AudioSelection(0);
 const ids=['a','b','c','challenger'];
 for(const selection of [ordinary,larger]){
  selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'c',db:-30},{id:'challenger',db:-60}],0);
  selection.select('receiver',ids,0);
  selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'c',db:-30},{id:'challenger',db:-27}],100);
 }
 assert.deepEqual(ordinary.select('receiver',ids,100),['a','b','challenger']);
 assert.deepEqual(larger.select('receiver',ids,100),['a','b','c']);
});

test('ordinary speakers tolerate one missing window but retire after three missing windows',()=>{
 const ordinary=new AudioSelection(0,3,300),larger=new AudioSelection(0);
 const ids=['a','b','retired','challenger'];
 for(const selection of [ordinary,larger]){
  selection.observe([{id:'a',db:-10},{id:'b',db:-10},{id:'retired',db:-10},{id:'challenger',db:-60}],0);
  assert.deepEqual(selection.select('receiver',ids,0),['a','b','retired']);
  for(const at of [100,200]){
   selection.observe([{id:'a',db:-10},{id:'b',db:-10},{id:'challenger',db:-10}],at);
   assert.deepEqual(selection.select('receiver',ids,at),['a','b','retired']);
  }
  selection.observe([{id:'a',db:-10},{id:'b',db:-10},{id:'challenger',db:-10}],300);
 }
 assert.deepEqual(ordinary.select('receiver',ids,300),['a','b','challenger']);
 assert.deepEqual(larger.select('receiver',ids,300),['a','b','retired']);
});

test('a delayed observer report does not turn continuing speakers into silence',()=>{
 const selection=new AudioSelection(0,3,300),ids=['a','b','c','quiet'];
 selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'c',db:-30},{id:'quiet',db:-60}],0);
 assert.deepEqual(selection.select('receiver',ids,0),['a','b','c']);
 assert.deepEqual(selection.select('receiver',ids,400),['a','b','c'],'missing telemetry cannot cause needless receive SDP churn');
 selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'c',db:-30},{id:'quiet',db:-15}],500);
 assert.deepEqual(selection.select('receiver',ids,500),['a','b','quiet'],'a measured challenger still switches immediately');
 assert.deepEqual(selection.select('receiver',ids,1300),[],'unknown telemetry retention stays bounded');
});

test('observed windows retire a missing source on the unchanged ordinary-room deadline',()=>{
 const selection=new AudioSelection(0,3,300),ids=['a','b','c','quiet'];
 selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'c',db:-30},{id:'quiet',db:-60}],0);
 assert.deepEqual(selection.select('receiver',ids,0),['a','b','c']);
 for(const at of [100,200]){
  selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'quiet',db:-60}],at);
  assert.deepEqual(selection.select('receiver',ids,at),['a','b','c']);
 }
 selection.observe([{id:'a',db:-10},{id:'b',db:-20},{id:'quiet',db:-60}],300);
 assert.deepEqual(selection.select('receiver',ids,300),['a','b','quiet']);
 assert.deepEqual(selection.select('receiver',ids,1100),[],'unknown retention remains bounded');
});

test('multi-shard observe does not starve cross-shard challengers under 200ms challengerHoldMs',()=>{
 const selection=new AudioSelection(200,6,800);
 const ids=['a1','a2','a3','b1'];
 selection.observe([{id:'a1',db:-10},{id:'a2',db:-20},{id:'a3',db:-30}],0,'shard-a');
 selection.observe([{id:'b1',db:-60}],0,'shard-b');
 assert.deepEqual(selection.select('receiver',ids,0),['a1','a2','a3']);
 selection.observe([{id:'b1',db:-15}],100,'shard-b');
 assert.deepEqual(selection.select('receiver',ids,100),['a1','a2','a3']);
 selection.observe([{id:'a1',db:-10},{id:'a2',db:-20},{id:'a3',db:-30}],200,'shard-a');
 assert.deepEqual(selection.select('receiver',ids,200),['a1','a2','a3']);
 selection.observe([{id:'a1',db:-10},{id:'a2',db:-20},{id:'a3',db:-30}],300,'shard-a');
 assert.deepEqual(selection.select('receiver',ids,300),['a1','a2','b1'],'shard-a ticks must not reset shard-b challenger hold progress');
});

test('multi-shard freshness tracks each shard clock independently while staying bounded',()=>{
 const selection=new AudioSelection(0,3,300);
 const ids=['a1','a2','a3','b1'];
 selection.observe([{id:'a1',db:-10},{id:'a2',db:-20},{id:'a3',db:-30}],0,'shard-a');
 selection.observe([{id:'b1',db:-60}],0,'shard-b');
 assert.deepEqual(selection.select('receiver',ids,0),['a1','a2','a3']);
 selection.observe([{id:'b1',db:-60}],350,'shard-b');
 assert.deepEqual(selection.select('receiver',ids,350),['a1','a2','a3'],'shard-b ticks do not prematurely age out shard-a speakers');
 assert.deepEqual(selection.select('receiver',ids,850),['b1'],'unreported shard-a speakers still expire at the absolute freshness bound');
});

test('rankActive stays empty before first volume observation and ranks observed speakers until expiry',()=>{
 const selection=new AudioSelection(0,3,300);
 assert.deepEqual(selection.rankActive(['a','b'],0),[]);
 selection.observe([{id:'b',db:-18},{id:'a',db:-40}],100);
 assert.deepEqual(selection.rankActive(['a','b','c'],100),['b','a']);
 assert.deepEqual(selection.rankActive(['a','b','c'],950),[]);
});

for (const [participants, missed, stale] of [[25,350,700],[26,850,1200]]) {
 test(`60 ms Opus tolerates missed reports with ${participants} participants`,()=>{
  const selection=new AudioSelection(), ids=['a','b','c','quiet'];
  selection.tuneForRoomSize(participants,700);
  const others=[{id:'b',db:-20},{id:'c',db:-30},{id:'quiet',db:-60}];
  selection.observe([{id:'a',db:-10},...others],0);
  assert.deepEqual(selection.select('receiver',ids,0),['a','b','c']);
  selection.observe(others,missed);
  assert.deepEqual(selection.select('receiver',ids,missed),['a','b','c']);
  selection.observe(others,stale);
  assert.ok(!selection.select('receiver',ids,stale).includes('a'));
 });
}
