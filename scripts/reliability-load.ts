#!/usr/bin/env tsx
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {chromium, type BrowserContext, type Page} from '@playwright/test';
import {
  connectSignaling,
  createChildFarm,
  joinBrowserMediaPeer,
  MEDIA_BROWSER_ARGS,
  mint as mintGrant,
  readSecret,
  startGrantProxy,
  type SignalPeer,
} from './reliability-harness.js';

const gateway = process.env.LOAD_GATEWAY ?? 'http://127.0.0.1:7880';
const demoUrl = process.env.LOAD_DEMO_URL ?? 'http://127.0.0.1:7881';
const signalUrl = gateway.replace(/^http/, 'ws') + '/signal';
const secret = readSecret();

const requireMedia = process.env.LOAD_REQUIRE_MEDIA === '1';
const hasNativeMedia =
  process.env.LOAD_FORCE_SYNTHETIC !== '1' &&
  existsSync('.dev/scale-batch-6/publishers') &&
  existsSync('.dev/scale-batch-6/inputs.json') &&
  existsSync('.dev/scale-batch-2/receivers');
if (requireMedia && !hasNativeMedia) {
  throw new Error('LOAD_REQUIRE_MEDIA=1 set, but Pion media binaries (.dev/scale-batch-6/publishers, .dev/scale-batch-2/receivers) are missing');
}

const browserPeers = Math.max(2, Number(process.env.LOAD_BROWSERS ?? (hasNativeMedia ? 4 : 6)));
const maxLifetimeLagMs = Number(process.env.LOAD_MAX_LIFETIME_LAG_MS ?? 400);

type SynthPeer = SignalPeer;

async function joinSynthetic(room: string, subject: string): Promise<SynthPeer> {
  const peer = await connectSignaling(signalUrl);
  const grant = await mintGrant(gateway, secret, room, subject);
  const joined = await peer.request('join', {...grant, protocol: 1, signalingContinuity: 1});
  if (joined.error) throw new Error(`join failed: ${joined.error.code}`);
  const tx = await peer.request('createTransport', {direction: 'recv'});
  if (tx.error) throw new Error(`createTransport failed: ${tx.error.code}`);
  return peer;
}

async function readBrowserCounters(pages: Page[]) {
  const perPage: {
    video: Map<string, number>;
    audioPackets: Map<string, number>;
    audioEnergy: Map<string, number>;
    audioActive: Set<string>;
  }[] = [];
  for (const p of pages) {
    type InboundRow = {consumerId?: unknown; statsId?: unknown; producerId?: unknown; kind?: unknown; framesDecoded?: unknown; packetsReceived?: unknown; totalAudioEnergy?: unknown; active?: unknown};
    const stats: InboundRow[] = await p.evaluate(async () => {
      const client = 'finch' in window ? window.finch : undefined;
      if (typeof client !== 'object' || client === null || !('inboundStats' in client) || typeof client.inboundStats !== 'function') return [];
      const rows: unknown = await client.inboundStats();
      return Array.isArray(rows) ? rows : [];
    }).catch(() => []);
    const video = new Map<string, number>();
    const audioPackets = new Map<string, number>();
    const audioEnergy = new Map<string, number>();
    const audioActive = new Set<string>();
    for (const s of stats) {
      const key = String(s.consumerId ?? s.statsId ?? s.producerId);
      if (s.kind === 'video') video.set(key, Number(s.framesDecoded ?? 0));
      else if (s.kind === 'audio') {
        audioPackets.set(key, Number(s.packetsReceived ?? 0));
        audioEnergy.set(key, Number(s.totalAudioEnergy ?? 0));
        if (s.active !== false) audioActive.add(key);
      }
    }
    perPage.push({video, audioPackets, audioEnergy, audioActive});
  }
  return perPage;
}

