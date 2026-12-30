import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

const good = '{"url":"https://datum.example.com","token":"one"}';

const systemctl = `#!/usr/bin/env bash
echo "$*" >>"$ROOT/calls"
unit=\${!#}
case "$1" in
  cat) [[ -e "$ROOT/unit-$unit" ]] ;;
  is-enabled) [[ -e "$ROOT/enabled-$unit" ]] ;;
  is-active) [[ -e "$ROOT/active-$unit" ]] ;;
  disable) [[ ! -e "$ROOT/fail-disable" ]] && rm -f "$ROOT/enabled-$unit" "$ROOT/active-$unit" ;;
esac
`;
const installer = `[[ ! -e "$ROOT/fail-install" ]] || exit 1
[[ ! -e "$ROOT/slow-install" ]] || { touch "$ROOT/started"; sleep 1; }
echo run >>"$ROOT/runs"
touch "$ROOT"/{unit,enabled,active}-vector.service
echo "DATUM_TOKEN=$DATUM_TOKEN" >"$FLOCK_VECTOR_ETC/datum.env"
touch "$FLOCK_UNITS/vector.service.d/datum.conf"
`;

function host(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'flock-datum-agent-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ['bin', 'etc', 'vector', 'vendor', 'units/vector.service.d']) mkdirSync(join(root, directory), { recursive: true });
  writeFileSync(join(root, 'bin/systemctl'), systemctl);
  chmodSync(join(root, 'bin/systemctl'), 0o755);
  const source = readFileSync('deploy/datum-agent.sh', 'utf8');
  const commit = /^DATUM_COMMIT=(\w+)$/m.exec(source)?.[1] ?? '';
  const checksum = createHash('sha256').update(installer).digest('hex');
  writeFileSync(join(root, `vendor/datum-agent-${commit}.sh`), installer);
  writeFileSync(join(root, 'agent.sh'), source.replace(/^DATUM_SHA256=\w+$/m, `DATUM_SHA256=${checksum}`));
  writeFileSync(join(root, 'datum-role.yaml'), 'role');
  const env = {
    PATH: `${join(root, 'bin')}:/usr/bin:/bin`, ROOT: root, FLOCK_PREFIX: root, FLOCK_ETC: join(root, 'etc'),
    FLOCK_VECTOR_ETC: join(root, 'vector'), FLOCK_UNITS: join(root, 'units'),
  };
  const touch = (...names: string[]) => names.forEach(name => writeFileSync(join(root, name), ''));
  touch('unit-flock-datum-agent.timer', 'enabled-flock-datum-agent.timer');
  return {
    env, root, touch,
    has: (name: string) => existsSync(join(root, name)),
    drop: (...names: string[]) => names.forEach(name => rmSync(join(root, name), { force: true })),
    read: (name: string) => readFileSync(join(root, name), 'utf8'),
    runs: () => existsSync(join(root, 'runs')) ? readFileSync(join(root, 'runs'), 'utf8').trim().split('\n').length : 0,
    run: (input: string, ...args: string[]) => spawnSync('bash', [join(root, 'agent.sh'), ...args], { env, input, encoding: 'utf8' }),
  };
}

test('the agent is installed again only for a new token or a stopped Vector', context => {
  const machine = host(context);
  assert.equal(machine.run(good).status, 0);
  assert.equal(machine.read('vector/datum.env'), 'DATUM_TOKEN=one\n');
  assert.equal(machine.run(good).status, 0);
  assert.equal(machine.runs(), 1);
  assert.equal(machine.run(good.replace('one', 'two')).status, 0);
  assert.equal(machine.read('vector/datum.env'), 'DATUM_TOKEN=two\n');
  machine.drop('active-vector.service');
  assert.equal(machine.run(good.replace('one', 'two')).status, 0);
  assert.equal(machine.runs(), 3);
});

test('an answer that cannot be used installs nothing', context => {
  const machine = host(context);
  const answers = [
    '', '[]', '{"code":"telemetry_disabled"}', '{"token":"one"}', '{"url":"https://datum.example.com","token":null}',
    '{"url":"https://datum.example.com","token":true}', '{"url":"https://datum.example.com","token":"a\\nb"}',
    ...['https://', 'https:///path', 'https://[bad', 'https://datum.example.com:port', 'http://datum.example.com', 'https://a b']
      .map(url => JSON.stringify({ url, token: 'one' })),
  ];
  for (const answer of answers) {
    const result = machine.run(answer);
    assert.equal(result.status, 1, answer);
    assert.match(result.stderr, /^Control gave [^\n]+\n$/, answer);
  }
  assert.equal(machine.runs(), 0);
  assert.equal(machine.run('{"url":"http://[::1]:9200","token":"one"}').status, 0);
});

test('stopping the agent deletes its token and leaves Vector to its next owner', context => {
  const machine = host(context);
  machine.run(good);
  assert.equal(machine.run('', 'remove').status, 0);
  for (const name of ['enabled-flock-datum-agent.timer', 'active-vector.service', 'vector/datum.env', 'units/vector.service.d/datum.conf']) {
    assert.equal(machine.has(name), false, name);
  }
  machine.touch('enabled-vector.service', 'active-vector.service', 'vector/datum.env');
  assert.equal(machine.run('', 'remove').status, 0);
  assert.ok(machine.has('active-vector.service') && machine.has('vector/datum.env'));
  machine.touch('enabled-flock-datum-agent.timer');
  assert.match(machine.run(good).stderr, /Vector for something else/);
  machine.drop('enabled-vector.service', 'active-vector.service');
  assert.equal(machine.run(good).status, 0);
});

test('a Vector that Flock did not install is never touched', context => {
  const machine = host(context);
  machine.touch('fail-install');
  assert.equal(machine.run(good).status, 1);
  machine.touch('unit-vector.service', 'enabled-vector.service', 'active-vector.service', 'vector/datum.env');
  assert.match(machine.run(good).stderr, /Vector for something else/);
  assert.equal(machine.run('', 'remove').status, 0);
  assert.ok(machine.has('active-vector.service') && machine.has('vector/datum.env'));
});

test('a failed stop is tried again', context => {
  const machine = host(context);
  machine.run(good);
  machine.drop('unit-flock-datum-agent.timer');
  machine.touch('fail-disable');
  assert.notEqual(machine.run('', 'remove').status, 0);
  assert.equal(machine.has('vector/datum.env'), false);
  machine.drop('fail-disable');
  assert.equal(machine.run('', 'remove').status, 0);
  assert.equal(machine.has('active-vector.service'), false);
});

test('a run in progress does not bring back an agent that is being stopped', async context => {
  const machine = host(context);
  machine.touch('slow-install');
  const running = spawn('bash', [join(machine.root, 'agent.sh')], { env: machine.env, stdio: ['pipe', 'ignore', 'ignore'] });
  const ended = new Promise(resolve => running.once('exit', resolve));
  running.stdin.end(good);
  while (!machine.has('started')) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(machine.run('', 'remove').status, 0);
  assert.equal(await ended, 0);
  assert.equal(machine.runs(), 1);
  assert.equal(machine.has('active-vector.service') || machine.has('vector/datum.env'), false);
  assert.match(machine.run(good).stderr, /the agent is off/);
});

test('pinned FLOCK_DATUM_URL rejects mismatched Control endpoint', context => {
  const machine = host(context);
  const res = spawnSync('bash', [join(machine.root, 'agent.sh')], {
    env: { ...machine.env, FLOCK_DATUM_URL: 'https://expected.example.com' },
    input: good,
    encoding: 'utf8',
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /FLOCK_DATUM_URL/);
  assert.equal(machine.runs(), 0);
});
