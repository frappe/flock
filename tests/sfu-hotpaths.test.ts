import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SignalingContinuity, opFingerprint, prepareBroadcast, type ContinuityMessage} from '../packages/server/src/signaling-continuity.js';
import {Daily} from '../packages/server/src/daily.js';
import {RoomData} from '../packages/server/src/room-data.js';
import {AudioSelection} from '../packages/server/src/selection.js';
import {ReceiverDemand} from '../packages/server/src/demand.js';
import {FALLBACK_VIDEO_CODECS, intersectRoomVideoCodecs} from '../packages/server/src/codecs.js';
import {RoomTracking, defaultCameraWindow, type TrackedPeer} from '../packages/server/src/room-tracking.js';
import type {SharedStageSnapshot} from '../packages/server/src/stage.js';
import {formatWorkerMetrics, start} from '../packages/server/src/index.js';
import {httpStatusForErrorCode} from '../packages/server/src/http-errors.js';
import {createProducerStatsCache, type MediaStatRow} from '../packages/server/src/producer-stats-cache.js';
import type {Grant} from '../packages/server/src/auth.js';

const makeGrant = (subject: string, role: Grant['role'] = 'member'): Grant => ({
  v: 1, iss: 'flock-local', aud: 'flock-participant', jti: `jti-${subject}`, project: 'proj', room: 'room',
  session: 'sess', incarnation: 1, subject, endpoint: `ep-${subject}`, connection: `conn-${subject}`,
  actions: role === 'host' ? ['moderate_hands'] : [], role, role_policy: true, exp: Math.floor(Date.now() / 1000) + 3600,
});

test('SignalingContinuity recordPreEncoded produces byte-identical frames and replay to record', () => {
  const direct = new SignalingContinuity();
  const preEncoded = new SignalingContinuity();
  const messages: ContinuityMessage[] = [
    {event: 'lobbyChanged', data: {}},
    {event: 'roomDataChanged'},
    {event: 'rosterDelta', data: {cursor: 1, added: [{connection: 'c1', subject: 'u1'}]}},
    {event: 'producer', data: {id: 'p1', kind: 'video', source: 'camera', connection: 'c1', expected: true}},
    {event: 'producerClosed', data: {id: 'p1'}},
    {event: 'sharedStage', data: {active: true, version: 2, epoch: 1, members: ['v1', 'v2'], spotlight: 'v1'}},
  ];
  for (const message of messages) {
    const prepared = prepareBroadcast(message);
    assert.equal(prepared.encoded, JSON.stringify(message));
    assert.equal(preEncoded.recordPreEncoded(prepared.prefix), direct.record(message));
  }
  for (let cursor = 0; cursor <= messages.length; cursor++)
    assert.deepEqual(preEncoded.replay(cursor), direct.replay(cursor));
  assert.throws(() => prepareBroadcast(JSON.parse('{"event":"bad","seq":1}')), /top-level seq/);
});

test('Daily incremental poll tallies stay accurate across votes, vote switching, and close', () => {
  const daily = new Daily();
  const [host, alice, bob, carol] = [makeGrant('host', 'host'), makeGrant('alice'), makeGrant('bob'), makeGrant('carol')];
  const poll = daily.createPoll(host, {question: 'Best transport?', options: ['UDP', 'TCP', 'QUIC']});
  assert.deepEqual([poll.tallies, poll.closed], [[0, 0, 0], false]);
  assert.deepEqual(daily.votePoll(alice, {poll: poll.id, option: 0}).tallies, [1, 0, 0]);
  assert.deepEqual(daily.votePoll(bob, {poll: poll.id, option: 2}).tallies, [1, 0, 1]);
  assert.deepEqual(daily.votePoll(carol, {poll: poll.id, option: 0}).tallies, [2, 0, 1]);
  assert.deepEqual(daily.votePoll(alice, {poll: poll.id, option: 0}).tallies, [2, 0, 1]);
  assert.deepEqual(daily.votePoll(alice, {poll: poll.id, option: 1}).tallies, [1, 1, 1]);
  assert.deepEqual(daily.votePoll(bob, {poll: poll.id, option: 1}).tallies, [1, 2, 0]);
  assert.deepEqual(daily.snapshot().polls[0].tallies, [1, 2, 0]);
  const closed = daily.closePoll(host, {poll: poll.id});
  assert.deepEqual([closed.closed, closed.tallies], [true, [1, 2, 0]]);
  assert.deepEqual([daily.snapshot().polls[0].closed, daily.snapshot().polls[0].tallies], [true, [1, 2, 0]]);
});