async function sampleCapacity(
  peerTarget: number,
  pages: Page[],
  beforeCounters: Awaited<ReturnType<typeof readBrowserCounters>>,
) {
  const health = await (await fetch(`${gateway}/health`)).json();
  const metricsText = await (await fetch(`${gateway}/metrics`)).text();
  const rssMatch = metricsText.match(/^flock_process_resident_memory_bytes (\d+)/m);
  const gatewayRssMb = rssMatch ? Math.round(Number(rssMatch[1]) / 1024 / 1024) : null;
  const afterCounters = await readBrowserCounters(pages);
  let browserVideoDecoders = 0;
  let browserAudioDecoders = 0;
  let totalTrackedVideoConsumers = 0;
  let totalFrozenVideoConsumers = 0;
  let totalTrackedAudioConsumers = 0;
  let totalFrozenAudioConsumers = 0;
  for (let i = 0; i < pages.length; i++) {
    let advancingVideoConsumers = 0;
    let frozenVideoConsumers = 0;
    let advancingAudioConsumers = 0;
    let frozenAudioConsumers = 0;
    for (const [k, v] of afterCounters[i].video) {
      const prev = beforeCounters[i]?.video.get(k);
      if (prev === undefined) continue;
      totalTrackedVideoConsumers++;
      if (v > prev) advancingVideoConsumers++;
      else {
        frozenVideoConsumers++;
        totalFrozenVideoConsumers++;
      }
    }
    for (const k of afterCounters[i].audioActive) {
      const pkts = afterCounters[i].audioPackets.get(k) ?? 0;
      const energy = afterCounters[i].audioEnergy.get(k) ?? 0;
      const prevPkts = beforeCounters[i]?.audioPackets.get(k) ?? 0;
      const prevEnergy = beforeCounters[i]?.audioEnergy.get(k) ?? 0;
      const wasActive = beforeCounters[i]?.audioActive.has(k) ?? false;
      const advanced = pkts > prevPkts && energy > prevEnergy;
      if (wasActive) {
        totalTrackedAudioConsumers++;
        if (advanced) advancingAudioConsumers++;
        else {
          frozenAudioConsumers++;
          totalFrozenAudioConsumers++;
        }
      } else if (advanced) {
        totalTrackedAudioConsumers++;
        advancingAudioConsumers++;
      }
    }
    if (advancingVideoConsumers >= pages.length - 1 && frozenVideoConsumers === 0) browserVideoDecoders++;
    if (advancingAudioConsumers > 0 && frozenAudioConsumers === 0) browserAudioDecoders++;
  }
  const totals = health.workers.reduce(
    (acc: any, w: any) => {
      acc.participants += w.participants ?? 0;
      acc.transports += w.transports ?? 0;
      acc.producers += w.producers ?? 0;
      acc.consumers += w.consumers ?? 0;
      return acc;
    },
    {participants: 0, transports: 0, producers: 0, consumers: 0},
  );
  return {
    peers: peerTarget,
    status: health.status,
    gatewayRssMb,
    eventLoopLagMs: health.eventLoopLagMs,
    browserVideoDecoders,
    browserAudioDecoders,
    trackedVideoConsumers: totalTrackedVideoConsumers,
    frozenVideoConsumers: totalFrozenVideoConsumers,
    trackedAudioConsumers: totalTrackedAudioConsumers,
    frozenAudioConsumers: totalFrozenAudioConsumers,
    totals,
    workers: health.workers.map((w: any) => ({
      index: w.index,
      participants: w.participants,
      transports: w.transports,
      consumers: w.consumers,
      producers: w.producers,
      cpuPercent: w.cpu?.percent === null ? null : Math.round(w.cpu.percent * 10) / 10,
      maxRssMb: w.maxRssKiB ? Math.round(w.maxRssKiB / 1024) : null,
    })),
  };
}

async function waitForPeerCount(minAdded: number, baselinePeers: number, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await (await fetch(`${gateway}/health`)).json();
    const total = health.workers.reduce((n: number, w: any) => n + (w.participants ?? 0), 0);
    if (total - baselinePeers >= minAdded) return total - baselinePeers;
    await new Promise(r => setTimeout(r, 250));
  }
  const health = await (await fetch(`${gateway}/health`)).json();
  return health.workers.reduce((n: number, w: any) => n + (w.participants ?? 0), 0) - baselinePeers;
}

const baseline = await (await fetch(`${gateway}/health`)).json();
const baselinePids = baseline.workers.map((w: any) => w.pid);
const baselinePeers = baseline.workers.reduce((n: number, w: any) => n + (w.participants ?? 0), 0);
const baselineResources = baseline.workers.reduce(
  (n: number, w: any) => n + (w.transports ?? 0) + (w.consumers ?? 0) + (w.producers ?? 0),
  0,
);

const browser = await chromium.launch({headless: true, args: MEDIA_BROWSER_ARGS});
const context: BrowserContext = await browser.newContext({permissions: ['camera', 'microphone']});
const pages: Page[] = [];
const synths: SynthPeer[] = [];
const farm = createChildFarm();
let proxy: Awaited<ReturnType<typeof startGrantProxy>> | undefined;
const mediaRoom0 = 'load-media-0-' + randomUUID().slice(0, 8);
const curve: any[] = [];

