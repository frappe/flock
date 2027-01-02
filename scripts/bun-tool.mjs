import {spawnSync} from 'node:child_process';
import {existsSync, readdirSync, rmSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

export const bunSpecs = {
  'packages/processing-protocol': {entries: ['packages/processing-protocol/src/index.ts'], target: 'node'},
  'packages/core': {entries: ['packages/core/src/index.ts', 'packages/core/src/call/index.ts', 'packages/core/src/ui-helpers.ts'], target: 'browser'},
  'packages/server-sdk': {entries: ['packages/server-sdk/src/index.ts'], target: 'node'},
  'workers/recording': {checkOnly: true},
  'packages/live-speech': {
    entries: ['index', 'detect', 'opus-pcm'].map(name => `packages/live-speech/src/${name}.ts`),
    rootDir: 'packages/live-speech/src',
    target: 'node',
  },
  'packages/react': {entries: ['packages/react/src/index.ts', 'packages/react/src/ui.ts'], target: 'browser'},
  'packages/vue': {entries: ['packages/vue/src/index.ts', 'packages/vue/src/ui.ts'], target: 'browser'},
  'packages/server': {
    entries: ['packages/server/src/index.ts', 'packages/server/src/execution.ts', 'packages/server/src/metering/spool-worker.ts'],
    rootDir: 'packages/server/src',
    target: 'node',
  },
};

function isBun15OrNewer(bin) {
  const result = spawnSync(bin, ['--version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
  const match = result.status === 0 && result.stdout.trim().match(/^(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  return major > 1 || (major === 1 && Number(match[2]) >= 5);
}

export function findBun() {
  if (process.env.FLOCK_BUILD === 'tsc') return null;
  for (const bin of [process.env.BUN_BIN, 'bun', resolve(homedir(), '.bun/bin/bun')].filter(Boolean)) {
    if (isBun15OrNewer(bin)) return bin;
  }
  return null;
}

export function bunBuildArgs(dir, spec = bunSpecs[dir]) {
  return [
    'build',
    ...spec.entries,
    `--outdir=${dir}/dist`,
    `--target=${spec.target}`,
    '--format=esm',
    '--packages=external',
    '--sourcemap=linked',
    '--dts',
    ...(spec.entries.length > 1 ? ['--splitting'] : []),
    ...(spec.rootDir ? [`--root=${spec.rootDir}`] : []),
  ];
}

export function stripAotFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) stripAotFiles(full);
    else if (entry.name.endsWith('.aot.ts')) rmSync(full, {force: true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.stdout.write(findBun() ?? '');
}