test('start rejects invalid FLOCK_WS_PING_MS bounds before opening resources', async () => {
  const previous = process.env.FLOCK_WS_PING_MS;
  try {
    for (const invalid of ['-1', '500', '999', '2147483648', 'abc']) {
      process.env.FLOCK_WS_PING_MS = invalid;
      await assert.rejects(() => start(), /FLOCK_WS_PING_MS/);
    }
  } finally {
    if (previous === undefined) delete process.env.FLOCK_WS_PING_MS;
    else process.env.FLOCK_WS_PING_MS = previous;
  }
});

test('createProducerStatsCache retains native ownership past caller timeouts and applies post-completion TTL', async () => {
  let clock = 1000, calls = 0, inFlight = 0, maxInFlight = 0;
  let releaseNative!: (rows: MediaStatRow[]) => void;
  const producer = {
    getStats() {
      calls++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      return new Promise<MediaStatRow[]>(resolve => { releaseNative = rows => { inFlight--; resolve(rows); }; });
    },
  };
  const cache = createProducerStatsCache(250, 20, () => clock);

  const [first, second] = [cache.read(producer, true), cache.read(producer, true)];
  assert.equal(calls, 1);
  assert.deepEqual([await first, await second, calls, inFlight], [[], [], 1, 1]);

  const third = cache.read(producer, true);
  assert.deepEqual([calls, maxInFlight], [1, 1]);

  clock = 1600;
  releaseNative([{type: 'inbound-rtp', packetCount: 42, byteCount: 1200, score: 10}]);
  const expected = [{type: 'inbound-rtp', packetsReceived: 42, bytesReceived: 1200, score: 10}];
  assert.deepEqual(await third, expected);

  clock = 1800;
  assert.deepEqual([await cache.read(producer, true), calls], [expected, 1]);

  clock = 1851;
  const refreshed = cache.read(producer, true);
  assert.equal(calls, 2);
  releaseNative([{type: 'inbound-rtp', packetCount: 60, byteCount: 1800, score: 10}]);
  assert.deepEqual(await refreshed, [{type: 'inbound-rtp', packetsReceived: 60, bytesReceived: 1800, score: 10}]);

  const uncached = cache.read(producer, false);
  assert.equal(calls, 3);
  releaseNative([{type: 'inbound-rtp', packetCount: 70, byteCount: 2100, score: 10}]);
  assert.deepEqual(await uncached, [{type: 'inbound-rtp', packetsReceived: 70, bytesReceived: 2100, score: 10}]);
});

test('httpStatusForErrorCode maps limits and capacity codes while preserving 403 defaults', () => {
  assert.equal(httpStatusForErrorCode('not_found'), 404);
  assert.equal(httpStatusForErrorCode('e2ee_unsupported'), 422);
  for (const code of ['project_room_limit', 'project_connection_limit', 'project_turn_limit', 'project_budget_exceeded', 'project_recording_limit', 'project_speech_limit'])
    assert.equal(httpStatusForErrorCode(code), 429, code);
  for (const code of ['control_unavailable', 'media_capacity', 'recording_capacity', 'recording_storage_limit', 'capture_busy', 'capture_capacity', 'capture_storage_limit', 'processing_busy', 'processing_capacity', 'replacement_unavailable'])
    assert.equal(httpStatusForErrorCode(code), 503, code);
  for (const code of ['invalid_credentials', 'scope_mismatch', 'action_denied', 'project_suspended', 'provisioning_busy', 'unknown_code'])
    assert.equal(httpStatusForErrorCode(code), 403, code);
});