try {
  for (let i = 0; i < browserPeers; i++) {
    const page = await context.newPage();
    pages.push(page);
    await joinBrowserMediaPeer(page, demoUrl, mediaRoom0, `browser-${i}`);
  }
  const mediaDeadline = Date.now() + 25_000;
  while (Date.now() < mediaDeadline) {
    let decoding = 0;
    for (const p of pages) {
      const stats = await p.evaluate(async () => {
        const client = 'finch' in window ? window.finch : undefined;
        if (typeof client !== 'object' || client === null || !('inboundStats' in client) || typeof client.inboundStats !== 'function') return [];
        const rows: unknown = await client.inboundStats();
        return Array.isArray(rows) ? rows : [];
      }).catch(() => []);
      if (stats.some((s) => typeof s === 'object' && s !== null && 'kind' in s && 'framesDecoded' in s && s.kind === 'video' && typeof s.framesDecoded === 'number' && s.framesDecoded > 0)) decoding++;
    }
    if (decoding === pages.length) break;
    await new Promise(r => setTimeout(r, 250));
  }

  if (hasNativeMedia) {
    proxy = await startGrantProxy(gateway, secret);
    const input = JSON.parse(readFileSync('.dev/scale-batch-6/inputs.json', 'utf8'));
    const stepsPlan = [
      {room: mediaRoom0, pubs: 4, recvs: 12, target: browserPeers + 16},
      {room: 'load-media-1-' + randomUUID().slice(0, 8), pubs: 4, recvs: 16, target: browserPeers + 36},
      {room: 'load-media-2-' + randomUUID().slice(0, 8), pubs: 4, recvs: 16, target: browserPeers + 56},
    ];
    for (const [idx, step] of stepsPlan.entries()) {
      const pub = farm.spawn('.dev/scale-batch-6/publishers', [
        '-url', proxy.url,
        '-room', step.room,
        '-n', String(step.pubs),
        '-screen-publishers', '0',
        '-q', input.q,
        '-h', input.h,
        '-f', input.f,
        '-screen', input.screen,
        '-audio', input.audio,
        '-hold', '180s',
      ]);
      await farm.waitFor(pub, `"publishersReady":${step.pubs}`, 30_000);
      farm.spawn('.dev/scale-batch-2/receivers', [
        '-url', proxy.url,
        '-room', step.room,
        '-subject-prefix', `load-r${idx}`,
        '-n', String(step.recvs),
        '-burst', '8',
        '-warmup', '2s',
        '-hold', '180s',
        '-camera-layer', '0',
        '-visible-limit', '8',
      ]);
      const actualAdded = await waitForPeerCount(step.target, baselinePeers, 35_000);
      if (actualAdded < step.target) {
        for (const [ci, c] of farm.children.entries()) {
          console.error(`CHILD[${ci}] exit=${c.exitCode}:\n${(farm.output.get(c) ?? '').slice(-1500)}`);
        }
      }
      assert.ok(actualAdded >= step.target, `Expected >= ${step.target} media peers, got ${actualAdded}`);
      const beforeCounters = await readBrowserCounters(pages);
      await new Promise(r => setTimeout(r, 3000));
      const point = await sampleCapacity(actualAdded, pages, beforeCounters);
      curve.push(point);
      assert.equal(point.status, 'ok', `Gateway degraded at ${actualAdded} real media peers`);
      assert.equal(point.frozenVideoConsumers, 0, `${point.frozenVideoConsumers} frozen video consumer(s) at ${actualAdded} peers`);
      assert.equal(point.frozenAudioConsumers, 0, `${point.frozenAudioConsumers} frozen active audio consumer(s) at ${actualAdded} peers`);
      assert.equal(point.browserVideoDecoders, pages.length, `Browser video decode stalled at ${actualAdded} peers`);
      assert.equal(point.browserAudioDecoders, pages.length, `Browser audio decode/energy stalled at ${actualAdded} peers`);
      assert.ok(point.totals.consumers >= actualAdded * 2, `Expected real RTP consumers >= ${actualAdded * 2}, got ${point.totals.consumers}`);
    }
  } else {
    const steps = (process.env.LOAD_STEPS ?? '25,50,100,150,200')
      .split(',')
      .map(s => Number(s.trim()))
      .filter(n => Number.isFinite(n) && n >= browserPeers);
    const synthRooms = Array.from({length: 10}, (_, i) => `load-room-${i}-${randomUUID().slice(0, 6)}`);
    let nextSynthIdx = 0;
    for (const target of steps) {
      const needed = target - (pages.length + synths.length);
      const batch = 25;
      for (let added = 0; added < needed; added += batch) {
        const count = Math.min(batch, needed - added);
        const chunk = await Promise.all(
          Array.from({length: count}, () => {
            const idx = nextSynthIdx++;
            return joinSynthetic(synthRooms[idx % synthRooms.length], `synth-${idx}`);
          }),
        );
        synths.push(...chunk);
      }
      const beforeCounters = await readBrowserCounters(pages);
      await new Promise(r => setTimeout(r, 1500));
      const point = await sampleCapacity(pages.length + synths.length, pages, beforeCounters);
      const totalWorkerPeers = point.workers.reduce((n: number, w: any) => n + w.participants, 0);
      assert.equal(totalWorkerPeers - baselinePeers, target, `Expected ${target} added worker peers, got ${totalWorkerPeers - baselinePeers}`);
      curve.push(point);
      assert.equal(point.status, 'ok', `Gateway degraded at ${target} peers`);
      assert.equal(point.frozenVideoConsumers, 0, `${point.frozenVideoConsumers} frozen video consumer(s) at ${target} peers`);
      assert.equal(point.frozenAudioConsumers, 0, `${point.frozenAudioConsumers} frozen active audio consumer(s) at ${target} peers`);
      assert.equal(point.browserVideoDecoders, pages.length, `Browser video decode stalled at ${target} peers`);
      assert.equal(point.browserAudioDecoders, pages.length, `Browser audio decode/energy stalled at ${target} peers`);
    }
  }
} finally {
  await farm.stopAll();
  await Promise.all(
    synths.map(async s => {
      await s.request('leave').catch(() => {});
      s.close();
    }),
  );
  for (const p of pages) {
    await p.evaluate(async () => {
      const client = 'finch' in window ? window.finch : undefined;
      if (typeof client === 'object' && client !== null && 'leave' in client && typeof client.leave === 'function') {
        await client.leave();
      }
    }).catch(() => {});
  }
  await context.close();
  await browser.close();
  proxy?.server.close();
}

