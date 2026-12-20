#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {rmSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bunBuildArgs, bunSpecs, findBun, stripAotFiles} from './bun-tool.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = resolve(root, 'node_modules/.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const bun = findBun();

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
  if (!spec.checkOnly) rmSync(outDir, {recursive: true, force: true});
  if (!bun) return compile(tsc, ['-p', dir], `tsc -p ${dir}`);
  await compile(bun, ['check', '-p', dir], `bun check -p ${dir}`);
  if (spec.checkOnly) return;
  await compile(bun, bunBuildArgs(dir, spec), `bun build ${dir}`);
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
