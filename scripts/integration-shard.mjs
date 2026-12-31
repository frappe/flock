#!/usr/bin/env node
import {basename} from 'node:path';
import {parseShard, planShards} from './shard-plan.mjs';

const {index, total} = parseShard(process.argv[2]);
const files = process.argv.slice(3).map(file => basename(file));
process.stdout.write(planShards('node', files, total)[index - 1].files.map(file => 'tests/' + file + '\n').join(''));
