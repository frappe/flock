#!/usr/bin/env tsx
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {chromium, type Browser, type BrowserContext, type Page} from '@playwright/test';
import {
  connectSignaling,
  createChildFarm,
  joinBrowserMediaPeer,
  linearSlopeMbPerMin,
  MEDIA_BROWSER_ARGS,
  mint as mintGrant,
  openGatewayInspector,
  readGatewayPid,
  readSecret,
  readWorkerRssBytes,
  scrapeProcessRssBytes,
  startGrantProxy,
  type GatewayMemory,
  type SignalPeer,
} from './reliability-harness.js';

const gateway = process.env.SOAK_GATEWAY ?? 'http://127.0.0.1:7880';
const demoUrl = process.env.SOAK_DEMO_URL ?? 'http://127.0.0.1:7881';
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

const requireMedia = process.env.SOAK_REQUIRE_MEDIA === '1';
const runMedia = process.env.SOAK_MEDIA !== '0';
const hasNativePion =
  runMedia &&
  existsSync('.dev/scale-batch-6/publishers') &&
  existsSync('.dev/scale-batch-6/inputs.json') &&
  existsSync('.dev/scale-batch-2/receivers');
if (requireMedia && !hasNativePion) {
  throw new Error('SOAK_REQUIRE_MEDIA=1 set, but Pion media binaries (.dev/scale-batch-6/publishers, .dev/scale-batch-2/receivers) are missing');
}
const mediaBrowsers = runMedia ? Math.max(2, Number(process.env.SOAK_MEDIA_BROWSERS ?? (hasNativePion ? 2 : 4))) : 0;
const mediaPublishers = hasNativePion ? Math.max(2, Number(process.env.SOAK_MEDIA_PUBLISHERS ?? 4)) : 0;
const mediaReceivers = hasNativePion ? Math.max(4, Number(process.env.SOAK_MEDIA_RECEIVERS ?? 14)) : 0;

type Client = SignalPeer & {
  room: string;
  subject: string;
  joinedAt: number;
  resumeKey?: string;
};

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
  return {
    ws: peer.ws,
    request: peer.request,
    close: peer.close,
    room,
    subject,
    joinedAt: Date.now(),
    resumeKey: joined.result?.signalingResumeKey,
  };
}

async function scrapeHealth() {
  const res = await fetch(`${gateway}/health`);
  assert.equal(res.status, 200, `/health returned ${res.status}`);
  return res.json();
}

const baselineHealth = await scrapeHealth();
const baselinePids: number[] = baselineHealth.workers.map((w: any) => w.pid);
const baselineResources = baselineHealth.workers.reduce(
  (acc: number, w: any) => acc + (w.transports ?? 0) + (w.consumers ?? 0) + (w.producers ?? 0),
  0,
);
const gatewayPid = readGatewayPid();
const inspector = gatewayPid === undefined ? undefined : await openGatewayInspector(gatewayPid);
const memoryMode = inspector ? 'post_gc' : 'raw';
const gatewayMemory = async (): Promise<GatewayMemory> =>
  inspector ? inspector.collect() : {rssBytes: await scrapeProcessRssBytes(gateway), heapUsedBytes: 0};
const baselineMemory = await gatewayMemory();
const baselineRss = baselineMemory.rssBytes;
const baselineWorkerRss = readWorkerRssBytes(baselinePids);
const startedAt = Date.now();
const warmupMs = Math.min(30_000, Math.floor(durationSec * 1000 * 0.25));
const gatewaySampleMs = inspector ? Math.min(60_000, Math.max(10_000, Math.floor((durationSec * 1000) / 10))) : 0;
let lastGatewaySampleAt = 0;
const gatewayRssSeries: {tMs: number; bytes: number}[] = [];
const workerRssSeries: {tMs: number; bytes: number}[] = [];
console.log(
  JSON.stringify({
    event: 'soak_start',
    durationSec,
    roomCount,
    peersPerRoom,
    mediaBearingPeers: mediaBrowsers + mediaPublishers + mediaReceivers,
    targetPeers: roomCount * peersPerRoom + mediaBrowsers + mediaPublishers + mediaReceivers,
    workers: baselinePids.length,
    baselineRssMb: Math.round(baselineRss / 1024 / 1024),
    baselineWorkerRssMb: Math.round(baselineWorkerRss / 1024 / 1024),
  }),
);