test('formatWorkerMetrics emits valid single-header Prometheus families and skips null/non-finite samples', () => {
  assert.deepEqual(formatWorkerMetrics([]), []);
  const lines = formatWorkerMetrics([
    {
      index: 0, available: true, participants: 3, videoConsumers: 5, transports: 6, producers: 4, consumers: 8,
      cpu: { percent: 12.5 }, maxRssKiB: 100,
    },
    {
      index: 1, available: false, participants: 0, videoConsumers: 0, transports: null, producers: null, consumers: null,
      cpu: { percent: Number.NaN }, maxRssKiB: null,
    },
  ]);
  assert.equal(lines.filter(l => l.startsWith('# HELP flock_worker_available ')).length, 1);
  assert.equal(lines.filter(l => l.startsWith('# TYPE flock_worker_available ')).length, 1);
  assert.ok(lines.includes('flock_worker_available{worker="0"} 1'));
  assert.ok(lines.includes('flock_worker_available{worker="1"} 0'));
  assert.ok(lines.includes('flock_worker_cpu_percent{worker="0"} 12.5'));
  assert.ok(!lines.some(l => l.includes('flock_worker_cpu_percent{worker="1"}')));
  assert.ok(lines.includes('flock_worker_max_rss_bytes{worker="0"} 102400'));
  assert.ok(!lines.some(l => l.includes('flock_worker_max_rss_bytes{worker="1"}')));
  assert.ok(!lines.some(l => l.includes('flock_worker_transports{worker="1"}')));
});

test('SignalingContinuity clears evicted frame references, returns frame bytes, and matches reference canonicalization', () => {
  const sc = new SignalingContinuity();
  const payload = 'x'.repeat(200_000);
  for (let i = 0; i < 127; i++) {
    const prepared = prepareBroadcast({event: 'blob', data: {i, payload}});
    const recorded = sc.recordPreEncodedFrame(prepared.prefix, prepared.prefixBytes);
    assert.equal(recorded.bytes, Buffer.byteLength(recorded.frame));
  }
  assert.ok(sc.retainedFrameBytes <= 512 * 1024, `retained ${sc.retainedFrameBytes} bytes`);
  assert.equal(sc.replay(0), undefined);
  assert.equal(sc.replay(127)?.length, 0);

  const fpSurrogate = opFingerprint('sendChat', {text: 'a\uD800'});
  const fpReplacement = opFingerprint('sendChat', {text: 'a\uFFFD'});
  assert.notEqual(fpSurrogate, fpReplacement);
});

test('RoomData clientId deduplication preserves earliest retained match across append and state channels', () => {
  const data = new RoomData();
  const host: Grant = {
    ...makeGrant('host', 'host'),
    actions: ['read_data', 'send_data', 'manage_data'],
  };
  const member: Grant = {
    ...makeGrant('member'),
    actions: ['read_data', 'send_data'],
  };
  data.configure(host, 'chat', {mode: 'append', write: 'all'});
  data.configure(host, 'status', {mode: 'state', write: 'self'});

  const first = data.write(member, {channel: 'chat', value: 'hello', clientId: 'k1'});
  data.write(member, {channel: 'status', value: 'online', clientId: 'k1'});
  const retry = data.write(member, {channel: 'chat', value: 'hello', clientId: 'k1'});
  assert.equal(retry.id, first.id);
  assert.equal(retry.sequence, first.sequence);

  for (let i = 0; i < 511; i++) {
    const writer: Grant = {...makeGrant(`w${i % 30}`), actions: ['read_data', 'send_data']};
    data.write(writer, {channel: 'chat', value: `fill-${i}`});
  }
  assert.throws(() => data.write(member, {channel: 'chat', value: 'hello', clientId: 'k1'}), /reused/);
});

