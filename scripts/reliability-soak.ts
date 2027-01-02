#!/usr/bin/env tsx
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {chromium, type Browser, type BrowserContext, type Page} from '@playwright/test';
import {
  connectSignaling, createBrowserTracker, createChildFarm, joinBrowserMediaPeer, leaveBrowserPeers,
  linearSlopeMbPerMin, MEDIA_BROWSER_ARGS, mint as mintGrant, openGatewayMemory, readSecret,
  readWorkerRssBytes, sampleBrowserTrackers, scrapeProcessRssBytes, spawnPionWave, startEnginePage, startGrantProxy,
  sumWorkers, waitForDrain, waitForVideoDecode, type BrowserTracker, type PionInput, type SignalPeer,
} from './reliability-harness.js';

const gateway = process.env.SOAK_GATEWAY ?? 'http://127.0.0.1:7880';
const signalUrl = gateway.replace(/^http/, 'ws') + '/signal';
const durationSec = Math.max(5, Number(process.env.SOAK_DURATION_S ?? 30));
const roomCount = Math.max(1, Number(process.env.SOAK_ROOMS ?? 15));
const peersPerRoom = Math.max(2, Number(process.env.SOAK_PEERS_PER_ROOM ?? 10));
const maxLagP99Ms = Number(process.env.SOAK_MAX_LAG_P99_MS ?? 50);
const maxLifetimeLagMs = Number(process.env.SOAK_MAX_LIFETIME_LAG_MS ?? 400);
const maxRssGrowthMb = Number(process.env.SOAK_MAX_RSS_GROWTH_MB ?? 200);
const maxHeapGrowthMb = Number(process.env.SOAK_MAX_HEAP_GROWTH_MB ?? 32);
const maxWorkerRssGrowthMb = Number(process.env.SOAK_MAX_WORKER_RSS_GROWTH_MB ?? 100);
const maxSteadyStateSlopeMbPerMin = Number(process.env.SOAK_MAX_RSS_SLOPE_MB_PER_MIN ?? 5);
const secret = readSecret();

const runMedia = process.env.SOAK_MEDIA !== '0';
const hasNativePion = runMedia && existsSync('.dev/scale-batch-6/publishers') && existsSync('.dev/scale-batch-6/inputs.json') && existsSync('.dev/scale-batch-2/receivers');
if (process.env.SOAK_REQUIRE_MEDIA === '1' && !hasNativePion) throw new Error('SOAK_REQUIRE_MEDIA=1 set, but Pion media binaries are missing');
const mediaBrowsers = runMedia ? Math.max(2, Number(process.env.SOAK_MEDIA_BROWSERS ?? (hasNativePion ? 2 : 4))) : 0;
const mediaPublishers = hasNativePion ? Math.max(2, Number(process.env.SOAK_MEDIA_PUBLISHERS ?? 4)) : 0;
const mediaReceivers = hasNativePion ? Math.max(4, Number(process.env.SOAK_MEDIA_RECEIVERS ?? 14)) : 0;

type Client = SignalPeer & {room: string; subject: string; joinedAt: number; resumeKey?: string};

async function connectPeer(room: string, subject: string): Promise<Client> {
  const peer = await connectSignaling(signalUrl);
  const grant = await mintGrant(gateway, secret, room, subject);
  const joined = await peer.request('join', {...grant, protocol: 1, signalingContinuity: 1});
  if (joined.error) throw new Error(`join failed: ${joined.error.code}`);
  const opId = randomUUID();
  const tx = await peer.request('createTransport', {direction: 'recv'}, opId);
  if (tx.error) throw new Error(`createTransport failed: ${tx.error.code}`);
  const replay = await peer.request('createTransport', {direction: 'recv'}, opId);
  assert.equal(replay.result?.id, tx.result?.id, 'opId replay mismatch during soak');
  return {...peer, room, subject, joinedAt: Date.now(), resumeKey: joined.result?.signalingResumeKey};
}

async function scrapeHealth() {
  const res = await fetch(`${gateway}/health`);
  assert.equal(res.status, 200, `/health returned ${res.status}`);
  return res.json();
}