const rooms = Array.from({length: roomCount}, (_, i) => `soak-${i}-${randomUUID().slice(0, 8)}`);
const active: Client[] = [];
const farm = createChildFarm();
let proxy: Awaited<ReturnType<typeof startGrantProxy>> | undefined;
let browser: Browser | undefined;
let context: BrowserContext | undefined;
const pages: Page[] = [];
let joins = 0;
let leaves = 0;
let kicks = 0;
let maxLagObserved = 0;
let maxRssObserved = baselineRss;
let peakConsumers = 0;
let peakProducers = 0;

type ConsumerProgress = {
  prevFrames: number;
  seenSamples: number;
  progressSamples: number;
  consecutiveStalls: number;
  maxConsecutiveStalls: number;
  totalFramesDelta: number;
};

type AudioConsumerProgress = {
  prevPackets: number;
  prevEnergy: number;
  seenSamples: number;
  progressSamples: number;
  consecutiveStalls: number;
  maxConsecutiveStalls: number;
  totalPacketsDelta: number;
  totalEnergyDelta: number;
};

type BrowserMediaTracker = {
  videoConsumers: Map<string, ConsumerProgress>;
  activeVideoIds: Set<string>;
  audioConsumers: Map<string, AudioConsumerProgress>;
  activeAudioIds: Set<string>;
  initialized: boolean;
  totalVideoFramesDelta: number;
  totalAudioPacketsDelta: number;
  totalAudioEnergyDelta: number;
  videoProgressSamples: number;
  audioProgressSamples: number;
  consecutiveVideoStalls: number;
  consecutiveAudioStalls: number;
  maxConsecutiveVideoStalls: number;
  maxConsecutiveAudioStalls: number;
};
const mediaTrackers: BrowserMediaTracker[] = [];

