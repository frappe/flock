import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
export const embedded = import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/');
export const repoRoot = embedded
  ? (process.env.FLOCK_ROOT ? resolve(process.env.FLOCK_ROOT) : process.cwd())
  : fileURLToPath(new URL('../../../', import.meta.url));
