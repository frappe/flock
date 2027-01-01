import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

const OPS = resolve('deploy/flock_ops.py');

function runOps(args: string[], options?: { input?: Buffer | string; env?: NodeJS.ProcessEnv }) {
  return spawnSync('python3', ['-I', OPS, ...args], {
    input: options?.input,
    env: options?.env ?? process.env,
    encoding: 'utf8',
  });
}

function makeTempDir(t: TestContext, prefix = 'flock-ops-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function installStubRunuser(binDir: string, script: string) {
  mkdirSync(binDir, { recursive: true });
  const stub = join(binDir, 'runuser');
  writeFileSync(stub, script);
  chmodSync(stub, 0o755);
  return { ...process.env, PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` };
}

test('write-rel preserves existing ancestor permissions and applies modes to newly created paths', (t) => {
  const root = makeTempDir(t);
  const control = join(root, 'control');
  mkdirSync(control, { mode: 0o750 });
  chmodSync(control, 0o750);

  const res = runOps(['write-rel', root, 'control/sites/control.localhost/site_config.json'], {
    input: '{"db_name":"flock"}',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(statSync(control).mode & 0o777, 0o750);
  assert.equal(statSync(join(control, 'sites')).mode & 0o777, 0o700);
  assert.equal(statSync(join(control, 'sites/control.localhost/site_config.json')).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(control, 'sites/control.localhost/site_config.json'), 'utf8'), '{"db_name":"flock"}');
});

test('write-rel --chmod-leaf updates only the leaf directory mode', (t) => {
  const root = makeTempDir(t);
  const recordings = join(root, 'recordings');
  const capture = join(recordings, '0123456789abcdef');
  mkdirSync(capture, { recursive: true });
  chmodSync(recordings, 0o755);
  chmodSync(capture, 0o700);

  const res = runOps(
    ['write-rel', root, 'recordings/0123456789abcdef/a.mp4', '750', '660', '--chmod-leaf'],
    { input: 'video-bytes' },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(statSync(recordings).mode & 0o777, 0o755);
  assert.equal(statSync(capture).mode & 0o777, 0o750);
  assert.equal(statSync(join(capture, 'a.mp4')).mode & 0o777, 0o660);
});

test('list-rel distinguishes missing dirs from permission errors', (t) => {
  const root = makeTempDir(t);
  const missingFail = runOps(['list-rel', root, 'missing', '.*', '0']);
  assert.notEqual(missingFail.status, 0);

  const missingOk = runOps(['list-rel', root, 'missing', '.*', '0', '--missing-ok']);
  assert.equal(missingOk.status, 0, missingOk.stderr);
  assert.equal(missingOk.stdout, '');

  const locked = join(root, 'locked');
  mkdirSync(locked, { mode: 0o000 });
  chmodSync(locked, 0o000);
  try {
    const permFail = runOps(['list-rel', root, 'locked', '.*', '0', '--missing-ok']);
    assert.notEqual(permFail.status, 0);
  } finally {
    chmodSync(locked, 0o700);
  }
});

test('migrate-files moves nested recordings atomically and removes empty capture dirs', (t) => {
  const root = makeTempDir(t);
  const state = join(root, 'state');
  const cap = '0123456789abcdef';
  mkdirSync(join(state, 'data/recordings', cap), { recursive: true });
  mkdirSync(join(state, 'recordings'), { recursive: true });
  writeFileSync(join(state, 'data/recordings', cap, 'clip.mp4'), 'FULL-RECORDING-CONTENT');

  const env = installStubRunuser(
    join(root, 'bin'),
    '#!/usr/bin/env bash\nshift 3\nexec "$@"\n',
  );
  const res = runOps(
    ['migrate-files', state, 'flock', 'data/recordings', 'flock-recording', 'recordings', '[A-Za-z0-9._-]{1,128}', '--nested'],
    { env },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(readFileSync(join(state, 'recordings', cap, 'clip.mp4'), 'utf8'), 'FULL-RECORDING-CONTENT');
  assert.equal(existsSync(join(state, 'data/recordings', cap, 'clip.mp4')), false);
  assert.equal(existsSync(join(state, 'data/recordings', cap)), false);
});

test('migrate-files does not publish truncated file or delete source when reader dies mid-file', (t) => {
  const root = makeTempDir(t);
  const state = join(root, 'state');
  const cap = '0123456789abcdef';
  mkdirSync(join(state, 'data/recordings', cap), { recursive: true });
  mkdirSync(join(state, 'recordings', cap), { recursive: true });
  writeFileSync(join(state, 'data/recordings', cap, 'clip.mp4'), 'FULL-RECORDING-CONTENT');

  const env = installStubRunuser(
    join(root, 'bin'),
    `#!/usr/bin/env bash
shift 3
if [[ "$4" == "read-rel" ]]; then
  printf 'FULL-'
  echo "simulated read error" >&2
  exit 1
fi
exec "$@"
`,
  );
  const res = runOps(
    ['migrate-files', state, 'flock', 'data/recordings', 'flock-recording', 'recordings', '[A-Za-z0-9._-]{1,128}', '--nested'],
    { env },
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /simulated read error/);
  assert.equal(readFileSync(join(state, 'data/recordings', cap, 'clip.mp4'), 'utf8'), 'FULL-RECORDING-CONTENT');
  assert.equal(existsSync(join(state, 'recordings', cap, 'clip.mp4')), false);
  assert.deepEqual(readdirSync(join(state, 'recordings', cap)), []);
});

test('migrate-files cleans up staged file and keeps source if commit-rel fails', (t) => {
  const root = makeTempDir(t);
  const state = join(root, 'state');
  const cap = '0123456789abcdef';
  mkdirSync(join(state, 'data/recordings', cap), { recursive: true });
  mkdirSync(join(state, 'recordings', cap, 'clip.mp4'), { recursive: true });
  writeFileSync(join(state, 'data/recordings', cap, 'clip.mp4'), 'FULL-RECORDING-CONTENT');

  const env = installStubRunuser(
    join(root, 'bin'),
    '#!/usr/bin/env bash\nshift 3\nexec "$@"\n',
  );
  const res = runOps(
    ['migrate-files', state, 'flock', 'data/recordings', 'flock-recording', 'recordings', '[A-Za-z0-9._-]{1,128}', '--nested'],
    { env },
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /failed committing/);
  assert.equal(readFileSync(join(state, 'data/recordings', cap, 'clip.mp4'), 'utf8'), 'FULL-RECORDING-CONTENT');
  assert.deepEqual(readdirSync(join(state, 'recordings', cap)), ['clip.mp4']);
});

test('migrate-files fails closed when listing fails', (t) => {
  const root = makeTempDir(t);
  const state = join(root, 'state');
  mkdirSync(join(state, 'data'), { recursive: true });
  mkdirSync(join(state, 'gateway'), { recursive: true });

  const env = installStubRunuser(
    join(root, 'bin'),
    `#!/usr/bin/env bash
shift 3
if [[ "$4" == "list-rel" ]]; then
  echo "permission denied" >&2
  exit 1
fi
exec "$@"
`,
  );
  const res = runOps(
    ['migrate-files', state, 'flock', 'data', 'flock-gateway', 'gateway', 'metering-[0-9]+\\.sqlite'],
    { env },
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /failed listing/);
});

test('check-node-url enforces private CIDR parity with gunicorn_conf', () => {
  for (const bad of [
    'http://0.0.0.0:8020',
    'http://169.254.1.1:8020',
    'http://[fe80::1]:8020',
    'http://100.64.0.1:8020',
    'http://8.8.8.8:8020',
    'http://127.0.0.1',
  ]) {
    assert.notEqual(runOps(['check-node-url', bad, '']).status, 0, `expected reject for ${bad}`);
  }
  for (const good of [
    'http://127.0.0.1:8020',
    'http://[::1]:8020',
    'http://10.0.0.1:8020',
    'http://172.16.0.1:8020',
    'http://192.168.1.1:8020',
    'http://[fd00::1]:8020',
    'https://control.example.com',
  ]) {
    assert.equal(runOps(['check-node-url', good, '']).status, 0, `expected accept for ${good}`);
  }
});

test('crypto encrypt/decrypt round-trips and rejects tampered ciphertext', (t) => {
  const root = makeTempDir(t);
  const key = join(root, 'backup-key');
  const plain = join(root, 'plain.bin');
  const enc = join(root, 'archive.enc');
  const dec = join(root, 'dec.bin');
  const tampered = join(root, 'tampered.enc');
  const decBad = join(root, 'dec-bad.bin');
  writeFileSync(key, '0123456789abcdef0123456789abcdef\n');
  writeFileSync(plain, 'authenticated-backup-payload');

  assert.equal(runOps(['crypto', 'encrypt', key, plain, enc, 'backup:v1', '0']).status, 0);
  assert.equal(runOps(['crypto', 'decrypt', key, enc, dec, 'backup:v1', '0']).status, 0);
  assert.equal(readFileSync(dec, 'utf8'), 'authenticated-backup-payload');

  const raw = Buffer.from(readFileSync(enc));
  raw[raw.length - 1] ^= 0xff;
  writeFileSync(tampered, raw);
  const bad = runOps(['crypto', 'decrypt', key, tampered, decBad, 'backup:v1', '0']);
  assert.notEqual(bad.status, 0);
  assert.equal(existsSync(decBad), false);
});
