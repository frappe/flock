import {AdmissionPacer} from './admission-pacer.js';
import {rtpTimeline} from './transcription/rtp-timeline.js';
import {RtpTap} from './captions/rtp-tap.js';
import {acceptRecorder,type RecorderHandle} from './recording/receiver.js';
import {TranscriptionCapture} from './transcription/capture.js';
import {ProcessingGateway} from './captions/processing.js';
import {CaptionRoom,selectCaptionSources,type CaptionSource} from './captions/room.js';
import {captionHints} from './captions/hints.js';
import {deliverWebhooks} from './webhooks.js';
import {allowMetrics,startApiGateway} from './api-gateway.js';
import {withTimeout} from './authority/supervisor.js';
import {backendRoutes,serveCapabilities} from './backend-routes.js';
import {errorMessage,sendError} from './http-errors.js';
import {startMaintenance} from './maintenance.js';
import {RoomData} from "./room-data.js";
import {Daily} from "./daily.js";
import {RoomPipes} from './pipes.js';
import {ExecutionPool,opusPtime,type ExecutionShard} from './execution.js';
import {AudioSelection, ORDINARY_AUDIO_ROOM_SIZE} from "./selection.js";
import {NOBODY_WATCHING,ReceiverDemand,PublisherDemand,forwardedLayers} from "./demand.js";
import {SharedStage,SharedStageSnapshot,SHARED_STAGE_SIZE} from "./stage.js";
import {Roster,rosterReader,type Delta} from "./roster.js";
import {udpBuffer} from "./udp.js";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import {CloseCauses, MediaGapDetector, publicationQuality, watchLoss, watchScreenView, watchTransport, type DiagnosticFields} from "./connection-diagnostics.js";
import {tagJournalPriorities, writesToJournal} from "./journal.js";
import {JoinCounter} from "./joins.js";
import {IDEMPOTENT_METHODS, SignalingContinuity, opFingerprint, prepareBroadcast, type ContinuityMessage, type PreEncodedBroadcast} from "./signaling-continuity.js";
import {decodeRawData} from "./ws-data.js";
import {carriesSecret, compressFrame, signalDeflate} from "./signal-compression.js";
import {capabilitiesUnlessKnown} from "./caps-fingerprint.js";
import {HealthFeed, summarizeIngress} from "./health-feed.js";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import * as mediasoup from "mediasoup";
import { needsLayerRecovery, VideoAllocation, videoKeyFrameDelayMs } from './video-layer-recovery.js';
import { VideoStartFloor } from './video-start-floor.js';
import { openStore } from "./store.js";
import {renewParticipantConnection} from "./renewal.js";
import {
  AuthError,
  scope,
  assertName,
  type Grant,
} from "./auth.js";
import { turnAuthority } from "./turn.js";
import { bootMs, coalescedWorkerDump, deadlines, streamDeadlines, deadlineBatch, verifyNative } from "./authority/native.js";
import { createProducerStatsCache } from "./producer-stats-cache.js";
import { metering } from "./metering/gateway.js";
import { openStallTrace } from "./stall-trace.js";
import { FALLBACK_VIDEO_CODECS, hasRtpCodecs, routerVideoCodecs, sameCodecList, supportedVideoCodecs } from "./codecs.js";
import { RoomTracking, defaultCameraWindow } from "./room-tracking.js";
import { nodeId, startHeartbeat, type NodeIdentity } from "./node-heartbeat.js";
type Transport = mediasoup.types.WebRtcTransport;

const grantExpiresIn = (exp: number, nowMs = Date.now()): number => Math.max(0, exp - nowMs / 1000);


type WorkerMetricSample = Pick<
  WorkerObservation,
  'index' | 'available' | 'participants' | 'videoConsumers' | 'transports' | 'producers' | 'consumers' | 'maxRssKiB'
> & { cpu: { percent: number | null } };

const WORKER_METRIC_FAMILIES: ReadonlyArray<readonly [string, string, (w: WorkerMetricSample) => number | null]> = [
  ['flock_worker_available', '1 when the mediasoup worker slot is live', w => (w.available ? 1 : 0)],
  ['flock_worker_participants', 'Active participants assigned to this mediasoup worker slot', w => w.participants],
  ['flock_worker_video_consumers', 'Active video consumers on this mediasoup worker slot', w => w.videoConsumers],
  ['flock_worker_transports', 'Open mediasoup transports on this worker slot', w => w.transports],
  ['flock_worker_producers', 'Open mediasoup producers on this worker slot', w => w.producers],
  ['flock_worker_consumers', 'Open mediasoup consumers on this worker slot', w => w.consumers],
  ['flock_worker_cpu_percent', 'Observed CPU utilization percent for this mediasoup worker slot', w => w.cpu.percent],
  ['flock_worker_max_rss_bytes', 'Maximum resident set size in bytes for this mediasoup worker slot', w => (w.maxRssKiB === null ? null : w.maxRssKiB * 1024)],
];

export function formatWorkerMetrics(workers: readonly WorkerMetricSample[]): string[] {
  const out: string[] = [];
  for (const [name, help, read] of WORKER_METRIC_FAMILIES) {
    const samples: string[] = [];
    for (const w of workers) {
      const value = read(w);
      if (value !== null && Number.isFinite(value)) samples.push(`${name}{worker="${w.index}"} ${value}`);
    }
    if (samples.length) out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...samples);
  }
  return out;
}

const replacementOverlapMs = 4_000;
const layerRecovery = needsLayerRecovery(mediasoup.version);
const INLINE_ROSTER_LIMIT = 64;
const RECONCILE_EVERY_MS = 2900;
const captionMaxSpeakers = (() => {
  const raw = process.env.FLOCK_CAPTION_MAX_SPEAKERS?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.min(32, Math.max(2, Math.trunc(n))) : 8;
})();

type Peer = {
  shard:ExecutionShard;
  releaseHome:()=>void;
  drained:()=>Promise<void>;
  demand: ReceiverDemand;
  demandProtocol:boolean;
  firefox:boolean;
  ws: WebSocket;
  signaling?: SignalingContinuity;
  grant: Grant;
  transports: Map<string, { transport: Transport; direction: string; receiveKind?: 'audio' | 'video'; allocation?: VideoAllocation; startFloor?: VideoStartFloor }>;
  transportSlots: Set<string>;
  producers: Map<string, mediasoup.types.Producer>;
  consumers: Map<string, mediasoup.types.Consumer>;
  timer?: NodeJS.Timeout;
  authority: number;
  captionRevoked?:boolean;
  captionOutputOverloaded?:boolean;
  announced?:boolean;
  defaultVideos?:Set<string>;
  receiveVideoCodecs?:Set<string>; codecNegotiation?:boolean; producerReplacement?:boolean;
  receiveCapabilities?:mediasoup.types.RtpCapabilities;
  health?:HealthFeed;
  demandPause:boolean;
  rpcRates: Map<string, { at: number; count: number }>;
};
type RoomCaptionSource=CaptionSource&{owner:Peer;producer:mediasoup.types.Producer};
type Room = { transcription:TranscriptionCapture; captionTitle:string;captions:CaptionRoom<RoomCaptionSource>;captionLastActive:Map<string,number>;data:RoomData; daily:Daily; pipes:RoomPipes; videos:Map<string,Peer>; audioProducers:Map<string,Peer>; tracking:RoomTracking<Peer>; publisherDemand:PublisherDemand; audio:AudioSelection; shards:Set<ExecutionShard>; volumeHandlers:Map<ExecutionShard,(rows:mediasoup.types.AudioLevelObserverVolume[])=>void>; audioTimer?:NodeJS.Timeout; audioLead:string; audioSlots:Map<string,string[]>; activeSpeakersKey:string; activeSpeakersAt:number; roster: Roster; rosterPending: Delta[]; rosterTimer?: NodeJS.Timeout; peers: Set<Peer>; peersByConnection: Map<string, Peer>; producersById: Map<string, { peer: Peer; producer: mediasoup.types.Producer }>; session: string; project: string; inflight:number; stage:SharedStage; spotlightSubject:string|null; stageSpotlight:string|null; stageSent:SharedStageSnapshot; routerCaps:mediasoup.types.RtpCapabilities; videoCodecs:string[]; recorders:Map<symbol,{codecs?:Set<string>;handle:RecorderHandle}> };
type StartOptions = { port?: number; rtcPort?: number; fixture?: boolean; testFaults?: boolean; testParticipantLimit?: number; testRtcTcp?: boolean; workerCount?: number; roomWorkerParticipantLimit?: number; testNativeLeaseMs?: number; maxVisibleCameras?: number; testAdmissionConcurrency?: number; sharedStageThreshold?: number; rosterCoalesceMs?: number; node?: NodeIdentity; mode?: 'all' | 'media' };
type ServerHandle = {
  server: ReturnType<typeof createServer>;
  store: ReturnType<typeof openStore>;
  close: () => Promise<void>;
  testKillSpoolWorker?: () => Promise<void>;
};
type SignalMessage =
  | ContinuityMessage
  | { id: unknown; result: unknown }
  | { id: unknown; error: { code: string; message: string } };
type WorkerPipesStats = Awaited<ReturnType<RoomPipes['workers']>> extends Map<number, infer T> ? T : never;
type WorkerSnapshotRow = Awaited<ReturnType<ExecutionPool['snapshot']>>[number];
type WorkerObservation = WorkerSnapshotRow & {
  pipes: WorkerPipesStats;
  endpointTransports: number | null;
  endpointConsumers: number | null;
};
const MAX_PENDING_SESSIONS=1024;
const CAPTION_LINGER_MS=5000;
type PendingAuthorityRow = {
  id: string;
  payload: {
    reason: string;
    project: string;
    room: string;
    session?: string;
    subject?: string | null;
    role?: Grant['role'];
    assignments?: Record<string, string[]>;
    connections?: string[];
  };
};
type LobbyGrant = { token: unknown; project: unknown; room: unknown; session?: unknown; incarnation?: unknown };
type GrantRequestPayload = { token: string; project: string; room: string; session?: unknown; incarnation?: unknown };
type LobbyEnterReply = { status: string; session: string; expires_at?: unknown };
type ScaleTiming = { queueMs: number; admit?: unknown };
type RosterMemberInput = Parameters<Roster['change']>[0];
type JoinReply = {
  transcription: TranscriptionCapture['state'];
  daily: ReturnType<Daily['snapshot']>;
  session: string;
  incarnation: number;
  participants: { connection: string; subject: string; local: boolean }[];
  roster?: ReturnType<ReturnType<typeof rosterReader>>;
  transports?: Record<string, { id: string; iceParameters: mediasoup.types.IceParameters; iceCandidates: mediasoup.types.IceCandidate[]; dtlsParameters: mediasoup.types.DtlsParameters }>;
  scaleTiming?: ScaleTiming;
  rosterProtocol: 1;
  receiverDemandProtocol: 1;
  receiverDemandRevision: number;
  maxVisibleCameras: number;
  sharedStage: SharedStageSnapshot;
  memberCount: number;
  iceServers: ReturnType<ReturnType<typeof turnAuthority>['credentials']>['iceServers'];
  relayUnavailable?: boolean;
  execution: { shard: string; generation: string };
  rtpCapabilities?: mediasoup.types.RtpCapabilities;
  roomVideoCodecs: string[];
  storesReceiveCapabilities: true;
  producerReplacement?: 1;
  separateReceiveKinds?: boolean;
  producers: { id: string; kind: mediasoup.types.MediaKind; source: unknown; connection: string; expected: boolean; paused: boolean }[];
  expires_in: number;
  actions: string[];
  connection: string;
  protocol: 1;
  signalingResumeKey?: string;
};
type RenewReply = Pick<
  JoinReply,
  | 'expires_in' | 'actions' | 'connection' | 'iceServers' | 'relayUnavailable'
  | 'roomVideoCodecs' | 'separateReceiveKinds' | 'participants'
  | 'rosterProtocol' | 'receiverDemandProtocol' | 'maxVisibleCameras' | 'sharedStage'
  | 'memberCount' | 'producers'
