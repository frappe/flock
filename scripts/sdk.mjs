#!/usr/bin/env node
import {execFileSync, spawn} from 'node:child_process';
import {copyFileSync, readFileSync, watch, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = resolve(root, 'node_modules/.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const tiers = [['core'], ['react', 'vue'], ['react-ui', 'vue-ui']];
const packages = tiers.flat();
const styled = ['react-ui', 'vue-ui'];
const manifestPath = name => resolve(root, 'packages', name, 'package.json');
const readManifest = name => JSON.parse(readFileSync(manifestPath(name), 'utf8'));

const run = (cmd, args, options = {}) => new Promise((done, fail) => {
  const child = spawn(cmd, args, {cwd: root, stdio: 'inherit', ...options});
  child.on('error', fail);
  child.on('close', code => (code === 0 ? done() : fail(new Error(`${cmd} ${args.join(' ')} exited with ${code}`))));
});

const copyStyle = name => copyFileSync(
  resolve(root, 'packages', name, 'src/style.css'),
  resolve(root, 'packages', name, 'dist/style.css'),
);

async function build() {
  for (const tier of tiers) await Promise.all(tier.map(name => run(tsc, ['-p', `packages/${name}`])));
  styled.forEach(copyStyle);
}

async function watchSdk() {
  await build();
  const children = packages.map(name => spawn(
    tsc,
    ['-p', `packages/${name}`, '--watch', '--preserveWatchOutput'],
    {cwd: root, stdio: 'inherit'},
  ));
  const watchers = styled.map(name => watch(resolve(root, 'packages', name, 'src/style.css'), () => {
    try {
      copyStyle(name);
      console.log(`copied packages/${name}/src/style.css`);
    } catch (error) {
      console.error(error.message);
    }
  }));
  const stop = () => {
    watchers.forEach(watcher => watcher.close());
    children.forEach(child => child.kill('SIGTERM'));
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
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
  const extra = flags.includes('--dry-run') ? ['--dry-run'] : ['--provenance'];
  for (const name of packages) {
    const {name: pkg, version} = readManifest(name);
    if (published(pkg, version)) {
      console.log(`${pkg}@${version} is already published`);
      continue;
    }
    await run('npm', ['publish', `./packages/${name}`, '--access', 'public', '--tag', 'alpha', ...extra]);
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
