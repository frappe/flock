import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SignalingContinuity, prepareBroadcast, type ContinuityMessage} from '../packages/server/src/signaling-continuity.js';
import {Daily} from '../packages/server/src/daily.js';
import {start} from '../packages/server/src/index.js';
import {createProducerStatsCache, type MediaStatRow} from '../packages/server/src/producer-stats-cache.js';
import type {Grant} from '../packages/server/src/auth.js';

function makeGrant(subject: string, role: Grant['role'] = 'member'): Grant {
  return {
    v: 1,
    iss: 'flock-local',
    aud: 'flock-participant',
    jti: `jti-${subject}`,
    project: 'proj',
    room: 'room',
    session: 'sess',
    incarnation: 1,
    subject,
    endpoint: `ep-${subject}`,
    connection: `conn-${subject}`,
    actions: role === 'host' ? ['moderate_hands'] : [],
    role,
    role_policy: true,
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

test('SignalingContinuity recordPreEncoded produces byte-identical frames and replay to record', () => {
  const direct = new SignalingContinuity();
  const preEncoded = new SignalingContinuity();
  const messages: ContinuityMessage[] = [
    {event: 'lobbyChanged', data: {}},
    {event: 'roomDataChanged'},
    {event: 'rosterDelta', data: {cursor: 1, added: [{connection: 'c1', subject: 'u1'}]}},
    {event: 'producer', data: {id: 'p1', kind: 'video', source: 'camera', connection: 'c1', expected: true}},
    {event: 'producerClosed', data: {id: 'p1'}},
    {event: 'sharedStage', data: {active: true, version: 2, epoch: 1, members: ['v1', 'v2'], spotlight: 'v1'}},
  ];

  for (const message of messages) {
    const expectedFrame = direct.record(message);
    const prepared = prepareBroadcast(message);
    assert.equal(prepared.encoded, JSON.stringify(message));
    const actualFrame = preEncoded.recordPreEncoded(prepared.prefix);
    assert.equal(actualFrame, expectedFrame);
  }

  for (let cursor = 0; cursor <= messages.length; cursor++) {
    assert.deepEqual(preEncoded.replay(cursor), direct.replay(cursor));
  }

  assert.throws(
    () => prepareBroadcast(JSON.parse('{"event":"bad","seq":1}')),
    /top-level seq/,
  );
});

test('Daily incremental poll tallies stay accurate across votes, vote switching, and close', () => {
  const daily = new Daily();
  const host = makeGrant('host', 'host');
  const alice = makeGrant('alice');
  const bob = makeGrant('bob');
  const carol = makeGrant('carol');

  const created = daily.createPoll(host, {
    question: 'Best transport?',
    options: ['UDP', 'TCP', 'QUIC'],
  });
  assert.deepEqual(created.tallies, [0, 0, 0]);
  assert.equal(created.closed, false);

  const afterAlice = daily.votePoll(alice, {poll: created.id, option: 0});
  assert.deepEqual(afterAlice.tallies, [1, 0, 0]);

  const afterBob = daily.votePoll(bob, {poll: created.id, option: 2});
  assert.deepEqual(afterBob.tallies, [1, 0, 1]);

  const afterCarol = daily.votePoll(carol, {poll: created.id, option: 0});
  assert.deepEqual(afterCarol.tallies, [2, 0, 1]);

  const afterAliceSame = daily.votePoll(alice, {poll: created.id, option: 0});
  assert.deepEqual(afterAliceSame.tallies, [2, 0, 1]);

  const afterAliceSwitch = daily.votePoll(alice, {poll: created.id, option: 1});
  assert.deepEqual(afterAliceSwitch.tallies, [1, 1, 1]);

  const afterBobSwitch = daily.votePoll(bob, {poll: created.id, option: 1});
  assert.deepEqual(afterBobSwitch.tallies, [1, 2, 0]);

  const snapshotBeforeClose = daily.snapshot();
  assert.equal(snapshotBeforeClose.polls.length, 1);
  assert.deepEqual(snapshotBeforeClose.polls[0].tallies, [1, 2, 0]);

  const closed = daily.closePoll(host, {poll: created.id});
  assert.equal(closed.closed, true);
  assert.deepEqual(closed.tallies, [1, 2, 0]);

  const snapshotAfterClose = daily.snapshot();
  assert.deepEqual(snapshotAfterClose.polls[0].tallies, [1, 2, 0]);
  assert.equal(snapshotAfterClose.polls[0].closed, true);
});

test('start rejects invalid FLOCK_WS_PING_MS bounds before opening resources', async () => {
  const previous = process.env.FLOCK_WS_PING_MS;
  try {
    for (const invalid of ['-1', '500', '999', '2147483648', 'abc']) {
      process.env.FLOCK_WS_PING_MS = invalid;
      await assert.rejects(() => start(), /FLOCK_WS_PING_MS/);
    }
  } finally {
    if (previous === undefined) delete process.env.FLOCK_WS_PING_MS;
    else process.env.FLOCK_WS_PING_MS = previous;
  }
});

test('createProducerStatsCache retains native ownership past caller timeouts and applies post-completion TTL', async () => {
  let clock = 1000;
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseNative!: (rows: MediaStatRow[]) => void;

  const producer = {
    getStats() {
      calls++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      return new Promise<MediaStatRow[]>(resolve => {
        releaseNative = rows => {
          inFlight--;
          resolve(rows);
        };
      });
    },
  };

  const cache = createProducerStatsCache(250, 20, () => clock);

  const first = cache.read(producer, true);
  const second = cache.read(producer, true);
  assert.equal(calls, 1);

  assert.deepEqual(await first, []);
  assert.deepEqual(await second, []);
  assert.equal(calls, 1);
  assert.equal(inFlight, 1);

  const thirdWhilePending = cache.read(producer, true);
  assert.equal(calls, 1);
  assert.equal(maxInFlight, 1);

  clock = 1600;
  releaseNative([{type: 'inbound-rtp', packetCount: 42, byteCount: 1200, score: 10}]);
  const thirdResult = await thirdWhilePending;
  assert.deepEqual(thirdResult, [{type: 'inbound-rtp', packetsReceived: 42, bytesReceived: 1200, score: 10}]);

  clock = 1800;
  const cachedHit = await cache.read(producer, true);
  assert.equal(calls, 1);
  assert.deepEqual(cachedHit, thirdResult);

  clock = 1851;
  const refreshed = cache.read(producer, true);
  assert.equal(calls, 2);
  releaseNative([{type: 'inbound-rtp', packetCount: 60, byteCount: 1800, score: 10}]);
  assert.deepEqual(await refreshed, [{type: 'inbound-rtp', packetsReceived: 60, bytesReceived: 1800, score: 10}]);

  const uncached = cache.read(producer, false);
  assert.equal(calls, 3);
  releaseNative([{type: 'inbound-rtp', packetCount: 70, byteCount: 2100, score: 10}]);
  assert.deepEqual(await uncached, [{type: 'inbound-rtp', packetsReceived: 70, bytesReceived: 2100, score: 10}]);
});
