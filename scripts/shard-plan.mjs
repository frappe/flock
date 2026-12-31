import {readFileSync} from 'node:fs';

const seconds = JSON.parse(readFileSync(new URL('./test-seconds.json', import.meta.url), 'utf8'));
const unmeasuredSeconds = 4;

export function parseShard(text) {
  const match = /^(\d+)\/(\d+)$/.exec(text ?? '');
  const index = Number(match?.[1]), total = Number(match?.[2]);
  if (!match || index < 1 || index > total) throw new Error('Invalid shard; use <index>/<total>');
  return {index, total};
}

export function planShards(suite, files, total) {
  const cost = file => seconds[suite][file] ?? unmeasuredSeconds;
  const shards = Array.from({length: total}, () => ({files: [], seconds: 0}));
  for (const file of [...files].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1))) {
    const shortest = shards.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    shortest.files.push(file);
    shortest.seconds += cost(file);
  }
  return shards;
}

export function planBrowserShards(files, total) {
  const waits = file => file in seconds.browserWaiting;
  const active = planShards('browser', files.filter(file => !waits(file)), total);
  const waiting = planShards('browserWaiting', files.filter(waits), total);
  return active.map((shard, index) => [...shard.files, ...waiting[index].files]);
}
