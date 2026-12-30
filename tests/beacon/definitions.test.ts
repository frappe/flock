import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

type Row = Record<string, string | number | null>;
type Cases = { fails: Record<string, [Sample[], Row[]]>; passes?: Record<string, Sample[]> };
type Sample = { metric: string; value: number; ago: number; at?: number; labels?: Record<string, string>; from?: string };

const REPOSITORY = 'https://github.com/frappe/flock/blob/main/';
const HEADERS = {
  rules: ['title', 'description', 'severity', 'resource_type', 'runbook_url', 'charts', 'interval', 'pending_for', 'resolve_after'],
  services: ['title', 'description', 'scope', 'slo_target', 'show_on_status_page', 'page_on_burn'],
  charts: ['title', 'resource_type', 'requires_metric', 'section', 'unit', 'style', 'is_key_chart', 'sort_order'],
};
const schema = readFileSync('tests/fixtures/datum.sql', 'utf8');
let now = Date.now();
const media = 'flock:media-1', control = 'flock:control', tern = 'flock:tern:tern-1';

function read(path: string) {
  const query = readFileSync(path, 'utf8');
  const header = new Map<string, string>();
  for (const line of query.split('\n')) {
    const match = /^--\s*([a-z_]+):\s*(.*?)\s*$/.exec(line);
    if (!match) break;
    header.set(match[1] ?? '', match[2] ?? '');
  }
  return { path, key: basename(path, '.sql'), query, header, get: (name: string) => header.get(name) ?? '' };
}
const folder = (name: keyof typeof HEADERS) => globSync(`beacon/${name}/*.sql`).sort().map(read);
const files = { rules: folder('rules'), services: folder('services'), charts: folder('charts') };

const quote = (text: string) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
const stamp = (at: number) => new Date(at).toISOString().replace('T', ' ').replace('Z', '');
const time = (ago: number) => stamp(now - ago * 1000);

async function select(path: string, samples: Sample[], parameters: Record<string, string> = {}): Promise<Row[]> {
  now = Date.now();
  const rows = samples.map(({ metric, value, ago, at = now - ago * 1000, labels = {}, from = control }) =>
    `(${quote(stamp(at))}, ${quote(metric)}, ${quote(from)}, map(${Object.entries(labels).flat().map(quote).join(', ')}), ${value})`);
  const insert = rows.length ? `INSERT INTO datum.samples (ts, metric, resource_id, labels, value) VALUES ${rows.join(', ')};` : '';
  const child = spawn(process.env.CLICKHOUSE_BIN ?? 'clickhouse', ['local', '--output-format', 'JSONEachRow',
    '--output_format_json_quote_64bit_integers', '0', ...Object.entries({ region: 'test', excluded: '[]', ...parameters }).map(([name, value]) => `--param_${name}=${value}`)]);
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { errors += String(chunk); });
  child.stdin.end(`${schema}\n${insert}\n${readFileSync(path, 'utf8')};`);
  const code = await new Promise(resolve => child.once('close', resolve));
  assert.equal(code, 0, `${path}: ${errors}`);
  return output.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

const every = (step: number, until: number, make: (ago: number) => Sample[], from = 0) =>
  Array.from({ length: Math.floor((until - from) / step) + 1 }, (_, index) => make(from + index * step)).flat();
const outcomes = (metric: string, failed: number, complete: number) => (ago: number): Sample[] => [
  { metric, value: failed, ago, labels: { outcome: 'failed' } }, { metric, value: complete, ago, labels: { outcome: 'complete' } }];
const collection = outcomes('flock_recordings_finished_last_hour', 0, 4);
const node = (value: number, status = 'active', name = 'media-1') => (ago: number): Sample => ({ metric: 'flock_node_up', value, ago, labels: { node: name, status } });
const lag = (seconds: number) => (ago: number): Sample[] => [
  { metric: 'flock_event_loop_lag_seconds', value: seconds, ago, labels: { quantile: '0.99' }, from: media },
  { metric: 'flock_event_loop_lag_seconds', value: 0.01, ago, labels: { quantile: '0.5' }, from: media }];
