import {twiceAtOnce} from './fixtures/replay.js';
import {turnAuthority} from '../packages/server/src/turn.js';
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {ProcessingGateway} from '../packages/server/src/captions/processing.js';
import {CaptionRoom} from '../packages/server/src/captions/room.js';
import {startMaintenance} from '../packages/server/src/maintenance.js';
import {startHeartbeat} from '../packages/server/src/node-heartbeat.js';
import {TranscriptionCapture} from '../packages/server/src/transcription/capture.js';
import {deliverWebhooks} from '../packages/server/src/webhooks.js';

function captureTimers(t:TestContext) {
  const timers = new Map<number, (()=>void)[]>();
  for (const name of ['setInterval','setTimeout'] as const) {
    const original = globalThis[name];
    t.mock.method(globalThis,name,(fn:()=>void, delay:number) => {
      timers.set(delay,[...timers.get(delay)??[],fn]);
      const timer = original(fn,60000);
      t.after(()=>clearTimeout(timer));
      return timer;
    });
  }
  return (delay:number) => {
    const callbacks=timers.get(delay);
    assert.ok(callbacks?.length,'missing timer '+delay);
    for (const tick of callbacks.splice(0)) twiceAtOnce(t,tick);
  };
}

test('paired heartbeat, maintenance and webhook ticks make one delivery apiece',async t=>{
  const fire=captureTimers(t);
  const calls:string[]=[], metered:string[]=[];
  const store={async call<T>(method:string):Promise<T>{
    calls.push(method);
    if(method.endsWith('-usage'))return [{source_id:method}] as T;
    if(method==='webhook-claim')return {events:[{id:'event',url:'invalid',token:'token'}]} as T;
    return {status:'Active'} as T;
  }};
  const stop=await startHeartbeat(store,{id:'test',signalingUrl:'ws://localhost/signal'},()=>({participants:0,workers:1}));
  const maintenance=startMaintenance(store,async row=>metered.push(row.source_id));
  const stopWebhooks=deliverWebhooks(store);
  calls.length=0;
  fire(5000);
  fire(250);
  await Promise.all([stop(),maintenance.stop(),stopWebhooks()]);
  assert.deepEqual(metered,['transcription-usage','recording-usage']);
  assert.deepEqual(calls.sort(),['node-heartbeat','node-heartbeat','recording-maintain','recording-usage','recording-usage-ack',
    'transcription-maintain','transcription-metrics','transcription-usage','transcription-usage-ack','webhook-ack','webhook-claim']);
});

test('paired speech lease polls keep one polling chain and ignore stale runs',async t=>{
  const fire=captureTimers(t);
  const calls:string[]=[];
  const gateway=await ProcessingGateway.start({async call<T>(method:string):Promise<T>{
    calls.push(method);
    return {state:'queued'} as T;
  }},{pool:'test'});
  try {
    const run=gateway.room({room:'room',project:'test',session:'session'});
    run.setDemand(true);
    await setImmediate();
    fire(500);
    await setImmediate();
    fire(500);
    await setImmediate();
    await run.close();
    fire(500);
    await setImmediate();
    assert.deepEqual(calls,['processing-start','processing-touch','processing-touch','processing-cancel']);
  } finally { await gateway.close(); }
});

test('paired caption reconciliation, capture heartbeat and maximum duration callbacks',async t=>{
  const fire=captureTimers(t);
  const calls:string[]=[];
  const captions=new CaptionRoom({
    authorized:()=>true,deliver:()=>{},sources:()=>calls.length?[{id:'mic',speaker:()=>({connection:'c',subject:'s',displayName:'S'})}]:[],
    process:()=>{calls.push('subscribe');return ()=>calls.push('unsubscribe');},
  });
  const capture=new TranscriptionCapture({
    call:async(action,body)=>{
      calls.push(action);
      return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:60000};
    },
    changed:()=>{},names:()=>[],sources:()=>[],
  });
  captions.toggle('c',true);
  const now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await capture.toggle(true,{role:'host',title:''});
  fire(500);
  fire(1000);
  fire(60000);
  await setImmediate();
  captions.close();
  assert.deepEqual(calls,['start','subscribe','touch','stop','unsubscribe']);
});

test('replaying the TURN health timer does not fork a second probe loop',async t=>{
  const fire=captureTimers(t);
  const before={...process.env};
  process.env.TURN_HEALTH_URL='https://turn.invalid';
  process.env.TURN_SECRET_FILE='unused';
  let probes=0;
  t.mock.method(globalThis,'fetch',async()=>{probes++;throw Error('offline');});
  try {
    turnAuthority();
    await setImmediate();
    fire(250);
    await setImmediate();
    assert.equal(probes,2);
  } finally {
    for(const key of ['TURN_HEALTH_URL','TURN_SECRET_FILE']){
      if(before[key]===undefined)delete process.env[key];else process.env[key]=before[key];
    }
  }
});