const baselineHealth = await scrapeHealth();
const baselinePids: number[] = baselineHealth.workers.map((w: any) => w.pid);
const baseTotals = sumWorkers(baselineHealth.workers);
const baselineResources = baseTotals.transports + baseTotals.consumers + baseTotals.producers;
const gatewayMemory = await openGatewayMemory(gateway);
const baselineMemory = await gatewayMemory.read();
const postGc = baselineMemory.heapUsedBytes !== null;
const baselineRss = baselineMemory.rssBytes;
const baselineWorkerRss = readWorkerRssBytes(baselinePids);
const startedAt = Date.now();
const warmupMs = Math.min(30_000, Math.floor(durationSec * 1000 * 0.25));
const gatewaySampleMs = postGc ? Math.min(60_000, Math.max(10_000, Math.floor((durationSec * 1000) / 10))) : 0;
let lastGatewaySampleAt = 0;
const gatewayRssSeries: {tMs: number; bytes: number}[] = [];
const workerRssSeries: {tMs: number; bytes: number}[] = [];
console.log(JSON.stringify({
  event: 'soak_start', durationSec, roomCount, peersPerRoom,
  mediaBearingPeers: mediaBrowsers + mediaPublishers + mediaReceivers,
  targetPeers: roomCount * peersPerRoom + mediaBrowsers + mediaPublishers + mediaReceivers,
  workers: baselinePids.length, baselineRssMb: Math.round(baselineRss / 1024 / 1024), baselineWorkerRssMb: Math.round(baselineWorkerRss / 1024 / 1024),
}));

const rooms = Array.from({length: roomCount}, (_, i) => `soak-${i}-${randomUUID().slice(0, 8)}`);
const active: Client[] = [];
const farm = createChildFarm();
let proxy: Awaited<ReturnType<typeof startGrantProxy>> | undefined;
let browser: Browser | undefined;
let context: BrowserContext | undefined;
let enginePage: Awaited<ReturnType<typeof startEnginePage>> | undefined;
const pages: Page[] = [];
const mediaTrackers: BrowserTracker[] = [];
let joins = 0, leaves = 0, kicks = 0, maxLagObserved = 0, maxRssObserved = baselineRss, peakConsumers = 0, peakProducers = 0;

