import {spawnSync} from 'node:child_process';
import {existsSync, readdirSync, rmSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';

function isBun15OrNewer(bin) {
  const result = spawnSync(bin, ['--version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
  if (result.status !== 0) return false;
  const match = result.stdout.trim().match(/^(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 1 || (major === 1 && minor >= 5);
}

export function findBun() {
  if (process.env.FLOCK_BUILD === 'tsc') return null;
  const candidates = [];
  if (process.env.BUN_BIN) candidates.push(process.env.BUN_BIN);
  candidates.push('bun', resolve(homedir(), '.bun/bin/bun'));
  for (const candidate of candidates) {
    if (candidate !== 'bun' && !existsSync(candidate)) continue;
    if (isBun15OrNewer(candidate)) return candidate;
  }
  return null;
}

export function cleanDir(dir) {
  rmSync(dir, {recursive: true, force: true});
}

export function stripAotFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) stripAotFiles(full);
    else if (entry.name.endsWith('.aot.ts')) rmSync(full, {force: true});
  }
}
