#!/usr/bin/env node
import {parseShard, planShards} from './shard-plan.mjs';

const [shard, ...files] = process.argv.slice(2);
const {index, total} = parseShard(shard);
for (const file of planShards('node', files.map(file => file.replace(/^tests\//, '')), total)[index - 1].files) console.log(`tests/${file}`);
