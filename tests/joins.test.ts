import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AuthError} from '../packages/server/src/auth.js';
import {JoinCounter} from '../packages/server/src/joins.js';

test('a join counts as failed only when Flock could not serve it', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const joins = new JoinCounter();
  joins.joined();
  joins.rejected(new AuthError('grant_expired', 'Grant expired'), true);
  joins.rejected(new AuthError('room_full', 'Room is full'), true);
  joins.rejected(new AuthError('room_busy', 'Admission queue full'), true);
  joins.rejected(new Error('Socket closed'), false);
  joins.rejected(new AuthError('room_busy', 'Queued admission expired'), false);
  assert.equal(warn.mock.callCount(), 0);
  joins.rejected(new AuthError('control_unavailable', 'timeout'), true);
  joins.rejected(new AuthError('replacement_unavailable', 'No healthy execution Worker'), false);
  joins.rejected(new TypeError('x is undefined'), true);
  assert.deepEqual(joins.lines().slice(2), [
    'flock_joins_total{result="ok"} 1',
    'flock_joins_total{result="refused"} 2',
    'flock_joins_total{result="retry"} 1',
    'flock_joins_total{result="abandoned"} 2',
    'flock_joins_total{result="failed"} 3',
  ]);
  assert.deepEqual(warn.mock.calls.map(call => JSON.parse(call.arguments[0]).code),
    ['control_unavailable', 'replacement_unavailable', 'internal_error']);
});
