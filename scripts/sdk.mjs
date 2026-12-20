#!/usr/bin/env node
import {execFileSync, spawn} from 'node:child_process';
import {copyFileSync, readFileSync, watch, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {cleanDir, findBun, stripAotFiles} from './bun-tool.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = resolve(root, 'node_modules/.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const bun = findBun();
const sdkEntries = {
  core: ['packages/core/src/index.ts'],
  react: ['packages/react/src/index.ts', 'packages/react/src/ui.ts'],
  vue: ['packages/vue/src/index.ts', 'packages/vue/src/ui.ts'],
};
const tiers = [['core'], ['react', 'vue']];
const packages = tiers.flat();
const styled = ['react', 'vue'];
const stagingTag = 'alpha-staging';
const manifestPath = name => resolve(root, 'packages', name, 'package.json');
const readManifest = name => JSON.parse(readFileSync(manifestPath(name), 'utf8'));
const versionModule = resolve(root, 'packages/core/src/version.ts');

const run = (cmd, args, options = {}) => new Promise((done, fail) => {
  const child = spawn(cmd, args, {cwd: root, stdio: 'inherit', ...options});
  child.on('error', fail);
  child.on('close', code => (code === 0 ? done() : fail(new Error(`${cmd} ${args.join(' ')} exited with ${code}`))));
});

const copyStyle = name => copyFileSync(
  resolve(root, 'packages', name, 'src/style.css'),
  resolve(root, 'packages', name, 'dist/style.css'),
);

const writeVersionModule = version => {
  const source = `export const SDK_VERSION = '${version}';\n`;
  if (readFileSync(versionModule, 'utf8') !== source) writeFileSync(versionModule, source);
};

async function build() {
  writeVersionModule(readManifest('core').version);
  for (const tier of tiers) await Promise.all(tier.map(async name => {
    const outDir = resolve(root, 'packages', name, 'dist');
    cleanDir(outDir);
    if (!bun) return run(tsc, ['-p', `packages/${name}`]);
    await run(bun, ['check', '-p', `packages/${name}`], {stdio: ['ignore', 'ignore', 'inherit']});
    await run(bun, [
      'build',
      ...sdkEntries[name],
      `--outdir=packages/${name}/dist`,
      '--target=browser',
      '--format=esm',
      '--packages=external',
      '--sourcemap=linked',
      '--dts',
      ...(sdkEntries[name].length > 1 ? ['--splitting'] : []),
    ], {stdio: ['ignore', 'ignore', 'inherit']});
    stripAotFiles(outDir);
  }));
  styled.forEach(copyStyle);
}

async function watchSdk() {
  await build();
  let stopping = false;
  const watchers = [];
  const children = new Set();
  const stop = code => {
    if (stopping) return;
    stopping = true;
    watchers.forEach(watcher => watcher.close());
    const exit = () => process.exit(code);
    const deadline = setTimeout(() => {
      children.forEach(child => child.kill('SIGKILL'));
      exit();
    }, 3000);
    const settle = () => {
      if (children.size) return;
      clearTimeout(deadline);
      exit();
    };
    children.forEach(child => {
      child.once('exit', () => {
        children.delete(child);
        settle();
      });
      child.kill('SIGTERM');
    });
    settle();
  };
  const fail = message => {
    if (stopping) return;
    console.error(`sdk:watch: ${message}; stopping all watchers`);
    stop(1);
  };
  for (const name of packages) {
    const child = spawn(tsc, ['-p', `packages/${name}`, '--watch', '--preserveWatchOutput'], {cwd: root, stdio: 'inherit'});
    children.add(child);
    child.on('error', error => fail(`tsc for packages/${name} failed: ${error.message}`));
    child.on('exit', (code, signal) => {
      children.delete(child);
      fail(`tsc for packages/${name} exited (${signal ?? code})`);
    });
  }
  for (const name of styled) {
    const watcher = watch(resolve(root, 'packages', name, 'src'), (_event, filename) => {
      if (filename && filename !== 'style.css') return;
      try {
        copyStyle(name);
        console.log(`copied packages/${name}/src/style.css`);
      } catch (error) {
        console.error(error.message);
      }
    });
    watcher.on('error', error => fail(`watching packages/${name}/src failed: ${error.message}`));
    watchers.push(watcher);
  }
  process.on('SIGINT', () => stop(0));
  process.on('SIGTERM', () => stop(0));
}

function stamp(build) {
  if (!/^\d+$/.test(build ?? '')) throw new Error('usage: sdk.mjs stamp <build-number>');
  const base = readManifest('core').version.replace(/-.*$/, '');
  const version = `${base}-alpha.${build}`;
  for (const name of packages) {
    const manifest = readManifest(name);
    manifest.version = version;
    for (const dep of Object.keys(manifest.dependencies ?? {}))
      if (dep.startsWith('@frappe/finch')) manifest.dependencies[dep] = version;
    writeFileSync(manifestPath(name), JSON.stringify(manifest, null, 2) + '\n');
  }
  writeVersionModule(version);
  console.log(version);
}

const published = (name, version) => {
  try {
    return execFileSync('npm', ['view', `${name}@${version}`, 'version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim() === version;
  } catch {
    return false;
  }
};

async function publish(flags) {
  const dryRun = flags.includes('--dry-run');
  const extra = dryRun ? ['--dry-run'] : ['--provenance'];
  const releases = packages.map(name => ({dir: name, ...readManifest(name)}));
  for (const {dir, name, version} of releases) {
    if (published(name, version)) {
      console.log(`${name}@${version} is already published`);
      continue;
    }
    await run('npm', ['publish', `./packages/${dir}`, '--access', 'public', '--tag', stagingTag, ...extra]);
  }
  for (const {name, version} of releases) {
    const promote = ['dist-tag', 'add', `${name}@${version}`, 'alpha'];
    if (dryRun) console.log(`would run: npm ${promote.join(' ')}`);
    else await run('npm', promote);
  }
}

const [command, ...rest] = process.argv.slice(2);
const commands = {build, watch: watchSdk, stamp: () => stamp(rest[0]), publish: () => publish(rest)};

if (!commands[command]) {
  console.error('usage: sdk.mjs build|watch|stamp <build-number>|publish [--dry-run]');
  process.exit(2);
}
try {
  await commands[command]();
} catch (error) {
  console.error(error.message ?? error);
  process.exit(1);
}