> & { renewed: true; rtpCapabilities?: mediasoup.types.RtpCapabilities };
type MediaEvidenceConsumer = {
  id: string;
  producerId: string;
  paused: boolean;
  producerPaused: boolean;
  stats?: { type: unknown; packetsReceived: unknown; bytesReceived: unknown; score: unknown }[];
};
type MediaEvidenceReply = {
  observedAt: number;
  connection: string;
  expiresAt: number;
  udp?: WorkerObservation['udp']|null;
  workers?: WorkerObservation[];
  execution: { worker: number; shard: string; generation: string };
  producers: {
    id: string;
    connection: string;
    kind: mediasoup.types.MediaKind;
    expected: boolean;
    paused: boolean;
    stats: { type: unknown; packetsReceived: unknown; bytesReceived: unknown; score: unknown }[];
  }[];
  consumers: MediaEvidenceConsumer[];
  transports: {
    id: string;
    direction: string;
    ice: mediasoup.types.WebRtcTransport['iceState'];
    dtls: mediasoup.types.WebRtcTransport['dtlsState'];
  }[];
};
export async function start(
  options: StartOptions = {},
) {
  const mode = options.mode ?? 'all';
  const productionParticipantLimit = 1000;
  const participantLimit = options.testParticipantLimit ?? Number(process.env.FLOCK_ROOM_PARTICIPANT_LIMIT ?? productionParticipantLimit);
  const maximumParticipantLimit = options.testParticipantLimit === undefined ? productionParticipantLimit : 1004;
  if (!Number.isSafeInteger(participantLimit) || participantLimit < 2 || participantLimit > maximumParticipantLimit)
    throw new Error(`participantLimit must be an integer from 2 to ${maximumParticipantLimit}`);
  const admissionConcurrency = options.testAdmissionConcurrency ?? Number(process.env.FLOCK_ADMISSION_CONCURRENCY ?? 8);
  if (!Number.isSafeInteger(admissionConcurrency) || admissionConcurrency < 1 || admissionConcurrency > 32)
    throw new Error("admissionConcurrency must be an integer from 1 to 32");
  const pacer = new AdmissionPacer(Number(process.env.FLOCK_ADMISSION_PER_SECOND ?? 0), () =>
    loopDelay.count ? loopDelay.percentile(99) > 100e6 : lagWindow.p99 > 100);
  const maxVisibleCameras = options.maxVisibleCameras ?? Number(process.env.FLOCK_MAX_VISIBLE_CAMERAS ?? 16);
  if (!Number.isSafeInteger(maxVisibleCameras) || maxVisibleCameras < 1 || maxVisibleCameras > 49)
    throw new Error("maxVisibleCameras must be an integer from 1 to 49");
  const sharedStageThreshold = options.sharedStageThreshold ?? Number(process.env.FLOCK_SHARED_STAGE_THRESHOLD ?? 25);
  if (!Number.isSafeInteger(sharedStageThreshold) || sharedStageThreshold < 2 || sharedStageThreshold > 1004)
    throw new Error("sharedStageThreshold must be an integer from 2 to 1004");
  const rosterCoalesceMs = options.rosterCoalesceMs ?? Number(process.env.FLOCK_ROSTER_COALESCE_MS ?? 200);
  if (!Number.isSafeInteger(rosterCoalesceMs) || rosterCoalesceMs < 1 || rosterCoalesceMs > 1000)
    throw new Error("rosterCoalesceMs must be an integer from 1 to 1000");
  const MAX_TIMER_MS = 2_147_483_647;
  const wsPingMs = Number(process.env.FLOCK_WS_PING_MS ?? 30_000);
  if (!Number.isSafeInteger(wsPingMs) || (wsPingMs !== 0 && (wsPingMs < 1000 || wsPingMs > MAX_TIMER_MS)))
    throw new Error("FLOCK_WS_PING_MS must be 0 or an integer from 1000 to 2147483647");
  if(options.testNativeLeaseMs!==undefined&&((!options.testFaults && options.rtcPort===undefined)||!Number.isSafeInteger(options.testNativeLeaseMs)||options.testNativeLeaseMs<1000||options.testNativeLeaseMs>60000))throw Error('Native lease test horizon requires 1000–60000 ms');
  const testBlackholes=new Map<string,true|string>();
  const recvBufferSize=udpBuffer("RTC_RECV_BUFFER_SIZE"),sendBufferSize=udpBuffer("RTC_SEND_BUFFER_SIZE");
  const rtcPort=options.rtcPort??Number(process.env.RTC_PORT??50000);
  const fixture=options.fixture??options.rtcPort!==undefined;
  const rtcTcp=options.testRtcTcp??(fixture?false:process.env.FLOCK_RTC_TCP!=='0');
  const clampEnv=(raw:string|undefined,min:number,max:number,fallback:number,allowZero=false)=>{const n=raw?Number(raw):NaN;return allowZero&&n===0?0:Number.isFinite(n)?Math.max(min,Math.min(max,Math.round(n))):fallback;};
  const initialAvailableOutgoingBitrate=clampEnv(process.env.FLOCK_INITIAL_OUTGOING_BITRATE,300_000,10_000_000,3_000_000);
  const maxIncomingBitrate=clampEnv(process.env.FLOCK_MAX_INCOMING_BITRATE,500_000,25_000_000,10_000_000,true);
  verifyNative();
  const generation = randomUUID();

  const turn = turnAuthority();
  const store = openStore();
  const node = {id: nodeId(options.node?.id), signalingUrl: options.node?.signalingUrl ?? process.env.FLOCK_SIGNALING_URL?.trim()};
  const reportsToControl = mode==='media' || process.env.FLOCK_MEDIA_NODES==='1' || Boolean(options.node?.signalingUrl);
  const remoteRecorderUrl=process.env.FLOCK_RECORDING_SIGNAL_URL?.trim()||(mode==='media'?node.signalingUrl:undefined);
  const processing=process.env.FLOCK_PROCESSING_POOL?await ProcessingGateway.start(store,{
    pool:process.env.FLOCK_PROCESSING_POOL,
    port:process.env.FLOCK_PROCESSING_PORT?Number(process.env.FLOCK_PROCESSING_PORT):undefined,
    publicUrl:process.env.FLOCK_PROCESSING_URL,
  }):undefined;
  const stopWebhooks=mode==='media'?async()=>{}:deliverWebhooks(store);
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  let meter:Awaited<ReturnType<typeof metering>>;
  try{meter=await metering(store,String(options.port??process.env.SERVER_PORT??7880));}
  catch(error){loopDelay.disable();await processing?.close();await stopWebhooks();throw error;}
  const captureGateway=generation.replaceAll('-','');
  let lagWindow = { p50: 0, p99: 0, max: 0, lifetimeMax: 0 };
  const roundLagMs = (ns: number) => Math.round(ns / 1e6 * 100) / 100;
  const sampleLagWindow = () => {
    if (loopDelay.count > 0) {
      const p50 = roundLagMs(loopDelay.percentile(50));
      const p99 = roundLagMs(loopDelay.percentile(99));
      const max = roundLagMs(loopDelay.max);
      lagWindow = { p50, p99, max, lifetimeMax: Math.max(lagWindow.lifetimeMax, max) };
      loopDelay.reset();
    }
  };
  const lagWindowTimer = setInterval(sampleLagWindow, 10_000);
  lagWindowTimer.unref();
  const detachVolumeHandler = (room: Room, shard: ExecutionShard) => {
    const handler = room.volumeHandlers.get(shard);
    if (handler) {
      shard.observer.off('volumes', handler);
      room.volumeHandlers.delete(shard);
    }
  };
  const rooms = new Map<string, Room>();
  const cameraIngress = new WeakMap<mediasoup.types.Producer, NonNullable<ReturnType<typeof VideoAllocation.watchFirefoxCamera>>>();
  const consumerOrigins = new WeakMap<mediasoup.types.Consumer, Peer>();
  const statsCache = createProducerStatsCache(250, 1500);
  const liveProducer = (room: Room, pid: string, entry = room.producersById.get(pid)) =>
    entry && room.peers.has(entry.peer) && entry.peer.producers.get(pid) === entry.producer ? entry : undefined;
  const registerProducer = (room: Room, peer: Peer, producer: mediasoup.types.Producer) => {
    peer.producers.set(producer.id, producer);
    room.producersById.set(producer.id, { peer, producer });
    if (producer.kind === 'video') room.videos.set(producer.id, peer);
    else if (producer.kind === 'audio') room.audioProducers.set(producer.id, peer);
  };
  const unregisterProducer = (room: Room, peer: Peer, id: string, producer?: mediasoup.types.Producer) => {
    if (producer && peer.producers.get(id) !== producer) return;
    peer.producers.delete(id);
    const entry = room.producersById.get(id);
    if (entry?.peer === peer && (!producer || entry.producer === producer)) room.producersById.delete(id);
    if (room.videos.get(id) === peer) room.videos.delete(id);
    if (room.audioProducers.get(id) === peer) room.audioProducers.delete(id);
    room.audio.remove(id);
    room.publisherDemand.remove(id);
  };
  const roomDataSessions=new Map<string,{project:string;room:string;session:string;data:RoomData;lastActiveAt:number}>();
  const MAX_ROOM_DATA_SESSIONS=64;
  const maxRoomDataPerProject=clampEnv(process.env.FLOCK_ROOM_DATA_PER_PROJECT,1,64,32);
  const findIdleRoomData=(project?:string):string|undefined=>{
    let oldestKey:string|undefined, oldestAt=Infinity;
    for(const [sid,entry] of roomDataSessions){
      if(project!==undefined&&entry.project!==project)continue;
      const active=rooms.get(roomKey(entry.project,entry.room))?.session===sid;
      if(!active&&entry.lastActiveAt<oldestAt){oldestAt=entry.lastActiveAt;oldestKey=sid;}
    }
    return oldestKey;
  };
  const isLoopbackAddress=(address='')=>address==='127.0.0.1'||address==='::1'||address==='::ffff:127.0.0.1';
  const hasProxyHeaders=(headers:Record<string,string|string[]|undefined>)=>Boolean(headers['x-forwarded-for']||headers['x-real-ip']||headers.forwarded);
  const isDirectLoopback=(address:string|undefined,headers:Record<string,string|string[]|undefined>)=>isLoopbackAddress(address)&&!hasProxyHeaders(headers);
  const clientIp=(req:{socket:{remoteAddress?:string};headers:Record<string,string|string[]|undefined>})=>{
    const remote=req.socket.remoteAddress??'';
    if(isLoopbackAddress(remote)&&process.env.FLOCK_TRUST_PROXY==='1'){
      const xff=req.headers['x-forwarded-for'];
      const raw=Array.isArray(xff)?xff.join(','):xff;
      const hops=raw?.split(',').map(part=>part.trim()).filter(Boolean);
      const rightmost=hops?.at(-1);
      if(rightmost)return rightmost;
      const realIp=req.headers['x-real-ip'];
      const realValue=Array.isArray(realIp)?realIp[0]:realIp;
      if(realValue?.trim())return realValue.trim();
    }
    return remote;
  };
  const checkRpcRate=(target:Peer,bucket:string,limit:number,windowMs=10_000)=>{
    const now=performance.now();
    const entry=target.rpcRates.get(bucket);
    if(!entry||now-entry.at>=windowMs){target.rpcRates.set(bucket,{at:now,count:1});return;}
    if(entry.count>=limit)throw new AuthError('rate_limited','Too many requests');
    entry.count++;
  };
  const pickGrantRequest=(b:LobbyGrant):GrantRequestPayload=>{
    if(typeof b.token!=='string'||b.token.length<1||b.token.length>4096)throw new AuthError('invalid_grant','Invalid grant token');
    assertName(b.project);assertName(b.room);
    const out:GrantRequestPayload={token:b.token,project:b.project,room:b.room};
    if(b.session!==undefined)out.session=b.session;
    if(b.incarnation!==undefined)out.incarnation=b.incarnation;
    return out;
  };
  const nativeClosures = new Map<string,{createdAt:number;finalize:()=>Promise<void>}>();
  const attachments = new Set<{connection:string;subject:string;project:string;room:string;session:string;shard:ExecutionShard;revoked:boolean}>();
  const cleanupTasks = new Set<Promise<unknown>>();
  const ownCleanup = (task:Promise<unknown>) => {
    cleanupTasks.add(task);void task.then(()=>cleanupTasks.delete(task),()=>cleanupTasks.delete(task));
  };
  let connectionReleases:Promise<unknown>=Promise.resolve();
  const releaseConnection=(peer:Peer)=>{
    const {project,connection}=peer.grant;
    connectionReleases=connectionReleases.then(()=>store.call("release-connection",{project,connection}))
      .catch(e=>console.error("Connection release pending",e.code));
    ownCleanup(connectionReleases);
  };
  let pool:ExecutionPool;
  try{pool=await ExecutionPool.create(store,{base:rtcPort,node:node.id,roomWorkerParticipantLimit:options.roomWorkerParticipantLimit??(process.env.FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT===undefined?undefined:Number(process.env.FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT)),count:options.workerCount??Number(process.env.FLOCK_WORKERS??(options.rtcPort!==undefined?1:Math.max(1,(await import('node:os')).availableParallelism()-1))),fixture,tcp:rtcTcp,receive:recvBufferSize,send:sendBufferSize,nativeLeaseMs:options.testNativeLeaseMs,onAuthorityFailure:()=>{
    console.error('Media authority supervisor unavailable');
    for(const room of Array.from(rooms.values()))for(const peer of Array.from(room.peers))expire(peer,room,'replacement_unavailable');
  },onFailure:async shards=>{
    for(const room of Array.from(rooms.values()))for(const shard of shards)if(room.shards.has(shard)){
      detachVolumeHandler(room,shard);
      room.shards.delete(shard);
      for(const peer of Array.from(room.peers))if(peer.shard===shard){cleanup(peer,room,false,false,"worker_replaced");peer.ws.close(1012,'worker_replaced');}
    }
  }});
  }catch(error){loopDelay.disable();await processing?.close();await stopWebhooks();await meter.close().catch(e=>console.error("Metering shutdown pending:",String(e)));throw error;}
  const stallTrace = openStallTrace();
  const roomKey = (p: string, r: string) => JSON.stringify([p, r]);
  const lobbyWaiters = new Map<string, Set<WebSocket>>();
  const lobbySessions = new Map<string, {project:string;room:string;session:string;seen:Set<string>}>();
  const addLobbyWaiter = (project: unknown, id: unknown, ws: WebSocket) => {
    const key = roomKey(String(project), String(id));
    let set = lobbyWaiters.get(key);
    if (!set) { set = new Set(); lobbyWaiters.set(key, set); }
    set.add(ws);
  };
  const removeLobbyWaiter = (project: unknown, id: unknown, ws: WebSocket) => {
    const key = roomKey(String(project), String(id));
    const set = lobbyWaiters.get(key);
    if (!set) return;
    set.delete(ws);
    if (!set.size) { lobbyWaiters.delete(key); lobbySessions.delete(key); }
  };
  const LOBBY_CHANGED_BROADCAST = prepareBroadcast({ event: 'lobbyChanged', data: {} });
  const ROOM_DATA_CHANGED_BROADCAST = prepareBroadcast({ event: 'roomDataChanged', data: {} });
  const notifyLobby=(project:unknown,id:unknown)=>{
    const current=rooms.get(roomKey(String(project),String(id)));
    if(current)for(const target of current.peers)if(['host','cohost'].includes(target.grant.role??''))sendBroadcast(target.ws,LOBBY_CHANGED_BROADCAST);
  };
  const wakeLobbyWaiters=(project:unknown,id:unknown)=>{
    const waiters = lobbyWaiters.get(roomKey(String(project),String(id)));
    if (waiters) for (const target of waiters) send(target, {event: 'lobbyWake', data: {}});
  };
  const applyRole=(room:Room,subject:string,role:NonNullable<Grant['role']>)=>{
    for(const target of room.peers){
      if(target.grant.subject!==subject||target.grant.role===role)continue;
      if(target.grant.role==='cohost'&&role==='member')room.captions.remove(target.grant.connection);
      target.grant.role=role;
      if(role==='member'||role==='guest'){
        const stripped=role==='guest'
          ? new Set(['manage_data','capture_video','capture_transcription','moderate_hands'])
          : new Set(['manage_data','capture_video','capture_transcription']);
        target.grant.actions=target.grant.actions.filter(a=>!stripped.has(a));
        room.tracking.syncPeer(target);
      }
      send(target.ws,{event:'roleChanged',data:{role}});
      notifyParticipants(room,target);
    }
  };
  let closing: Promise<void> | undefined;
  const resumable = new Map<string, {peer: Peer; room: Room}>();
  const socketSignaling = new WeakMap<WebSocket, SignalingContinuity>();
  const closeCauses = new CloseCauses<WebSocket>();
  const joins = new JoinCounter();
  const connectionLog = (event: string, peer: Peer, reason?: string, fields?: DiagnosticFields) =>
    console.info(JSON.stringify({event, connection: peer.grant.connection, reason, ...fields}));
  const send = (ws: WebSocket, message: SignalMessage, compress = true) => {
    const signaling = socketSignaling.get(ws);
    if (!signaling && ws.readyState !== WebSocket.OPEN) return;
    const encoded = signaling && 'event' in message ? signaling.record(message) : JSON.stringify(message);
    sendFrame(ws, encoded, compress);
  };
  const sendBroadcast = (ws: WebSocket, prepared: PreEncodedBroadcast) => {
    const signaling = socketSignaling.get(ws);
    if (signaling) {
      const {frame, bytes} = signaling.recordPreEncodedFrame(prepared.prefix, prepared.prefixBytes);
      sendFrame(ws, frame, true, bytes);
    } else if (ws.readyState === WebSocket.OPEN) {
      sendFrame(ws, prepared.encoded, true, prepared.encodedBytes);
    }
  };
  const broadcastProducerClosed = (room: Room, id: string, skip?: Peer) => {
    const prepared = prepareBroadcast({ event: "producerClosed", data: { id } });
    for (const other of room.peers) if (other !== skip && other.announced) sendBroadcast(other.ws, prepared);
  };
  const closeOwnProducer = (room: Room, peer: Peer, p: mediasoup.types.Producer) => {
    broadcastProducerClosed(room, p.id, peer);
    p.close();
    peer.signaling?.invalidateResultId("produce", p.id);
    unregisterProducer(room, peer, p.id, p);reconcileAudio(room);reconcileVideo(room);recomputeStage(room);
  };
  function sendFrame(ws: WebSocket, encoded: string, compress = true, byteLength?: number) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if ((byteLength ?? Buffer.byteLength(encoded))+ws.bufferedAmount>262144) {closeCauses.record(ws,"slow_consumer_buffer");ws.close(4008,"slow_consumer");const t=setTimeout(()=>ws.terminate(),1000);t.unref();return;}
    ws.send(encoded, {compress: compress && compressFrame(encoded)});
  };
  const dailyEligible=(p:Peer)=>(p.ws.readyState===WebSocket.OPEN || !!p.signaling) && p.grant.exp>Date.now()/1000 && bootMs()<p.authority && bootMs()<p.shard.lease && !p.shard.worker.closed;
  const dailyBroadcast=(room:Room,event:string,data:unknown)=>{
    const prepared=prepareBroadcast({event,data});
    for(const p of room.peers)if(dailyEligible(p))sendBroadcast(p.ws,prepared);
  };
  const notifyParticipants = (room:Room, p:Peer, removed=false) => {
    const entry:RosterMemberInput={connection:p.grant.connection,subject:p.grant.subject};
    if(p.grant.role){entry.role=p.grant.role;entry.name=p.grant.display_name;}
    const data=room.roster.change(entry,removed);
    const broadcast = (message: ContinuityMessage) => {
      const prepared = prepareBroadcast(message);
      for (const other of room.peers)
        sendBroadcast(other.ws, prepared);
    };
    if (room.peers.size<=sharedStageThreshold) {
      broadcast({event:"rosterDelta",data});
      return;
    }
    room.rosterPending.push(data);
    if (room.rosterTimer) return;
    room.rosterTimer=setTimeout(()=>{
      room.rosterTimer=undefined;
      if (!room.peers.size) {room.rosterPending.length=0;return;}
      const recent=room.rosterPending.splice(0).slice(-32);
      broadcast({event:"rosterSummary",data:{cursor:room.roster.cursor,count:room.roster.size,recent}});
    },rosterCoalesceMs);
    room.rosterTimer.unref?.();
  };
  const describePublication=(producer:mediasoup.types.Producer,owner:Peer)=>({id:producer.id,kind:producer.kind,source:producer.appData.source,connection:owner.grant.connection,paused:producer.paused});
  const replacementFor=(owner:Peer,id:string)=>{
    for(const p of owner.producers.values())if(!p.closed&&p.appData.replaces===id)return p;
    return undefined;
  };
  const hasConsumerFor=(peer:Peer,producerId:string)=>{
    for(const c of peer.consumers.values())if(c.producerId===producerId)return true;
    return false;
  };
  const isDefaultCameraCandidate=(room:Room)=>(id:string,owner:Peer)=>room.peers.has(owner)&&(room.stageSent.active||owner.producers.get(id)?.appData.source!=='screen');
  const videoDefaults=(room:Room,peer:Peer)=>defaultCameraWindow(room.videos,room.stageSent,maxVisibleCameras,isDefaultCameraCandidate(room),peer).ids;
  const isScreenVideo=(room:Room,id:string)=>{const owner=room.videos.get(id);const p=owner?.producers.get(id);return !!owner&&!!p&&!p.closed&&p.kind==='video'&&p.appData?.source==='screen';};
  const isCameraVideo=(room:Room,id:string,owner:Peer)=>{const p=owner.producers.get(id);return !!p&&!p.closed&&p.kind==='video'&&p.appData?.source!=='screen';};
  const stageView=(room:Room):SharedStageSnapshot=>{const active=room.peers.size>sharedStageThreshold;return {active,version:room.stage.version,epoch:room.stage.epoch,members:active?room.stage.members():[],spotlight:active?room.stageSpotlight:null};};
  function stageChange(room:Room,trigger:'tick'|'change',announcing?:string):(()=>void)|undefined{
    const active=room.peers.size>sharedStageThreshold;
    if(!active&&trigger==='tick'&&!room.stageSent.active&&room.stageSpotlight===null&&!room.stage.members().length)return undefined;
    let moderator:string|null=null;
    if(active){
      const ownerCameras=new Map<Peer,string[]>(),arrival:string[]=[];
      for(const [vid,owner] of room.videos){
        if(!room.peers.has(owner)||!isCameraVideo(room,vid,owner))continue;
        arrival.push(vid);
        let list=ownerCameras.get(owner);
        if(!list)ownerCameras.set(owner,list=[]);
        list.push(vid);
      }
      if(room.spotlightSubject){
        for(const owner of room.peers)if(owner.grant.subject===room.spotlightSubject){
          const vid=ownerCameras.get(owner)?.[0];
          if(vid){moderator=vid;break;}
        }
      }
      const now=performance.now(),audioOwner=audioOwners(room),ranked=room.audio.rank([...audioOwner.keys()],now);
      const seen=new Set<string>(),speakers:string[]=[];
      for(const aid of ranked){
        const owner=audioOwner.get(aid);
        if(!owner||seen.has(owner.grant.connection))continue;
        seen.add(owner.grant.connection);
        const vids=ownerCameras.get(owner);
        if(vids)speakers.push(...vids);
      }
      const pinCounts=room.tracking.pinCounts;
      const pinned=pinCounts.size?arrival.filter(id=>(pinCounts.get(id)??0)>0).sort((a,b)=>(pinCounts.get(b)??0)-(pinCounts.get(a)??0)):[];
      const desired=[...new Set([...(moderator?[moderator]:[]),...speakers,...pinned,...arrival])];
      room.stage.update(desired,moderator??speakers[0]??null);
      room.stageSpotlight=moderator??speakers[0]??null;
    }else if(room.stageSpotlight!==null||room.stage.members().length){
      room.stageSpotlight=null;
    }
    const previous=room.stageSent;
    const view=stageView(room);
    const moved=view.active!==previous.active||view.spotlight!==previous.spotlight||view.version!==previous.version||view.epoch!==previous.epoch;
    const reselected=view.active!==previous.active||view.members.join()!==previous.members.join();
    if(moved){
      if(view.epoch===previous.epoch&&view.version===previous.version)view.epoch=++room.stage.epoch;
      room.stageSent=view;
    }else if(trigger==='tick')return undefined;
    return ()=>{
      if(moved){
        const prepared=prepareBroadcast({event:'sharedStage',data:view});
        for(const peer of room.peers)if(peer.announced)sendBroadcast(peer.ws,prepared);
      }
      const granted=syncDefaultVideos(room,announcing);
      if((reselected||granted)&&announcing===undefined)reconcileVideo(room);
    };
  }
  function recomputeStage(room:Room,trigger:'tick'|'change'='change'){stageChange(room,trigger)?.();}
  function syncDefaultVideos(room:Room,announcing?:string){
    let changed=false;
    for(const peer of room.peers){
      const held=peer.defaultVideos;
      if(!held)continue;
      if(peer.demand.revision!==0||!room.tracking.isSubscribed(peer)){peer.defaultVideos=undefined;continue;}
      const next=new Set(videoDefaults(room,peer));
      for(const producerId of held){
        if(next.has(producerId)||!room.videos.has(producerId))continue;
        changed=true;
        for(const consumer of peer.consumers.values())if(consumer.producerId===producerId)consumer.close();
        send(peer.ws,{event:'receiverPolicy',data:{producerId,selected:false}});
      }
      for(const producerId of next){
        if(held.has(producerId)||producerId===announcing)continue;
        const owner=room.videos.get(producerId);
        if(!owner)continue;
        changed=true;
        send(peer.ws,{event:'receiverPolicy',data:{producerId,connection:owner.grant.connection,selected:true}});
      }
      peer.defaultVideos=next;
    }
    return changed;
  }
  const selected=(room:Room,peer:Peer,id:string,kind:string)=>room.tracking.isSubscribed(peer)&&(kind==='audio'?(room.audioSlots.get(peer.grant.connection)??[]).includes(id):room.videos.has(id)&&room.videos.get(id)!==peer&&(isScreenVideo(room,id)||peer.demand.allows(id,kind,()=>videoDefaults(room,peer))));
  const publicationsFor=(room:Room,peer:Peer)=>{
    const list:JoinReply['producers']=[];
    for(const [pid,entry] of room.producersById){
      if(entry.peer===peer||!liveProducer(room,pid,entry)||entry.producer.closed||replacementFor(entry.peer,pid))continue;
      list.push({...describePublication(entry.producer,entry.peer),expected:selected(room,peer,entry.producer.id,entry.producer.kind)});
    }
    return list;
  };
  const defaultRecord=(room:Room,peer:Peer)=>room.tracking.isSubscribed(peer)&&peer.demand.revision===0?new Set(videoDefaults(room,peer)):undefined;
  function reconcileVideo(room:Room){
    if(!room.videos.size)return;
    const defaultDemanded=room.tracking.defaultDemandedVideos(room.videos,room.stageSent,maxVisibleCameras,isDefaultCameraCandidate(room));
    for(const [id,owner] of room.videos){
      const isScreen=isScreenVideo(room,id);
      let maxLayer=room.tracking.wantedVideoLayer(id,owner,isScreen,defaultDemanded);
      if(room.recorders.size){
        for(const {handle} of room.recorders.values()){
          const wanted=handle.wantedLayer(id,isScreen);
          if(wanted!==undefined)maxLayer=maxLayer===undefined?wanted:Math.max(maxLayer,wanted);
        }
      }
      room.publisherDemand.update(id,maxLayer??(owner.demandPause?NOBODY_WATCHING:0),(revision,spatialLayer)=>send(owner.ws,{event:'producerDemand',data:{producerId:id,revision,spatialLayer}}));
    }
  }
  function reconcileRoomCodecs(room:Room){
    const next=room.tracking.videoCodecs();
    if(sameCodecList(room.videoCodecs,next))return;
    room.videoCodecs=next; const prepared=prepareBroadcast({event:'roomCodecs',data:{video:next}});
    for(const peer of room.peers)if(peer.announced)sendBroadcast(peer.ws,prepared);
  }
  function audioOwners(room:Room){
    const owners=new Map<string,Peer>();
    for(const [id,peer] of room.audioProducers){
      const p=peer.producers.get(id);
      if(room.peers.has(peer)&&p&&!p.closed)owners.set(id,peer);
    }
    return owners;
  }
  function reconcileActiveSpeakers(room:Room,now=Date.now(),perfNow=performance.now()){
    const owners=new Map<string,Peer>(),seen=new Set<string>(),speakers:{connection:string;producerId:string}[]=[];
    for(const [id,peer] of room.audioProducers){
      const p=peer.producers.get(id);
      if(room.peers.has(peer)&&p&&!p.closed&&!p.paused)owners.set(id,peer);
    }
    if(owners.size){
      for(const id of room.audio.rankActive([...owners.keys()],perfNow)){
        const peer=owners.get(id);
        if(!peer||seen.has(peer.grant.connection))continue;
        seen.add(peer.grant.connection);speakers.push({connection:peer.grant.connection,producerId:id});
        if(speakers.length>=8)break;
      }
    }
    for(const s of speakers)room.captionLastActive.set(s.producerId,now);
    if(room.captionLastActive.size>owners.size)for(const id of room.captionLastActive.keys())if(!owners.has(id))room.captionLastActive.delete(id);
    const key=speakers.length?speakers.map(s=>`${s.connection}:${s.producerId}`).join(','):'';
    if(key===room.activeSpeakersKey||(key!==''&&room.activeSpeakersAt!==0&&now-room.activeSpeakersAt<250))return;
    room.activeSpeakersKey=key;room.activeSpeakersAt=now;
    const prepared=prepareBroadcast({event:'activeSpeakers',data:{speakers}});
    for(const peer of room.peers)if(peer.announced)sendBroadcast(peer.ws,prepared);
    if(owners.size>captionMaxSpeakers&&room.captions.hasAuthorizedSubscribers())room.captions.reconcile();
  }
  function reconcileAudio(room:Room,onlyPeer?:Peer){
    room.audio.tuneForRoomSize(room.peers.size,opusPtime);
    const owners=audioOwners(room);
    if(!owners.size&&!room.audioSlots.size){
      if(!onlyPeer&&room.activeSpeakersKey!=='')reconcileActiveSpeakers(room);
      return;
    }
    const ownerIds=[...owners.keys()];
    const now=performance.now(),ranked=room.audio.rank(ownerIds,now).slice(0,4);
    const targets:Iterable<Peer>=onlyPeer?[onlyPeer]:room.peers;
    const isLiveAudio=(id:string)=>owners.has(id);
    for(const peer of targets){
      const conn=peer.grant.connection;
      const previous=room.audioSlots.get(conn);
      if(!room.tracking.isSubscribed(peer)){if(previous)room.audioSlots.delete(conn);room.audio.forget(conn);continue;}
      let ownCount=0;
      if(peer.producers.size){
        for(const id of peer.producers.keys())if(owners.get(id)===peer)ownCount++;
      }
      let next:string[];
      if(owners.size-ownCount<=3){
        if(ownCount===0)next=ownerIds;
        else{
          next=[];
          for(let i=0;i<ownerIds.length;i++){const id=ownerIds[i]!;if(owners.get(id)!==peer)next.push(id);}
        }
        if(previous&&previous.length===next.length&&previous.every((id,idx)=>id===next[idx]))continue;
        next=[...next];
      }else{
        let ownsRanked=false;
        if(ownCount>0)for(let i=0;i<ranked.length;i++)if(owners.get(ranked[i]!)===peer){ownsRanked=true;break;}
        if(!ownsRanked){
          const selectedSlots=room.audio.selectFromTop(conn,ranked,now,isLiveAudio);
          if(previous&&selectedSlots===previous)continue;
          next=selectedSlots;
        }else{
          const candidates:string[]=[];
          for(let i=0;i<ranked.length;i++){const id=ranked[i]!;if(owners.get(id)!==peer)candidates.push(id);}
          if(previous)for(let i=0;i<previous.length;i++){const id=previous[i]!;if(owners.get(id)!==peer&&owners.has(id)&&!candidates.includes(id))candidates.push(id);}
          next=room.audio.select(conn,candidates,now);
        }
      }
      room.audioSlots.set(conn,next);
      const prevList=previous??[];
      for(let i=0;i<next.length;i++){
        const id=next[i]!;
        if(!prevList.includes(id)){
          const owner=owners.get(id);
          for(const c of peer.consumers.values())if(c.producerId===id&&c.appData.ready&&!c.appData.testPaused)void c.resume().catch(()=>{});
          send(peer.ws,{event:'receiverPolicy',data:{producerId:id,connection:owner?.grant.connection,selected:true}});
        }
      }
      for(let i=0;i<prevList.length;i++){
        const id=prevList[i]!;
        if(!next.includes(id)){
          for(const c of peer.consumers.values())if(c.producerId===id){if(c.appData.remote){c.close();peer.consumers.delete(c.id);send(peer.ws,{event:'receiverEvicted',data:{producerId:id}});}else void c.pause().catch(()=>{if(!selected(room,peer,id,'audio'))c.close();});}
          send(peer.ws,{event:'receiverPolicy',data:{producerId:id,selected:false}});
        }
      }
    }
    if(!onlyPeer)reconcileActiveSpeakers(room,Date.now(),now);
  }
  function cleanup(peer: Peer, room: Room, preserve = false, preserveHands = false, reason = "leave", closeFields?: DiagnosticFields) {
    if (!room.peers.delete(peer)) return;
    if (room.peersByConnection.get(peer.grant.connection) === peer) room.peersByConnection.delete(peer.grant.connection);
    const hadAudio = [...peer.producers.values()].some(p => p.kind === 'audio');
    const hadVideo = [...peer.producers.values()].some(p => p.kind === 'video');
    const hadPins = room.tracking.hasPins(peer);
    const wasSubscribed = room.tracking.isSubscribed(peer);
    room.tracking.syncPeer(peer);
    connectionLog("connection_leave", peer, reason, closeFields);
    if (peer.signaling) {
      if (peer.signaling.timer) connectionLog("signaling_recovery_end", peer, reason);
      clearTimeout(peer.signaling.timer);
      resumable.delete(peer.signaling.key);
      socketSignaling.delete(peer.ws);
      peer.signaling = undefined;
    }
    room.captions.remove(peer.grant.connection,false);
    room.captions.reconcile();
    room.transcription.reconcile();
    if(!room.peers.size&&!preserve)ownCleanup(room.transcription.stop('last_leave'));
    if(!preserve&&!preserveHands&&room.data.depart(peer.grant))for(const target of room.peers)if(dailyEligible(target)&&target.grant.actions.includes('read_data'))sendBroadcast(target.ws,ROOM_DATA_CHANGED_BROADCAST);
    if(!preserve && !preserveHands && room.daily.forget(peer.grant))dailyBroadcast(room,'hands',room.daily.snapshot().hands);
    peer.releaseHome();
    room.audio.forget(peer.grant.connection);room.audioSlots.delete(peer.grant.connection);
    for(const id of peer.producers.keys()){
      if(room.producersById.get(id)?.peer===peer)room.producersById.delete(id);
      if(room.videos.get(id)===peer)room.videos.delete(id);
      if(room.audioProducers.get(id)===peer)room.audioProducers.delete(id);
      room.audio.remove(id);room.publisherDemand.remove(id);
    }
    notifyParticipants(room,peer,true);
    for(const key of testBlackholes.keys())if(key.startsWith(peer.grant.connection+":"))testBlackholes.delete(key);
    releaseConnection(peer);
    clearTimeout(peer.timer);
    for (const p of peer.producers.values()) broadcastProducerClosed(room, p.id);
    for (const { transport } of peer.transports.values()) transport.close();
    const drained = peer.drained().catch(() => {});
    const closureState = {
      createdAt: Date.now(),
      finalize: async () => {
        await drained;
        for (const { transport } of peer.transports.values()) transport.close();
        if (peer.shard.worker.closed) {
          if (nativeClosures.get(peer.grant.connection) === closureState) nativeClosures.delete(peer.grant.connection);
          throw Error('Native stop proof pending');
        }
        await coalescedWorkerDump(peer.shard.worker, 2000);
        if (nativeClosures.get(peer.grant.connection) === closureState) nativeClosures.delete(peer.grant.connection);
      },
    };
    nativeClosures.set(peer.grant.connection, closureState);
    ownCleanup(withTimeout(closureState.finalize(), 5000, 'cleanup.closure').catch(() => {}));
    if(hadAudio||room.peers.size===ORDINARY_AUDIO_ROOM_SIZE)reconcileAudio(room);
    if(wasSubscribed||hadVideo)reconcileVideo(room);
    reconcileRoomCodecs(room);
    if(hadAudio||hadVideo||hadPins||room.peers.size===sharedStageThreshold||room.spotlightSubject===peer.grant.subject)recomputeStage(room);
    if (!preserve) teardownEmptyRoom(roomKey(peer.grant.project, peer.grant.room), room);
  }
  const expire = (peer: Peer, room: Room, reason: string) => {
    send(peer.ws, {event: "authorityClosed", data: {reason}});
    if (reason === 'grant_expired' || reason === 'lease_expired') connectionLog("authority_expiry", peer, reason);
    cleanup(peer, room, false, false, reason);
    peer.ws.close(4003, reason);
  };
  async function ownerLease(room:Room,shard:ExecutionShard){
    await pool.renew(shard);
    const updates:Array<()=>Promise<void>>=[];
    for(const p of Array.from(room.peers))if(p.shard===shard)for(const {transport} of Array.from(p.transports.values()))updates.push(async()=>{
      if(transport.closed||!room.peers.has(p))return;
      try{await deadlines(transport,p.authority,shard.lease);}catch(error){
        if(transport.closed||!room.peers.has(p))return;
        if(String(error).includes('flock_deadline_expired')){expire(p,room,'lease_expired');return;}
        throw error;
      }
    });
    await deadlineBatch(updates);
  }
  async function refreshOrigins(room:Room,onlyOrigin?:Peer){
    await room.pipes.refresh(onlyOrigin?new Set(onlyOrigin.producers.keys()):undefined);
    const updates:Array<()=>Promise<void>>=[];
    for(const receiver of Array.from(room.peers))for(const c of Array.from(receiver.consumers.values())){
      const origin=consumerOrigins.get(c);
      if(onlyOrigin&&origin!==onlyOrigin)continue;
      const t=receiver.transports.get(String(c.appData.transportId));
      if(origin&&t)updates.push(async()=>{
        if(c.closed||t.transport.closed||!room.peers.has(origin)||!room.peers.has(receiver))return;
        try{await streamDeadlines(t.transport,c.id,origin.authority,origin.shard.lease,receiver.shard.lease);}catch(error){
          if(c.closed||t.transport.closed||!room.peers.has(origin)||!room.peers.has(receiver))return;
          if(String(error).includes('flock_deadline_expired')){
            const replacing=selected(room,receiver,c.producerId,c.kind);
            c.close();
            send(receiver.ws,{event:'receiverEvicted',data:replacing?{producerId:c.producerId,replacing:true}:{producerId:c.producerId}});
            if(replacing)send(receiver.ws,{event:'receiverPolicy',data:{producerId:c.producerId,connection:origin.grant.connection,selected:true}});
            return;
          }
          throw error;
        }
      });
    }
    await deadlineBatch(updates);
  }
  let workerSnapshot:{at:number;rows:WorkerObservation[]}|undefined,workerSnapshotFlight:Promise<WorkerObservation[]>|undefined;
  async function workerObservations(){
    if(workerSnapshot&&performance.now()-workerSnapshot.at<1000)return workerSnapshot.rows;
    if(workerSnapshotFlight)return workerSnapshotFlight;
    workerSnapshotFlight=collectWorkers().then(rows=>{workerSnapshot={at:performance.now(),rows};return rows;}).finally(()=>{workerSnapshotFlight=undefined;});return workerSnapshotFlight;
  }
  async function collectWorkers(){
    const rows=await pool.snapshot();
    const pipeRows=await Promise.all([...rooms.values()].map(room=>room.pipes.workers()));
    return rows.map(row=>{
      const pipes:WorkerPipesStats={transports:0,consumers:0,producers:0,references:0};
      for(const room of pipeRows){const p=room.get(row.index);if(p){pipes.transports+=p.transports;pipes.consumers+=p.consumers;pipes.producers+=p.producers;pipes.references+=p.references;}}
      return {...row,pipes,endpointTransports:row.transports===null?null:row.transports-pipes.transports,endpointConsumers:row.consumers===null?null:row.consumers-pipes.consumers};
    });
  }
  const enforced = new Map<string,string>();
  let authorityTail:Promise<void> = Promise.resolve();
  let pollQueued = false;
  let reconciledAt = -Infinity;
  const pollOnce = async () => {
    try {
      const renewedRooms=new Set<Room>();
      for(const room of rooms.values())for(const shard of room.shards){
        if(shard.lease-bootMs()<40000)try{await ownerLease(room,shard);renewedRooms.add(room);}catch{
          if(shard.lease<=bootMs())for(const p of Array.from(room.peers))if(p.shard===shard)expire(p,room,'lease_expired');
        }
      }
      for(const room of renewedRooms)await refreshOrigins(room);
      const sessions:{project:string;room:string;session:string;running?:boolean}[]=[...rooms.entries()].map(([key,room])=>({project:room.project,room:JSON.parse(key)[1],session:room.session,running:true}));
      for(const pending of attachments.values())if(!sessions.some(row=>row.project===pending.project&&row.session===pending.session))sessions.push({project:pending.project,room:pending.room,session:pending.session});
      for(const cached of roomDataSessions.values())if(!sessions.some(s=>s.session===cached.session))sessions.push({project:cached.project,room:cached.room,session:cached.session});
      for(const {project,room,session} of lobbySessions.values())if(sessions.length<MAX_PENDING_SESSIONS&&!sessions.some(s=>s.session===session))sessions.push({project,room,session});
      if(!sessions.length)return;
      const rows=await store.call<PendingAuthorityRow[]>('pending',{sessions});
      for(const row of rows){
        if(row.payload.session&&['end_session','end_room'].includes(row.payload.reason))roomDataSessions.delete(row.payload.session);
        if(row.payload.reason==='spotlight'){
          const room=rooms.get(roomKey(row.payload.project,row.payload.room));
          if(!room || (row.payload.session && row.payload.session!==room.session))continue;
          room.spotlightSubject=row.payload.subject??null;
          recomputeStage(room);
          await store.call('receipt',{id:row.id,project:row.payload.project,generation:[...room.shards][0]?.generation??'stage'});
          continue;
        }
        if(row.payload.reason==='role_changed'||row.payload.reason==='lobby_changed'){
          const key=roomKey(row.payload.project,row.payload.room),room=rooms.get(key);
          if(!room||row.payload.session!==room.session){
            const seen=lobbySessions.get(key)?.seen;
            if(seen&&!seen.has(row.id)){seen.add(row.id);wakeLobbyWaiters(row.payload.project,row.payload.room);}
            continue;
          }
          if(row.payload.role&&row.payload.subject)applyRole(room,row.payload.subject,row.payload.role);
          if(row.payload.reason==='role_changed'&&[...attachments].some(pending=>pending.project===row.payload.project&&pending.session===row.payload.session&&pending.subject===row.payload.subject))continue;
          notifyLobby(row.payload.project,row.payload.room);
          wakeLobbyWaiters(row.payload.project,row.payload.room);
          await store.call('receipt',{id:row.id,project:row.payload.project,generation:[...room.shards][0]?.generation??'lobby'});
          continue;
        }
        const room=rooms.get(roomKey(row.payload.project,row.payload.room));
        if(room && row.payload.session && row.payload.session!==room.session)continue;
        if(room&&['end_session','end_room'].includes(row.payload.reason)){
          room.captions.close();
          ownCleanup(room.transcription.stop('session_ended'));
        }
        for(const shard of pool.activeShards().filter(shard=>shard.project===row.payload.project&&shard.session===row.payload.session)){
          const assigned=row.payload.assignments?.[shard.generation]??(row.payload.assignments?undefined:row.payload.connections);
          if(!assigned)continue;
          const key=row.id+':'+shard.generation;
          if(!enforced.has(key)){
            for(const pending of attachments)if(pending.shard===shard&&assigned.includes(pending.connection))pending.revoked=true;
            const targets=room?[...room.peers].filter(p=>p.shard===shard&&assigned.includes(p.grant.connection)):[];
            for(const p of targets)expire(p,room!,row.payload.reason);
            const closureResults=await Promise.allSettled(assigned.map((connection)=>{
              const pending=nativeClosures.get(connection);
              return pending?withTimeout(pending.finalize(),2000,'nativeClosure'):Promise.resolve();
            }));
            if(closureResults.some(r=>r.status==='rejected')||shard.worker.closed)continue;
            await shard.worker.dump();enforced.set(key,shard.generation);
          }
          await store.call('receipt',{id:row.id,project:row.payload.project,generation:shard.generation});enforced.delete(key);
        }
      }
      if(performance.now()-reconciledAt<RECONCILE_EVERY_MS)return;
      await store.call("reconcile", {sessions});
      reconciledAt=performance.now();
    } catch (e) { console.error("Authority delivery pending", errorMessage(e)); }
  };
  const serializeAuthority = <T>(run: () => Promise<T>): Promise<T> => {
    const result = authorityTail.then(run);
    authorityTail = result.then(() => {}, () => {});
    return result;
  };
  const pollAuthority = () => {
    if (pollQueued) return;
    pollQueued = true;
    void serializeAuthority(async () => { pollQueued = false; if (!closing) await pollOnce(); });
  };
  const maintenance=mode==='media'?undefined:startMaintenance(store,row=>meter.completeProcessing(row));
  const delivery=setInterval(pollAuthority,1000);
  let lastLagAlarmAt = 0;
  let lastStuckClosureAlarmAt = 0;
  const countStuckClosures = () => {
    const now = Date.now();
    let count = 0;
    for (const entry of nativeClosures.values()) {
      if (now - entry.createdAt > 10_000) count++;
    }
    if (count > 0 && now - lastStuckClosureAlarmAt >= 10_000) {
      lastStuckClosureAlarmAt = now;
      console.error(JSON.stringify({event: 'stuck_native_closure_alarm', count}));
    }
    return count;
  };
  const readEventLoopLag = () => {
    const hasCurrent = loopDelay.count > 0;
    const p50 = hasCurrent ? roundLagMs(loopDelay.percentile(50)) : lagWindow.p50;
    const p99 = hasCurrent ? roundLagMs(loopDelay.percentile(99)) : lagWindow.p99;
    const max = hasCurrent ? roundLagMs(loopDelay.max) : lagWindow.max;
    const lifetimeMax = Math.max(lagWindow.lifetimeMax, max);
    const alarm = p99 > 100;
    if (alarm && Date.now() - lastLagAlarmAt >= 10_000) {
      lastLagAlarmAt = Date.now();
      console.error(JSON.stringify({event: 'event_loop_lag_alarm', p50, p99, max, lifetimeMax}));
    }
    return {p50, p99, max, lifetimeMax, alarm};
  };
  const readMeterHealth=()=>meter.health();
  const backend=backendRoutes(store,pollAuthority,node.signalingUrl);
  const server = createServer((req, res) => {
    void (async () => {
    res.setHeader("Content-Type", "application/json");
    try {
      if (req.url === "/health" || req.url === "/health/ready") {
        const directLocal = isDirectLoopback(req.socket.remoteAddress, req.headers) && process.env.FLOCK_HEALTH_DETAIL !== '0';
        const turnHealth=turn.health();
        const turnAvailable=turnHealth.status!=="unavailable";
        if (!directLocal) {
          const hasWorker = pool.slotStates().some(slot => slot.available);
          const spoolAlive = meter.spoolAlive();
          const status = !pool.authorityAvailable ? "authority_unavailable" : (!hasWorker || !spoolAlive ? "degraded" : "ok");
          const ready = pool.authorityAvailable && hasWorker && spoolAlive;
          if (req.url === "/health/ready") {
            if (!ready) res.statusCode = 503;
            res.end(JSON.stringify({ status, ready, protocol: 1 }));
            return;
          }
          if (!pool.authorityAvailable) res.statusCode = 503;
          res.end(JSON.stringify({ status, ready, turnAvailable, protocol: 1 }));
          return;
        }
        const stuckNativeClosures=countStuckClosures();
        const workers=await withTimeout(workerObservations(),1500,'health.workers').catch(()=>null),udp=workers?.[0]?.udp??null;
        const liveWorkers=workers?.filter(worker=>worker.available).length??0;
        const mh=readMeterHealth();
        const status=!pool.authorityAvailable?"authority_unavailable":(liveWorkers===0||!mh.spoolAlive?"degraded":"ok");
        const ready=pool.authorityAvailable&&liveWorkers>0&&mh.spoolAlive;
        if (req.url === "/health/ready") {
          if (!ready) res.statusCode = 503;
          res.end(JSON.stringify({ status, ready, liveWorkers, stuckNativeClosures, spoolAlive:mh.spoolAlive }));
          return;
        }
        if(!pool.authorityAvailable)res.statusCode=503;
        const {p50, p99, max, lifetimeMax, alarm} = readEventLoopLag();
        const eventLoopLagMs={p50, p99, max, lifetimeMax};
        res.end(JSON.stringify({ status, ready, spoolAlive:mh.spoolAlive, turnAvailable, turn:turnHealth, eventLoopLagMs, eventLoopLagAlarm:alarm, admission:{delayed:pacer.delayed,expired:pacer.expired}, stuckNativeClosures, ...maintenance?.metrics(), metering:mh, protocol: 1, udp, workers, pipes:[...rooms.values()].reduce((a,r)=>{const p=r.pipes.snapshot();return {pairs:a.pairs+p.pairs,representations:a.representations+p.representations,references:a.references+p.references};},{pairs:0,representations:0,references:0}) }));
        return;
      }
      if (req.method === "GET" && req.url === "/metrics") {
        if (!allowMetrics(req, res)) return;
        const {p50, p99, max, lifetimeMax, alarm} = readEventLoopLag();
        const stuckClosures = countStuckClosures();
        const workers = await withTimeout(workerObservations(), 1500, 'metrics.workers').catch(() => []);
        const liveWorkers = workers.filter(worker => worker.available).length;
        const peersCount = [...rooms.values()].reduce((n, r) => n + r.peers.size, 0);
        const publications = publicationQuality([...rooms.values()].flatMap(room => [...room.peers].flatMap(p => [...p.producers.values()])));
        const rss = process.memoryUsage().rss;
        const mh = readMeterHealth();
        type MetricFamily = readonly [string, 'gauge' | 'counter', string, readonly string[]];
        const emitFamilies = (items: readonly MetricFamily[]) =>
          items.flatMap(([name, type, help, samples]) => [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples]);
        const lines = [
          ...emitFamilies([
            ['flock_authority_available', 'gauge', '1 when the independent media authority supervisor is live', [`flock_authority_available ${pool.authorityAvailable ? 1 : 0}`]],
            ['flock_degraded', 'gauge', '1 when the media authority, every worker slot, or the metering spool is unavailable', [`flock_degraded ${!pool.authorityAvailable || liveWorkers === 0 || !mh.spoolAlive ? 1 : 0}`]],
            ['flock_event_loop_lag_seconds', 'gauge', 'Windowed (10s) Gateway Node event-loop delay quantiles in seconds', [`flock_event_loop_lag_seconds{quantile="0.5"} ${p50 / 1000}`, `flock_event_loop_lag_seconds{quantile="0.99"} ${p99 / 1000}`]],
            ['flock_event_loop_lag_max_seconds', 'gauge', 'Windowed (10s) maximum observed Node event-loop delay in seconds', [`flock_event_loop_lag_max_seconds ${max / 1000}`]],
            ['flock_event_loop_lag_lifetime_max_seconds', 'gauge', 'Lifetime high-water Node event-loop delay in seconds', [`flock_event_loop_lag_lifetime_max_seconds ${lifetimeMax / 1000}`]],
            ['flock_event_loop_lag_alarm', 'gauge', '1 when event-loop p99 lag exceeds 100ms', [`flock_event_loop_lag_alarm ${alarm ? 1 : 0}`]],
            ['flock_stuck_native_closures', 'gauge', 'Native peer closures pending drain longer than 10 seconds', [`flock_stuck_native_closures ${stuckClosures}`]],
            ['flock_rooms_active', 'gauge', 'Active rooms hosted on this gateway', [`flock_rooms_active ${rooms.size}`]],
            ['flock_peers_active', 'gauge', 'Active participant connections hosted on this gateway', [`flock_peers_active ${peersCount}`]],
          ]),
          ...joins.lines(),
          ...emitFamilies([
            ['flock_publications_active', 'gauge', 'Unmuted published streams that are sending media', [`flock_publications_active ${publications.active}`]],
            ['flock_publications_degraded', 'gauge', 'Active published streams losing packets on the way to the gateway', [`flock_publications_degraded ${publications.degraded}`]],
            ['flock_turn_available', 'gauge', '0 when TURN is configured but not answering', [`flock_turn_available ${turn.health().status === 'unavailable' ? 0 : 1}`]],
            ['flock_workers_total', 'gauge', 'Configured mediasoup execution worker slots', [`flock_workers_total ${workers.length}`]],
            ['flock_workers_available', 'gauge', 'Healthy mediasoup execution worker slots', [`flock_workers_available ${liveWorkers}`]],
            ['flock_metering_pending', 'gauge', 'Unacknowledged metering checkpoints in local spool', [`flock_metering_pending ${mh.pending}`]],
            ['flock_metering_deferred', 'gauge', 'Deferred metering observations awaiting commit', [`flock_metering_deferred ${mh.deferred}`]],
            ['flock_metering_cursors_used', 'gauge', 'Active metering cursor count', [`flock_metering_cursors_used ${mh.cursors.used}`]],
            ['flock_metering_spool_alive', 'gauge', '1 when the metering spool worker is alive', [`flock_metering_spool_alive ${mh.spoolAlive ? 1 : 0}`]],
            ['flock_metering_spool_restarts_total', 'counter', 'In-process metering spool worker respawns', [`flock_metering_spool_restarts_total ${mh.restarts}`]],
            ['flock_metering_last_write_timestamp_seconds', 'gauge', 'Unix timestamp of the last durable metering spool write', [`flock_metering_last_write_timestamp_seconds ${(mh.lastWriteAt ?? 0) / 1000}`]],
            ['flock_process_resident_memory_bytes', 'gauge', 'Gateway Node process RSS in bytes', [`flock_process_resident_memory_bytes ${rss}`]],
          ]),
        ];
        lines.push(...formatWorkerMetrics(workers));
        if (maintenance) lines.push(...maintenance.lines());
        res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        res.end(lines.join('\n') + '\n');
        return;
      }

      if (serveCapabilities(req, res)) return;
      if (mode !== 'media' && await backend(req, res)) return;
      res.statusCode = 404;
      res.end(JSON.stringify({ code: "not_found" }));
    } catch (e) {
      sendError(res, e);
    }
    })();
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const socketAlive = new WeakMap<WebSocket, boolean>();
  const wsPingTimer = wsPingMs > 0 ? setInterval(() => {
    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (socketAlive.get(client) === false) { closeCauses.record(client, "ping_timeout"); client.terminate(); continue; }
      socketAlive.set(client, false);
      client.ping();
    }
  }, wsPingMs).unref() : undefined;
  const maxUnauthWs = Math.max(256, participantLimit);
  const unauthSockets = new Set<WebSocket>();
  const unauthByIp = new Map<string, number>();
  const socketIp = new WeakMap<WebSocket, string>();
  const releaseUnauth = (ws: WebSocket) => {
    if (!unauthSockets.delete(ws)) return;
    const ip = socketIp.get(ws);
    if (!ip) return;
    const next = (unauthByIp.get(ip) ?? 1) - 1;
    if (next > 0) unauthByIp.set(ip, next); else unauthByIp.delete(ip);
  };
  let pendingRecorders = 0;
  const pendingRecordersByIp = new Map<string, number>();
  let activeRecorders = 0;
  const MAX_PENDING_RECORDERS = 8;
  const MAX_PENDING_RECORDERS_PER_IP = 2;
  const maxActiveRecorders = clampEnv(process.env.FLOCK_MAX_ACTIVE_RECORDERS, 1, 256, 64);
  const SAFE_RECORDER_RUN = /^[a-f0-9]{32}$/;
  const SAFE_RECORDER_CRED = /^[a-f0-9]{64}$/;
  let preAuthInflight = 0;
  const preAuthInflightByIp = new Map<string, number>();
  const maxPreAuthInflight = Math.min(32, Math.max(8, admissionConcurrency * 2));
  const maxPreAuthInflightPerIp = Math.max(4, Math.floor(maxPreAuthInflight / 2));
  const preAuthFailures = new Map<string, { at: number; count: number }>();
  const lobbyByToken = new Map<string, WebSocket>();
  const resumeFailures = new Map<string, { at: number; count: number }>();
  const bumpFailure = (map: Map<string, { at: number; count: number }>, ip: string) => {
    if (!ip || isLoopbackAddress(ip)) return;
    const now = performance.now(), cur = map.get(ip);
    if (!cur || now - cur.at >= 60_000) {
      map.delete(ip);
      if (map.size >= 4096) { const oldest = map.keys().next().value; if (oldest !== undefined) map.delete(oldest); }
      map.set(ip, { at: now, count: 1 });
    } else cur.count++;
  };
  const acquirePreAuth = (ws: WebSocket) => {
    const ip = socketIp.get(ws) ?? '', perIp = !isLoopbackAddress(ip);
    const fail = perIp ? preAuthFailures.get(ip) : undefined;
    if (fail && performance.now() - fail.at < 60_000 && fail.count >= 12) {
      setImmediate(() => { if (ws.readyState === WebSocket.OPEN) ws.close(4003, 'rate_limited'); });
      throw new AuthError('rate_limited', 'Too many failed admission attempts');
    }
    if (preAuthInflight >= maxPreAuthInflight || (perIp && (preAuthInflightByIp.get(ip) ?? 0) >= maxPreAuthInflightPerIp))
      throw new AuthError('room_busy', 'Admission queue full; retry with jitter');
    preAuthInflight++;
    if (perIp) preAuthInflightByIp.set(ip, (preAuthInflightByIp.get(ip) ?? 0) + 1);
    return () => {
      preAuthInflight--;
      if (!perIp) return;
      const next = (preAuthInflightByIp.get(ip) ?? 1) - 1;
      if (next > 0) preAuthInflightByIp.set(ip, next); else preAuthInflightByIp.delete(ip);
    };
  };
  const CREDENTIAL_ERRORS = new Set(['invalid_grant', 'grant_expired', 'grant_replayed', 'scope_mismatch']);
  const recordPreAuthFailure = (ws: WebSocket, error: unknown) => {
    if (error instanceof AuthError && CREDENTIAL_ERRORS.has(error.code)) bumpFailure(preAuthFailures, socketIp.get(ws) ?? '');
  };
  const clearPreAuthFailure = (ws: WebSocket) => { const ip = socketIp.get(ws); if (ip) preAuthFailures.delete(ip); };
  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== "/signal") {
      socket.destroy();
      return;
    }
    const ip = clientIp(req);
    const proxied = hasProxyHeaders(req.headers);
    const perIpLimit = !isLoopbackAddress(ip) ? 32 : proxied ? Math.min(maxUnauthWs, 128) : maxUnauthWs;
    if (unauthSockets.size >= maxUnauthWs || (unauthByIp.get(ip) ?? 0) >= perIpLimit) {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.options.perMessageDeflate = req.headers['x-flock-recorder-run'] === undefined && signalDeflate(req.headers['sec-websocket-extensions']);
    wss.handleUpgrade(req, socket, head, ws => {
      socketIp.set(ws, ip);
      unauthSockets.add(ws);
      unauthByIp.set(ip, (unauthByIp.get(ip) ?? 0) + 1);
      ws.once("close", () => releaseUnauth(ws));
      wss.emit("connection", ws, req);
    });
  });
  const admissionLanes = new Map<string,{active:number;waiting:Array<()=>void>}>();
  const laneEnter=(laneKey:string)=>new Promise<void>((resolve,reject)=>{
    let lane=admissionLanes.get(laneKey);
    if(!lane){lane={active:0,waiting:[]};admissionLanes.set(laneKey,lane);}
    if(lane.active<admissionConcurrency){lane.active++;resolve();return;}
    const timer=setTimeout(()=>{
      const at=lane!.waiting.indexOf(wake);
      if(at>=0)lane!.waiting.splice(at,1);
      reject(new AuthError("room_busy","Admission queue wait exceeded budget; retry with jitter"));
    },750);
    timer.unref?.();
    const wake=()=>{clearTimeout(timer);lane!.active++;resolve();};
    lane.waiting.push(wake);
  });
  const laneLeave=(laneKey:string)=>{
    const lane=admissionLanes.get(laneKey);
    if(!lane)return;
    lane.active--;
    const next=lane.waiting.shift();
    if(next)next();
    else if(lane.active<=0)admissionLanes.delete(laneKey);
  };
  const mutedAt=new WeakMap<mediasoup.types.Producer,number>();
  const createRoom=(grant:Grant,routerCaps:mediasoup.types.RtpCapabilities):Room=>{
    const {project,session,room:roomId}=grant;
    const peers=new Set<Peer>();
    const peersByConnection=new Map<string,Peer>();
    const producersById=new Map<string,{peer:Peer;producer:mediasoup.types.Producer}>();
    const find=(connection:string)=>peersByConnection.get(connection);
    const run=processing?.room({project,room:roomId,session});
    const audible=(producer:mediasoup.types.Producer,lingerMs:number)=>!producer.closed&&(!producer.paused||performance.now()-(mutedAt.get(producer)??-Infinity)<lingerMs);
    const sources=function*(lingerMs=0){
        for(const owner of peers)for(const producer of owner.producers.values()){
          if(producer.kind!=='audio'||!audible(producer,lingerMs))continue;
          yield {id:producer.id,owner,producer,speaker:()=>{
            if(!peers.has(owner)||owner.captionRevoked||!dailyEligible(owner)||!audible(producer,lingerMs)||!owner.grant.actions.includes('publish_audio'))return;
            const {connection,subject,display_name}=owner.grant;
            return {connection,subject,displayName:display_name??subject};
          }};
        }
      };
    const transcription=new TranscriptionCapture({
      call:(action,body)=>store.call('transcription-'+action,{...body,project,room:roomId,session,gateway:captureGateway}),
      videoReady:async run=>{
        try{
          const result=await store.call<{ready:boolean;outcome?:string}>('recording-status',{run,gateway:captureGateway});
          if(result.outcome&&!result.ready)throw new AuthError('recording_unavailable','Recording renderer could not start');
          return result.ready;
        }catch(error){
          if(error instanceof AuthError&&error.code==='control_unavailable')return false;
          throw error;
        }
      },
      changed:state=>{
        const prepared=prepareBroadcast({event:'transcription',data:state});
        for(const p of peers)if(dailyEligible(p))sendBroadcast(p.ws,prepared);
      },
      names:()=>{
        const unique=new Set<string>();
        for(const p of peers)if(dailyEligible(p))unique.add(p.grant.display_name??p.grant.subject);
        return Array.from(unique).slice(0,100);
      },
      sources:function*(){
        for(const source of sources())yield {id:source.id,speaker:()=>{
          const speaker=source.speaker();
          return speaker&&{...speaker,generation:source.owner.shard.generation};
        },tap:async(packet,signal,gap)=>{
          const read=rtpTimeline(packet,gap);
          const tap=await RtpTap.open(source.owner.shard.router,source.producer,rtp=>{if(source.speaker())read(rtp);},signal,'capture');
          try{await tap.resume();}catch(error){tap.close();throw error;}
          return ()=>tap.close();
        }};
      },
    });
    const captions:CaptionRoom<RoomCaptionSource>=new CaptionRoom<RoomCaptionSource>({
      encrypted:grant.e2ee_required,available:!!run,
      demand:enabled=>{const pending=run?.setDemand(enabled);if(pending)ownCleanup(pending);},
      authorized:connection=>{
        const p=find(connection);
        return !!p&&!p.captionRevoked&&dailyEligible(p)&&p.grant.actions.includes('use_captions');
      },
      deliver:(connection,event)=>{
        const p=find(connection);
        if(!p)return;
        if(event.type==='subscription'){
          send(p.ws,{event:'caption',data:event});return;
        }
        const backlog=p.ws.bufferedAmount;
        if(backlog<65536){
          p.captionOutputOverloaded=false;
          send(p.ws,{event:'caption',data:event});
        }else if(backlog<131072&&event.type==='text'&&!p.captionOutputOverloaded){
          p.captionOutputOverloaded=true;
          send(p.ws,{event:'caption',data:{type:'status',producerId:event.caption.producerId,status:'overloaded'}});
        }
      },
      sources:function*(){
        const all=[...sources(CAPTION_LINGER_MS)];
        if(all.length<=captionMaxSpeakers){yield* all;return;}
        const activeIds=fresh.audio.rankActive(all.map(s=>s.id),performance.now());
        for(const item of selectCaptionSources(all.map(s=>({producerId:s.id,source:s})),activeIds,fresh.captionLastActive,captionMaxSpeakers))yield item.source;
      },
      process:(source,events)=>{
        const {owner,producer}=source;
        return run!.track({
          router:owner.shard.router,producer,events,
          hints:()=>captionHints(fresh.captionTitle,[owner,...[...peers].filter(p=>p!==owner&&dailyEligible(p))].map(p=>p.grant.display_name??p.grant.subject)),
          authorized:()=>!!source.speaker()&&captions.hasAuthorizedSubscribers(),
          meter:()=>meter.processing.open(()=>({
            project,connection:owner.grant.connection,execution_generation:owner.shard.generation,jti:owner.grant.jti,exp:owner.grant.exp,
          }),producer.id),
        });
      },
    });
    let cached=roomDataSessions.get(session);
    if(!cached)cached={project,room:roomId,session,data:new RoomData(),lastActiveAt:Date.now()};
    else cached.lastActiveAt=Date.now();
    const routerVideo=routerVideoCodecs(routerCaps);
    const fresh:Room={transcription,captionTitle:grant.caption_title??'',captions,captionLastActive:new Map(),data:cached.data,daily:new Daily(),pipes:new RoomPipes(),videos:new Map(),audioProducers:new Map(),tracking:new RoomTracking(routerVideo,peer=>peers.has(peer)),publisherDemand:new PublisherDemand(),audio:new AudioSelection(),shards:new Set(),volumeHandlers:new Map(),audioLead:'',audioSlots:new Map(),activeSpeakersKey:'',activeSpeakersAt:0,roster:new Roster(),rosterPending:[],rosterTimer:undefined,peers,peersByConnection,producersById,session,project,inflight:0,stage:new SharedStage(SHARED_STAGE_SIZE),spotlightSubject:null,stageSpotlight:null,stageSent:{active:false,version:0,epoch:0,members:[],spotlight:null},routerCaps,videoCodecs:[...routerVideo],recorders:new Map()};
    fresh.audioTimer=setInterval(()=>{reconcileAudio(fresh);recomputeStage(fresh,'tick');},200);fresh.audioTimer.unref();
    return fresh;
  };
  const teardownEmptyRoom=(laneKey:string,room:Room)=>{
    if(room.peers.size===0&&room.inflight===0&&rooms.get(laneKey)===room){
      clearInterval(room.audioTimer);clearTimeout(room.rosterTimer);room.rosterPending.length=0;room.publisherDemand.close();room.pipes.close();room.captions.close();
      for(const shard of room.shards){detachVolumeHandler(room,shard);ownCleanup(pool.retire(shard).catch(()=>{}));}
      room.shards.clear();rooms.delete(laneKey);
    }
  };
  const reservations = new Map<string,number>();
  wss.on("connection", (ws,req) => {
    const admissionAbort=new AbortController();
    socketAlive.set(ws, true);
    ws.on("pong", () => { socketAlive.set(ws, true); });
    ws.on("message", () => { socketAlive.set(ws, true); });
    const recorder=req.headers['x-flock-recorder-run'];
    if(recorder!==undefined){
      const attemptHeader=req.headers['x-flock-recorder-attempt'];
      const credHeader=req.headers['x-flock-recorder-credential'];
      const directRecorder = isDirectLoopback(req.socket.remoteAddress, req.headers);
      const recIp = socketIp.get(ws) ?? '';
      const ipPending = pendingRecordersByIp.get(recIp) ?? 0;
      const pendingLimit = directRecorder ? MAX_PENDING_RECORDERS * 2 : MAX_PENDING_RECORDERS;
      if(typeof recorder!=='string'||typeof attemptHeader!=='string'||typeof credHeader!=='string'
         ||!SAFE_RECORDER_RUN.test(recorder)||!SAFE_RECORDER_RUN.test(attemptHeader)||!SAFE_RECORDER_CRED.test(credHeader)
         ||pendingRecorders>=pendingLimit||(!directRecorder&&ipPending>=MAX_PENDING_RECORDERS_PER_IP)
         ||activeRecorders>=maxActiveRecorders){
        ws.close(4003,'invalid_recorder');
        setTimeout(()=>ws.terminate(),250).unref();
        return;
      }
      pendingRecorders++;
      if(!directRecorder)pendingRecordersByIp.set(recIp,ipPending+1);
      let recorderAttached=false, recorderReleased=false;
      const releasePending=()=>{
        if(recorderReleased)return;
        recorderReleased=true;
        clearTimeout(attachDeadline);
        pendingRecorders=Math.max(0,pendingRecorders-1);
        if(!directRecorder){
          const left=(pendingRecordersByIp.get(recIp)??1)-1;
          if(left>0)pendingRecordersByIp.set(recIp,left); else pendingRecordersByIp.delete(recIp);
        }
      };
      const attachDeadline=setTimeout(()=>{releasePending();ws.terminate();},5000).unref();
      ws.once('close',()=>{
        releasePending();
        if(recorderAttached){recorderAttached=false;activeRecorders=Math.max(0,activeRecorders-1);}
      });
      const recorderId=Symbol('recorder');
      const fields={run:recorder,attempt:attemptHeader,credential:credHeader,gateway:captureGateway};
      const activeRoom=(g:{project:string;room:string;session:string})=>{const r=rooms.get(roomKey(g.project,g.room));return r?.session===g.session?r:undefined;};
      const handle=acceptRecorder(ws,async action=>{
        try{
          return await store.call('recording-'+action,fields);
        }catch(error){
          if(action==='attach')releasePending();
          throw error;
        }
      },grant=>{
        const room=activeRoom(grant);
        if(!room||!room.transcription.acceptsRecorder(grant.capture))return;
        const peers=[...room.peers].filter(dailyEligible);
        const stage=stageView(room);
        const publications=peers.flatMap(peer=>{
          const items=[];
          for(const producer of peer.producers.values()){
            if(!producer.closed&&!producer.paused&&
              peer.grant.actions.includes(producer.kind==='audio'?'publish_audio':producer.appData.source==='screen'?'publish_screen':'publish_video')){
              items.push({producer,shard:peer.shard,connection:peer.grant.connection,authority:peer.authority});
            }
          }
          return items;
        });
        const audible=publications.filter(p=>p.producer.kind==='audio');
        const loudest=room.audio.rank(audible.map(p=>p.producer.id),performance.now())[0];
        const selected=stage.active?stage.members:publications.flatMap(p=>p.producer.kind==='video'&&p.producer.appData.source!=='screen'?[p.producer.id]:[]);
        return {
          members:peers.slice(0,25).map(p=>({connection:p.grant.connection,name:p.grant.display_name??p.grant.subject})),
          spotlight:stage.spotlight, activeSpeaker:audible.find(p=>p.producer.id===loudest)?.connection??null,
          stage:selected, publications:publications.filter(p=>p.producer.kind==='audio'||p.producer.appData.source==='screen'||selected.includes(p.producer.id)),
        };
      },{
        signalUrl:remoteRecorderUrl,
        onAttach:grant=>{
          releasePending();
          if(!recorderAttached){
            if(activeRecorders>=maxActiveRecorders){
              ws.close(4003,'recording_capacity');
              setTimeout(()=>ws.terminate(),250).unref();
              return;
            }
            recorderAttached=true;
            activeRecorders++;
          }
          releaseUnauth(ws);
          const room=activeRoom(grant);
          if(room){room.recorders.set(recorderId,{handle});reconcileVideo(room);reconcileRoomCodecs(room);}
        },
        onCapabilities:(grant,rtpCapabilities)=>{const room=activeRoom(grant);const entry=room?.recorders.get(recorderId);if(room&&entry){entry.codecs=supportedVideoCodecs(room.routerCaps,rtpCapabilities);room.tracking.syncRecorder(recorderId,entry.codecs,true);reconcileRoomCodecs(room);}},
        onLayersChanged:grant=>{const room=activeRoom(grant);if(room)reconcileVideo(room);},
        onClose:grant=>{const room=activeRoom(grant);const entry=room?.recorders.get(recorderId);if(room&&entry&&room.recorders.delete(recorderId)){room.tracking.syncRecorder(recorderId,entry.codecs,false);reconcileVideo(room);reconcileRoomCodecs(room);}},
      });
      return;
    }
    let peer: Peer | undefined, room: Room | undefined;
    const authDeadline = setTimeout(
      () => ws.close(4001, "join timeout"),
      10000,
    );
    let lobbyGrant:LobbyGrant|undefined;
    let lobbyWaiting=false;
    let lobbyTimer:ReturnType<typeof setTimeout>|undefined;
    let lobbyAt=0,lobbyCalls=0;
    let queue = Promise.resolve();
    let queued=0;
    let readRoster:ReturnType<typeof rosterReader>|undefined;
    const allocateTransport = async (targetPeer: Peer, direction: "send" | "recv", receiveKind?: "audio" | "video") => {
      const t = await targetPeer.shard.router.createWebRtcTransport({
        webRtcServer: targetPeer.shard.rtc,
        initialAvailableOutgoingBitrate,
        enableUdp: true,
        enableTcp: rtcTcp,
        preferUdp: true,
        appData: {participant: true},
      });
      try{if(direction==='send'&&maxIncomingBitrate>0)await t.setMaxIncomingBitrate(maxIncomingBitrate);await deadlines(t,targetPeer.authority,targetPeer.shard.lease);}catch(error){t.close();throw error;}
      const slot = receiveKind ? `${direction}-${receiveKind}` : direction;
      const logMedia = (event: string, fields: DiagnosticFields) => connectionLog(event, targetPeer, undefined, {transport: slot, ...fields});
      if (targetPeer.transportSlots.has(slot)) logMedia('media_transport_replaced', {});
      targetPeer.transportSlots.add(slot);
      watchTransport(t, logMedia);
      const gaps = direction === 'send' ? new MediaGapDetector(logMedia) : undefined;
      const unwatched = (id: string) => rooms.get(roomKey(targetPeer.grant.project, targetPeer.grant.room))?.publisherDemand.paused(id) ?? false;
      const mediaExpected = () => [...targetPeer.producers.values()].some(p => !p.closed && !p.paused && p.appData.source !== 'screen' && !unwatched(p.id));
      meter.track(t, {project:targetPeer.grant.project,connection:targetPeer.grant.connection,execution_generation:targetPeer.shard.generation,jti:targetPeer.grant.jti,exp:targetPeer.grant.exp},
        gaps && (stats => gaps.observe(stats.rtpBytesReceived, mediaExpected(), performance.now())));
      targetPeer.transports.set(t.id, {
        transport: t,
        direction,
        receiveKind,
        allocation: direction === 'recv' && receiveKind !== 'audio' ?
          VideoAllocation.create(t, layerRecovery) : undefined,
        startFloor: direction === 'recv' && receiveKind !== 'audio' && layerRecovery ? new VideoStartFloor(t) : undefined,
      });
      return {
        id: t.id,
        iceParameters: t.iceParameters,
        iceCandidates: t.iceCandidates,
        dtlsParameters: t.dtlsParameters,
      };
    };
    ws.on("message", (raw) => {
      if ((peer && (peer.ws !== ws || peer.signaling?.rebinding)) || ws.readyState !== WebSocket.OPEN) return;
      const maxQueued = peer ? 64 : 8;
      if(++queued>maxQueued){closeCauses.record(ws,"slow_consumer_queue");ws.close(4008,"slow_consumer");return;}
      queue = queue
        .then(async () => {
          let id: unknown;
          let method: unknown;
          let opId: string | undefined;
          let opKey: string | undefined;
          let opSignaling: SignalingContinuity | undefined;
          let announceJoin: (() => void) | undefined;
          let opResolve: ((value: unknown) => void) | undefined;
          let opReject: ((error: unknown) => void) | undefined;
          let opPromise: Promise<unknown> | undefined;
          try {
            const m = JSON.parse(decodeRawData(raw));
            id = m.id;
            if (typeof m.method !== 'string') throw new Error('Unknown method');
            method = m.method;
            opId = typeof m.opId === 'string' && m.opId.length > 0 && m.opId.length <= 128 ? m.opId : undefined;
            const b = m.data ?? {};
            if (m.method === "resumeSignal") {
              pool.assertAuthority();
              const ip = socketIp.get(ws) ?? '';
              const trackResumeIp = Boolean(ip) && !isLoopbackAddress(ip);
              const previous = !peer && !lobbyGrant && typeof b.key === 'string' ? resumable.get(b.key) : undefined;
              const target = previous?.peer;
              const signaling = target?.signaling;
              if (!previous || !target || !signaling || bootMs() >= target.authority || bootMs() >= target.shard.lease || target.shard.worker.closed) {
                const failEntry = trackResumeIp ? resumeFailures.get(ip) : undefined;
                if (failEntry && performance.now() - failEntry.at < 60_000 && failEntry.count >= 5) {
                  setImmediate(() => { if (ws.readyState === WebSocket.OPEN) ws.close(4003, 'resume_unavailable'); });
                } else bumpFailure(resumeFailures, ip);
                throw new AuthError('resume_unavailable', 'Signaling cannot resume');
              }
              if (signaling.rebinding) throw new AuthError('resume_pending', 'Signaling reattachment in progress');
              const previousSocket = target.ws;
              signaling.rebinding = true;
              try {
                await target.drained();
                if (ws.readyState !== WebSocket.OPEN || resumable.get(b.key) !== previous ||
                    bootMs() >= target.authority || bootMs() >= target.shard.lease || target.shard.worker.closed)
                  throw new AuthError('resume_unavailable', 'Signaling cannot resume');
                const replay = signaling.replay(b.cursor);
                if (!replay) {
                  if (previousSocket.readyState !== WebSocket.OPEN) {
                    cleanup(target, previous.room, false, true, 'signal_replay_unavailable');
                  }
                  throw new AuthError('resume_unavailable', 'Signaling cannot resume');
                }
                clearTimeout(authDeadline);
                releaseUnauth(ws);
                if (!signaling.timer) connectionLog("signaling_recovery_start", target, "stale_socket");
                clearTimeout(signaling.timer);
                signaling.timer = undefined;
                signaling.leavingAt = -Infinity;
                socketSignaling.delete(previousSocket);
                target.ws = ws;
                target.drained = () => queue;
                peer = target;
                room = previous.room;
                readRoster = rosterReader(room.roster, target.grant.connection);
                socketSignaling.set(ws, signaling);
                previousSocket.close(4008, 'signal_replaced');
                send(ws, {id, result: {connection: target.grant.connection}}, !carriesSecret(method));
                connectionLog("signaling_recovery_end", target, "resumed");
                for (const frame of replay) sendFrame(ws, frame);
                return;
              } finally {
                signaling.rebinding = false;
              }
            }
            const result = await (async () => {
            if(m.method==='enterLobby'){
              if(peer)throw new AuthError('invalid_state','Already joined');
              const now=performance.now();
              if(now-lobbyAt>=10_000){lobbyAt=now;lobbyCalls=1;}
              else if(++lobbyCalls>20)throw new AuthError('rate_limited','Too many lobby requests');
              const lobbyPayload=pickGrantRequest(b);
              if(lobbyGrant && lobbyGrant.token!==lobbyPayload.token)throw new AuthError('invalid_state','Lobby identity is fixed for this socket');
              const lobbyToken=typeof lobbyPayload.token==='string'?lobbyPayload.token:undefined;
              const existingLobbyWs=lobbyToken?lobbyByToken.get(lobbyToken):undefined;
              if(existingLobbyWs && existingLobbyWs!==ws && existingLobbyWs.readyState===WebSocket.OPEN)throw new AuthError('invalid_state','Grant already waiting in lobby');
              const reservedToken=lobbyToken&&existingLobbyWs!==ws?lobbyToken:undefined;
              const firstEntry=!lobbyGrant;
              const releasePreAuth=acquirePreAuth(ws);
              if(reservedToken)lobbyByToken.set(reservedToken,ws);
              let lobbyResult:LobbyEnterReply;
              try{lobbyResult=await store.call<LobbyEnterReply>('lobby-enter',lobbyPayload);clearPreAuthFailure(ws);}
              catch(error){if(reservedToken&&lobbyByToken.get(reservedToken)===ws)lobbyByToken.delete(reservedToken);recordPreAuthFailure(ws,error);throw error;}
              finally{releasePreAuth();}
              if(ws.readyState!==WebSocket.OPEN){
                const owned=Boolean(lobbyToken&&lobbyByToken.get(lobbyToken)===ws);
                if(owned&&lobbyToken)lobbyByToken.delete(lobbyToken);
                removeLobbyWaiter(lobbyPayload.project,lobbyPayload.room,ws);
                if(lobbyResult.status==='waiting'&&owned)ownCleanup(store.call('lobby-leave',lobbyPayload).then(()=>notifyLobby(lobbyPayload.project,lobbyPayload.room)).catch(()=>{}));
                return lobbyResult;
              }
              releaseUnauth(ws);
              if(firstEntry && lobbyResult.status==='waiting')notifyLobby(lobbyPayload.project,lobbyPayload.room);
              if(lobbyResult.status==='waiting'){
                lobbyWaiting=true;
                addLobbyWaiter(lobbyPayload.project,lobbyPayload.room,ws);
                lobbySessions.set(roomKey(String(lobbyPayload.project),String(lobbyPayload.room)),{project:String(lobbyPayload.project),room:String(lobbyPayload.room),session:lobbyResult.session,seen:lobbySessions.get(roomKey(String(lobbyPayload.project),String(lobbyPayload.room)))?.seen??new Set()});
              } else {
                lobbyWaiting=false;
                removeLobbyWaiter(lobbyPayload.project,lobbyPayload.room,ws);
              }
              lobbyGrant={token:lobbyPayload.token,project:lobbyPayload.project,room:lobbyPayload.room,session:lobbyPayload.session,incarnation:lobbyPayload.incarnation};
              clearTimeout(authDeadline);clearTimeout(lobbyTimer);
              const ttlMs=lobbyResult.status==='waiting'?Math.max(1,(Number(lobbyResult.expires_at)*1000)-Date.now()):15_000;
              lobbyTimer=setTimeout(()=>ws.close(4003,'grant_expired'),ttlMs);
              return lobbyResult;
            } else if (m.method === "join") {
              pool.assertAuthority();
              if (peer) throw new AuthError("invalid_state", "Already joined");

              if (b.protocol !== 1)
                throw new AuthError(
                  "unsupported_protocol",
                  "Only protocol 1 is supported",
                );
              const admissionDemand=new ReceiverDemand(maxVisibleCameras);
              if(b.initialReceiverDemand!==undefined){
                if(b.receiverDemandProtocol!==1||!b.initialReceiverDemand||typeof b.initialReceiverDemand!=='object')throw new AuthError('invalid_demand','Initial intent requires receiver-demand protocol 1');
                admissionDemand.replace(b.initialReceiverDemand.revision,b.initialReceiverDemand.visible,b.initialReceiverDemand.pins??[]);
              }
              const admissionStarted=performance.now();
              const scaleTiming:ScaleTiming={queueMs:0};
              if (!meter.spoolAlive()) throw new AuthError("metering_unavailable", "Metering spool unavailable; retry shortly");
              const inspectPayload=pickGrantRequest(b);
              const admissionKey=roomKey(String(inspectPayload.project),String(inspectPayload.room));
              const releasePreAuth = acquirePreAuth(ws);
              let selected:{session:string;connection:string;subject:string};
              try {
                selected = await store.call<{session:string;connection:string;subject:string}>('inspect-grant', inspectPayload);
                clearPreAuthFailure(ws);
              } catch (error) {
                recordPreAuthFailure(ws, error);
                if (error instanceof AuthError && ['replacement_unavailable', 'fence_required'].includes(error.code)) {
                  clearTimeout(authDeadline);
                  ws.close(4003, 'replacement_unavailable');
                }
                throw error;
              } finally {
                releasePreAuth();
              }
              if (ws.readyState !== WebSocket.OPEN) throw new AuthError("room_busy", "Queued admission expired; retry with jitter");
              const reserved=reservations.get(admissionKey)??0;
              const available=participantLimit-(rooms.get(admissionKey)?.peers.size??0);
              if(reserved>=Math.min(32,Math.max(1,available)))throw new AuthError("room_busy","Admission queue full; retry with jitter");
              reservations.set(admissionKey,reserved+1);
              let admitted:Grant|undefined;
              let attachment:Parameters<typeof attachments.add>[0]|undefined;
              let inflightRoom:Room|undefined;
              let home:Awaited<ReturnType<ExecutionPool["reserve"]>>|undefined;
              let key=admissionKey;
              let joinReply:JoinReply|undefined;
              try{
                await laneEnter(admissionKey);
                try{
                  if(!await pacer.enter(admissionStarted+750,admissionAbort.signal))throw new AuthError("room_busy","Admission pacing budget exceeded; retry with jitter");
                  if(ws.readyState!==WebSocket.OPEN)throw new AuthError("room_busy","Queued admission expired; retry with jitter");
                scaleTiming.queueMs=performance.now()-admissionStarted;
                if(process.env.SCALE_TRACE==='1')console.log('SCALE_JOIN_QUEUE',JSON.stringify({waitMs:performance.now()-admissionStarted}));
                try{
                  const mapped=rooms.get(admissionKey);
                  if(mapped && mapped.session!==selected.session)throw new AuthError('room_busy','Prior call cleanup is still in progress');
                  home=await pool.reserve(String(inspectPayload.project),selected.session);
                  if(!selected.connection)throw new AuthError('unsupported_protocol','Control must identify pending attachments');
                  attachment={connection:selected.connection,subject:selected.subject,project:String(inspectPayload.project),room:String(inspectPayload.room),session:selected.session,shard:home.shard,revoked:false};
                  attachments.add(attachment);
                }catch(error){if(error instanceof AuthError&&['replacement_unavailable','fence_required'].includes(error.code)){clearTimeout(authDeadline);ws.close(4003,'replacement_unavailable');}throw error;}
                const g = await store.call<Grant>("admit", { token: b.token, project: b.project, room: b.room, protocol: b.protocol, generation: home.shard.generation, operation_id: randomUUID(), turn_requested: turn.health().status === "ready" }, timing=>{scaleTiming.admit=timing;});
                admitted=g;
                if (lobbyGrant) removeLobbyWaiter(lobbyGrant.project, lobbyGrant.room, ws);
                if(lobbyGrant && typeof lobbyGrant.token==='string' && lobbyByToken.get(lobbyGrant.token)===ws)lobbyByToken.delete(lobbyGrant.token);
                clearTimeout(lobbyTimer);lobbyGrant=undefined;lobbyWaiting=false;
                pool.assertAuthority();
                if(attachment?.revoked)throw new AuthError('endpoint_closed','Endpoint closed during admission');
                if(b.initialReceiverDemand!==undefined&&!g.actions.includes('subscribe'))throw new AuthError('action_denied','Initial receiver intent requires subscribe');
                key = roomKey(g.project, g.room);
                room=rooms.get(key);
                if(room && room.session!==g.session)throw new AuthError('session_ended','Prior incarnation is still draining');
                if(!room){room=createRoom(g,home.shard.router.rtpCapabilities);rooms.set(key,room);}
                if(b.initialReceiverDemand!==undefined&&room.peers.size>=sharedStageThreshold){
                  const activeRoom=room;
                  admissionDemand.trimCameras(maxVisibleCameras,id=>Boolean(activeRoom.videos.get(id)&&isScreenVideo(activeRoom,id)));
                }
                room.inflight++;inflightRoom=room;
                if(!room.shards.has(home.shard)){
                  room.shards.add(home.shard);const currentRoom=room;const shardId=home.shard.id;
                  const onVolumes=(rows:mediasoup.types.AudioLevelObserverVolume[])=>{
                    const now=performance.now();currentRoom.audio.observe(rows.flatMap(r=>r.producer.closed?[]:[{id:r.producer.id,db:r.volume}]),now,shardId);
                    const lead=currentRoom.audio.rank([...audioOwners(currentRoom).keys()],now).slice(0,3).sort().join();
                    if(lead===currentRoom.audioLead){
                      if(currentRoom.peers.size<=ORDINARY_AUDIO_ROOM_SIZE)reconcileAudio(currentRoom);
                      return;
                    }
                    currentRoom.audioLead=lead;reconcileAudio(currentRoom);
                    setTimeout(()=>{if(currentRoom.peers.size)reconcileAudio(currentRoom);},210).unref();
                  };
                  room.volumeHandlers.set(home.shard,onVolumes);
                  home.shard.observer.on('volumes',onVolumes);
                }
                let replaced: Peer[] | undefined;
                for (const old of room.peers) if (old.grant.subject === g.subject && old.grant.endpoint === g.endpoint) (replaced ??= []).push(old);
                if (replaced) {
                  for (const old of replaced) {
                    if (!room.peers.has(old)) continue;
                    send(old.ws,{event:"authorityClosed",data:{reason:"attachment_replaced"}});
                    cleanup(old,room,true,false,"attachment_replaced"); old.ws.close(4003,"attachment_replaced");
                    await pool.barrier();
                  }
                }
                if (home.shard.router.closed) throw new AuthError("retry_required","Previous attachment retired; request fresh grant");
                if (ws.readyState !== WebSocket.OPEN) throw new Error("Socket closed");
                if (room.peers.size >= participantLimit) throw new AuthError("room_full",`Room is full (maximum ${participantLimit} participants)`);

                pool.assertAuthority();
                if(attachment?.revoked)throw new AuthError('endpoint_closed','Endpoint closed during admission');
                const relay=g.turn_allocated===false?{iceServers:[]}:turn.credentials(g);
                const hasRecvCaps=hasRtpCodecs(b.recvRtpCapabilities), codecNegotiation=b.codecNegotiation===1||hasRecvCaps;
                const receiveVideoCodecs=hasRecvCaps?supportedVideoCodecs(home.shard.router.rtpCapabilities,b.recvRtpCapabilities):b.recvRtpCapabilities!==undefined||!codecNegotiation?new Set(FALLBACK_VIDEO_CODECS):undefined;
                peer = {
                  shard:home.shard,releaseHome:home.release,drained:()=>queue,
                  demand:admissionDemand,demandProtocol:b.receiverDemandProtocol===1,
                  firefox:/\bFirefox\/\d/.test(req.headers['user-agent'] ?? ''),
                  ws,
                  authority: bootMs() + (g.exp * 1000 - Date.now()) - 100,
                  grant: g,
                  transports: new Map(),
                  transportSlots: new Set(),
                  producers: new Map(),
                  consumers: new Map(),
                  codecNegotiation, receiveVideoCodecs, producerReplacement:b.producerReplacement===1,
                  receiveCapabilities: hasRecvCaps ? b.recvRtpCapabilities : undefined,
                  demandPause: b.demandPause === 1,
                  rpcRates: new Map(),
                };
                releaseUnauth(ws);
                if (room.daily.attach(g)) dailyBroadcast(room,'hands',room.daily.snapshot().hands);
                room.captionTitle ||= g.caption_title??'';
                room.peers.add(peer);room.peersByConnection.set(peer.grant.connection,peer);
                room.tracking.syncPeer(peer);
                reconcileAudio(room,room.peers.size===ORDINARY_AUDIO_ROOM_SIZE+1?undefined:peer);
                if(room.tracking.isSubscribed(peer))reconcileVideo(room);
                reconcileRoomCodecs(room);
                if(room.peers.size===sharedStageThreshold+1||room.tracking.hasPins(peer))recomputeStage(room);
                notifyParticipants(room,peer);
                readRoster=rosterReader(room.roster,g.connection);
                clearTimeout(authDeadline);
                peer.timer = setTimeout(
                  () => expire(peer!, room!, "grant_expired"),
                  Math.max(1, g.exp * 1000 - Date.now()),
                );
                const wantsInline = b.inlineRoster === true || Array.isArray(b.eagerTransports);
                const initialRoster = wantsInline && room.peers.size <= INLINE_ROSTER_LIMIT ? readRoster({}) : undefined;
                const joinResult:JoinReply = {
                  transcription:room.transcription.state,daily:room.daily.snapshot(),session:g.session,incarnation:g.incarnation,
                  participants: [{connection:g.connection,subject:g.subject,local:true}],
                  rosterProtocol:1,receiverDemandProtocol:1,receiverDemandRevision:peer.demand.revision,
                  maxVisibleCameras,sharedStage:room.stageSent,
                  memberCount:room.peers.size,
                  ...relay,
                  execution:{shard:peer.shard.id,generation:peer.shard.generation},
                  rtpCapabilities: capabilitiesUnlessKnown(peer.shard.router.rtpCapabilities, b.knownRtpCapabilities),
                  roomVideoCodecs: [...room.videoCodecs],
                  storesReceiveCapabilities: true,
                  producers: [],
                  expires_in: grantExpiresIn(g.exp),
                  actions: g.actions,
                  connection: g.connection,
                  protocol: 1,
                };
                if (initialRoster) joinResult.roster = initialRoster;
                if (options.testParticipantLimit) joinResult.scaleTiming = scaleTiming;
                joinResult.separateReceiveKinds = true;
                joinResult.producerReplacement = 1;
                if (b.signalingContinuity === 1) {
                  const signaling = peer.signaling = new SignalingContinuity();
                  resumable.set(signaling.key, {peer, room});
                  socketSignaling.set(ws, signaling);
                  joinResult.signalingResumeKey = signaling.key;
                }
                connectionLog("connection_join", peer);
                joinReply = joinResult;
                }finally{
                  laneLeave(admissionKey);
                  if(inflightRoom){inflightRoom.inflight--;if(!peer)teardownEmptyRoom(key,inflightRoom);}
                }
                if (joinReply && peer && room?.peers.has(peer) && Array.isArray(b.eagerTransports) && peer.grant.actions.length > 0) {
                  const requested = new Set<string>();
                  for (const item of b.eagerTransports) {
                    if (typeof item === "string") requested.add(item);
                  }
                  const canPub = peer.grant.actions.some(a => a.startsWith("publish_"));
                  const canSub = peer.grant.actions.includes("subscribe");
                  const splitRecv = requested.has("recv-audio");
                  const descriptors: Array<{ slot: string; direction: "send" | "recv"; receiveKind?: "audio" | "video" }> = [];
                  if (canPub && requested.has("send")) descriptors.push({ slot: "send", direction: "send" });
                  if (canSub && requested.has("recv")) descriptors.push({ slot: "recv", direction: "recv", receiveKind: splitRecv ? "video" : undefined });
                  if (canSub && splitRecv) descriptors.push({ slot: "recv-audio", direction: "recv", receiveKind: "audio" });
                  if (descriptors.length) {
                    const settled = await Promise.allSettled(
                      descriptors.map(async d => [d.slot, await allocateTransport(peer!, d.direction, d.receiveKind)] as const),
                    );
                    if (settled.every(r => r.status === "fulfilled") && room.peers.has(peer) && ws.readyState === WebSocket.OPEN) {
                      const transports: NonNullable<JoinReply['transports']> = {};
                      for (const r of settled) {
                        if (r.status === "fulfilled") transports[r.value[0]] = r.value[1];
                      }
                      joinReply.transports = transports;
                    } else {
                      for (const r of settled) {
                        if (r.status === "fulfilled") {
                          const id = r.value[1].id;
                          const owned = peer.transports.get(id);
                          owned?.transport.close();
                          peer.transports.delete(id);
                        }
                      }
                    }
                  }
                }
                if (joinReply && peer && room) {
                  const reply = joinReply, joined = peer, joinedRoom = room;
                  announceJoin = () => {
                    reply.sharedStage = joinedRoom.stageSent;
                    reply.roomVideoCodecs = [...joinedRoom.videoCodecs];
                    reply.producers = publicationsFor(joinedRoom, joined);
                    joined.announced = true;
                    joined.defaultVideos = defaultRecord(joinedRoom, joined);
                  };
                }
                return joinReply;
              }catch(e) {
                if(!peer)home?.release();
                if(admitted&&!peer) await store.call("release-connection",{project:admitted.project,connection:admitted.connection}).catch(err=>console.error("Connection release pending",err.code));
                throw e;
              }finally{
                if(attachment)attachments.delete(attachment);
                const count=(reservations.get(admissionKey)??1)-1;
                if(count)reservations.set(admissionKey,count);else reservations.delete(admissionKey);
              }
            } else {
              pool.assertAuthority();
              if (!peer || !room || !room.peers.has(peer))
                throw new AuthError("not_joined", "Join first");
              if(bootMs()>=peer.shard.lease)throw new AuthError('lease_expired','Execution lease expired');
              if (bootMs()>=peer.authority || peer.grant.exp <= Date.now() / 1000)
                throw new AuthError("grant_expired", "Grant expired");
              if (b.project !== undefined || b.room !== undefined)
                scope(
                  peer.grant,
                  b.project ?? peer.grant.project,
                  b.room ?? peer.grant.room,
                );
              if (opId && peer.signaling && IDEMPOTENT_METHODS.has(String(m.method))) {
                opSignaling = peer.signaling;
                opKey = opFingerprint(String(m.method), b);
                const cached = opSignaling.getReply(opId, opKey);
                if (cached) {
                  if ('conflict' in cached) throw new AuthError('opid_conflict', 'Operation ID reused with different parameters');
                  opSignaling = undefined;
                  return cached.result;
                }
                const active = opSignaling.getInflight(opId, opKey);
                if (active) {
                  if ('conflict' in active) throw new AuthError('opid_conflict', 'Operation ID already in flight with different parameters');
                  opSignaling = undefined;
                  return await active.promise;
                }
                opPromise = new Promise<unknown>((resolve, reject) => {
                  opResolve = resolve;
                  opReject = reject;
                });
                void opPromise.catch(() => {});
                opSignaling.setInflight(opId, opKey, opPromise);
              }
              const ownTransport = () => {
                const t = peer!.transports.get(b.transportId);
                if (!t)
                  throw new AuthError(
                    "scope_mismatch",
                    "Transport not owned by connection",
                  );
                return t;
              };
              const requireAction = (action: string) => {
                if (!peer!.grant.actions.includes(action)) throw new AuthError("action_denied",action);
              };
              switch (m.method) {
                case 'toggleCapture': case 'toggleTranscription': {
                  checkRpcRate(peer, 'toggleCapture', 10);
                  if(typeof b.enabled!=='boolean')throw new AuthError('invalid_request','Expected enabled boolean');
                  if(m.method==='toggleCapture'&&b.enabled&&b.outputs===undefined)throw new AuthError('invalid_capture_request','Select capture outputs');
                  const actor=peer, activeRoom=room, outputs=m.method==='toggleCapture'?b.outputs:undefined;
                  const captureAuthorized=()=>{
                    if(!activeRoom.peers.has(actor)||!dailyEligible(actor)||!['host','cohost'].includes(actor.grant.role??''))return false;
                    const actions=actor.grant.actions;
                    if(!b.enabled)return actions.includes('capture_video')||actions.includes('capture_transcription');
                    if(m.method==='toggleTranscription')return actions.includes('capture_transcription');
                    return !!outputs&&typeof outputs==='object'&&(!outputs.video||actions.includes('capture_video'))&&(!outputs.transcription||actions.includes('capture_transcription'));
                  };
                  if(!captureAuthorized())throw new AuthError('action_denied','Capture access denied');
                  if(actor.grant.role_policy)await store.call('lobby-snapshot',{connection:actor.grant.connection});
                  const address=server.address();
                  const recordingUrl=remoteRecorderUrl||(address&&typeof address!=='string'?'ws://127.0.0.1:'+address.port+'/signal':undefined);
                  return await room.transcription.toggle(b.enabled,{
                    role:actor.grant.role,encrypted:actor.grant.e2ee_required,title:room.captionTitle,
                    authorized:captureAuthorized,
                    recording:recordingUrl?{recording_url:recordingUrl,
                      connection:actor.grant.connection,generation:actor.shard.generation}:undefined,
                  },outputs);
                }
                case 'toggleCaptions': {
                  checkRpcRate(peer, 'toggleCaptions', 20);
                  if(typeof b.enabled!=='boolean')throw new AuthError('invalid_request','Expected enabled boolean');
                  return room.captions.toggle(peer.grant.connection,b.enabled);
                }
                case 'roomDataConfigure': case 'roomDataWrite': case 'roomDataSnapshot': case 'roomDataReplay': {
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Room data authority expired');
                  if(m.method==='roomDataConfigure'){
                    if(!peer.grant.actions.includes('manage_data')||!['host','cohost'].includes(peer.grant.role??''))
                      throw new AuthError('action_denied','Host or cohost required');
                    if(peer.grant.role_policy){
                      checkRpcRate(peer,'roomDataRoleCheck',30);
                      await store.call('lobby-snapshot',{connection:peer.grant.connection});
                    }
                  }else if(m.method==='roomDataWrite'&&room.data.requiresHostWrite(peer.grant,b)){
                    if(!peer.grant.actions.includes('send_data')||!peer.grant.actions.includes('manage_data')||!['host','cohost'].includes(peer.grant.role??''))
                      throw new AuthError('action_denied','Channel write denied');
                    if(peer.grant.role_policy){
                      checkRpcRate(peer,'roomDataRoleCheck',30);
                      await store.call('lobby-snapshot',{connection:peer.grant.connection});
                    }
                  }
                  let dataResult: unknown;
                  const revision=room.data.revision;
                  if(m.method==='roomDataConfigure'){
                    let evictKey:string|undefined;
                    if(!roomDataSessions.has(room.session)){
                      let projectCount=0;
                      for(const entry of roomDataSessions.values())if(entry.project===peer.grant.project)projectCount++;
                      if(projectCount>=maxRoomDataPerProject){
                        evictKey=findIdleRoomData(peer.grant.project);
                        if(evictKey===undefined)throw new AuthError('capacity_exceeded','Room data session capacity reached');
                      }else if(roomDataSessions.size>=MAX_ROOM_DATA_SESSIONS){
                        evictKey=findIdleRoomData();
                        if(evictKey===undefined)throw new AuthError('capacity_exceeded','Room data session capacity reached');
                      }
                    }
                    dataResult=room.data.configure(peer.grant,b.channel,b.policy);
                    if(evictKey!==undefined)roomDataSessions.delete(evictKey);
                    roomDataSessions.set(room.session,{project:peer.grant.project,room:peer.grant.room,session:room.session,data:room.data,lastActiveAt:Date.now()});
                  }
                  else if(m.method==='roomDataWrite'){
                    dataResult=room.data.write(peer.grant,b);
                    const tracked=roomDataSessions.get(room.session);
                    if(tracked)tracked.lastActiveAt=Date.now();
                  }
                  else if(m.method==='roomDataSnapshot')dataResult=room.data.snapshot(peer.grant);
                  else dataResult=room.data.replay(peer.grant,b.sequence);
                  if(room.data.revision!==revision)for(const target of room.peers)if(dailyEligible(target)&&target.grant.actions.includes('read_data'))sendBroadcast(target.ws,ROOM_DATA_CHANGED_BROADCAST);
                  return dataResult;
                }
                case 'moderateParticipant': {
                  if(!['host','cohost'].includes(peer.grant.role??''))throw new AuthError('action_denied','Host or cohost required');
                  checkRpcRate(peer,'lobbyModerate',20);
                  const moderated=await store.call('lobby-moderate',{connection:peer.grant.connection,subject:b.subject,kind:b.kind,operation_id:b.operation_id});
                  for(const target of room.peers)if(target.grant.subject===b.subject){target.captionRevoked=true;room.captions.remove(target.grant.connection);}
                  room.captions.reconcile();
                  pollAuthority();
                  return moderated;
                }
                case 'lobbySnapshot':
                  if(!['host','cohost'].includes(peer.grant.role??''))throw new AuthError('action_denied','Host or cohost required');
                  checkRpcRate(peer,'lobbySnapshot',20);
                  return await store.call('lobby-snapshot',{connection:peer.grant.connection});
                case 'decideLobby': {
                  if(!['host','cohost'].includes(peer.grant.role??''))throw new AuthError('action_denied','Host or cohost required');
                  checkRpcRate(peer,'lobbyDecide',20);
                  const decided=await store.call('lobby-decide',{connection:peer.grant.connection,decision:b.decision,entries:b.entries,operation_id:b.operation_id});
                  pollAuthority();
                  return decided;
                }
                case 'setRole': {
                  if(peer.grant.role!=='host')throw new AuthError('action_denied','Host required');
                  checkRpcRate(peer,'setRole',20);
                  const currentRoom=room,connection=peer.grant.connection;
                  return await serializeAuthority(async()=>{
                    const roleResult=await store.call<{current:NonNullable<Grant['role']>}>('lobby-role',{connection,subject:b.subject,role:b.role,operation_id:b.operation_id});
                    applyRole(currentRoom,b.subject,roleResult.current);
                    return roleResult;
                  });
                }
                case 'createPoll': case 'votePoll': case 'closePoll': case 'pinChat': {
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  if(m.method!=='votePoll' && peer.grant.role_policy)await store.call('lobby-snapshot',{connection:peer.grant.connection});
                  const revision=room.daily.activityRevision;
                  const dailyResult=m.method==='createPoll'
                    ? room.daily.createPoll(peer.grant,b)
                    : m.method==='votePoll'
                      ? room.daily.votePoll(peer.grant,b)
                      : m.method==='closePoll'
                        ? room.daily.closePoll(peer.grant,b)
                        : room.daily.pinChat(peer.grant,b);
                  if(revision===room.daily.activityRevision)return dailyResult;
                  const {polls,pinned}=room.daily.snapshot();
                  dailyBroadcast(room,'dailyActivity',m.method==='pinChat'?{pinned}:{polls});
                  return dailyResult;
                }
                case "dailySnapshot":
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  return room.daily.snapshot();
                case "setHand": {
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  if(peer.grant.role_policy && b.connection && b.connection!==peer.grant.connection){await store.call('lobby-snapshot',{connection:peer.grant.connection});}
                  const revision=room.daily.activityRevision;
                  const hands=room.daily.hand(peer.grant.role_policy && b.connection && b.connection!==peer.grant.connection?{...peer.grant,actions:[...peer.grant.actions,'moderate_hands']}:peer.grant,b);
                  if(revision!==room.daily.activityRevision)dailyBroadcast(room,'hands',hands);
                  return hands;
                }
                case "react": {
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  const reaction=room.daily.reaction(peer.grant,b);
                  dailyBroadcast(room,'reaction',reaction);
                  return reaction;
                }
                case "sendChat": {
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  const chat=room.daily.chat(peer.grant,b);
                  dailyBroadcast(room,'chat',chat);
                  return chat;
                }
                case "rosterSnapshot": return readRoster!(b);
                case "rosterDeltas": return room.roster.deltas(b.cursor,Math.max(1,Math.min(64,Number.isSafeInteger(b.limit)?b.limit:64)));
                case "renew": {
                  const priorProducers = [...peer.producers.keys()];
                  const {grant:g,relay}=await renewParticipantConnection(peer,room.peers,b.token,{
                    nowBoot:bootMs,nowWall:Date.now,
                    consumeGrant:request=>store.call<Grant>("consume-grant",request),
                    assertAuthority:()=>pool.assertAuthority(),
                    onGrantUpdated:()=>room!.tracking.syncPeer(peer!),
                    refreshCaptions:(connection,demoted)=>{
                      if(demoted)room!.captions.remove(connection);
                      room!.captions.authorityChanged(connection);
                    },
                    producerClosed:(receiver,id)=>{if(receiver.announced)send(receiver.ws,{event:'producerClosed',data:{id}});},
                    receiverEvicted:producerId=>send(ws,{event:'receiverEvicted',data:{producerId}}),
                    barrier:()=>pool.barrier(),
                    reconcile:()=>{
                      for(const id of priorProducers)if(!peer!.producers.has(id)){if(room!.producersById.get(id)?.peer===peer!)room!.producersById.delete(id);if(room!.audioProducers.get(id)===peer!)room!.audioProducers.delete(id);}
                      room!.tracking.syncPeer(peer!);
                      reconcileAudio(room!);reconcileVideo(room!);reconcileRoomCodecs(room!);recomputeStage(room!);
                    },
                    deadline:deadlines,
                    refreshOrigins:()=>refreshOrigins(room!,peer!),
                    relay:grant=>grant.turn_allocated===false?{iceServers:[]}:turn.credentials(grant),
                    meterRenewal:(connection,exp)=>meter.renew(connection,exp),
                    expire:()=>expire(peer!,room!,"grant_expired"),
                  });
                  connectionLog("authority_renewed", peer);
                  peer.signaling?.clearReplies();
                  peer.defaultVideos=defaultRecord(room,peer);
                  const renewResult:RenewReply = {renewed:true,expires_in:grantExpiresIn(g.exp),actions:g.actions,connection:g.connection,
                    ...relay,rtpCapabilities:capabilitiesUnlessKnown(peer.shard.router.rtpCapabilities,b.knownRtpCapabilities),roomVideoCodecs:[...room.videoCodecs],
                    participants:[{connection:g.connection,subject:g.subject,local:true}],rosterProtocol:1,receiverDemandProtocol:1,maxVisibleCameras,sharedStage:room.stageSent,
                    memberCount:room.peers.size,
                    producers:publicationsFor(room,peer),
                  };
                  renewResult.separateReceiveKinds = true;
                  return renewResult;
                }
                case "createTransport": {
                  checkRpcRate(peer, "createTransport", 10);
                  if (b.direction === "recv") requireAction("subscribe");
                  if (b.direction === "send" && !peer.grant.actions.some(a=>a.startsWith("publish_"))) throw new AuthError("action_denied","publish");
                  const receiveKind = b.receiveKind;
                  if (receiveKind !== undefined &&
                      (b.direction !== 'recv' || !['audio', 'video'].includes(receiveKind))) {
                    throw new Error("Invalid receive transport kind");
                  }
                  if (
                    !["send", "recv"].includes(b.direction) ||
                    [...peer.transports.values()].some(
                      (t) => t.direction === b.direction &&
                        (receiveKind === undefined || t.receiveKind === undefined || t.receiveKind === receiveKind),
                    )
                  )
                    throw new Error("Invalid or duplicate transport");
                  return await allocateTransport(peer, b.direction, receiveKind);
                }
                case "closeTransport": {
                  checkRpcRate(peer, "closeTransport", 10);
                  const owned = peer.transports.get(b.transportId);
                  if (!owned) {
                    for (const p of room.peers) if (p !== peer && p.transports.has(b.transportId))
                      throw new AuthError("scope_mismatch", "Transport not owned by connection");
                    return {};
                  }
                  const closing = owned.direction === "send" ? [...peer.producers].flatMap(([id,p])=>p.closed?[]:[id]) : [];
                  for(const id of closing) broadcastProducerClosed(room, id, peer);
                  owned.transport.close();
                  if (!peer.shard.worker.closed) await pool.dumpOrEvict(peer.shard);
                  peer.transports.delete(b.transportId);
                  for (const [id,p] of peer.producers) if(p.closed) {
                    peer.signaling?.invalidateResultId("produce", id);
                    unregisterProducer(room, peer, id, p);
                    if(!closing.includes(id)) broadcastProducerClosed(room, id, peer);
                  }
                  for(const [id,c] of peer.consumers) if(c.closed) peer.consumers.delete(id);
                  return {};
                }
                case "restartIce":
                  checkRpcRate(peer, "restartIce", 10);
                  await meter.checkpoint(peer.grant.connection);
                  return await ownTransport().transport.restartIce();
                case "connectTransport":
                  await ownTransport().transport.connect({
                    dtlsParameters: b.dtlsParameters,
                  });
                  return {};
                case "produce": {
                  checkRpcRate(peer, "produce", 240);
                  requireAction(b.kind === "audio" ? "publish_audio" : b.source === "screen" ? "publish_screen" : "publish_video");
                  if (b.kind === "video" && b.source !== "screen") requireAction("publish_screen");
                  if (!meter.spoolAlive()) throw new AuthError("metering_unavailable", "Metering spool unavailable; retry shortly");
                  const t = ownTransport();
                  const publishing = peer;
                  const replaced = b.source === "screen" && b.kind === "video" && typeof b.replaces === "string" ? peer.producers.get(b.replaces) : undefined;
                  if (b.replaces !== undefined && (!replaced || replaced.closed || replaced.appData.source !== "screen" || replacementFor(peer, replaced.id)))
                    throw new AuthError("scope_mismatch", "Producer cannot be replaced");
                  const lasting = [...peer.producers.values()].filter(p => p !== replaced && !replacementFor(publishing, p.id)).length;
                  if (t.direction !== "send" || lasting >= 3 || peer.producers.size >= 4)
                    throw new Error("Publication limit or wrong transport");
                  const firefoxCamera = layerRecovery && peer.firefox && b.kind === 'video' && b.source !== 'screen' &&
                    Array.isArray(b.rtpParameters?.encodings) && b.rtpParameters.encodings.length > 1;
                  const p = await t.transport.produce({
                    kind: b.kind,
                    keyFrameRequestDelay: b.kind === 'video' ? videoKeyFrameDelayMs : undefined,
                    rtpParameters: b.rtpParameters,
                    paused: b.paused === true,
                    appData:{source:b.kind==='audio'?'mic':b.source==='screen'?'screen':'camera',replaces:replaced?.id},
                  });
                  const assertOwned = () => {
                    if (!room!.peers.has(peer!) || peer!.transports.get(t.transport.id) !== t || t.transport.closed || p.closed)
                      throw new AuthError("invalid_state", "Connection closed during produce");
                  };
                  try {
                    assertOwned();
                    if (stallTrace) { await stallTrace.watch(p, peer.shard.worker.pid); assertOwned(); }
                    if (p.kind === 'audio') { await peer.shard.observer.addProducer({ producerId: p.id }); assertOwned(); }
                  } catch (error) { p.close(); throw error; }
                  const ingress = VideoAllocation.watchFirefoxCamera(p, firefoxCamera);
                  if (ingress) cameraIngress.set(p, ingress);
                  meter.mediaActive(peer.grant.connection);
                  registerProducer(room, peer, p);
                  const publisher = peer;
                  watchLoss(p, String(p.appData.source), (event, fields) => connectionLog(event, publisher, undefined, fields));
                  const publicationRoom=room;
                  if(p.kind==='audio')p.observer.on('pause',()=>{mutedAt.set(p,performance.now());});
                  p.observer.on('close',()=>{if(p.kind==='audio'){publicationRoom.captions.reconcile();publicationRoom.transcription.reconcile();publicationRoom.audioProducers.delete(p.id);}publicationRoom.videos.delete(p.id);publicationRoom.publisherDemand.remove(p.id);publicationRoom.audio.remove(p.id);reconcileAudio(publicationRoom);reconcileVideo(publicationRoom);recomputeStage(publicationRoom);});
                  if(p.kind==='audio'){
                    room.captions.reconcile();room.transcription.reconcile();
                    reconcileAudio(room);
                  }
                  const announceStage=stageChange(room,'change',p.id);
                  const pub=describePublication(p,peer);
                  let expectedTrue:PreEncodedBroadcast|undefined;
                  let expectedFalse:PreEncodedBroadcast|undefined;
                  let replacing:PreEncodedBroadcast|undefined;
                  for (const other of room.peers)
                    if (other !== peer && other.announced) {
                      if (replaced && other.producerReplacement) {
                        sendBroadcast(other.ws, replacing ??= prepareBroadcast({event:"producer",data:{...pub,expected:true,replaces:replaced.id}}));
                        continue;
                      }
                      if (replaced) {
                        send(other.ws, {event:"producerClosed",data:{id:replaced.id}});
                        for (const c of other.consumers.values()) if (c.producerId === replaced.id) c.close();
                      }
                      const prepared = selected(room,other,p.id,p.kind)
                        ? (expectedTrue ??= prepareBroadcast({event:"producer",data:{...pub,expected:true}}))
                        : (expectedFalse ??= prepareBroadcast({event:"producer",data:{...pub,expected:false}}));
                      sendBroadcast(other.ws, prepared);
                    }
                  announceStage?.();
                  reconcileVideo(room);
                  if (replaced) setTimeout(() => {
                    if (!p.closed && !replaced.closed && publisher.producers.get(replaced.id) === replaced) closeOwnProducer(publicationRoom, publisher, replaced);
                  }, replacementOverlapMs).unref();
                  return { id: p.id };
                }
                case "setReceiveCapabilities": {
                  checkRpcRate(peer, "setReceiveCapabilities", 10);
                  if (!hasRtpCodecs(b.rtpCapabilities)) throw new AuthError("invalid_request", "Missing rtpCapabilities");
                  peer.receiveCapabilities = b.rtpCapabilities;
                  peer.codecNegotiation = true; peer.receiveVideoCodecs = supportedVideoCodecs(peer.shard.router.rtpCapabilities, b.rtpCapabilities);
                  room.tracking.syncPeer(peer);
                  reconcileRoomCodecs(room); return { roomVideoCodecs: [...room.videoCodecs] };
                }
                case "setReceiverDemand": {
                  checkRpcRate(peer, "setReceiverDemand", 30);
                  requireAction("subscribe");
                  type RequestedLayer=ReturnType<ReceiverDemand['requests']> extends Iterable<infer T>?T:never;
                  const previousVideo=new Map<string,RequestedLayer>();
                  for(const r of peer.demand.requests(()=>videoDefaults(room!,peer!)))if(room.videos.has(r.producerId)&&room.videos.get(r.producerId)!==peer)previousVideo.set(r.producerId,r);
                  if(room!.peers.size>sharedStageThreshold){
                    const cameras=new Set<string>();
                    for(const d of [...(b.visible??[]),...(b.pins??[])]){
                      const owner=room!.videos.get(d.producerId);
                      if(owner&&isScreenVideo(room!,d.producerId))continue;
                      cameras.add(d.producerId);
                    }
                    if(cameras.size>maxVisibleCameras)throw new AuthError('invalid_demand',`Shared stage limit ${maxVisibleCameras}`);
                  }
                  if(peer.demand.replace(b.revision,b.visible,b.pins)){
                    room.tracking.syncPeer(peer);
                    const layerUpdates: Promise<unknown>[] = [];
                    for(const [id,c] of peer.consumers){
                      if(c.kind!=='video')continue;
                      if(!selected(room,peer,c.producerId,c.kind)){
                        c.close();peer.consumers.delete(id);
                        send(ws,{event:"receiverPolicy",data:{producerId:c.producerId,selected:false,revision:peer.demand.revision}});
                      }else{
                        const layer=peer.demand.layer(c.producerId),old=previousVideo.get(c.producerId);
                        if(layer&&(!old||old.spatialLayer!==layer.spatialLayer||old.temporalLayer!==layer.temporalLayer)){
                          const allocation = peer.transports.get(String(c.appData.transportId))?.allocation;
                          layerUpdates.push(allocation ? allocation.setPreference(c, forwardedLayers(c, layer)) : c.setPreferredLayers(forwardedLayers(c, layer)));
                        }
                      }
                    }
                    if (layerUpdates.length) await Promise.all(layerUpdates);
                    for(const request of peer.demand.requests(()=>videoDefaults(room!,peer!))){
                      const owner=room.videos.get(request.producerId);
                      if(owner&&owner!==peer&&!previousVideo.has(request.producerId))send(ws,{event:"receiverPolicy",data:{producerId:request.producerId,connection:owner.grant.connection,selected:true,revision:peer.demand.revision}});
                    }
                  }
                  reconcileVideo(room);
                  recomputeStage(room);
                  return {revision:peer.demand.revision};
                }
                case "consume": {
                  checkRpcRate(peer, "consume", 120);
                  requireAction("subscribe");
                  const rtpCapabilities = b.rtpCapabilities ?? peer.receiveCapabilities;
                  if (!rtpCapabilities) throw new AuthError('capabilities_required', 'Send receive capabilities first');
                  const t = ownTransport();
                  const entry = liveProducer(room, b.producerId);
                  const source = entry && entry.peer !== peer ? entry.peer : undefined;
                  const origin = source ? entry!.producer : undefined;
                  if(t.direction!=='recv'||!source||!origin||
                    (t.receiveKind && t.receiveKind!==origin.kind))throw new AuthError('scope_mismatch','Producer unavailable in this room');
                  if(!selected(room,peer,b.producerId,origin.kind))throw new AuthError('policy_paused','Source outside receiver demand');
                  const existing=[...peer.consumers.values()].find(c=>c.producerId===b.producerId);
                  if(existing){
                    if(existing.closed||existing.appData.transportId!==t.transport.id||
                      existing.appData.request!==opFingerprint('consume',b))throw new Error("Already subscribed");
                    return {id:existing.id,producerId:existing.producerId,kind:existing.kind,rtpParameters:existing.rtpParameters};
                  }
                  if(origin.kind==='audio'&&[...peer.consumers.values()].filter(c=>c.kind==='audio').length>=3){
                    const warm=[...peer.consumers.values()].find(c=>c.kind==='audio'&&!selected(room!,peer!,c.producerId,'audio'));
                    if(!warm)throw new AuthError('policy_paused','No audio slot available');
                    warm.close();peer.consumers.delete(warm.id);send(ws,{event:'receiverEvicted',data:{producerId:warm.producerId}});
                  }
                  const pipe=await room.pipes.acquire({shard:source.shard,producer:origin,authority:()=>source.authority},peer.shard,randomUUID());
                  let c:mediasoup.types.Consumer|undefined;
                  try{
                    if(!room.peers.has(peer))throw new AuthError('scope_mismatch','Subscription obsolete');
                    if(!peer.receiveVideoCodecs&&hasRtpCodecs(rtpCapabilities)){
                      const matched=supportedVideoCodecs(peer.shard.router.rtpCapabilities,rtpCapabilities);if(matched){peer.receiveVideoCodecs=matched;room.tracking.syncPeer(peer);reconcileRoomCodecs(room);}
                    }
                    if(!peer.shard.router.canConsume({producerId:b.producerId,rtpCapabilities})){
                      if(source.codecNegotiation&&origin.kind==='video'&&!origin.rtpParameters.codecs.some(codec=>room!.videoCodecs.includes(codec.mimeType)))throw new AuthError('policy_paused','Publisher is changing codec');
                      throw new AuthError('scope_mismatch','Incompatible receiver');
                    }
                    c=await t.transport.consume({producerId:b.producerId,rtpCapabilities,paused:true,appData:{transportId:t.transport.id,request:opKey??opFingerprint('consume',b),remote:source.shard!==peer.shard,origin:source}});
                    consumerOrigins.set(c,source);
                    c.observer.once('close',pipe.release);
                    if (stallTrace) await stallTrace.watch(c, peer.shard.worker.pid);
                    await streamDeadlines(t.transport,c.id,source.authority,source.shard.lease,peer.shard.lease);
                  }catch(error){c?.close();pipe.release();throw error;}
                  try{
                    if (c.kind === 'video') {
                      const layer = peer.demand.layer(c.producerId);
                      if (layer) {
                        if (t.allocation) await t.allocation.setPreference(c, forwardedLayers(c, layer));
                        else await c.setPreferredLayers(forwardedLayers(c, layer));
                      }
                    }
                    if(c.closed||t.transport.closed||!room.peers.has(peer)||!room.peers.has(source)||!source.producers.has(b.producerId)||source.producers.get(b.producerId)!.closed||(!peer.producerReplacement&&replacementFor(source,b.producerId)))throw new AuthError('scope_mismatch','Subscription obsolete');
                    if(!selected(room,peer,c.producerId,c.kind))throw new AuthError('policy_paused','Demand changed');
                  }catch(error){c.close();throw error;}
                  peer.consumers.set(c.id, c);
                  const receiver=peer;
                  c.observer.on('close',()=>{if(receiver.consumers.get(c.id)===c)receiver.consumers.delete(c.id);});
                  c.on('layerschange',layers=>send(ws,{event:'consumerLayers',data:{consumerId:c.id,producerId:c.producerId,layers,revision:peer!.demand.revision}}));
                  const receiverRoom = room;
                  t.startFloor?.watch(c);
                  if (c.kind === 'video' && origin.appData.source === 'screen' && !stallTrace)
                    watchScreenView(c, (event, fields) => connectionLog(event, receiver, undefined, fields));
                  t.allocation?.register(c, () =>
                    receiver.consumers.get(c.id) === c && receiver.transports.get(t.transport.id) === t &&
                    c.appData.ready === true && !c.appData.testPaused &&
                    dailyEligible(receiver) && dailyEligible(source) &&
                    selected(receiverRoom, receiver, c.producerId, c.kind), cameraIngress.get(origin));
                  c.on("producerclose", () => {
                    peer!.consumers.delete(c.id);
                    send(ws, {
                      event: source.producers.get(b.producerId)?.closed===false?"receiverEvicted":"producerClosed",
                      data: source.producers.get(b.producerId)?.closed===false?{producerId:b.producerId}:{id:b.producerId},
                    });
                  });
                  return {
                    id: c.id,
                    producerId: c.producerId,
                    kind: c.kind,
                    rtpParameters: c.rtpParameters,
                  };
                }
                case "testHangRequest": {
                  if(!options.testFaults)throw new Error("Unknown method");
                  const ms=Math.max(50,Math.min(10000,Number(b.durationMs??2500)||2500));
                  await new Promise(resolve=>setTimeout(resolve,ms));
                  return {waitedMs:ms};
                }
                case "testPauseConsumer": {
                  if(!options.testFaults)throw new Error("Unknown method");
                  const c=peer.consumers.get(b.consumerId);
                  if(!c)throw new AuthError("scope_mismatch","Unknown consumer");
                  c.appData.testPaused=true;
                  if(b.permanent)testBlackholes.set(peer.grant.connection+":"+c.producerId,b.permanent==="transport"?String(c.appData.transportId):true);
                  await c.pause();
                  if (Number.isInteger(b.durationMs) && b.durationMs > 0 && b.durationMs <= 5000) {
                    await new Promise(resolve => setTimeout(resolve, b.durationMs));
                    delete c.appData.testPaused;
                    if (!c.closed && selected(room,peer,c.producerId,c.kind)) await c.resume();
                  }
                  return {};
                }
                case "requestKeyFrame": {
                  checkRpcRate(peer, "requestKeyFrame", Math.max(20, peer.consumers.size * 2));
                  requireAction("subscribe");
                  const c=peer.consumers.get(b.consumerId);
                  if(!c)throw new AuthError("scope_mismatch","Unknown consumer");
                  if(c.kind!=="video")throw new Error("Video consumer required");
                  await c.requestKeyFrame();
                  return {};
                }
                case "mediaEvidence": {
                  const healthOnly=b.detail==='health';
                  checkRpcRate(peer, healthOnly ? "mediaEvidence:health" : "mediaEvidence:full", healthOnly ? 60 : 5);
                  const fullEvidence = options.testFaults || process.env.FLOCK_MEDIA_EVIDENCE_FULL === '1';
                  const producerTasks:Promise<MediaEvidenceReply['producers'][number]>[]=[];
                  const pushProducer=(p:Peer,producer:mediasoup.types.Producer)=>{
                    const isSelected=selected(room!,peer!,producer.id,producer.kind);
                    if(p!==peer&&!isSelected)return;
                    producerTasks.push((async()=>({id:producer.id,connection:p.grant.connection,kind:producer.kind,expected:isSelected,paused:producer.paused,stats:await statsCache.read(producer,healthOnly)}))());
                  };
                  for(const producer of peer.producers.values()){if(producerTasks.length>=128)break;pushProducer(peer,producer);}
                  if(room.tracking.isSubscribed(peer))
                    for(const [pid,entry] of room.producersById){if(producerTasks.length>=128)break;if(entry.peer!==peer&&liveProducer(room,pid,entry)&&(!replacementFor(entry.peer,pid)||hasConsumerFor(peer,pid)))pushProducer(entry.peer,entry.producer);}
                  const consumerTasks:Promise<MediaEvidenceConsumer>[]=[];
                  for(const c of peer.consumers.values()){
                    if(consumerTasks.length>=128)break;
                    consumerTasks.push((async()=>{const entry:MediaEvidenceConsumer={id:c.id,producerId:c.producerId,paused:c.paused,producerPaused:c.producerPaused};if(!healthOnly)entry.stats=fullEvidence?await statsCache.readUncached(c):await statsCache.read(c,true);return entry;})());
                  }
                  if(healthOnly&&typeof b.since==='number'){
                    const currentRoom=room;
                    const rows=(await Promise.all(producerTasks)).map(({stats,...row})=>({...row,
                      ...summarizeIngress(stats,row.connection===peer!.grant.connection&&!row.paused&&!currentRoom.publisherDemand.paused(row.id))}));
                    return (peer.health??=new HealthFeed()).next(b.since,peer.grant.connection,rows,await Promise.all(consumerTasks));
                  }
                  const evidence:MediaEvidenceReply={
                    observedAt:Date.now(),connection:peer.grant.connection,expiresAt:peer.grant.exp,
                    execution:{worker:peer.shard.index,shard:peer.shard.id,generation:peer.shard.generation},
                    producers:await Promise.all(producerTasks),
                    consumers:await Promise.all(consumerTasks),
                    transports:Array.from(peer.transports.values(),t=>({id:t.transport.id,direction:t.direction,ice:t.transport.iceState,dtls:t.transport.dtlsState})),
                  };
                  if(!healthOnly&&fullEvidence){
                    evidence.workers=await workerObservations();evidence.udp=evidence.workers[0]?.udp??null;
                  }
                  return evidence;
                }
                case "mediaInventory":
                  return {
                    transports:[...peer.transports].map(([id,t])=>({id,direction:t.direction})),
                    producers:[...peer.producers.values()].map(p=>({id:p.id,kind:p.kind,source:p.appData.source})),
                    consumers:[...peer.consumers.values()].map(c=>({id:c.id,producerId:c.producerId,paused:c.paused,closed:c.closed,preferredLayers:c.preferredLayers,currentLayers:c.currentLayers})),
                  };
                case "closeConsumer": {
                  checkRpcRate(peer, "closeConsumer", 120);
                  const targets = b.consumerId ? [peer.consumers.get(b.consumerId)].filter(Boolean) :
                    [...peer.consumers.values()].filter(c=>c.producerId === b.producerId);
                  if (b.consumerId && !targets.length) {
                    for (const p of room.peers) if (p !== peer && p.consumers.has(b.consumerId))
                      throw new AuthError("scope_mismatch", "Consumer not owned by connection");
                  }
                  for (const c of targets) { c!.close(); peer.consumers.delete(c!.id); }
                  return {};
                }
                case "resume": {
                  requireAction("subscribe");
                  const activePeer = peer, activeRoom = room;
                  const ids: string[] = b.consumerIds !== undefined ? b.consumerIds : [b.consumerId];
                  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 64 || !ids.every((id: unknown): id is string => typeof id === "string" && id.length > 0))
                    throw new AuthError("invalid_request", b.consumerIds !== undefined ? "consumerIds must contain 1 to 64 non-empty string IDs" : "Missing consumerId");
                  const targets = [...new Set(ids)].map((cid) => {
                    const c = activePeer.consumers.get(cid);
                    if (!c) {
                      for (const p of activeRoom.peers) if (p !== activePeer && p.consumers.has(cid)) throw new AuthError("scope_mismatch", "Consumer not owned by connection");
                      throw new AuthError("consumer_closed", "Consumer closed before readiness");
                    }
                    if (!selected(activeRoom, activePeer, c.producerId, c.kind)) throw new AuthError("policy_paused", "Demand changed before readiness");
                    return c;
                  });
                  const settled = await Promise.allSettled(targets.map(async (c) => {
                    const blackhole = testBlackholes.get(activePeer.grant.connection + ":" + c.producerId);
                    const unblocked = blackhole !== true && blackhole !== c.appData.transportId;
                    if (unblocked) await c.resume();
                    meter.mediaActive(activePeer.grant.connection);
                    c.appData.ready = true;
                    if (c.closed || activePeer.consumers.get(c.id) !== c) throw new AuthError("consumer_closed", "Consumer closed during readiness");
                    activePeer.transports.get(String(c.appData.transportId))?.allocation?.ready(c);
                    if (unblocked && c.kind === "video" && !c.currentLayers && !(layerRecovery && c.type === "svc")) {
                      const timer = setTimeout(() => { if (!c.closed && !c.paused && !c.currentLayers) void c.requestKeyFrame().catch(() => {}); }, 100);
                      timer.unref?.();
                      c.once("layerschange", () => clearTimeout(timer));
                      c.observer.once("close", () => clearTimeout(timer));
                    }
                  }));
                  const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
                  if (failed) throw failed.reason;
                  return {};
                }
                case "pauseProducer":
                case "resumeProducer": {
                  checkRpcRate(peer, "toggleProducer", 120);
                  if (typeof b.producerId !== "string" || !b.producerId.length) throw new AuthError("invalid_request", "Missing producerId");
                  const p = peer.producers.get(b.producerId);
                  if (!p || p.closed) throw new AuthError("scope_mismatch", "Unknown producer");
                  const paused = m.method === "pauseProducer";
                  if (p.paused === paused) return { id: p.id, paused };
                  await (paused ? p.pause() : p.resume());
                  if (p.kind === "audio") { room.captions.reconcile(); room.transcription.reconcile(); reconcileActiveSpeakers(room); }
                  const prepared = prepareBroadcast({ event: paused ? "producerPaused" : "producerResumed", data: { id: p.id, paused } });
                  for (const other of room.peers) if (other !== peer && other.announced) sendBroadcast(other.ws, prepared);
                  return { id: p.id, paused };
                }
                case "closeProducer": {
                  checkRpcRate(peer, "closeProducer", 240);
                  const p = peer.producers.get(b.producerId);
                  if (!p)
                    throw new AuthError("scope_mismatch", "Unknown producer");
                  closeOwnProducer(room, peer, p);
                  return {};
                }
                case "leaving":
                  if (peer.signaling) peer.signaling.leavingAt = performance.now();
                  return {};
                case "leave":
                  cleanup(peer, room);
                  return {};
                default:
                  throw new Error("Unknown method");
              }
            }
            })();
            announceJoin?.();
            if (opId && opKey && opSignaling && opPromise) {
              opSignaling.setReply(opId, opKey, result);
              opSignaling.clearInflight(opId, opPromise);
              opResolve?.(result);
            }
            send(ws, { id, result }, !carriesSecret(method));
            if (method === "join") joins.joined();
          } catch (e) {
            if (method === "join") joins.rejected(e, ws.readyState === WebSocket.OPEN);
            if (opId && opSignaling && opPromise) {
              opSignaling.clearInflight(opId, opPromise);
              opReject?.(e);
            }
            if (method === "renew" && peer) connectionLog("authority_renewal_failed", peer, e instanceof AuthError ? e.code : "internal_error");
            const errorPayload = {
              code: e instanceof AuthError ? e.code : "invalid_request",
              message: e instanceof AuthError ? e.message : "Invalid request",
            };
            send(ws, {
              id,
              error: errorPayload,
            }, !carriesSecret(method));
          }
        })
        .catch(() => {closeCauses.record(ws,"internal_error");ws.close(1011);}).finally(()=>{queued--;});
    });
    ws.on("close", (code, closeReason) => {
      admissionAbort.abort();
      clearTimeout(authDeadline);clearTimeout(lobbyTimer);
      ownCleanup(queue.finally(() => {
        if (lobbyGrant) {
          const grant = lobbyGrant, wasWaiting = lobbyWaiting, token = grant.token;
          lobbyGrant = undefined; lobbyWaiting = false;
          const owned = typeof token === 'string' && lobbyByToken.get(token) === ws;
          if (owned) lobbyByToken.delete(token);
          removeLobbyWaiter(grant.project, grant.room, ws);
          if (wasWaiting && owned) ownCleanup(store.call('lobby-leave',grant).then(()=>notifyLobby(grant.project,grant.room)).catch(()=>{}));
        }
        const current = peer, currentRoom = room;
        if (!current || !currentRoom || current.ws !== ws || !currentRoom.peers.has(current)) return;
        const signaling = current.signaling;
        const closeFields = closeCauses.describe(ws, code, closeReason.toString());
        if (!closing && signaling && ![4003, 4008].includes(code) && bootMs() < current.authority) {
          connectionLog("signaling_recovery_start", current, String(code), closeFields);
          signaling.timer = setTimeout(() => cleanup(current, currentRoom, false, true, "signal_timeout"), signaling.graceMs(code));
        } else cleanup(current, currentRoom, false, true, "signal_closed", closeFields);
      }));
    });
    ws.on("error", () => {});
  });
  try{await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(
      options.port ?? Number(process.env.SERVER_PORT ?? 7880),
      "127.0.0.1",
      resolve,
    );
  });
  }catch(error){clearInterval(wsPingTimer);clearInterval(lagWindowTimer);loopDelay.disable();await processing?.close();await stopWebhooks();clearInterval(delivery);await maintenance?.stop();wss.close();await pool.close();await meter.close().catch(e=>console.error("Metering shutdown pending:",String(e)));
    if (stallTrace) await stallTrace.close().catch(() => console.error("Stall trace write failed"));
    throw error;
  }
  console.log(
    `Flock signaling ready on ${JSON.stringify(server.address())}; UDP ${options.rtcPort ?? process.env.RTC_PORT ?? 50000}`,
  );
  const stopHeartbeat = await startHeartbeat(store, reportsToControl ? node : { id: node.id }, () => ({
    participants: [...rooms.values()].reduce((total, room) => total + room.peers.size + room.inflight, 0),
    workers: pool.authorityAvailable ? pool.slotStates().filter(slot => slot.available).length : 0,
  }));
  const handle: ServerHandle = {
    server,
    store,
    close() {return closing??=(async()=>{
      await stopHeartbeat();
      pacer.close();
      clearInterval(wsPingTimer);
      clearInterval(lagWindowTimer);
      loopDelay.disable();
      await stopWebhooks();
      clearInterval(delivery);
      await maintenance?.stop();
      await authorityTail;
      for(const room of rooms.values()){room.captions.close();ownCleanup(room.transcription.stop('source_interrupted'));}
      await processing?.close();
      await meter.close().catch(e=>console.error("Metering shutdown pending:",String(e)));
      await Promise.all([...wss.clients].map(ws=>new Promise<void>(done=>{
        if(ws.readyState===WebSocket.CLOSED){done();return;}
        const fallback=setTimeout(()=>{try{ws.terminate();}catch{}done();},500);
        fallback.unref?.();
        ws.once('close',()=>{clearTimeout(fallback);done();});
        try{
          if(ws.readyState===WebSocket.OPEN)ws.close(1001,'gateway_shutdown');
          else ws.terminate();
        }catch{ws.terminate();}
      })));
      wss.close();
      for (const room of rooms.values()){clearInterval(room.audioTimer);clearTimeout(room.rosterTimer);room.publisherDemand.close();room.pipes.close();room.captions.close();
        for (const shard of room.shards) detachVolumeHandler(room,shard);
        for (const p of Array.from(room.peers)) cleanup(p, room, false, false, "gateway_shutdown");}
      while(cleanupTasks.size)await Promise.all(cleanupTasks);
      await pool.close();
      for(const room of rooms.values())for(const shard of room.shards)await store.call("retire",{project:room.project,session:room.session,generation:shard.generation}).catch(()=>{});
      await new Promise<void>((r) => server.close(() => r()));
      if (stallTrace) await stallTrace.close().catch(() => console.error("Stall trace write failed"));

    })();},
  };
  if (options.testFaults) handle.testKillSpoolWorker = () => meter.testKillSpoolWorker();
  return handle;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const startOptions: StartOptions = {};
  if (process.argv.includes('--fixture-ports')) {
    startOptions.rtcPort = Number(process.env.RTC_PORT);
    startOptions.workerCount = Number(process.env.FLOCK_WORKERS ?? 1);
    if (process.env.FLOCK_TEST_NATIVE_LEASE_MS) {
      startOptions.testNativeLeaseMs = Number(process.env.FLOCK_TEST_NATIVE_LEASE_MS);
    }
  }
  if (writesToJournal()) tagJournalPriorities();
  const mode = process.env.FLOCK_GATEWAY_MODE || 'all';
  if (mode !== 'all' && mode !== 'api' && mode !== 'media') throw new Error('FLOCK_GATEWAY_MODE must be all, api or media');
  if (mode === 'media' && !process.env.FLOCK_SIGNALING_URL?.trim()) throw new Error('A media gateway needs FLOCK_SIGNALING_URL');
  if (mode !== 'media' && process.env.FLOCK_NODE_SECRET_FILE) throw new Error('Only a media gateway may use FLOCK_NODE_SECRET_FILE');
  const app = mode === 'api' ? await startApiGateway() : await start({...startOptions, mode});
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => void app.close().then(() => process.exit(0)));
}
