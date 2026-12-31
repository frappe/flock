import {readFileSync} from 'node:fs';

const seconds = JSON.parse(readFileSync(new URL('./test-seconds.json', import.meta.url), 'utf8'));
const unmeasuredSeconds = 4;

export function parseShard(text) {
  const match = /^(\d+)\/(\d+)$/.exec(text ?? '');
  const index = Number(match?.[1]), total = Number(match?.[2]);
  if (!match || index < 1 || index > total) throw new Error('Invalid shard; use <index>/<total>');
  return {index, total};
}

const emptyShards = total => Array.from({length: total}, () => ({files: [], seconds: 0}));

export function planShards(suite, files, total, shards = emptyShards(total)) {
  const cost = file => seconds[suite][file] ?? unmeasuredSeconds;
  const planned = new Set(shards.flatMap(shard => shard.files));
  for (const shard of shards) shard.seconds = shard.files.reduce((sum, file) => sum + cost(file), 0);
  for (const file of files.filter(file => !planned.has(file)).sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1))) {
    const shortest = shards.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    shortest.files.push(file);
    shortest.seconds += cost(file);
  }
  return shards;
}

export function planBrowserShards(files, total) {
  const waits = file => file in seconds.browserWaiting;
  const plan = (suite, lane) => {
    const shards = emptyShards(total);
    for (const [index, placed] of seconds.browserPlacement.entries())
      shards[index % total].files.push(...placed.filter(file => lane.includes(file)));
    return planShards(suite, lane, total, shards);
  };
  const waiting = plan('browserWaiting', files.filter(waits));
  return plan('browser', files.filter(file => !waits(file))).map((shard, index) => [...shard.files, ...waiting[index].files]);
}
