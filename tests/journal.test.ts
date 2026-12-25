import assert from 'node:assert/strict';
import {fstatSync} from 'node:fs';
import {test} from 'node:test';
import {tagJournalPriorities, writesToJournal} from '../packages/server/src/journal.js';

test('every line carries the priority of its console method', () => {
  const lines: unknown[][] = [];
  const write = (...args: unknown[]) => { lines.push(args); };
  const output = {error: write, warn: write, info: write, log: write};
  tagJournalPriorities(output);
  output.error('Delivery pending', 'first\nsecond');
  output.warn('{"loss":"5%d"}');
  output.info('joined');
  output.log('ready');
  assert.deepEqual(lines, [['<3>Delivery pending first\n<3>second'], ['<4>{"loss":"5%d"}'], ['<6>joined'], ['<6>ready']]);
});

test('an inherited journal variable is ignored when output goes elsewhere', () => {
  const {dev, ino} = fstatSync(2);
  assert.equal(writesToJournal(`${dev}:${ino}`), true);
  assert.equal(writesToJournal(`${dev}:${ino + 1}`), false);
  assert.equal(writesToJournal(''), false);
});