let finalHealth: any;
let leaked = Number.POSITIVE_INFINITY;
for (let i = 0; i < 20; i++) {
  await new Promise(r => setTimeout(r, 500));
  finalHealth = await (await fetch(`${gateway}/health`)).json();
  leaked = finalHealth.workers.reduce(
    (n: number, w: any) => n + (w.transports ?? 0) + (w.consumers ?? 0) + (w.producers ?? 0),
    0,
  );
  if (leaked <= baselineResources && (finalHealth.pipes?.references ?? 0) === 0) break;
}

const report = {
  event: 'load_curve_complete',
  mode: hasNativeMedia ? 'real_media_webrtc' : 'browser_plus_synthetic',
  browserPeers,
  maxPeers: curve.at(-1)?.peers ?? 0,
  peakConsumers: Math.max(...curve.map(c => c.totals.consumers), 0),
  peakProducers: Math.max(...curve.map(c => c.totals.producers), 0),
  workersStable: JSON.stringify(finalHealth.workers.map((w: any) => w.pid)) === JSON.stringify(baselinePids),
  leakedNativeResources: Math.max(0, leaked - baselineResources),
  leakedPipes: finalHealth.pipes,
  finalEventLoopLagMs: finalHealth.eventLoopLagMs,
  curve,
};
if (process.env.LOAD_REPORT_PATH) {
  writeFileSync(process.env.LOAD_REPORT_PATH, JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify(report, null, 2));

assert.equal(finalHealth.status, 'ok');
assert.deepEqual(finalHealth.workers.map((w: any) => w.pid), baselinePids, 'Worker PID changed during load run');
assert.ok(
  leaked <= baselineResources,
  `Leaked native resources after load run: ${leaked - baselineResources} (total ${leaked}, baseline ${baselineResources})`,
);
assert.equal(finalHealth.pipes.references, 0, 'Leaked pipe references after load run');
assert.ok(finalHealth.eventLoopLagMs.p99 < 50, `Event loop p99 ${finalHealth.eventLoopLagMs.p99}ms >= 50ms`);
assert.ok(
  finalHealth.eventLoopLagMs.lifetimeMax < maxLifetimeLagMs,
  `Event loop lifetimeMax ${finalHealth.eventLoopLagMs.lifetimeMax}ms >= ${maxLifetimeLagMs}ms`,
);
