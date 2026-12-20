import {existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
export const embedded = import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/');
function findRepoRoot(): string {
  if (embedded) return process.env.FLOCK_ROOT ? resolve(process.env.FLOCK_ROOT) : process.cwd();
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(dir, 'scripts/mediasoup-release.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fileURLToPath(new URL('../../../', import.meta.url));
}
export const repoRoot = findRepoRoot();
