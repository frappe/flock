import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {test} from 'node:test';

function boottimeMs() {
  return Math.floor(Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000);
}

test('mediasoup-deadline-watchdog buffers stdout under backpressure without tearing JSON lines', async () => {
  const script = resolve(process.cwd(), 'scripts/mediasoup-deadline-watchdog.py');
  const child = spawn(process.env.FLOCK_WATCHDOG_PYTHON ?? 'python3', [script, String(process.pid), '5000'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    child.stdout.pause();

    const count = 2500;
    const now = boottimeMs();
    const batch: string[] = [];
    for (let id = 1; id <= count; id++) {
      batch.push(JSON.stringify({id, pid: 999999999, deadline: null, sentAt: now}));
    }
    child.stdin.write(batch.join('\n') + '\n');
    await new Promise(r => setTimeout(r, 150));

    const chunks: Buffer[] = [];
    child.stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));
    child.stdout.resume();

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.split('\n').length > count + 1) break;
      await new Promise(r => setTimeout(r, 20));
    }
    child.stdin.end();
    await new Promise<void>(resolve => child.once('exit', () => resolve()));

    const lines = Buffer.concat(chunks).toString('utf8').trim().split('\n');
    assert.equal(lines.length, count + 1, `expected ${count + 1} framed JSON replies, got ${lines.length}`);
    for (let i = 0; i <= count; i++) {
      const parsed = JSON.parse(lines[i]);
      assert.equal(parsed.id, i, `frame ${i} out of order or corrupted`);
    }
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('mediasoup-deadline-watchdog fails closed (exit 2 + SIGKILLs workers) when stdout outbox exceeds 4 MiB', async () => {
  const script = resolve(process.cwd(), 'scripts/mediasoup-deadline-watchdog.py');
  const child = spawn(process.env.FLOCK_WATCHDOG_PYTHON ?? 'python3', [script, String(process.pid), '60000'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const dummyWorker = spawn('sleep', ['60'], {stdio: 'ignore'});
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  try {
    assert.ok(dummyWorker.pid, 'dummy worker pid missing');
    const stat = readFileSync(`/proc/${dummyWorker.pid}/stat`, 'utf8');
    const started = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
    const now = boottimeMs();

    const registered = new Promise<void>((resolveReady, rejectReady) => {
      let buf = '';
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (const line of buf.split('\n')) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            child.stdout.off('data', onData);
            if (msg.error) rejectReady(new Error(`worker registration failed: ${msg.error}`));
            else resolveReady();
          }
        }
      };
      child.stdout.on('data', onData);
      child.once('exit', code => rejectReady(new Error(`watchdog exited early (${code}): ${stderr}`)));
    });
    child.stdin.write(JSON.stringify({id: 1, pid: dummyWorker.pid, started, sentAt: now}) + '\n');
    await registered;

    child.stdout.pause();
    child.stdin.on('error', () => {});
    const exited = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(resolveExit => {
      child.once('exit', (code, signal) => resolveExit({code, signal}));
    });
    const workerExited = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(resolveExit => {
      dummyWorker.once('exit', (code, signal) => resolveExit({code, signal}));
    });

    const chunkLines = 5000;
    const total = 90000;
    let id = 2;
    for (let sent = 0; sent < total && child.exitCode === null; sent += chunkLines) {
      const batch: string[] = [];
      for (let i = 0; i < chunkLines; i++) {
        batch.push(JSON.stringify({id: id++, pid: 999999999, deadline: null, sentAt: now}));
      }
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(batch.join('\n') + '\n', () => {});
      }
      await new Promise(r => setTimeout(r, 10));
    }

    const {code} = await exited;
    assert.equal(code, 2, `expected watchdog exit code 2 on outbox overflow, got ${code}; stderr=${stderr}`);
    assert.match(stderr.toLowerCase(), /outbox overflow/, `expected outbox overflow in stderr, got: ${stderr}`);
    assert.match(stderr.toLowerCase(), /failing closed/, `expected failing closed in stderr, got: ${stderr}`);

    const workerRes = await Promise.race([
      workerExited,
      new Promise<null>(r => setTimeout(() => r(null), 2000)),
    ]);
    assert.ok(workerRes !== null, 'watchdog did not kill registered worker on outbox overflow');
    assert.equal(workerRes.signal, 'SIGKILL', `expected dummy worker SIGKILL, got ${JSON.stringify(workerRes)}`);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    if (dummyWorker.exitCode === null) dummyWorker.kill('SIGKILL');
  }
});