async function sampleBrowserMediaProgress() {
  for (let i = 0; i < pages.length; i++) {
    const tracker = mediaTrackers[i];
    type InboundRow = {consumerId?: unknown; statsId?: unknown; producerId?: unknown; kind?: unknown; framesDecoded?: unknown; packetsReceived?: unknown; totalAudioEnergy?: unknown; active?: unknown};
    const stats: InboundRow[] = await pages[i].evaluate(async () => {
      const client = 'finch' in window ? window.finch : undefined;
      if (typeof client !== 'object' || client === null || !('inboundStats' in client) || typeof client.inboundStats !== 'function') return [];
      const rows: unknown = await client.inboundStats();
      return Array.isArray(rows) ? rows : [];
    }).catch(() => []);
    let videoDelta = 0;
    let audioPacketsDelta = 0;
    let audioEnergyDelta = 0;
    const currentVideoIds = new Set<string>();
    const currentAudioIds = new Set<string>();
    for (const s of stats) {
      const key = String(s.consumerId ?? s.statsId ?? s.producerId);
      if (s.kind === 'video') {
        const frames = Number(s.framesDecoded ?? 0);
        currentVideoIds.add(key);
        const existing = tracker.videoConsumers.get(key);
        if (existing && tracker.activeVideoIds.has(key)) {
          const d = frames - existing.prevFrames;
          existing.seenSamples++;
          if (d > 0) {
            existing.totalFramesDelta += d;
            existing.progressSamples++;
            existing.consecutiveStalls = 0;
            videoDelta += d;
          } else {
            existing.consecutiveStalls++;
            existing.maxConsecutiveStalls = Math.max(existing.maxConsecutiveStalls, existing.consecutiveStalls);
          }
          existing.prevFrames = frames;
        } else {
          tracker.videoConsumers.set(key, {
            prevFrames: frames,
            seenSamples: existing?.seenSamples ?? 0,
            progressSamples: existing?.progressSamples ?? 0,
            consecutiveStalls: 0,
            maxConsecutiveStalls: existing?.maxConsecutiveStalls ?? 0,
            totalFramesDelta: existing?.totalFramesDelta ?? 0,
          });
        }
      } else if (s.kind === 'audio') {
        const pkts = Number(s.packetsReceived ?? 0);
        const energy = Number(s.totalAudioEnergy ?? 0);
        const isActive = s.active !== false;
        const existing = tracker.audioConsumers.get(key);
        if (isActive) {
          currentAudioIds.add(key);
          if (existing && tracker.activeAudioIds.has(key)) {
            const dp = pkts - existing.prevPackets;
            const de = energy - existing.prevEnergy;
            existing.seenSamples++;
            if (dp > 0 && de > 0) {
              existing.totalPacketsDelta += dp;
              existing.totalEnergyDelta += de;
              existing.progressSamples++;
              existing.consecutiveStalls = 0;
              audioPacketsDelta += dp;
              audioEnergyDelta += de;
            } else {
              existing.consecutiveStalls++;
              existing.maxConsecutiveStalls = Math.max(existing.maxConsecutiveStalls, existing.consecutiveStalls);
            }
            existing.prevPackets = pkts;
            existing.prevEnergy = energy;
          } else {
            const dp = existing ? pkts - existing.prevPackets : pkts;
            const de = existing ? energy - existing.prevEnergy : energy;
            const promotedProgress = existing !== undefined && dp > 0 && de > 0;
            if (promotedProgress) {
              audioPacketsDelta += dp;
              audioEnergyDelta += de;
            }
            tracker.audioConsumers.set(key, {
              prevPackets: pkts,
              prevEnergy: energy,
              seenSamples: (existing?.seenSamples ?? 0) + (promotedProgress ? 1 : 0),
              progressSamples: (existing?.progressSamples ?? 0) + (promotedProgress ? 1 : 0),
              consecutiveStalls: 0,
              maxConsecutiveStalls: existing?.maxConsecutiveStalls ?? 0,
              totalPacketsDelta: (existing?.totalPacketsDelta ?? 0) + (promotedProgress ? dp : 0),
              totalEnergyDelta: (existing?.totalEnergyDelta ?? 0) + (promotedProgress ? de : 0),
            });
          }
        } else if (existing) {
          existing.prevPackets = pkts;
          existing.prevEnergy = energy;
          existing.consecutiveStalls = 0;
        } else {
          tracker.audioConsumers.set(key, {
            prevPackets: pkts,
            prevEnergy: energy,
            seenSamples: 0,
            progressSamples: 0,
            consecutiveStalls: 0,
            maxConsecutiveStalls: 0,
            totalPacketsDelta: 0,
            totalEnergyDelta: 0,
          });
        }
      }
    }
    tracker.activeVideoIds = currentVideoIds;
    tracker.activeAudioIds = currentAudioIds;
    if (!tracker.initialized) {
      tracker.initialized = true;
      continue;
    }
    tracker.totalVideoFramesDelta += videoDelta;
    tracker.totalAudioPacketsDelta += audioPacketsDelta;
    tracker.totalAudioEnergyDelta += audioEnergyDelta;
    if (videoDelta > 0) {
      tracker.videoProgressSamples++;
      tracker.consecutiveVideoStalls = 0;
    } else {
      tracker.consecutiveVideoStalls++;
      tracker.maxConsecutiveVideoStalls = Math.max(tracker.maxConsecutiveVideoStalls, tracker.consecutiveVideoStalls);
    }
    if (audioPacketsDelta > 0 && audioEnergyDelta > 0) {
      tracker.audioProgressSamples++;
      tracker.consecutiveAudioStalls = 0;
    } else {
      tracker.consecutiveAudioStalls++;
      tracker.maxConsecutiveAudioStalls = Math.max(tracker.maxConsecutiveAudioStalls, tracker.consecutiveAudioStalls);
    }
  }
}