try {
  let mediaRoom = '', mediaInput: PionInput | undefined, lastMediaWaveAt = 0, mediaWave = 0;
  const startMediaWave = async () => {
    if (!proxy || !mediaInput) return;
    mediaWave++; lastMediaWaveAt = Date.now();
    await spawnPionWave(farm, proxy.url, mediaRoom, mediaInput, mediaPublishers, mediaReceivers, `soak-w${mediaWave}-rx`, `${Math.min(240, durationSec + 60)}s`);
  };
  if (runMedia) {
    mediaRoom = 'soak-media-' + randomUUID().slice(0, 8);
    enginePage = await startEnginePage();
    browser = await chromium.launch({headless: true, args: MEDIA_BROWSER_ARGS});
    context = await browser.newContext({permissions: ['camera', 'microphone']});
    for (let i = 0; i < mediaBrowsers; i++) {
      const page = await context.newPage();
      pages.push(page); mediaTrackers.push(createBrowserTracker());
      await joinBrowserMediaPeer(page, `${enginePage.url}?recovery=1`, mediaRoom, `soak-browser-${i}`);
    }
    if (hasNativePion) {
      proxy = await startGrantProxy(gateway, secret);
      mediaInput = JSON.parse(readFileSync('.dev/scale-batch-6/inputs.json', 'utf8'));
      await startMediaWave();
    }
    await waitForVideoDecode(pages, 20_000);
    await sampleBrowserTrackers(pages, mediaTrackers);
  }

  const targets = rooms.flatMap(room => Array.from({length: peersPerRoom}, (_, p) => ({room, subject: `p-${p}`})));
  for (let i = 0; i < targets.length; i += 25) {
    const chunk = await Promise.all(targets.slice(i, i + 25).map(t => connectPeer(t.room, t.subject)));
    active.push(...chunk); joins += chunk.length;
  }

  const endAt = Date.now() + durationSec * 1000;
  let lastMediaSampleAt = Date.now(), iter = 0;
  while (Date.now() < endAt) {
    iter++;
    if (hasNativePion && Date.now() - lastMediaWaveAt >= 210_000) {
      await farm.stop(farm.children.splice(0, farm.children.length));
      await startMediaWave();
    }
    active.sort((a, b) => a.joinedAt - b.joinedAt);
    const leaving = active.splice(0, Math.max(2, Math.floor(active.length * 0.1)));
    await Promise.all(leaving.map(async c => { await c.request('leave').catch(() => {}); c.close(); leaves++; }));
    const replacements = await Promise.all(leaving.map(c => connectPeer(c.room, `${c.subject.replace(/-[rk]\d+$/, '')}-r${iter}`)));
    active.push(...replacements); joins += replacements.length;

    const victim = active.shift();
    if (victim) {
      const res = await fetch(`${gateway}/v1/moderation`, {
        method: 'POST', headers: {authorization: `Bearer ${secret}`},
        body: JSON.stringify({kind: 'remove_participant', room: victim.room, subject: victim.subject, operation_id: `soak-kick-${randomUUID()}`}),
      });
      assert.equal(res.status, 200);
      victim.close(); kicks++;
      active.push(await connectPeer(victim.room, `${victim.subject.replace(/-[rk]\d+$/, '')}-k${iter}`));
      joins++;
    }

    const h = await scrapeHealth();
    assert.equal(h.status, 'ok', `Gateway degraded during soak: ${h.status}`);
    assert.deepEqual(h.workers.map((w: any) => w.pid), baselinePids, 'Worker PID changed during soak');
    const totals = sumWorkers(h.workers);
    maxLagObserved = Math.max(maxLagObserved, h.eventLoopLagMs?.p99 ?? 0);
    peakConsumers = Math.max(peakConsumers, totals.consumers);
    peakProducers = Math.max(peakProducers, totals.producers);
    const rss = await scrapeProcessRssBytes(gateway);
    maxRssObserved = Math.max(maxRssObserved, rss);
    const nowMs = Date.now();
    if (nowMs - startedAt >= warmupMs) {
      workerRssSeries.push({tMs: nowMs, bytes: readWorkerRssBytes(baselinePids)});
      if (nowMs - lastGatewaySampleAt >= gatewaySampleMs) {
        gatewayRssSeries.push({tMs: nowMs, bytes: postGc ? (await gatewayMemory.read()).rssBytes : rss});
        lastGatewaySampleAt = nowMs;
      }
    }
    if (pages.length > 0 && nowMs - lastMediaSampleAt >= 5000) {
      await sampleBrowserTrackers(pages, mediaTrackers);
      lastMediaSampleAt = nowMs;
    }
    await new Promise(r => setTimeout(r, 500));
  }

  if (pages.length > 0) {
    if (Date.now() - lastMediaSampleAt < 2000) await new Promise(r => setTimeout(r, 2000));
    await sampleBrowserTrackers(pages, mediaTrackers);
    const minExpectedVideo = mediaBrowsers - 1 + mediaPublishers;
    for (let i = 0; i < pages.length; i++) {
      const t = mediaTrackers[i];
      const pv = [...t.video.entries()].filter(([, c]) => c.seen >= 1);
      const pa = [...t.audio.entries()].filter(([, c]) => c.seen >= 1);
      assert.ok(pv.length >= minExpectedVideo && t.videoFramesDelta > 0 && t.videoProgress >= 1, `Browser ${i} video failed`);
      for (const [cid, c] of pv) {
        assert.ok(c.progress >= 1 && c.deltaA > 0, `Browser ${i} video consumer ${cid} froze`);
        assert.ok(c.maxStalls <= 1, `Browser ${i} video consumer ${cid} sustained freeze (${c.maxStalls})`);
      }
      assert.ok(pa.length >= 1 && t.audioPacketsDelta > 0 && t.audioEnergyDelta > 0 && t.audioProgress >= 1, `Browser ${i} audio failed`);
      for (const [cid, c] of pa) {
        assert.ok(c.progress >= 1 && c.deltaA > 0 && c.deltaB > 0, `Browser ${i} audio consumer ${cid} froze`);
        assert.ok(c.maxStalls <= 1, `Browser ${i} audio consumer ${cid} sustained stall (${c.maxStalls})`);
      }
      assert.ok(t.maxVideoStalls <= 1, `Browser ${i} page-level video freeze (${t.maxVideoStalls})`);
      assert.ok(t.maxAudioStalls <= 1, `Browser ${i} page-level audio stall (${t.maxAudioStalls})`);
    }
  }
} finally {
  await farm.stopAll();
  await Promise.all(active.map(async c => { await c.request('leave').catch(() => {}); c.close(); leaves++; }));
  await leaveBrowserPeers(pages);
  if (context) await context.close();
  if (browser) await browser.close();
  await enginePage?.stop();
  proxy?.server.close();
}

const {health: finalHealth, leaked: totalLeaked} = await waitForDrain(gateway, baselineResources);
const finalMemory = await gatewayMemory.read();
await gatewayMemory.close();
const finalRss = finalMemory.rssBytes;
const heapMb = (m: typeof finalMemory) => (m.heapUsedBytes === null ? null : Math.round(m.heapUsedBytes / 1024 / 1024));
const finalWorkerRss = readWorkerRssBytes(baselinePids);
const rssGrowthMb = Math.round((finalRss - baselineRss) / 1024 / 1024);
const workerRssGrowthMb = Math.round((finalWorkerRss - baselineWorkerRss) / 1024 / 1024);
const steadyStateRssSlopeMbPerMin = linearSlopeMbPerMin(gatewayRssSeries);
const steadyStateWorkerRssSlopeMbPerMin = linearSlopeMbPerMin(workerRssSeries);
const peakWorkerRssMb = Math.round(Math.max(baselineWorkerRss, finalWorkerRss, ...workerRssSeries.map(s => s.bytes)) / 1024 / 1024);

