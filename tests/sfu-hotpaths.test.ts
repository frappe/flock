import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SignalingContinuity, prepareBroadcast, type ContinuityMessage} from '../packages/server/src/signaling-continuity.js';
import {Daily} from '../packages/server/src/daily.js';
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