const gateway = (ago: number): Sample => ({ metric: 'flock_metering_spool_alive', value: 1, ago });
const machine = (ago: number): Sample => ({ metric: 'system_boot_time_seconds', value: 1, ago });
const joins = (failed: number, joined: number, refused = 0, from = media) => every(60, 840, (ago): Sample[] =>
  Object.entries({ failed, ok: joined, refused }).map(([result, total]) => ({
    metric: 'flock_joins_total', value: 100 + total * (1 - ago / 840), ago, labels: { result }, from })));
const jobs = (ago: number): Sample => ({ metric: 'flock_scheduled_jobs_failed_last_hour', value: 2, ago, labels: { job: 'retention.run' } });

const healthy: Sample[] = [
  ...every(60, 600, ago => [...collection(ago), node(1)(ago), gateway(ago), machine(ago), { metric: 'flock_backup_age_seconds', value: 90_000, ago },
    ...outcomes('flock_transcripts_finished_last_hour', 1, 1)(ago), { metric: 'flock_turn_available', value: 1, ago, from: media },
    { metric: 'flock_peers_active', value: 6, ago, from: media }, { metric: 'flock_rooms_active', value: 2, ago, from: media },
    { metric: 'flock_publications_active', value: 10, ago, from: media }, { metric: 'flock_publications_degraded', value: 1, ago, from: media },
    { metric: 'flock_tern_ready', value: 1, ago, from: tern }, { metric: 'flock_tern_sessions', value: 7, ago, from: tern },
    { metric: 'flock_worker_cpu_percent', value: 20, ago, labels: { worker: '0' }, from: media },
    { metric: 'flock_worker_cpu_percent', value: 60, ago, labels: { worker: '1' }, from: media }]),
  ...every(15, 600, lag(0.02)), ...joins(4, 200, 50),
];

const cases = {
  'flock-media-node-down': {
    fails: {
      'a node that stopped': [every(60, 600, ago => [...collection(ago), node(ago > 200 ? 1 : 0)(ago), node(1, 'active', 'media-2')(ago)]),
        [{ resource_id: media, alert_key: '', value: 4, detail: 'no heartbeat for 4 min' }]],
      'a node that was never up': [every(60, 600, ago => [...collection(ago), node(0)(ago)]),
        [{ resource_id: media, alert_key: '', value: -1, detail: 'no heartbeat for over 2 h' }]],
    },
    passes: {
      'a drained node': every(60, 600, ago => [...collection(ago), node(0, ago > 100 ? 'active' : 'draining')(ago)]),
      'a retired node': every(60, 600, ago => [...collection(ago), ...(ago > 100 ? [node(0)(ago)] : [])]),
      'another sender': every(60, 600, ago => [...collection(ago), { ...node(0)(ago), from: 'some-vm' }]),
    },
  },
  'flock-control-silent': {
    fails: {
      'Control stopped': [every(60, 1200, ago => [...collection(ago)], 600), [{ resource_id: control, alert_key: 'control', value: 600, detail: 'no metrics from Control for 10 min (limit 5 min)' }]],
      'Control stopped 5 days ago': [collection(432_000), [{ resource_id: control, alert_key: 'control', value: 432_000, detail: 'no metrics from Control for 7200 min (limit 5 min)' }]],
      'its gateway stopped': [[...every(60, 1200, ago => [...collection(ago), machine(ago)]), ...every(60, 1200, ago => [gateway(ago)], 600)],
        [{ resource_id: control, alert_key: 'gateway', value: 600, detail: 'no metrics from its gateway for 10 min (limit 5 min)' }]],
    },
    passes: {
      'a stopped Datum agent': [...every(60, 1200, collection), ...every(60, 1200, ago => [gateway(ago), machine(ago)], 600)],
      'a host without the agent': every(60, 600, collection),
    },
  },
  'flock-joins-failing': {
    fails: { 'many failures': [joins(10, 30, 500), [{ resource_id: media, alert_key: '', value: 25, detail: '10 of 40 joins failed in 15 min (limit 5 and 10%)' }]] },
    passes: { 'few failures': joins(4, 0), 'a small share': joins(9, 200), 'another sender': joins(50, 0, 0, 'some-vm') },
  },
  'flock-relay-down': {
    fails: { 'no answer': [every(60, 600, ago => [{ metric: 'flock_turn_available', value: ago > 200 ? 1 : 0, ago, from: media }]),
      [{ resource_id: media, alert_key: '', value: 0, detail: 'the Tern Node does not answer this gateway' }]] },
    passes: { 'it came back': every(60, 600, ago => [{ metric: 'flock_turn_available', value: ago > 200 ? 0 : 1, ago, from: media }]) },
  },
  'flock-backup-stale': {
    fails: { 'two missed nights': [[{ metric: 'flock_backup_age_seconds', value: 180_000, ago: 30 }],
      [{ resource_id: control, alert_key: '', value: 180_000, detail: 'the newest backup is 50 h old (limit 36 h)' }]] },
  },
  'flock-processing-failing': {
    fails: { 'both kinds': [[...outcomes('flock_recordings_finished_last_hour', 3, 7)(30), ...outcomes('flock_transcripts_finished_last_hour', 5, 0)(30)], [
      { resource_id: control, alert_key: 'recordings', value: 3, detail: '3 of 10 recordings failed in 1 h (limit 3 and 20%)' },
      { resource_id: control, alert_key: 'transcripts', value: 5, detail: '5 of 5 transcripts failed in 1 h (limit 3 and 20%)' }]] },
    passes: { 'two failures': outcomes('flock_recordings_finished_last_hour', 2, 0)(30),
      'a small share': outcomes('flock_recordings_finished_last_hour', 3, 40)(30),
      'an old collection': [...outcomes('flock_recordings_finished_last_hour', 9, 0)(90), ...collection(30)] },
  },
  'flock-gateway-overloaded': {
    fails: { 'lag that stays': [every(15, 600, lag(0.25)), [{ resource_id: media, alert_key: '', value: 250, detail: 'the event loop is 250 ms late (limit 100 ms)' }]] },
    passes: { 'a short peak': every(15, 600, ago => lag(ago < 60 ? 2 : 0.02)(ago)), 'too few samples': every(15, 45, lag(0.25)) },
  },
  'flock-scheduled-jobs-failing': {
    fails: { 'a failed job': [[...every(60, 600, collection), jobs(100)], [{ resource_id: control, alert_key: 'retention.run', value: 2, detail: 'retention.run failed 2 times in 1 h' }]] },
    passes: { 'an old failure': [...every(60, 600, collection), jobs(700)], 'no failure': [{ ...jobs(30), value: 0 }] },
  },
} satisfies Record<string, Cases>;
const byKey = (rows: Row[]) => [...rows].sort((a, b) => String(a.alert_key).localeCompare(String(b.alert_key)));

