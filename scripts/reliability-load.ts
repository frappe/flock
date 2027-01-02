#!/usr/bin/env tsx
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {chromium, type BrowserContext, type Page} from '@playwright/test';
import {
  connectSignaling, createBrowserTracker, createChildFarm, joinBrowserMediaPeer, leaveBrowserPeers,
  MEDIA_BROWSER_ARGS, mint as mintGrant, readSecret, sampleBrowserTrackers, scrapeProcessRssBytes,
  spawnPionWave, startEnginePage, startGrantProxy, sumWorkers, waitForDrain, waitForVideoDecode, type SignalPeer,
} from './reliability-harness.js';

const gateway = process.env.LOAD_GATEWAY ?? 'http://127.0.0.1:7880';
const signalUrl = gateway.replace(/^http/, 'ws') + '/signal';
const secret = readSecret();

const hasNativeMedia =
  process.env.LOAD_FORCE_SYNTHETIC !== '1' &&
  existsSync('.dev/scale-batch-6/publishers') &&
  existsSync('.dev/scale-batch-6/inputs.json') &&
  existsSync('.dev/scale-batch-2/receivers');
if (process.env.LOAD_REQUIRE_MEDIA === '1' && !hasNativeMedia) {
  throw new Error('LOAD_REQUIRE_MEDIA=1 set, but Pion media binaries are missing');
}

const browserPeers = Math.max(2, Number(process.env.LOAD_BROWSERS ?? (hasNativeMedia ? 4 : 6)));
const maxLifetimeLagMs = Number(process.env.LOAD_MAX_LIFETIME_LAG_MS ?? 400);

async function joinSynthetic(room: string, subject: string): Promise<SignalPeer> {
  const peer = await connectSignaling(signalUrl);
  const grant = await mintGrant(gateway, secret, room, subject);
  const joined = await peer.request('join', {...grant, protocol: 1, signalingContinuity: 1});
  if (joined.error) throw new Error(`join failed: ${joined.error.code}`);
  const tx = await peer.request('createTransport', {direction: 'recv'});
  if (tx.error) throw new Error(`createTransport failed: ${tx.error.code}`);
  return peer;
}

async function sampleCapacity(peerTarget: number, pages: Page[], waitMs: number) {
  const trackers = pages.map(() => createBrowserTracker());
  await sampleBrowserTrackers(pages, trackers);
  await new Promise(r => setTimeout(r, waitMs));
  const media = await sampleBrowserTrackers(pages, trackers, {promoteNewAudio: true});
  const health = await (await fetch(`${gateway}/health`)).json();
  const gatewayRssMb = Math.round((await scrapeProcessRssBytes(gateway)) / 1024 / 1024) || null;
  const totals = sumWorkers(health.workers);
  return {
    peers: peerTarget, status: health.status, gatewayRssMb, eventLoopLagMs: health.eventLoopLagMs,
    ...media, totals,
    workers: health.workers.map((w: any) => ({
      index: w.index, participants: w.participants, transports: w.transports, consumers: w.consumers, producers: w.producers,
      cpuPercent: w.cpu?.percent === null ? null : Math.round(w.cpu.percent * 10) / 10,
      maxRssMb: w.maxRssKiB ? Math.round(w.maxRssKiB / 1024) : null,
    })),
  };
}

function assertPointHealthy(point: Awaited<ReturnType<typeof sampleCapacity>>, pagesCount: number, label: number) {
  assert.equal(point.status, 'ok', `Gateway degraded at ${label} peers`);
  assert.equal(point.frozenVideoConsumers, 0, `${point.frozenVideoConsumers} frozen video consumer(s) at ${label} peers`);
  assert.equal(point.frozenAudioConsumers, 0, `${point.frozenAudioConsumers} frozen active audio consumer(s) at ${label} peers`);
  assert.equal(point.browserVideoDecoders, pagesCount, `Browser video decode stalled at ${label} peers`);
  assert.equal(point.browserAudioDecoders, pagesCount, `Browser audio decode/energy stalled at ${label} peers`);
}

async function waitForPeerCount(minAdded: number, baselinePeers: number, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await (await fetch(`${gateway}/health`)).json();
    const added = sumWorkers(health.workers).participants - baselinePeers;
    if (added >= minAdded) return added;
    await new Promise(r => setTimeout(r, 250));
  }
  const health = await (await fetch(`${gateway}/health`)).json();
  return sumWorkers(health.workers).participants - baselinePeers;
}

const baseline = await (await fetch(`${gateway}/health`)).json();
const baselinePids = baseline.workers.map((w: any) => w.pid);
const baseTotals = sumWorkers(baseline.workers);
const baselinePeers = baseTotals.participants;
const baselineResources = baseTotals.transports + baseTotals.consumers + baseTotals.producers;

const enginePage = await startEnginePage();
const browser = await chromium.launch({headless: true, args: MEDIA_BROWSER_ARGS});
const context: BrowserContext = await browser.newContext({permissions: ['camera', 'microphone']});
const pages: Page[] = [];
const synths: SignalPeer[] = [];
const farm = createChildFarm();
let proxy: Awaited<ReturnType<typeof startGrantProxy>> | undefined;
const mediaRoom0 = 'load-media-0-' + randomUUID().slice(0, 8);
const curve: Awaited<ReturnType<typeof sampleCapacity>>[] = [];