try {
  let mediaRoom = '';
  let mediaInput: any;
  let lastMediaWaveAt = 0;
  let mediaWave = 0;
  async function stopMediaChildren() {
    await farm.stop(farm.children.splice(0, farm.children.length));
  }
  async function startMediaWave() {
    if (!proxy || !mediaInput) return;
    mediaWave++;
    lastMediaWaveAt = Date.now();
    const holdArg = `${Math.min(240, durationSec + 60)}s`;
    const pub = farm.spawn('.dev/scale-batch-6/publishers', [
      '-url', proxy.url,
      '-room', mediaRoom,
      '-n', String(mediaPublishers),
      '-screen-publishers', '0',
      '-q', mediaInput.q,
      '-h', mediaInput.h,
      '-f', mediaInput.f,
      '-screen', mediaInput.screen,
      '-audio', mediaInput.audio,
      '-hold', holdArg,
    ]);
    await farm.waitFor(pub, `"publishersReady":${mediaPublishers}`, 30_000);
    farm.spawn('.dev/scale-batch-2/receivers', [
      '-url', proxy.url,
      '-room', mediaRoom,
      '-subject-prefix', `soak-w${mediaWave}-rx`,
      '-n', String(mediaReceivers),
      '-burst', '8',
      '-warmup', '2s',
      '-hold', holdArg,
      '-camera-layer', '0',
      '-visible-limit', '8',
    ]);
  }
  if (runMedia) {
    mediaRoom = 'soak-media-' + randomUUID().slice(0, 8);
    browser = await chromium.launch({headless: true, args: MEDIA_BROWSER_ARGS});
    context = await browser.newContext({permissions: ['camera', 'microphone']});
    for (let i = 0; i < mediaBrowsers; i++) {
      const page = await context.newPage();
      pages.push(page);
      mediaTrackers.push({
        videoConsumers: new Map(),
        activeVideoIds: new Set(),
        audioConsumers: new Map(),
        activeAudioIds: new Set(),
        initialized: false,
        totalVideoFramesDelta: 0,
        totalAudioPacketsDelta: 0,
        totalAudioEnergyDelta: 0,
        videoProgressSamples: 0,
        audioProgressSamples: 0,
        consecutiveVideoStalls: 0,
        consecutiveAudioStalls: 0,
        maxConsecutiveVideoStalls: 0,
        maxConsecutiveAudioStalls: 0,
      });
      await joinBrowserMediaPeer(page, `${demoUrl}?recovery=1`, mediaRoom, `soak-browser-${i}`);
    }
    if (hasNativePion) {
      proxy = await startGrantProxy(gateway, secret);
      mediaInput = JSON.parse(readFileSync('.dev/scale-batch-6/inputs.json', 'utf8'));
      await startMediaWave();
    }
    const decodeWarmupDeadline = Date.now() + 20_000;
    while (Date.now() < decodeWarmupDeadline) {
      let ready = 0;
      for (const p of pages) {
        const stats = await p.evaluate(async () => {
          const client = 'finch' in window ? window.finch : undefined;
          if (typeof client !== 'object' || client === null || !('inboundStats' in client) || typeof client.inboundStats !== 'function') return [];
          const rows: unknown = await client.inboundStats();
          return Array.isArray(rows) ? rows : [];
        }).catch(() => []);
        if (stats.some((s) => typeof s === 'object' && s !== null && 'kind' in s && 'framesDecoded' in s && s.kind === 'video' && typeof s.framesDecoded === 'number' && s.framesDecoded > 0)) ready++;
      }
      if (ready === pages.length) break;
      await new Promise(r => setTimeout(r, 250));
    }
    await sampleBrowserMediaProgress();
  }

  const batchSize = 25;
  const targets: {room: string; subject: string}[] = [];
  for (const room of rooms) {
    for (let p = 0; p < peersPerRoom; p++) targets.push({room, subject: `p-${p}`});
  }
  for (let i = 0; i < targets.length; i += batchSize) {
    const chunk = await Promise.all(targets.slice(i, i + batchSize).map(t => connectPeer(t.room, t.subject)));
    active.push(...chunk);
    joins += chunk.length;
  }

  const endAt = Date.now() + durationSec * 1000;
  let lastMediaSampleAt = Date.now();
  let iter = 0;
  while (Date.now() < endAt) {
    iter++;
    if (hasNativePion && Date.now() - lastMediaWaveAt >= 210_000) {
      await stopMediaChildren();
      await startMediaWave();
    }
    active.sort((a, b) => a.joinedAt - b.joinedAt);
    const churnCount = Math.max(2, Math.floor(active.length * 0.1));
    const leaving = active.splice(0, churnCount);
    await Promise.all(
      leaving.map(async c => {
        await c.request('leave').catch(() => {});
        c.close();
        leaves++;
      }),
    );
    const replacements = await Promise.all(leaving.map(c => connectPeer(c.room, `${c.subject.replace(/-[rk]\d+$/, '')}-r${iter}`)));
    active.push(...replacements);
    joins += replacements.length;

    const victim = active.shift();
    if (victim) {
      const opId = `soak-kick-${randomUUID()}`;
      const res = await fetch(`${gateway}/v1/moderation`, {
        method: 'POST',
        headers: {authorization: `Bearer ${secret}`},
        body: JSON.stringify({kind: 'remove_participant', room: victim.room, subject: victim.subject, operation_id: opId}),
      });
      assert.equal(res.status, 200);
      victim.close();
      kicks++;
      active.push(await connectPeer(victim.room, `${victim.subject.replace(/-[rk]\d+$/, '')}-k${iter}`));
      joins++;
    }

    const h = await scrapeHealth();
    assert.equal(h.status, 'ok', `Gateway degraded during soak: ${h.status}`);
    assert.deepEqual(h.workers.map((w: any) => w.pid), baselinePids, 'Worker PID changed during soak');
    maxLagObserved = Math.max(maxLagObserved, h.eventLoopLagMs?.p99 ?? 0);
    peakConsumers = Math.max(peakConsumers, h.workers.reduce((n: number, w: any) => n + (w.consumers ?? 0), 0));
    peakProducers = Math.max(peakProducers, h.workers.reduce((n: number, w: any) => n + (w.producers ?? 0), 0));
    const rss = await scrapeProcessRssBytes(gateway);
    maxRssObserved = Math.max(maxRssObserved, rss);
    const workerRss = readWorkerRssBytes(baselinePids);
    const nowMs = Date.now();
    if (nowMs - startedAt >= warmupMs) {
      workerRssSeries.push({tMs: nowMs, bytes: workerRss});
      if (nowMs - lastGatewaySampleAt >= gatewaySampleMs) {
        gatewayRssSeries.push({tMs: nowMs, bytes: inspector ? (await gatewayMemory()).rssBytes : rss});
        lastGatewaySampleAt = nowMs;
      }
    }
    if (pages.length > 0 && nowMs - lastMediaSampleAt >= 5000) {
      await sampleBrowserMediaProgress();
      lastMediaSampleAt = nowMs;
    }
    await new Promise(r => setTimeout(r, 500));
  }

  if (pages.length > 0) {
    if (Date.now() - lastMediaSampleAt < 2000) {
      await new Promise(r => setTimeout(r, 2000));
    }
    await sampleBrowserMediaProgress();
    const minExpectedVideo = mediaBrowsers - 1 + mediaPublishers;
    for (let i = 0; i < pages.length; i++) {
      const t = mediaTrackers[i];
      const persistentVideo = [...t.videoConsumers.entries()].filter(([, c]) => c.seenSamples >= 1);
      const persistentAudio = [...t.audioConsumers.entries()].filter(([, c]) => c.seenSamples >= 1);
      assert.ok(
        persistentVideo.length >= minExpectedVideo && t.totalVideoFramesDelta > 0 && t.videoProgressSamples >= 1,
        `Browser ${i} video failed to track/advance all expected cameras (tracked=${persistentVideo.length}, expected>=${minExpectedVideo}, framesDelta=${t.totalVideoFramesDelta})`,
      );
      for (const [cid, c] of persistentVideo) {
        assert.ok(
          c.progressSamples >= 1 && c.totalFramesDelta > 0,
          `Browser ${i} video consumer ${cid} froze with 0 advancing frames across ${c.seenSamples} intervals`,
        );
        assert.ok(
          c.maxConsecutiveStalls <= 1,
          `Browser ${i} video consumer ${cid} experienced sustained freeze (${c.maxConsecutiveStalls} consecutive 5s intervals with 0 frames decoded)`,
        );
      }
      assert.ok(
        persistentAudio.length >= 1 && t.totalAudioPacketsDelta > 0 && t.totalAudioEnergyDelta > 0 && t.audioProgressSamples >= 1,
        `Browser ${i} active audio consumers failed to advance across soak intervals (tracked=${persistentAudio.length}, packetsDelta=${t.totalAudioPacketsDelta}, energyDelta=${t.totalAudioEnergyDelta})`,
      );
      for (const [cid, c] of persistentAudio) {
        assert.ok(
          c.progressSamples >= 1 && c.totalPacketsDelta > 0 && c.totalEnergyDelta > 0,
          `Browser ${i} active audio consumer ${cid} froze (packetsDelta=${c.totalPacketsDelta}, energyDelta=${c.totalEnergyDelta})`,
        );
        assert.ok(
          c.maxConsecutiveStalls <= 1,
          `Browser ${i} active audio consumer ${cid} experienced sustained stall (${c.maxConsecutiveStalls} consecutive 5s intervals)`,
        );
      }
      assert.ok(
        t.maxConsecutiveVideoStalls <= 1,
        `Browser ${i} experienced sustained page-level video freeze (${t.maxConsecutiveVideoStalls} consecutive 5s intervals)`,
      );
      assert.ok(
        t.maxConsecutiveAudioStalls <= 1,
        `Browser ${i} experienced sustained page-level audio stall (${t.maxConsecutiveAudioStalls} consecutive 5s intervals with 0 audio progress)`,
      );
    }
  }
} finally {
  await farm.stopAll();
  await Promise.all(
    active.map(async c => {
      await c.request('leave').catch(() => {});
      c.close();
      leaves++;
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
  if (context) await context.close();
  if (browser) await browser.close();
  proxy?.server.close();
}

let finalHealth: any;
let totalLeaked = Number.POSITIVE_INFINITY;
for (let i = 0; i < 20; i++) {
  await new Promise(r => setTimeout(r, 500));
  finalHealth = await scrapeHealth();
  totalLeaked = finalHealth.workers.reduce(
    (acc: number, w: any) => acc + (w.transports ?? 0) + (w.consumers ?? 0) + (w.producers ?? 0),
    0,
  );
  if (totalLeaked <= baselineResources && (finalHealth.pipes?.references ?? 0) === 0) break;
}
const finalMemory = await gatewayMemory();
await inspector?.close();
const finalRss = finalMemory.rssBytes;
const heapGrowthMb = Math.round((finalMemory.heapUsedBytes - baselineMemory.heapUsedBytes) / 1024 / 1024);
const finalWorkerRss = readWorkerRssBytes(baselinePids);
const rssGrowthMb = Math.round((finalRss - baselineRss) / 1024 / 1024);
const workerRssGrowthMb = Math.round((finalWorkerRss - baselineWorkerRss) / 1024 / 1024);
const steadyStateRssSlopeMbPerMin = linearSlopeMbPerMin(gatewayRssSeries);
const steadyStateWorkerRssSlopeMbPerMin = linearSlopeMbPerMin(workerRssSeries);
const peakWorkerRssMb = Math.round(
  Math.max(baselineWorkerRss, finalWorkerRss, ...workerRssSeries.map(s => s.bytes)) / 1024 / 1024,
);

const summary = {
  event: 'soak_complete',
  durationSec,
  mediaBearingPeers: mediaBrowsers + mediaPublishers + mediaReceivers,
  peakConsumers,
  peakProducers,
  joins,
  leaves,
  kicks,
  status: finalHealth.status,
  workersStable: JSON.stringify(finalHealth.workers.map((w: any) => w.pid)) === JSON.stringify(baselinePids),
  leakedNativeResources: Math.max(0, totalLeaked - baselineResources),
  leakedPipes: finalHealth.pipes,
  eventLoopLagMs: finalHealth.eventLoopLagMs,
  maxObservedLagP99Ms: maxLagObserved,
  memoryMode,
  baselineHeapMb: Math.round(baselineMemory.heapUsedBytes / 1024 / 1024),
  finalHeapMb: Math.round(finalMemory.heapUsedBytes / 1024 / 1024),
  heapGrowthMb,
  baselineRssMb: Math.round(baselineRss / 1024 / 1024),
  peakRssMb: Math.round(maxRssObserved / 1024 / 1024),
  finalRssMb: Math.round(finalRss / 1024 / 1024),
  rssGrowthMb,
  steadyStateRssSlopeMbPerMin,
  baselineWorkerRssMb: Math.round(baselineWorkerRss / 1024 / 1024),
  peakWorkerRssMb,
  finalWorkerRssMb: Math.round(finalWorkerRss / 1024 / 1024),
  workerRssGrowthMb,
  steadyStateWorkerRssSlopeMbPerMin,
  steadyStateSamples: gatewayRssSeries.length,
  browserMediaProgress: mediaTrackers.map((t, i) => {
    const persistentVideo = [...t.videoConsumers.values()].filter(c => c.seenSamples >= 1);
    const persistentAudio = [...t.audioConsumers.values()].filter(c => c.seenSamples >= 1);
    const frozenVideoConsumers = persistentVideo.filter(c => c.progressSamples === 0 || c.maxConsecutiveStalls > 1).length;
    const frozenAudioConsumers = persistentAudio.filter(c => c.progressSamples === 0 || c.maxConsecutiveStalls > 1).length;
    const maxPerConsumerVideoStalls = persistentVideo.reduce((m, c) => Math.max(m, c.maxConsecutiveStalls), 0);
    const maxPerConsumerAudioStalls = persistentAudio.reduce((m, c) => Math.max(m, c.maxConsecutiveStalls), 0);
    return {
      browser: i,
      trackedVideoConsumers: persistentVideo.length,
      frozenVideoConsumers,
      maxPerConsumerVideoStalls,
      trackedAudioConsumers: persistentAudio.length,
      frozenAudioConsumers,
      maxPerConsumerAudioStalls,
      videoFramesDelta: t.totalVideoFramesDelta,
      videoProgressSamples: t.videoProgressSamples,
      maxConsecutiveVideoStalls: t.maxConsecutiveVideoStalls,
      audioPacketsDelta: t.totalAudioPacketsDelta,
      audioEnergyDelta: Math.round(t.totalAudioEnergyDelta * 10000) / 10000,
      audioProgressSamples: t.audioProgressSamples,
      maxConsecutiveAudioStalls: t.maxConsecutiveAudioStalls,
    };
  }),
};
if (process.env.SOAK_REPORT_PATH) {
  writeFileSync(process.env.SOAK_REPORT_PATH, JSON.stringify(summary, null, 2) + '\n');
}
console.log(JSON.stringify(summary, null, 2));

assert.equal(finalHealth.status, 'ok');
assert.equal(summary.workersStable, true, 'Worker replacements occurred during soak');
assert.ok(totalLeaked <= baselineResources, `Leaked native resources after soak: ${totalLeaked - baselineResources}`);
assert.equal(finalHealth.pipes.references, 0, 'Leaked pipe references after soak');
assert.ok(finalHealth.eventLoopLagMs.p99 < maxLagP99Ms, `Event loop p99 ${finalHealth.eventLoopLagMs.p99}ms >= ${maxLagP99Ms}ms`);
assert.ok(
  finalHealth.eventLoopLagMs.lifetimeMax < maxLifetimeLagMs,
  `Event loop lifetimeMax ${finalHealth.eventLoopLagMs.lifetimeMax}ms >= ${maxLifetimeLagMs}ms`,
);
assert.ok(rssGrowthMb < maxRssGrowthMb, `RSS grew by ${rssGrowthMb} MiB >= ${maxRssGrowthMb} MiB`);
if (inspector) assert.ok(heapGrowthMb < maxHeapGrowthMb, `Retained heap grew by ${heapGrowthMb} MiB >= ${maxHeapGrowthMb} MiB`);
assert.ok(workerRssGrowthMb < maxWorkerRssGrowthMb, `Worker RSS grew by ${workerRssGrowthMb} MiB >= ${maxWorkerRssGrowthMb} MiB`);
if (durationSec >= 120) {
  assert.ok(
    steadyStateRssSlopeMbPerMin < maxSteadyStateSlopeMbPerMin,
    `Gateway steady-state RSS slope ${steadyStateRssSlopeMbPerMin} MiB/min >= ${maxSteadyStateSlopeMbPerMin} MiB/min`,
  );
  assert.ok(
    steadyStateWorkerRssSlopeMbPerMin < maxSteadyStateSlopeMbPerMin,
    `Worker steady-state RSS slope ${steadyStateWorkerRssSlopeMbPerMin} MiB/min >= ${maxSteadyStateSlopeMbPerMin} MiB/min`,
  );
}
