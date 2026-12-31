#!/usr/bin/env node
import {parseShard, planShards} from './shard-plan.mjs';

const split = process.argv.indexOf('--');
const shards = process.argv.slice(2, split);
const files = process.argv.slice(split + 1).map(file => file.replace(/^tests\//, ''));

const selected = (shards.length ? shards : ['1/1']).flatMap(shard => {
  const {index, total} = parseShard(shard);
  return planShards('node', files, total)[index - 1].files;
});
process.stdout.write(selected.map(file => 'tests/' + file + '\n').join(''));