const summary = {
  event: 'soak_complete', durationSec, mediaBearingPeers: mediaBrowsers + mediaPublishers + mediaReceivers,
  peakConsumers, peakProducers, joins, leaves, kicks, status: finalHealth.status,
  workersStable: JSON.stringify(finalHealth.workers.map((w: any) => w.pid)) === JSON.stringify(baselinePids),
  leakedNativeResources: Math.max(0, totalLeaked - baselineResources), leakedPipes: finalHealth.pipes,
  eventLoopLagMs: finalHealth.eventLoopLagMs, maxObservedLagP99Ms: maxLagObserved,
  memoryMode: postGc ? 'post_gc' : 'raw', baselineHeapMb: heapMb(baselineMemory), finalHeapMb: heapMb(finalMemory),
  baselineRssMb: Math.round(baselineRss / 1024 / 1024), peakRssMb: Math.round(maxRssObserved / 1024 / 1024),
  finalRssMb: Math.round(finalRss / 1024 / 1024), rssGrowthMb, steadyStateRssSlopeMbPerMin,
  baselineWorkerRssMb: Math.round(baselineWorkerRss / 1024 / 1024), peakWorkerRssMb,
  finalWorkerRssMb: Math.round(finalWorkerRss / 1024 / 1024), workerRssGrowthMb, steadyStateWorkerRssSlopeMbPerMin,
  steadyStateSamples: gatewayRssSeries.length,
  browserMediaProgress: mediaTrackers.map((t, i) => {
    const pv = [...t.video.values()].filter(c => c.seen >= 1), pa = [...t.audio.values()].filter(c => c.seen >= 1);
    return {
      browser: i, trackedVideoConsumers: pv.length, frozenVideoConsumers: pv.filter(c => c.progress === 0 || c.maxStalls > 1).length,
      maxPerConsumerVideoStalls: pv.reduce((m, c) => Math.max(m, c.maxStalls), 0),
      trackedAudioConsumers: pa.length, frozenAudioConsumers: pa.filter(c => c.progress === 0 || c.maxStalls > 1).length,
      maxPerConsumerAudioStalls: pa.reduce((m, c) => Math.max(m, c.maxStalls), 0),
      videoFramesDelta: t.videoFramesDelta, videoProgressSamples: t.videoProgress, maxConsecutiveVideoStalls: t.maxVideoStalls,
      audioPacketsDelta: t.audioPacketsDelta, audioEnergyDelta: Math.round(t.audioEnergyDelta * 10000) / 10000,
      audioProgressSamples: t.audioProgress, maxConsecutiveAudioStalls: t.maxAudioStalls,
    };
  }),
};
if (process.env.SOAK_REPORT_PATH) writeFileSync(process.env.SOAK_REPORT_PATH, JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));

assert.equal(finalHealth.status, 'ok');
assert.equal(summary.workersStable, true, 'Worker replacements occurred during soak');
assert.ok(totalLeaked <= baselineResources, `Leaked native resources after soak: ${totalLeaked - baselineResources}`);
assert.equal(finalHealth.pipes.references, 0, 'Leaked pipe references after soak');
assert.ok(finalHealth.eventLoopLagMs.p99 < maxLagP99Ms, `Event loop p99 ${finalHealth.eventLoopLagMs.p99}ms >= ${maxLagP99Ms}ms`);
assert.ok(finalHealth.eventLoopLagMs.lifetimeMax < maxLifetimeLagMs, `Event loop lifetimeMax ${finalHealth.eventLoopLagMs.lifetimeMax}ms >= ${maxLifetimeLagMs}ms`);
assert.ok(rssGrowthMb < maxRssGrowthMb, `RSS grew by ${rssGrowthMb} MiB >= ${maxRssGrowthMb} MiB`);
if (postGc) assert.ok(heapMb(finalMemory)! - heapMb(baselineMemory)! < maxHeapGrowthMb, `Retained heap grew >= ${maxHeapGrowthMb} MiB`);
assert.ok(workerRssGrowthMb < maxWorkerRssGrowthMb, `Worker RSS grew by ${workerRssGrowthMb} MiB >= ${maxWorkerRssGrowthMb} MiB`);
if (durationSec >= 120) {
  assert.ok(steadyStateRssSlopeMbPerMin < maxSteadyStateSlopeMbPerMin, `Gateway RSS slope ${steadyStateRssSlopeMbPerMin} >= ${maxSteadyStateSlopeMbPerMin}`);
  assert.ok(steadyStateWorkerRssSlopeMbPerMin < maxSteadyStateSlopeMbPerMin, `Worker RSS slope ${steadyStateWorkerRssSlopeMbPerMin} >= ${maxSteadyStateSlopeMbPerMin}`);
}
