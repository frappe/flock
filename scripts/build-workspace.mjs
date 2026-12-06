#!/usr/bin/env node
// Build each TypeScript project once dist/ declarations satisfy its imports.
// The dependency DAG comes from each package.json and tsconfig include:
//   processing-protocol, core, workers/recording  (no internal deps)
//   live-speech -> processing-protocol
//   react/vue   -> core
//   server      -> live-speech, processing-protocol
//   react-ui    -> react
//   vue-ui      -> vue
// Independent projects share a tier and compile concurrently; the next tier
// starts only after every project in the current one succeeded.
import {spawn} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = resolve(root, 'node_modules/.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');

const tiers = [
  ['packages/processing-protocol', 'packages/core', 'workers/recording'],
  ['packages/live-speech', 'packages/react', 'packages/vue'],
  ['packages/server', 'packages/react-ui', 'packages/vue-ui'],
];

function build(dir) {
  return new Promise((resolveBuild, rejectBuild) => {
    const child = spawn(tsc, ['-p', dir], {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', rejectBuild);
    child.on('close', code => {
      if (code === 0) {
        if (output.trim()) process.stdout.write(output);
        resolveBuild();
      } else {
        rejectBuild(new Error(`tsc -p ${dir} failed with exit code ${code}\n${output}`));
      }
    });
  });
}

try {
  for (const tier of tiers) {
    const results = await Promise.allSettled(tier.map(dir => build(dir)));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) {
      for (const failure of failures) console.error(failure.reason.message ?? failure.reason);
      process.exit(1);
    }
  }
  const copy = spawn(process.execPath, [resolve(root, 'scripts/copy-ui-css.mjs')], {
    cwd: root,
    stdio: 'inherit',
  });
  copy.on('error', error => {
    console.error(error);
    process.exit(1);
  });
  copy.on('close', code => process.exit(code ?? 1));
} catch (error) {
  console.error(error);
  process.exit(1);
}
