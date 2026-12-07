const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const { parentPort, workerData } = require('node:worker_threads');

const { python, script, cadence, timeout } = workerData;
const supervisor = spawn(python, [script, String(process.pid), String(timeout)],
  { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
supervisor.stderr.pipe(process.stderr, { end: false });

let stopping = false;
let heartbeat;
function finish(error) {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  if (error) {
    parentPort.postMessage({ fatal: error.message });
    supervisor.stdin.destroy();
  } else {
    supervisor.stdin.end();
  }
}

function send(message) {
  if (stopping) return;
  const sentAt = Math.round(Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000);
  supervisor.stdin.write(JSON.stringify({ ...message, sentAt }) + '\n');
}

supervisor.on('error', finish);
supervisor.stdin.on('error', finish);
supervisor.once('exit', () => finish(new Error('Media authority supervisor exited')));
supervisor.once('close', () => parentPort.close());
createInterface({ input: supervisor.stdout }).on('line', line => {
  try {
    parentPort.postMessage(JSON.parse(line));
  } catch (error) {
    finish(error);
  }
});

parentPort.on('message', message => {
  if (message.close) finish();
  else send(message);
});
send({});
heartbeat = setInterval(() => send({}), cadence);