test('RoomTracking matches full-scan oracle across 4000 randomized lifecycle, demand, codec, recorder, and departed-sync operations', () => {
  let seed = 0x13579bdf;
  const rand = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const routerVideo = ['video/VP8', 'video/H264', 'video/VP9', 'video/AV1'];
  const codecChoices: (Set<string> | undefined)[] = [
    undefined,
    new Set(),
    new Set(['video/VP8']),
    new Set(['video/VP8', 'video/VP9']),
    new Set(['video/AV1']),
    new Set(routerVideo),
  ];
  type SimPeer = TrackedPeer & {id: string; rev: number};
  const peers = new Set<SimPeer>();
  const departed: SimPeer[] = [];
  const videos = new Map<string, {owner: SimPeer; screen: boolean}>();
  const recorders = new Map<symbol, Set<string> | undefined>();
  const tracking = new RoomTracking<SimPeer>(routerVideo, peer => peers.has(peer));
  let stage: SharedStageSnapshot = {active: false, version: 0, epoch: 0, members: [], spotlight: null};
  let nextPeerId = 0;
  let nextVideoId = 0;
  const maxVisible = 4;

  const videoOwners = () => {
    const map = new Map<string, SimPeer>();
    for (const [id, v] of videos) map.set(id, v.owner);
    return map;
  };
  const isCandidate = (id: string, owner: SimPeer) =>
    peers.has(owner) && (stage.active || !videos.get(id)?.screen);

  const verifyAgainstOracle = () => {
    const expectedSubs = new Set<SimPeer>();
    const expectedDefaults = new Set<SimPeer>();
    const expectedPins = new Map<string, number>();
    const codecSets: (ReadonlySet<string> | undefined)[] = [];
    for (const peer of peers) {
      const canSub = peer.grant.actions.includes('subscribe');
      if (canSub) {
        expectedSubs.add(peer);
        if (peer.demand.revision === 0) expectedDefaults.add(peer);
        codecSets.push(peer.receiveVideoCodecs ?? (!peer.codecNegotiation ? new Set(FALLBACK_VIDEO_CODECS) : undefined));
      }
      for (const pin of peer.demand.pins()) expectedPins.set(pin.producerId, (expectedPins.get(pin.producerId) ?? 0) + 1);
    }
    for (const codecs of recorders.values()) codecSets.push(codecs);

    assert.deepEqual([...tracking.subscribers], [...expectedSubs]);
    assert.deepEqual([...tracking.defaultSubscribers], [...expectedDefaults]);
    const sortedPins = (map: ReadonlyMap<string, number>) =>
      Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)));
    assert.deepEqual(sortedPins(tracking.pinCounts), sortedPins(expectedPins));
    assert.deepEqual(tracking.videoCodecs(), intersectRoomVideoCodecs(routerVideo, codecSets));

    const owners = videoOwners();
    const defaultDemanded = tracking.defaultDemandedVideos(owners, stage, maxVisible, isCandidate);
    for (const [vid, {owner, screen}] of videos) {
      let oracleLayer: number | undefined;
      for (const peer of peers) {
        if (peer === owner || !peer.grant.actions.includes('subscribe')) continue;
        if (screen) {
          oracleLayer = 2;
          continue;
        }
        if (peer.demand.revision === 0) {
          const defs = defaultCameraWindow(owners, stage, maxVisible, isCandidate, peer).ids;
          if (defs.includes(vid)) oracleLayer = 2;
        } else {
          const req = peer.demand.layer(vid);
          if (req) oracleLayer = oracleLayer === undefined ? req.spatialLayer : Math.max(oracleLayer, req.spatialLayer);
        }
      }
      assert.equal(tracking.wantedVideoLayer(vid, owner, screen, defaultDemanded), oracleLayer, `mismatch for ${vid}`);
    }
  };

  for (let step = 0; step < 4000; step++) {
    const op = rand(10);
    const peerList = [...peers];
    if (op === 0 || peers.size < 3) {
      const peer: SimPeer = {
        id: `p${nextPeerId++}`,
        rev: 0,
        grant: {actions: rand(5) === 0 ? ['publish_video'] : ['subscribe', 'publish_video']},
        demand: new ReceiverDemand(maxVisible),
        codecNegotiation: rand(3) !== 0,
        receiveVideoCodecs: codecChoices[rand(codecChoices.length)],
      };
      peers.add(peer);
      tracking.syncPeer(peer);
    } else if (op === 1 && peerList.length > 1) {
      const peer = peerList[rand(peerList.length)]!;
      peers.delete(peer);
      tracking.syncPeer(peer);
      for (const [vid, v] of videos) if (v.owner === peer) videos.delete(vid);
      departed.push(peer);
      if (departed.length > 8) departed.shift();
    } else if (op === 2 && departed.length > 0) {
      const zombie = departed[rand(departed.length)]!;
      zombie.receiveVideoCodecs = new Set(['video/VP8']);
      zombie.grant = {actions: ['subscribe']};
      tracking.syncPeer(zombie);
    } else if (op === 3 && peerList.length > 0) {
      const peer = peerList[rand(peerList.length)]!;
      peer.grant = {actions: rand(2) === 0 ? ['subscribe'] : ['publish_video']};
      tracking.syncPeer(peer);
    } else if (op === 4 && peerList.length > 0) {
      const peer = peerList[rand(peerList.length)]!;
      peer.codecNegotiation = true;
      peer.receiveVideoCodecs = codecChoices[rand(codecChoices.length)];
      tracking.syncPeer(peer);
    } else if (op === 5 && peerList.length > 0) {
      const peer = peerList[rand(peerList.length)]!;
      const vids = [...videos.keys()];
      const visCount = rand(Math.min(maxVisible, vids.length) + 1);
      const visible = Array.from({length: visCount}, () => ({
        producerId: vids[rand(vids.length)]!,
        spatialLayer: rand(3),
        temporalLayer: rand(3),
      }));
      const pinCount = vids.length ? rand(Math.min(3, vids.length) + 1) : 0;
      const pins = Array.from({length: pinCount}, () => ({
        producerId: vids[rand(vids.length)]!,
        spatialLayer: rand(3),
        temporalLayer: rand(3),
      }));
      peer.demand.replace(++peer.rev, visible, pins);
      tracking.syncPeer(peer);
    } else if (op === 6 && peerList.length > 0) {
      const owner = peerList[rand(peerList.length)]!;
      if (videos.size < 10 && rand(2) === 0) {
        videos.set(`v${nextVideoId++}`, {owner, screen: rand(4) === 0});
      } else if (videos.size > 0) {
        const vids = [...videos.keys()];
        videos.delete(vids[rand(vids.length)]!);
      }
    } else if (op === 7) {
      const active = rand(2) === 0;
      const cams: string[] = [];
      for (const [id, v] of videos) if (!v.screen) cams.push(id);
      for (let i = cams.length - 1; i > 0; i--) {
        const j = rand(i + 1);
        [cams[i], cams[j]] = [cams[j]!, cams[i]!];
      }
      stage = {active, version: stage.version + 1, epoch: stage.epoch, members: active ? cams : [], spotlight: null};
    } else if (op === 8) {
      if (recorders.size < 2 && rand(2) === 0) {
        const sym = Symbol('rec');
        const codecs = codecChoices[rand(codecChoices.length)];
        recorders.set(sym, codecs);
        tracking.syncRecorder(sym, codecs, true);
      } else if (recorders.size > 0) {
        const sym = [...recorders.keys()][rand(recorders.size)]!;
        if (rand(2) === 0) {
          const codecs = codecChoices[rand(codecChoices.length)];
          recorders.set(sym, codecs);
          tracking.syncRecorder(sym, codecs, true);
        } else {
          recorders.delete(sym);
          tracking.syncRecorder(sym, undefined, false);
        }
      }
    } else if (op === 9 && peerList.length > 0) {
      const peer = peerList[rand(peerList.length)]!;
      peer.demand.trimCameras(2, id => Boolean(videos.get(id)?.screen));
      tracking.syncPeer(peer);
    }
    if (step % 4 === 0) verifyAgainstOracle();
  }
  verifyAgainstOracle();
});

