#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {cleanDir, findBun, stripAotFiles} from './bun-tool.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = resolve(root, 'node_modules/.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const bun = findBun();

const bunSpecs = {
  'packages/processing-protocol': {entries: ['packages/processing-protocol/src/index.ts'], target: 'node'},
  'packages/core': {entries: ['packages/core/src/index.ts'], target: 'browser'},
  'packages/server-sdk': {entries: ['packages/server-sdk/src/index.ts'], target: 'node'},
  'workers/recording': {checkOnly: true},
  'packages/live-speech': {
    entries: ['packages/live-speech/src/index.ts', 'packages/live-speech/src/audio-tap.ts'],
    rootDir: 'packages/live-speech/src',
    target: 'node',
  },
  'packages/react': {entries: ['packages/react/src/index.ts', 'packages/react/src/ui.ts'], target: 'browser'},
  'packages/vue': {entries: ['packages/vue/src/index.ts', 'packages/vue/src/ui.ts'], target: 'browser'},
  'packages/server': {
    entries: [
      'packages/server/src/index.ts',
      'packages/server/src/execution.ts',
      'packages/server/src/metering/spool-worker.ts',
    ],
    rootDir: 'packages/server/src',
    target: 'node',
  },
};

const tiers = [
  ['packages/processing-protocol', 'packages/core', 'packages/server-sdk', 'workers/recording'],
  ['packages/live-speech', 'packages/react', 'packages/vue'],
  ['packages/server'],
];

const compile = (cmd, args, label) => new Promise((done, fail) => {
  const child = spawn(cmd, args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('error', fail);
  child.on('close', code => {
    if (code === 0) {
      if (output.trim() && !bun) process.stdout.write(output);
      done();
    } else fail(new Error(`${label} failed with exit code ${code}\n${output}`));
  });
});

const build = async dir => {
  const spec = bunSpecs[dir];
  const outDir = resolve(root, dir, 'dist');
  if (!spec.checkOnly) cleanDir(outDir);
  if (!bun) return compile(tsc, ['-p', dir], `tsc -p ${dir}`);
  await compile(bun, ['check', '-p', dir], `bun check -p ${dir}`);
  if (spec.checkOnly) return;
  const args = [
    'build',
    ...spec.entries,
    `--outdir=${dir}/dist`,
    `--target=${spec.target}`,
    '--format=esm',
    '--packages=external',
    '--sourcemap=linked',
    '--dts',
  ];
  if (spec.entries.length > 1) args.push('--splitting');
  if (spec.rootDir) args.push(`--root=${spec.rootDir}`);
  await compile(bun, args, `bun build ${dir}`);
  stripAotFiles(outDir);
};

try {
  for (const tier of tiers) {
    const failures = (await Promise.allSettled(tier.map(build))).filter(result => result.status === 'rejected');
    if (failures.length) {
      for (const failure of failures) console.error(failure.reason.message ?? failure.reason);
      process.exit(1);
    }
  }
  await compile(
    process.env.CC || 'cc',
    [
      '-O2', '-Wall', '-Wextra', '-Werror',
      'packages/live-speech/native/pdeathsig-exec.c',
      '-o', 'packages/live-speech/dist/pdeathsig-exec',
    ],
    'cc pdeathsig-exec',
  );
  const copy = spawn(process.execPath, [resolve(root, 'scripts/copy-ui-css.mjs')], {cwd: root, stdio: 'inherit'});
  copy.on('error', error => { console.error(error); process.exit(1); });
  copy.on('close', code => process.exit(code ?? 1));
} catch (error) {
  console.error(error);
  process.exit(1);
}
