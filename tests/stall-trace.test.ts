import {twiceAtOnce} from './fixtures/replay.js';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {gunzipSync} from 'node:zlib';
import {openStallTrace} from '../packages/server/src/stall-trace.js';

test('stall tracing adds no trace listeners or native requests when disabled', async () => {
  for (const env of [{NODE_ENV: 'development'}, {NODE_ENV: 'production', FLOCK_STALL_TRACE: '/unused'}]) {
    let nativeRequests = 0;
    const target = Object.assign(new EventEmitter(), {
      id: 'fixture',
      async enableTraceEvent() { nativeRequests++; },
    });
    const trace = openStallTrace(env);
    if (trace) await trace.watch(target, 123);
    assert.equal(trace, undefined);
    assert.equal(target.listenerCount('trace'), 0);
    assert.equal(nativeRequests, 0);
  }
});

test('stall tracing deduplicates repeated non-RTX packet observations by direction, ssrc, and sequence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'flock-stall-trace-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'trace.csv.gz');
  const trace = openStallTrace({NODE_ENV: 'test', FLOCK_STALL_TRACE: file})!;
  const target = Object.assign(new EventEmitter(), {
    id: 'consumer-1',
    async enableTraceEvent() {},
  });
  await trace.watch(target, 42);
  target.emit('trace', {
    type: 'rtp',
    direction: 'out',
    timestamp: 100,
    info: {isRtx: false, rtpPacket: {ssrc: 111, timestamp: 1000, sequenceNumber: 5, marker: true, payloadSize: 900n}},
  });
  target.emit('trace', {
    type: 'rtp',
    direction: 'out',
    timestamp: 112,
    info: {isRtx: false, rtpPacket: {ssrc: 111, timestamp: 1000, sequenceNumber: 5, marker: true, payloadSize: 900n}},
  });
  target.emit('trace', {
    type: 'rtp',
    direction: 'out',
    timestamp: 115,
    info: {isRtx: true, rtpPacket: {ssrc: 111, timestamp: 1000, sequenceNumber: 5, marker: false, payloadSize: 902n}},
  });
  target.emit('trace', {
    type: 'rtp',
    direction: 'out',
    timestamp: 120,
    info: {isRtx: false, rtpPacket: {ssrc: 111, timestamp: 1000, sequenceNumber: 6, marker: true, payloadSize: 850n}},
  });
  await trace.close();
  const rtpRows = gunzipSync(readFileSync(file)).toString('utf8').trim().split('\n').filter(line => line.startsWith('rtp,'));
  assert.deepEqual(rtpRows, [
    'rtp,out,consumer-1,42,100,111,1000,5,1,0,900',
    'rtp,out,consumer-1,42,115,111,1000,5,0,1,902',
    'rtp,out,consumer-1,42,120,111,1000,6,1,0,850',
  ]);
});

test('replaying a stall trace tick records one loop sample', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'flock-loop-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir,'trace.csv.gz');
  let sample: (()=>void) | undefined;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis,'setInterval',(fn:()=>void,ms:number)=>{
    if(ms===100) sample=fn;
    return interval(fn,ms);
  });
  const trace = openStallTrace({NODE_ENV:'test', FLOCK_STALL_TRACE:file})!;
  assert.ok(sample);
  twiceAtOnce(t,sample);
  await trace.close();
  const rows = gunzipSync(readFileSync(file)).toString('utf8').split('\n');
  assert.equal(rows.filter(row=>row.startsWith('loop,')).length,1);
});