test('AudioSelection.selectFromTop matches select across ordinary and large rooms with 40ms/60ms ptime', () => {
  let seed = 0x2468ace1;
  const rand = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (const [roomSize, ptime] of [[10, 40], [25, 60], [50, 40], [50, 60]] as const) {
    const fast = new AudioSelection();
    const ref = new AudioSelection();
    fast.tuneForRoomSize(roomSize, ptime);
    ref.tuneForRoomSize(roomSize, ptime);
    const speakers = Array.from({length: 12}, (_, i) => `spk-${i}`);
    const receivers = ['rx-0', 'rx-1', 'rx-2', 'rx-3'];
    let now = 1000;
    for (let step = 0; step < 1500; step++) {
      now += 20 + rand(80);
      const shard = rand(2) === 0 ? 's0' : 's1';
      const live = new Set(speakers.filter(() => rand(5) !== 0));
      const rows: {id: string; db: number}[] = [];
      for (const id of live) if (rand(2) === 0) rows.push({id, db: -70 + rand(65)});
      if (rows.length) {
        fast.observe(rows, now, shard);
        ref.observe(rows, now, shard);
      }
      const candidates = [...live];
      const top = fast.rank(candidates, now).slice(0, 4);
      for (const rx of receivers) {
        const a = fast.selectFromTop(rx, top, now, id => live.has(id));
        const b = ref.select(rx, candidates, now);
        assert.deepEqual(a, b, `mismatch at size=${roomSize} ptime=${ptime} step=${step} for ${rx}`);
      }
      if (rand(40) === 0) {
        const drop = speakers[rand(speakers.length)]!;
        fast.remove(drop);
        ref.remove(drop);
      }
    }
  }
});