try {
  for (let i = 0; i < browserPeers; i++) {
    const page = await context.newPage();
    pages.push(page);
    await joinBrowserMediaPeer(page, enginePage.url, mediaRoom0, `browser-${i}`);
  }
  await waitForVideoDecode(pages, 25_000);

  if (hasNativeMedia) {
    proxy = await startGrantProxy(gateway, secret);
    const input = JSON.parse(readFileSync('.dev/scale-batch-6/inputs.json', 'utf8'));
    const stepsPlan = [
      {room: mediaRoom0, pubs: 4, recvs: 12, target: browserPeers + 16},
      {room: 'load-media-1-' + randomUUID().slice(0, 8), pubs: 4, recvs: 16, target: browserPeers + 36},
      {room: 'load-media-2-' + randomUUID().slice(0, 8), pubs: 4, recvs: 16, target: browserPeers + 56},
    ];
    for (const [idx, step] of stepsPlan.entries()) {
      await spawnPionWave(farm, proxy.url, step.room, input, step.pubs, step.recvs, `load-r${idx}`, '180s');
      const actualAdded = await waitForPeerCount(step.target, baselinePeers, 35_000);
      if (actualAdded < step.target) {
        for (const [ci, c] of farm.children.entries()) console.error(`CHILD[${ci}] exit=${c.exitCode}:\n${(farm.output.get(c) ?? '').slice(-1500)}`);
      }
      assert.ok(actualAdded >= step.target, `Expected >= ${step.target} media peers, got ${actualAdded}`);
      const point = await sampleCapacity(actualAdded, pages, 3000);
      curve.push(point);
      assertPointHealthy(point, pages.length, actualAdded);
      assert.ok(point.totals.consumers >= actualAdded * 2, `Expected real RTP consumers >= ${actualAdded * 2}, got ${point.totals.consumers}`);
    }
  } else {
    const steps = (process.env.LOAD_STEPS ?? '25,50,100,150,200').split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n >= browserPeers);
    const synthRooms = Array.from({length: 10}, (_, i) => `load-room-${i}-${randomUUID().slice(0, 6)}`);
    let nextSynthIdx = 0;
    for (const target of steps) {
      const needed = target - (pages.length + synths.length);
      for (let added = 0; added < needed; added += 25) {
        const count = Math.min(25, needed - added);
        synths.push(...await Promise.all(Array.from({length: count}, () => { const idx = nextSynthIdx++; return joinSynthetic(synthRooms[idx % synthRooms.length], `synth-${idx}`); })));
      }
      const point = await sampleCapacity(pages.length + synths.length, pages, 1500);
      const addedPeers = point.workers.reduce((n: number, w: any) => n + w.participants, 0) - baselinePeers;
      assert.equal(addedPeers, target, `Expected ${target} added worker peers, got ${addedPeers}`);
      curve.push(point);
      assertPointHealthy(point, pages.length, target);
    }
  }
} finally {
  await farm.stopAll();
  await Promise.all(synths.map(async s => { await s.request('leave').catch(() => {}); s.close(); }));
  await leaveBrowserPeers(pages);
  await context.close();
  await browser.close();
  await enginePage.stop();
  proxy?.server.close();
}

const {health: finalHealth, leaked} = await waitForDrain(gateway, baselineResources);
const report = {
  event: 'load_curve_complete', mode: hasNativeMedia ? 'real_media_webrtc' : 'browser_plus_synthetic',
  browserPeers, maxPeers: curve.at(-1)?.peers ?? 0,
  peakConsumers: Math.max(...curve.map(c => c.totals.consumers), 0),
  peakProducers: Math.max(...curve.map(c => c.totals.producers), 0),
  workersStable: JSON.stringify(finalHealth.workers.map((w: any) => w.pid)) === JSON.stringify(baselinePids),
  leakedNativeResources: Math.max(0, leaked - baselineResources),
  leakedPipes: finalHealth.pipes, finalEventLoopLagMs: finalHealth.eventLoopLagMs, curve,
};
if (process.env.LOAD_REPORT_PATH) writeFileSync(process.env.LOAD_REPORT_PATH, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));

assert.equal(finalHealth.status, 'ok');
assert.deepEqual(finalHealth.workers.map((w: any) => w.pid), baselinePids, 'Worker PID changed during load run');
assert.ok(leaked <= baselineResources, `Leaked native resources after load run: ${leaked - baselineResources}`);
assert.equal(finalHealth.pipes.references, 0, 'Leaked pipe references after load run');
assert.ok(finalHealth.eventLoopLagMs.p99 < 50, `Event loop p99 ${finalHealth.eventLoopLagMs.p99}ms >= 50ms`);
assert.ok(finalHealth.eventLoopLagMs.lifetimeMax < maxLifetimeLagMs, `Event loop lifetimeMax ${finalHealth.eventLoopLagMs.lifetimeMax}ms >= ${maxLifetimeLagMs}ms`);