test('each file has the header that Beacon expects', () => {
  const charts = new Set(files.charts.map(file => file.key));
  for (const kind of ['rules', 'services', 'charts'] as const) {
    assert.ok(files[kind].length, kind);
    for (const file of files[kind]) {
      assert.match(file.key, /^flock-[a-z0-9-]+$/);
      assert.deepEqual([...file.header.keys()], HEADERS[kind].filter(name => name !== 'charts' || file.header.has(name)), file.path);
    }
  }
  for (const rule of files.rules) {
    for (const key of rule.get('charts').split(', ').filter(Boolean)) assert.ok(charts.has(key), `${rule.path}: ${key}`);
    assert.ok(Number(rule.get('pending_for')) >= Number(rule.get('interval')), rule.path);
    assert.ok(Number(rule.get('resolve_after')) >= 2 * Number(rule.get('interval')), rule.path);
    const runbook = rule.get('runbook_url').replace(REPOSITORY, '').replace(/#.*/, '');
    assert.ok(existsSync(runbook), `${rule.path}: ${runbook}`);
    if (rule.get('severity') !== 'Medium') assert.equal(runbook, `beacon/runbooks/${rule.key}.md`);
  }
});

test('the HTTP check asks the public health route', () => {
  const [check, ...others] = globSync('beacon/rules/*.http').map(path => ({ path, lines: readFileSync(path, 'utf8').trim().split('\n') }));
  assert.ok(check);
  assert.equal(others.length, 0);
  const header = new Map(check.lines.map(line => {
    const [, name = '', value = ''] = /^-- ([a-z_]+): (.+)$/.exec(line) ?? [];
    return [name, value] as const;
  }));
  assert.deepEqual([...header.keys()], ['title', 'description', 'severity', 'url', 'expected_status', 'expected_text', 'timeout', 'pending_for', 'resolve_after', 'runbook_url']);
  const url = new URL(header.get('url') ?? '');
  assert.deepEqual([url.protocol, url.pathname], ['https:', '/v1/health']);
  assert.equal(header.get('severity'), 'Critical');
  assert.equal(header.get('expected_status'), '200');
  for (const name of ['timeout', 'pending_for', 'resolve_after']) assert.match(header.get(name) ?? '', /^[1-9]\d*$/, name);
  const expected = header.get('expected_text') ?? '';
  assert.ok('{"status":"ok"}'.includes(expected) && !'{"status":"unavailable"}'.includes(expected));
  assert.ok(readFileSync('packages/server/src/backend-routes.ts', 'utf8').includes("path === '/v1/health'"));
  assert.equal(header.get('runbook_url'), `${REPOSITORY}beacon/runbooks/flock-control-unreachable.md`);
  assert.ok(existsSync('beacon/runbooks/flock-control-unreachable.md'));
});

test('each metric and resource type is one that Flock sends', () => {
  const role = readFileSync('deploy/datum-role.yaml', 'utf8');
  const telemetry = readFileSync('apps/flock_control/flock_control/telemetry.py', 'utf8');
  const machines = readFileSync('apps/flock_control/flock_control/beacon.py', 'utf8');
  for (const file of Object.values(files).flat()) {
    const metrics = new Set([...file.query.matchAll(/'(flock_\w+)'/g)].map(match => match[1]));
    for (const metric of [...metrics, file.get('requires_metric')].filter(Boolean)) {
      assert.ok(role.includes(`"${metric}"`) || telemetry.includes(`'${metric}'`), `${file.path}: ${metric}`);
    }
    for (const type of file.get('resource_type').split(', ').filter(Boolean)) assert.ok(machines.includes(`'${type}'`), `${file.path}: ${type}`);
  }
});

test('every rule has cases, and is quiet without data, on healthy data and for other senders', async () => {
  assert.deepEqual(files.rules.map(rule => rule.key), Object.keys(cases).sort());
  for (const rule of files.rules) {
    assert.deepEqual(await select(rule.path, []), [], rule.key);
    assert.deepEqual(await select(rule.path, healthy), [], rule.key);
  }
  for (const [key, { fails }] of Object.entries<Cases>(cases)) {
    for (const [samples] of Object.values(fails)) {
      assert.deepEqual(await select(`beacon/rules/${key}.sql`, samples.map(sample => ({ ...sample, from: 'some-vm' }))), [], key);
    }
  }
});

for (const [key, { fails, passes = {} }] of Object.entries<Cases>(cases)) {
  test(`${key} finds the failure and nothing else`, async () => {
    for (const [name, [samples, expected]] of Object.entries(fails)) {
      const rows = byKey(await select(`beacon/rules/${key}.sql`, samples));
      const drift = (row: Row) => ({ ...row, value: key === 'flock-control-silent' ? Math.floor(Number(row.value) / 60) * 60 : row.value });
      assert.deepEqual(rows.map(drift), expected, name);
    }
    for (const [name, samples] of Object.entries(passes)) assert.deepEqual(await select(`beacon/rules/${key}.sql`, samples), [], name);
  });
}

test('the SLO counts only joins that Flock served or failed', async () => {
  const [service] = files.services;
  assert.ok(service);
  assert.deepEqual(await select(service.path, []), []);
  const left = 60_000 - Date.now() % 60_000;
  if (left < 15_000) await setTimeout(left + 100);
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  const totals = [[0, 0], [9, 1], [9, 1], [12, 3], [2, 1]];
  const start = minute - 4 * 60_000 + 5000;
  const samples = (sent: number, from: string): Sample[] => totals.slice(0, sent).flatMap(([ok = 0, failed = 0], index) =>
    Object.entries({ ok, failed, refused: index * 70 }).map(([result, value]) =>
      ({ metric: 'flock_joins_total', value, at: start + index * 60_000, ago: 0, labels: { result }, from })));
  const [row, ...others] = await select(service.path, [...samples(5, media), ...samples(5, 'some-vm')]);
  assert.equal(others.length, 0);
  assert.deepEqual([row?.resource_id, row?.good, row?.valid], [media, 0, 0]);
  const counted = [];
  for (const shift of [1, 0, -1, -2]) {
    const [shifted] = await select(service.path, samples(5, media).map(sample => ({ ...sample, at: (sample.at ?? 0) + shift * 60_000 })));
    counted.push([shifted?.good, shifted?.valid]);
  }
  assert.deepEqual(counted, [[9, 10], [0, 0], [3, 5], [2, 3]]);
});

test('each chart draws its metrics', async () => {
  const window = { start: time(1200).slice(0, 19), end: time(-60).slice(0, 19), step: '300' };
  const series = new Map(Object.entries({
    'flock-backup-age': { Backup: 25 },
    'flock-event-loop-lag': { p50: 10, p99: 20 },
    'flock-lossy-streams': { 'Losing packets': 10 },
    'flock-media-nodes': { Down: 0, Up: 1 },
    'flock-people': { People: 6, Rooms: 2 },
    'flock-recordings': { complete: 4, failed: 0 },
    'flock-tern-ready': { Ready: 1 },
    'flock-tern-sessions': { Sessions: 7 },
    'flock-transcripts': { complete: 1, failed: 1 },
    'flock-worker-cpu': { Average: 40, Busiest: 60 },
  }));
  assert.deepEqual(files.charts.map(chart => chart.key), [...series.keys(), 'flock-joins'].sort());
  for (const chart of files.charts) {
    const from = new Map([['Flock Control', control], ['Flock Tern Node', tern]]).get(chart.get('resource_type')) ?? media;
    assert.deepEqual(await select(chart.path, [], { ...window, resource_id: from }), [], chart.key);
    const rows = await select(chart.path, healthy, { ...window, resource_id: from });
    for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['series', 'ts', 'value'], chart.key);
    assert.equal(new Set(rows.map(row => `${row.ts} ${row.series}`)).size, rows.length, chart.key);
    if (chart.key === 'flock-joins') {
      const total = (name: string) => Math.round(rows.filter(row => row.series === name).reduce((sum, row) => sum + Number(row.value) * 5, 0));
      assert.deepEqual([total('ok'), total('failed'), total('refused')], [200, 4, 50]);
    } else {
      const drawn = [...new Set(rows.map(row => `${row.series} ${row.value}`))].sort();
      assert.deepEqual(drawn, Object.entries(series.get(chart.key) ?? {}).map(([name, value]) => `${name} ${value}`), chart.key);
    }
  }
});

test('the joins chart survives a restart of the gateway', async () => {
  const values = [5, 8, 2, 3];
  const samples = values.map((value, index): Sample => ({ metric: 'flock_joins_total', value, ago: 300 - index * 60, labels: { result: 'ok' }, from: media }));
  const rows = await select('beacon/charts/flock-joins.sql', samples, { start: time(1200).slice(0, 19), end: time(-60).slice(0, 19), step: '3600', resource_id: media });
  assert.equal(Math.round(rows.reduce((sum, row) => sum + Number(row.value) * 60, 0)), 6);
});

test('the Media Nodes chart shows an outage and its end, but no drained node', async () => {
  const base = Math.floor(Date.now() / 300_000) * 300_000 - 900_000;
  const at = (bucket: number, value: number, name: string, status = 'active', second = 0): Sample =>
    ({ ...node(value, status, name)(0), at: base + bucket * 300_000 + second * 1000 });
  const samples = [0, 1, 2].flatMap(bucket => [at(bucket, 1, 'media-1'), at(bucket, bucket === 1 ? 0 : 1, 'media-2'), at(bucket, 0, 'media-3', 'draining'),
    at(bucket, 1, 'media-1', 'active', 60), at(bucket, 1, 'media-2', 'active', 60)]);
  const rows = await select('beacon/charts/flock-media-nodes.sql', samples, { start: stamp(base).slice(0, 19), end: stamp(base + 900_000).slice(0, 19), step: '300', resource_id: control });
  assert.deepEqual(rows.map(row => [row.series, row.value]), [['Down', 0], ['Up', 2], ['Down', 1], ['Up', 1], ['Down', 0], ['Up', 2]]);
});
