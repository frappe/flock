import {openCaptureDecoder} from './transcription/decoder.js';
import {opusEncoder} from './transcription/opus.js';
import {RtpTap} from './captions/rtp-tap.js';
import {acceptRecorder} from './recording/receiver.js';
import {TranscriptionCapture} from './transcription/capture.js';
import {ProcessingGateway} from './captions/processing.js';
import {CaptionRoom,type CaptionSource} from './captions/room.js';
import {captionHints} from './captions/hints.js';
import {deliverWebhooks} from './webhooks.js';
import {RoomData} from "./room-data.js";
import {Daily} from "./daily.js";
import {RoomPipes} from './pipes.js';
import {ExecutionPool,type ExecutionShard} from './execution.js';
import {AudioSelection, ORDINARY_AUDIO_ROOM_SIZE} from "./selection.js";
import {ReceiverDemand,PublisherDemand} from "./demand.js";
import {SharedStage,SharedStageSnapshot,SHARED_STAGE_SIZE} from "./stage.js";
import {Roster,rosterReader,type Delta} from "./roster.js";
import {udpBuffer} from "./udp.js";
import { createReadStream, existsSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { repoRoot } from "./paths.js";
import { randomUUID } from "node:crypto";
import {IDEMPOTENT_METHODS, SignalingContinuity, opFingerprint, signalingGraceMs} from "./signaling-continuity.js";
import { pipeline } from "node:stream/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import * as mediasoup from "mediasoup";
import { firefoxCameraKeyFrameDelayMs, supports332Receive, VideoAllocation } from './video-layer-recovery.js';
import { openStore } from "./store.js";
import {renewParticipantConnection} from "./renewal.js";
import {
  AuthError,
  scope,
  assertName,
  type Grant,
} from "./auth.js";
import { turnAuthority } from "./turn.js";
import { bootMs, deadlines, streamDeadlines, deadlineBatch, verifyNative } from "./authority/native.js";
import { metering } from "./metering/gateway.js";
import { openStallTrace } from "./stall-trace.js";
type Transport = mediasoup.types.WebRtcTransport;

const receive332 = supports332Receive(mediasoup.version);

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
  transports: Map<string, { transport: Transport; direction: string; receiveKind?: 'audio' | 'video'; allocation?: VideoAllocation }>;
  producers: Map<string, mediasoup.types.Producer>;
  consumers: Map<string, mediasoup.types.Consumer>;
  timer?: NodeJS.Timeout;
  authority: number;
  captionRevoked?:boolean;
  captionOutputOverloaded?:boolean;
};
type RoomCaptionSource=CaptionSource&{owner:Peer;producer:mediasoup.types.Producer};
type Room = { transcription:TranscriptionCapture; captionTitle:string;captions:CaptionRoom<RoomCaptionSource>;data:RoomData; daily:Daily; pipes:RoomPipes; videos:Map<string,Peer>; publisherDemand:PublisherDemand; audio:AudioSelection; shards:Set<ExecutionShard>; volumeHandlers:Map<ExecutionShard,(rows:any[])=>void>; audioTimer:NodeJS.Timeout; audioLead:string; audioSlots:Map<string,string[]>; roster: Roster; rosterPending: Delta[]; rosterTimer?: NodeJS.Timeout; peers: Set<Peer>; session: string; project: string; inflight:number; stage:SharedStage; spotlightSubject:string|null; stageSpotlight:string|null; stageSent:string };
export async function start(
  options: { port?: number; rtcPort?: number; testFaults?: boolean; testParticipantLimit?: number; testRtcTcp?:boolean; workerCount?:number; roomWorkerParticipantLimit?:number; testNativeLeaseMs?:number; maxVisibleCameras?:number; testAdmissionConcurrency?:number; sharedStageThreshold?:number; rosterCoalesceMs?:number } = {},
) {
  const productionParticipantLimit = 1000;
  const participantLimit = options.testParticipantLimit ?? Number(process.env.FLOCK_ROOM_PARTICIPANT_LIMIT ?? productionParticipantLimit);
  const maximumParticipantLimit = options.testParticipantLimit === undefined ? productionParticipantLimit : 1004;
  if (!Number.isSafeInteger(participantLimit) || participantLimit < 2 || participantLimit > maximumParticipantLimit)
    throw new Error(`participantLimit must be an integer from 2 to ${maximumParticipantLimit}`);
  // Bounded per-room admission concurrency (test override or deployment env).
  // 1 reproduces the legacy serialized lane; the default overlaps independent
  // joins while the reservation cap still bounds the backlog.
  const admissionConcurrency = options.testAdmissionConcurrency ?? Number(process.env.FLOCK_ADMISSION_CONCURRENCY ?? 8);
  if (!Number.isSafeInteger(admissionConcurrency) || admissionConcurrency < 1 || admissionConcurrency > 32)
    throw new Error("admissionConcurrency must be an integer from 1 to 32");
  // Visible-camera budget per receiver; pins and recorder scoped demand sit on top.
  const maxVisibleCameras = options.maxVisibleCameras ?? Number(process.env.FLOCK_MAX_VISIBLE_CAMERAS ?? 16);
  if (!Number.isSafeInteger(maxVisibleCameras) || maxVisibleCameras < 1 || maxVisibleCameras > 49)
    throw new Error("maxVisibleCameras must be an integer from 1 to 49");
  // Only rooms above this participant count use the shared stage; smaller
  // rooms keep independent per-receiver selection.
  const sharedStageThreshold = options.sharedStageThreshold ?? Number(process.env.FLOCK_SHARED_STAGE_THRESHOLD ?? 25);
  if (!Number.isSafeInteger(sharedStageThreshold) || sharedStageThreshold < 2 || sharedStageThreshold > 1004)
    throw new Error("sharedStageThreshold must be an integer from 2 to 1004");
  // Large-room roster fan-out coalesces per-member deltas into one periodic
  // count summary per window instead of one message per change per member.
  // Small rooms keep immediate per-member deltas; 0 restores legacy fan-out.
  const rosterCoalesceMs = options.rosterCoalesceMs ?? Number(process.env.FLOCK_ROSTER_COALESCE_MS ?? 200);
  if (!Number.isSafeInteger(rosterCoalesceMs) || rosterCoalesceMs < 0 || rosterCoalesceMs > 1000)
    throw new Error("rosterCoalesceMs must be an integer from 0 to 1000");
  if(options.testNativeLeaseMs!==undefined&&(!options.testFaults||!Number.isSafeInteger(options.testNativeLeaseMs)||options.testNativeLeaseMs<1000||options.testNativeLeaseMs>60000))throw Error('Native lease test horizon requires testFaults and 1000–60000 ms');
  const testBlackholes=new Map<string,true|string>();
  const recvBufferSize=udpBuffer("RTC_RECV_BUFFER_SIZE"),sendBufferSize=udpBuffer("RTC_SEND_BUFFER_SIZE");
  const rtcPort=options.rtcPort??Number(process.env.RTC_PORT??50000);
  verifyNative();
  const generation = randomUUID();

  const turn = turnAuthority();
  const store = openStore();
  const processing=process.env.FLOCK_PROCESSING_POOL?await ProcessingGateway.start(store,{
    pool:process.env.FLOCK_PROCESSING_POOL,
    port:process.env.FLOCK_PROCESSING_PORT?Number(process.env.FLOCK_PROCESSING_PORT):undefined,
    publicUrl:process.env.FLOCK_PROCESSING_URL,
  }):undefined;
  const stopWebhooks=deliverWebhooks(store);
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  let meter:Awaited<ReturnType<typeof metering>>;
  try{meter=await metering(store,String(options.port??process.env.SERVER_PORT??7880));}
  catch(error){loopDelay.disable();await processing?.close();await stopWebhooks();throw error;}
  const localDecoder=resolve(repoRoot,'.dev/captions/bin/ffmpeg');
  const captureDecoder=process.env.FFMPEG_PATH??(existsSync(localDecoder)?localDecoder:'ffmpeg');
  const captureEncoder=opusEncoder(captureDecoder);
  const captureGateway=generation.replaceAll('-','');
  let lagWindow = { p50: 0, p99: 0, max: 0, lifetimeMax: 0 };
  const sampleLagWindow = () => {
    if (loopDelay.count > 0) {
      const p50 = Math.round(loopDelay.percentile(50) / 1e6 * 100) / 100;
      const p99 = Math.round(loopDelay.percentile(99) / 1e6 * 100) / 100;
      const max = Math.round(loopDelay.max / 1e6 * 100) / 100;
      lagWindow = { p50, p99, max, lifetimeMax: Math.max(lagWindow.lifetimeMax, max) };
      loopDelay.reset();
    }
  };
  const lagWindowTimer = setInterval(sampleLagWindow, 10_000);
  lagWindowTimer.unref();
  const withTimeout = <T>(work: Promise<T>, ms: number, label: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms).unref();
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const detachVolumeHandler = (room: Room, shard: ExecutionShard) => {
    const handler = room.volumeHandlers.get(shard);
    if (handler) {
      shard.observer.off('volumes', handler);
      room.volumeHandlers.delete(shard);
    }
  };
  const rooms = new Map<string, Room>();
  const cameraIngress = new WeakMap<mediasoup.types.Producer, NonNullable<ReturnType<typeof VideoAllocation.watchFirefoxCamera>>>();
  const roomDataSessions=new Map<string,{project:string;room:string;session:string;data:RoomData}>();
  const nativeClosures = new Map<string,{createdAt:number;finalize:()=>Promise<void>}>();
  const attachments = new Set<{connection:string;project:string;room:string;session:string;shard:ExecutionShard;revoked:boolean}>();
  const cleanupTasks = new Set<Promise<unknown>>();
  const ownCleanup = (task:Promise<unknown>) => {
    cleanupTasks.add(task);void task.then(()=>cleanupTasks.delete(task),()=>cleanupTasks.delete(task));
  };
  let connectionReleases:Promise<unknown>=Promise.resolve();
  const releaseConnection=(peer:Peer)=>{
    const {project,connection}=peer.grant;
    // Closing a large Room must not fill the shared control service's request
    // queue ahead of live admission/renewal. Native transport closure remains
    // immediate; the shutdown barrier owns even releases not yet submitted.
    connectionReleases=connectionReleases.then(()=>store.call("release-connection",{project,connection}))
      .catch(e=>console.error("Connection release pending",e.code));
    ownCleanup(connectionReleases);
  };
  let pool:ExecutionPool;
  try{pool=await ExecutionPool.create(store,{base:rtcPort,roomWorkerParticipantLimit:options.roomWorkerParticipantLimit??(process.env.FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT===undefined?undefined:Number(process.env.FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT)),count:options.workerCount??Number(process.env.FLOCK_WORKERS??(options.rtcPort!==undefined?1:Math.max(1,(await import('node:os')).availableParallelism()-1))),fixture:options.rtcPort!==undefined,tcp:options.testRtcTcp,receive:recvBufferSize,send:sendBufferSize,nativeLeaseMs:options.testNativeLeaseMs,onAuthorityFailure:()=>{
    console.error('Media authority supervisor unavailable');
    for(const room of [...rooms.values()])for(const peer of [...room.peers])expire(peer,room,'replacement_unavailable');
  },onFailure:async shards=>{
    for(const room of [...rooms.values()])for(const shard of shards)if(room.shards.has(shard)){
      detachVolumeHandler(room,shard);
      room.shards.delete(shard);
      for(const peer of [...room.peers])if(peer.shard===shard){cleanup(peer,room,false,false,"worker_replaced");peer.ws.close(1012,'worker_replaced');}
    }
  }});
  }catch(error){loopDelay.disable();await processing?.close();await stopWebhooks();await meter.close().catch(e=>console.error("Metering shutdown pending:",String(e)));throw error;}
  const stallTrace = openStallTrace();
  const roomKey = (p: string, r: string) => JSON.stringify([p, r]);
  const lobbyWaiters = new Map<string, Set<WebSocket>>();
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
    if (!set.size) lobbyWaiters.delete(key);
  };
  const notifyLobby=(project:unknown,id:unknown)=>{
    const current=rooms.get(roomKey(String(project),String(id)));
    if(current)for(const target of current.peers)if(['host','cohost'].includes(target.grant.role??''))send(target.ws,{event:'lobbyChanged',data:{}});
  };
  const wakeLobbyWaiters=(project:unknown,id:unknown)=>{
    const waiters = lobbyWaiters.get(roomKey(String(project),String(id)));
    if (waiters) for (const target of waiters) send(target, {event: 'lobbyWake', data: {}});
  };
  let closing: Promise<void> | undefined;
  const resumable = new Map<string, {peer: Peer; room: Room}>();
  const socketSignaling = new WeakMap<WebSocket, SignalingContinuity>();
  const connectionLog = (event: string, peer: Peer, reason?: string) =>
    console.info(JSON.stringify({event, connection: peer.grant.connection, reason}));
  const send = (ws: WebSocket, message: object) => {
    const signaling = socketSignaling.get(ws);
    if (!signaling && ws.readyState !== WebSocket.OPEN) return;
    const encoded = signaling && 'event' in message ? signaling.record(message) : JSON.stringify(message);
    sendFrame(ws, encoded);
  };
  function sendFrame(ws: WebSocket, encoded: string) {
    if (ws.readyState !== WebSocket.OPEN) return;
    // ws includes the in-flight frame in bufferedAmount. Never enqueue beyond 256 KiB.
    // A slow consumer reconnects with fresh authority and starts a new roster snapshot.
    if (Buffer.byteLength(encoded)+ws.bufferedAmount>262144) {ws.close(4008,"slow_consumer");const t=setTimeout(()=>ws.terminate(),1000);t.unref();return;}
    ws.send(encoded);
  };
  const dailyEligible=(p:Peer)=>(p.ws.readyState===WebSocket.OPEN || !!p.signaling) && p.grant.exp>Date.now()/1000 && bootMs()<p.authority && bootMs()<p.shard.lease && !p.shard.worker.closed;
  const dailyBroadcast=(room:Room,event:string,data:unknown)=>{for(const p of room.peers)if(dailyEligible(p))send(p.ws,{event,data});};
  const notifyParticipants = (room:Room, p:Peer, removed=false) => {
    const data=room.roster.change({connection:p.grant.connection,subject:p.grant.subject,...p.grant.role?{role:p.grant.role,name:p.grant.display_name}:{}},removed);
    const broadcast = (message: object) => {
      const encoded = JSON.stringify(message);
      for (const other of room.peers)
        sendFrame(other.ws, other.signaling?.record(message) ?? encoded);
    };
    if (room.peers.size<=sharedStageThreshold||rosterCoalesceMs<=0) {
      // Small rooms keep immediate per-member deltas; legacy escape hatch.
      broadcast({event:"rosterDelta",data});
      return;
    }
    // Large rooms coalesce: one count summary per window replaces N
    // per-member messages. The paged snapshot/cursor model stays the source
    // of truth; the summary carries the newest cursor, the member count and
    // the latest deltas so near-current viewers converge without resync.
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
  const describePublication=(producer:mediasoup.types.Producer,owner:Peer)=>({id:producer.id,kind:producer.kind,source:producer.appData.source,connection:owner.grant.connection});
  const videoDefaults=(room:Room,peer:Peer)=>(()=>{
    if(room.peers.size>sharedStageThreshold){
      // Large rooms follow the shared stage; personal pins arrive as explicit demand.
      const ids:string[]=[];
      for(const id of room.stage.members()){const owner=room.videos.get(id);if(owner&&owner!==peer&&room.peers.has(owner)){ids.push(id);if(ids.length>=maxVisibleCameras)break;}}
      return ids;
    }
    const ids:string[]=[];for(const [id,owner] of room.videos)if(owner!==peer&&room.peers.has(owner)&&owner.producers.get(id)?.appData.source!=='screen'){ids.push(id);if(ids.length===maxVisibleCameras)break;}return ids;})();
  const isScreenVideo=(room:Room,id:string)=>{const owner=room.videos.get(id);const p=owner?.producers.get(id);return !!owner&&!!p&&!p.closed&&p.kind==='video'&&p.appData?.source==='screen';};
  const isCameraVideo=(room:Room,id:string,owner:Peer)=>{const p=owner.producers.get(id);return !!p&&!p.closed&&p.kind==='video'&&p.appData?.source!=='screen';};
  const stageView=(room:Room):SharedStageSnapshot=>{const active=room.peers.size>sharedStageThreshold;return {active,version:room.stage.version,epoch:room.stage.epoch,members:active?room.stage.members():[],spotlight:active?room.stageSpotlight:null};};
  /** Recompute the shared stage from active speakers, the moderator spotlight
   * and pin popularity, and fan the versioned snapshot out on change. */
  function recomputeStage(room:Room){
    const active=room.peers.size>sharedStageThreshold;
    let moderator:string|null=null;
    if(active&&room.spotlightSubject){
      for(const peer of room.peers)if(peer.grant.subject===room.spotlightSubject){
        for(const [id] of room.videos)if(room.videos.get(id)===peer&&isCameraVideo(room,id,peer)){moderator=id;break;}
        if(moderator)break;
      }
    }
    if(active){
      const now=performance.now();
      const audioOwner=new Map<string,Peer>();
      for(const p of room.peers)for(const [pid,producer] of p.producers)if(producer.kind==='audio'&&!producer.closed&&!producer.paused)audioOwner.set(pid,p);
      const ranked=room.audio.rank([...audioOwner.keys()],now);
      const seen=new Set<string>(),speakers:string[]=[];
      for(const aid of ranked){const owner=audioOwner.get(aid);if(!owner||seen.has(owner.grant.connection))continue;seen.add(owner.grant.connection);
        for(const [vid] of room.videos)if(room.videos.get(vid)===owner&&isCameraVideo(room,vid,owner))speakers.push(vid);}
      const pinCount=new Map<string,number>();
      for(const p of room.peers)for(const d of p.demand.pins())pinCount.set(d.producerId,(pinCount.get(d.producerId)??0)+1);
      const arrival:string[]=[];
      for(const [vid,owner] of room.videos)if(room.peers.has(owner)&&isCameraVideo(room,vid,owner))arrival.push(vid);
      const pinned=[...arrival].filter(id=>(pinCount.get(id)??0)>0).sort((a,b)=>(pinCount.get(b)??0)-(pinCount.get(a)??0));
      const desired:string[]=[];
      for(const id of [...(moderator?[moderator]:[]),...speakers,...pinned,...arrival])if(!desired.includes(id))desired.push(id);
      room.stage.update(desired,moderator??speakers[0]??null);
      room.stageSpotlight=moderator??speakers[0]??null;
    }else if(room.stageSpotlight!==null||room.stage.members().length){
      // Leaving stage mode keeps the last version; only the active flag flips.
      room.stageSpotlight=null;
    }
    const view=stageView(room),encoded=JSON.stringify(view);
    if(encoded!==room.stageSent){room.stageSent=encoded;for(const peer of room.peers)send(peer.ws,{event:'sharedStage',data:view});}
  }
  const selected=(room:Room,peer:Peer,id:string,kind:string)=>peer.grant.actions.includes('subscribe')&&(kind==='audio'?(room.audioSlots.get(peer.grant.connection)??[]).includes(id):room.videos.has(id)&&room.videos.get(id)!==peer&&(isScreenVideo(room,id)||peer.demand.allows(id,kind,()=>videoDefaults(room,peer))));
  function reconcileVideo(room:Room){
    const maximum=new Map<string,number>();
    for(const receiver of room.peers)if(receiver.grant.actions.includes('subscribe')){
      for(const request of receiver.demand.requests(()=>videoDefaults(room,receiver))){
        const owner=room.videos.get(request.producerId);
        if(owner&&owner!==receiver&&room.peers.has(owner))maximum.set(request.producerId,Math.max(maximum.get(request.producerId)??0,request.spatialLayer));
      }
    }
    for(const [id,owner] of room.videos){
      if(isScreenVideo(room,id)&&[...room.peers].some(p=>p!==owner&&p.grant.actions.includes('subscribe')))maximum.set(id,2);
      room.publisherDemand.update(id,maximum.get(id)??0,(revision,spatialLayer)=>send(owner.ws,{event:'producerDemand',data:{producerId:id,revision,spatialLayer}}));
    }
  }
  function audioOwners(room:Room){
    const owners=new Map<string,Peer>();
    for(const p of room.peers)for(const producer of p.producers.values())if(producer.kind==='audio'&&!producer.closed&&!producer.paused)owners.set(producer.id,p);
    return owners;
  }
  function reconcileAudio(room:Room){
    room.audio.tuneForRoomSize(room.peers.size);
    const owners=audioOwners(room);
    const now=performance.now(),ranked=room.audio.rank([...owners.keys()],now).slice(0,4);
    for(const peer of room.peers){
      const previous=room.audioSlots.get(peer.grant.connection)??[];
      if(!peer.grant.actions.includes('subscribe')){room.audioSlots.delete(peer.grant.connection);room.audio.forget(peer.grant.connection);continue;}
      const all=[...owners.keys()].filter(id=>owners.get(id)!==peer);
      const candidates=[...new Set([...ranked,...previous])].filter(id=>owners.has(id)&&owners.get(id)!==peer);
      // Every open microphone fits: readiness must not wait for a level report.
      const next=all.length<=3?all:room.audio.select(peer.grant.connection,candidates,performance.now());
      room.audioSlots.set(peer.grant.connection,[...next]);
      for(const id of previous)if(!next.includes(id)){
        // Expectation changes before native closure and before any readiness continuation.
        for(const c of peer.consumers.values())if(c.producerId===id){if(c.appData.remote){c.close();peer.consumers.delete(c.id);send(peer.ws,{event:'receiverEvicted',data:{producerId:id}});}else void c.pause().catch(()=>{if(!selected(room,peer,id,'audio'))c.close();});}
        send(peer.ws,{event:'receiverPolicy',data:{producerId:id,selected:false}});
      }
      for(const id of next)if(!previous.includes(id)){
        const owner=owners.get(id);
        for(const c of peer.consumers.values())if(c.producerId===id&&c.appData.ready&&!c.appData.testPaused)void c.resume().catch(()=>{});
        send(peer.ws,{event:'receiverPolicy',data:{producerId:id,connection:owner?.grant.connection,selected:true}});
      }
    }
  }
  function cleanup(peer: Peer, room: Room, preserve = false, preserveHands = false, reason = "leave") {
    if (!room.peers.delete(peer)) return;
    connectionLog("connection_leave", peer, reason);
    if (peer.signaling) {
      if (peer.signaling.timer) connectionLog("signaling_recovery_end", peer, reason);
      clearTimeout(peer.signaling.timer);
      resumable.delete(peer.signaling.key);
      socketSignaling.delete(peer.ws);
    }
    room.captions.remove(peer.grant.connection,false);
    room.captions.reconcile();
    room.transcription.reconcile();
    if(!room.peers.size&&!preserve)ownCleanup(room.transcription.stop('last_leave'));
    if(!preserve&&!preserveHands&&room.data.depart(peer.grant))for(const target of room.peers)if(dailyEligible(target)&&target.grant.actions.includes('read_data'))send(target.ws,{event:'roomDataChanged',data:{}});
    if(!preserve && !preserveHands && room.daily.forget(peer.grant))dailyBroadcast(room,'hands',room.daily.snapshot().hands);
    peer.releaseHome();
    room.audio.forget(peer.grant.connection);room.audioSlots.delete(peer.grant.connection);
    for(const id of peer.producers.keys()){room.audio.remove(id);room.publisherDemand.remove(id);room.videos.delete(id);}
    notifyParticipants(room,peer,true);
    for(const id of peer.producers.keys())testBlackholes.delete(peer.grant.connection+":"+id);
    // Fault entries are receiver-owned, including publications owned by another peer.
    for(const key of testBlackholes.keys())if(key.startsWith(peer.grant.connection+":"))testBlackholes.delete(key);
    releaseConnection(peer);
    clearTimeout(peer.timer);
    for (const p of peer.producers.values()) {
      for (const other of room.peers)
        send(other.ws, { event: "producerClosed", data: { id: p.id } });
    }
    for (const { transport } of peer.transports.values()) transport.close();
    // Expiration may interrupt an awaited native creation before its result is
    // installed in peer.transports. Drain that socket's accepted requests, then
    // close late results and obtain the native barrier before acknowledging.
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
        await withTimeout(peer.shard.worker.dump(), 2000, 'worker.dump');
        if (nativeClosures.get(peer.grant.connection) === closureState) nativeClosures.delete(peer.grant.connection);
      },
    };
    nativeClosures.set(peer.grant.connection, closureState);
    ownCleanup(withTimeout(closureState.finalize(), 5000, 'cleanup.closure').catch(() => {}));
    reconcileAudio(room);reconcileVideo(room);recomputeStage(room);
    if (!room.peers.size && !preserve && room.inflight===0) {
      clearInterval(room.audioTimer);clearTimeout(room.rosterTimer);room.rosterPending.length=0;room.publisherDemand.close();room.pipes.close();room.captions.close();
      for(const shard of room.shards){detachVolumeHandler(room,shard);ownCleanup(pool.retire(shard).catch(()=>{}));}
      room.shards.clear();
      rooms.delete(roomKey(peer.grant.project, peer.grant.room));
    }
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
    for(const p of [...room.peers])if(p.shard===shard)for(const {transport} of [...p.transports.values()])updates.push(async()=>{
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
    for(const receiver of [...room.peers])for(const c of [...receiver.consumers.values()]){
      const origin=c.appData.origin as Peer|undefined;
      if(onlyOrigin&&origin!==onlyOrigin)continue;
      const t=receiver.transports.get(String(c.appData.transportId));
      if(origin&&t)updates.push(async()=>{
        if(c.closed||t.transport.closed||!room.peers.has(origin)||!room.peers.has(receiver))return;
        try{await streamDeadlines(t.transport,c.id,origin.authority,origin.shard.lease,receiver.shard.lease);}catch(error){
          if(c.closed||t.transport.closed||!room.peers.has(origin)||!room.peers.has(receiver))return;
          if(String(error).includes('flock_deadline_expired')){
            c.close();send(receiver.ws,{event:'receiverEvicted',data:{producerId:c.producerId}});
            if(selected(room,receiver,c.producerId,c.kind))send(receiver.ws,{event:'receiverPolicy',data:{producerId:c.producerId,connection:origin.grant.connection,selected:true}});
            return;
          }
          throw error;
        }
      });
    }
    await deadlineBatch(updates);
  }
  let workerSnapshot:{at:number;rows:any[]}|undefined,workerSnapshotFlight:Promise<any[]>|undefined;
  async function workerObservations(){
    if(workerSnapshot&&performance.now()-workerSnapshot.at<1000)return workerSnapshot.rows;
    if(workerSnapshotFlight)return workerSnapshotFlight;
    workerSnapshotFlight=collectWorkers().then(rows=>{workerSnapshot={at:performance.now(),rows};return rows;}).finally(()=>{workerSnapshotFlight=undefined;});return workerSnapshotFlight;
  }
  async function collectWorkers(){
    const rows=await pool.snapshot();
    const pipeRows=await Promise.all([...rooms.values()].map(room=>room.pipes.workers()));
    return rows.map(row=>{
      const pipes={transports:0,consumers:0,producers:0,references:0,sockets:[] as any[]};
      for(const room of pipeRows){const p=room.get(row.index);if(p){pipes.transports+=p.transports;pipes.consumers+=p.consumers;pipes.producers+=p.producers;pipes.references+=p.references;pipes.sockets.push(...p.sockets);}}
      return {...row,pipes,endpointTransports:row.transports===null?null:row.transports-pipes.transports,endpointConsumers:row.consumers===null?null:row.consumers-pipes.consumers};
    });
  }
  const enforced = new Map<string,string>();
  let polling = false;
  let deliveryFlight:Promise<void>|undefined;
  const pollAuthority = async () => {
    if (polling) return;
    polling = true;
    try {
      const renewedRooms=new Set<Room>();
      for(const room of rooms.values())for(const shard of room.shards){
        if(shard.lease-bootMs()<40000)try{await ownerLease(room,shard);renewedRooms.add(room);}catch{
          if(shard.lease<=bootMs())for(const p of [...room.peers])if(p.shard===shard)expire(p,room,'lease_expired');
        }
      }
      for(const room of renewedRooms)await refreshOrigins(room);
      const sessions=[...rooms.entries()].map(([key,room])=>({project:room.project,room:JSON.parse(key)[1],session:room.session}));
      for(const pending of attachments.values())if(!sessions.some(row=>row.project===pending.project&&row.session===pending.session))sessions.push({project:pending.project,room:pending.room,session:pending.session});
      for(const cached of roomDataSessions.values())if(!sessions.some(s=>s.session===cached.session))sessions.push({project:cached.project,room:cached.room,session:cached.session});
      const rows=await store.call<any[]>('pending',{sessions});
      for(const row of rows){
        if(['end_session','end_room'].includes(row.payload.reason))roomDataSessions.delete(row.payload.session);
        if(row.payload.reason==='spotlight'){
          // Moderator spotlight overrides the automatic speaker spotlight in
          // the shared stage. Delivery is idempotent and audited through the
          // ordinary moderation outbox; an unknown generation still retires
          // the row because a spotlight carries no per-assignment barrier.
          const room=rooms.get(roomKey(row.payload.project,row.payload.room));
          if(!room || (row.payload.session && row.payload.session!==room.session))continue;
          room.spotlightSubject=row.payload.subject??null;
          recomputeStage(room);
          await store.call('receipt',{id:row.id,project:row.payload.project,generation:[...room.shards][0]?.generation??'stage'});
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
            // Register rejection before the native barrier. An accepted admit
            // response may still be in flight: it must never install a peer
            // after we acknowledge closure. Entries exist before admit is sent.
            for(const pending of attachments)if(pending.shard===shard&&assigned.includes(pending.connection))pending.revoked=true;
            const targets=room?[...room.peers].filter(p=>p.shard===shard&&assigned.includes(p.grant.connection)):[];
            for(const p of targets)expire(p,room!,row.payload.reason);
            const closureResults=await Promise.allSettled(assigned.map((connection:string)=>{
              const pending=nativeClosures.get(connection);
              return pending?withTimeout(pending.finalize(),2000,'nativeClosure'):Promise.resolve();
            }));
            if(closureResults.some(r=>r.status==='rejected')||shard.worker.closed)continue;
            await shard.worker.dump();enforced.set(key,shard.generation);
          }
          await store.call('receipt',{id:row.id,project:row.payload.project,generation:shard.generation});enforced.delete(key);
        }
      }
      await store.call("reconcile", {sessions});
    } catch (e) { console.error("Authority delivery pending", (e as Error).message); }
    finally { polling = false; }
  };
  let recordingMetrics:Record<string,number>|undefined;
  let transcriptionMetrics:Record<string,number>|undefined;
  let transcriptionMaintenance:Promise<void>|undefined;
  const transcriptionTimer=setInterval(()=>{
    if(transcriptionMaintenance)return;
    transcriptionMaintenance=(async()=>{
      await store.call('transcription-maintain',{});
      const rows=await store.call<(Record<string,unknown>&{source_id:string})[]>('transcription-usage',{});
      for(const row of rows)await meter.completeProcessing(row);
      if(rows.length)await store.call('transcription-usage-ack',{sources:rows.map(row=>row.source_id)});
      transcriptionMetrics=await store.call('transcription-metrics',{});
      recordingMetrics=await store.call('recording-maintain',{});
      const video=await store.call<(Record<string,unknown>&{source_id:string})[]>('recording-usage',{});
      for(const row of video)await meter.completeProcessing(row);
      if(video.length)await store.call('recording-usage-ack',{sources:video.map(row=>row.source_id)});
    })().catch(()=>{}).finally(()=>{transcriptionMaintenance=undefined;});
  },5000).unref();
  const delivery=setInterval(()=>{if(!polling)deliveryFlight=pollAuthority();},1000);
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
    const p50 = hasCurrent ? Math.round(loopDelay.percentile(50) / 1e6 * 100) / 100 : lagWindow.p50;
    const p99 = hasCurrent ? Math.round(loopDelay.percentile(99) / 1e6 * 100) / 100 : lagWindow.p99;
    const max = hasCurrent ? Math.round(loopDelay.max / 1e6 * 100) / 100 : lagWindow.max;
    const lifetimeMax = Math.max(lagWindow.lifetimeMax, max);
    const alarm = p99 > 100;
    if (alarm && Date.now() - lastLagAlarmAt >= 10_000) {
      lastLagAlarmAt = Date.now();
      console.error(JSON.stringify({event: 'event_loop_lag_alarm', p50, p99, max, lifetimeMax}));
    }
    return {p50, p99, max, lifetimeMax, alarm};
  };
  const readMeterHealth=()=>meter.health();
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    try {
      if (req.url === "/health" || req.url === "/health/ready") {
        const turnHealth=turn.health();
        const turnAvailable=turnHealth.status!=="unavailable";
        const stuckNativeClosures=countStuckClosures();
        const [udp,workers]=await Promise.all([
          withTimeout(pool.udp(),1500,'health.udp').catch(()=>null),
          withTimeout(workerObservations(),1500,'health.workers').catch(()=>null),
        ]);
        const liveWorkers=workers?.filter((worker:any)=>worker.available).length??0;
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
        res.end(JSON.stringify({ status, ready, spoolAlive:mh.spoolAlive, turnAvailable, turn:turnHealth, eventLoopLagMs, eventLoopLagAlarm:alarm, stuckNativeClosures, transcription:transcriptionMetrics, recording:recordingMetrics, metering:mh, protocol: 1, udp, workers, pipes:[...rooms.values()].reduce((a,r)=>{const p=r.pipes.snapshot();return {pairs:a.pairs+p.pairs,representations:a.representations+p.representations,references:a.references+p.references};},{pairs:0,representations:0,references:0}) }));
        return;
      }
      if (req.method === "GET" && req.url === "/metrics") {
        const remote = req.socket.remoteAddress ?? '';
        const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        if (!isLoopback && process.env.FLOCK_METRICS_ALLOW_REMOTE !== '1') {
          res.statusCode = 403;
          res.end(JSON.stringify({ code: 'forbidden' }));
          return;
        }
        const {p50, p99, max, lifetimeMax, alarm} = readEventLoopLag();
        const stuckClosures = countStuckClosures();
        const workers = await withTimeout(workerObservations(), 1500, 'metrics.workers').catch(() => []);
        const liveWorkers = workers.filter((worker:any) => worker.available).length;
        const peersCount = [...rooms.values()].reduce((n, r) => n + r.peers.size, 0);
        const rss = process.memoryUsage().rss;
        const mh = readMeterHealth();
        const lines = [
          '# HELP flock_authority_available 1 when the independent media authority supervisor is live',
          '# TYPE flock_authority_available gauge',
          `flock_authority_available ${pool.authorityAvailable ? 1 : 0}`,
          '# HELP flock_degraded 1 when the media authority, every worker slot, or the metering spool is unavailable',
          '# TYPE flock_degraded gauge',
          `flock_degraded ${!pool.authorityAvailable || liveWorkers === 0 || !mh.spoolAlive ? 1 : 0}`,
          '# HELP flock_event_loop_lag_ms Windowed (10s) Gateway Node event-loop delay quantiles in milliseconds',
          '# TYPE flock_event_loop_lag_ms gauge',
          `flock_event_loop_lag_ms{quantile="0.5"} ${p50}`,
          `flock_event_loop_lag_ms{quantile="0.99"} ${p99}`,
          '# HELP flock_event_loop_lag_max_ms Windowed (10s) maximum observed Node event-loop delay in milliseconds',
          '# TYPE flock_event_loop_lag_max_ms gauge',
          `flock_event_loop_lag_max_ms ${max}`,
          '# HELP flock_event_loop_lag_lifetime_max_ms Lifetime high-water Node event-loop delay in milliseconds',
          '# TYPE flock_event_loop_lag_lifetime_max_ms gauge',
          `flock_event_loop_lag_lifetime_max_ms ${lifetimeMax}`,
          '# HELP flock_event_loop_lag_alarm 1 when event-loop p99 lag exceeds 100ms',
          '# TYPE flock_event_loop_lag_alarm gauge',
          `flock_event_loop_lag_alarm ${alarm ? 1 : 0}`,
          '# HELP flock_stuck_native_closures Native peer closures pending drain longer than 10 seconds',
          '# TYPE flock_stuck_native_closures gauge',
          `flock_stuck_native_closures ${stuckClosures}`,
          '# HELP flock_rooms_active Active rooms hosted on this gateway',
          '# TYPE flock_rooms_active gauge',
          `flock_rooms_active ${rooms.size}`,
          '# HELP flock_peers_active Active participant connections hosted on this gateway',
          '# TYPE flock_peers_active gauge',
          `flock_peers_active ${peersCount}`,
          '# HELP flock_workers_total Configured mediasoup execution worker slots',
          '# TYPE flock_workers_total gauge',
          `flock_workers_total ${workers.length}`,
          '# HELP flock_workers_available Healthy mediasoup execution worker slots',
          '# TYPE flock_workers_available gauge',
          `flock_workers_available ${liveWorkers}`,
          '# HELP flock_metering_pending Unacknowledged metering checkpoints in local spool',
          '# TYPE flock_metering_pending gauge',
          `flock_metering_pending ${mh.pending}`,
          '# HELP flock_metering_deferred Deferred metering observations awaiting commit',
          '# TYPE flock_metering_deferred gauge',
          `flock_metering_deferred ${mh.deferred}`,
          '# HELP flock_metering_cursors_used Active metering cursor count',
          '# TYPE flock_metering_cursors_used gauge',
          `flock_metering_cursors_used ${mh.cursors.used}`,
          '# HELP flock_metering_spool_alive 1 when the metering spool worker is alive',
          '# TYPE flock_metering_spool_alive gauge',
          `flock_metering_spool_alive ${mh.spoolAlive ? 1 : 0}`,
          '# HELP flock_metering_spool_restarts_total In-process metering spool worker respawns',
          '# TYPE flock_metering_spool_restarts_total counter',
          `flock_metering_spool_restarts_total ${mh.restarts}`,
          '# HELP flock_metering_last_write_timestamp_seconds Unix timestamp of the last durable metering spool write',
          '# TYPE flock_metering_last_write_timestamp_seconds gauge',
          `flock_metering_last_write_timestamp_seconds ${(mh.lastWriteAt ?? 0) / 1000}`,
          '# HELP flock_process_resident_memory_bytes Gateway Node process RSS in bytes',
          '# TYPE flock_process_resident_memory_bytes gauge',
          `flock_process_resident_memory_bytes ${rss}`,
        ];
        if (transcriptionMetrics) {
          lines.push(
            '# TYPE flock_transcription_queued_jobs gauge',
            `flock_transcription_queued_jobs ${Number(transcriptionMetrics.queued_jobs ?? 0)}`,
            '# TYPE flock_transcription_healthy_workers gauge',
            `flock_transcription_healthy_workers ${Number(transcriptionMetrics.healthy_workers ?? 0)}`,
            '# TYPE flock_transcription_active_jobs gauge',
            `flock_transcription_active_jobs ${Number(transcriptionMetrics.active_jobs ?? 0)}`,
            '# TYPE flock_transcription_failures_total counter',
            `flock_transcription_failures_total ${Number(transcriptionMetrics.failures ?? 0)}`,
          );
        }
        if (recordingMetrics) {
          lines.push(
            '# TYPE flock_recording_active gauge',
            `flock_recording_active ${Number(recordingMetrics.active ?? 0)}`,
            '# TYPE flock_recording_healthy_workers gauge',
            `flock_recording_healthy_workers ${Number(recordingMetrics.healthy_workers ?? 0)}`,
            '# TYPE flock_recording_failed_total counter',
            `flock_recording_failed_total ${Number(recordingMetrics.failed ?? 0)}`,
            '# TYPE flock_recording_gc_quarantined gauge',
            `flock_recording_gc_quarantined ${Number(recordingMetrics.quarantined ?? 0)}`,
            '# TYPE flock_recording_gc_error_rows gauge',
            `flock_recording_gc_error_rows ${Number(recordingMetrics.gc_error_rows ?? 0)}`,
          );
        }
        res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        res.end(lines.join('\n') + '\n');
        return;
      }

      const url = new URL(req.url!, "http://localhost");
      if (req.method === "POST" && url.pathname === "/v1/grants") {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 8192)
            throw new AuthError("invalid_request", "Body too large");
        }
        const b = JSON.parse(body);
        const result = await store.call("issue-grant", { backend_authorization: req.headers.authorization, request: b });
        res.end(JSON.stringify(result));
        return;
      }
      const provisioning=url.pathname.match(/^\/v1\/provisioning\/(bootstrap|rotate|describe|revoke|suspend|resume|archive|ping)$/);
      if(req.method==='POST' && provisioning){
        res.setHeader('Cache-Control','no-store');
        let body='';for await(const chunk of req){body+=chunk;if(body.length>4096)throw new AuthError('invalid_request','Body too large');}
        res.end(JSON.stringify(await store.call('provisioning-'+provisioning[1],{provisioner_authorization:req.headers.authorization,request:JSON.parse(body)})));return;
      }
      if(req.method==='POST' && ['/v1/webhooks','/v1/rooms/ensure'].includes(url.pathname)){
        let body='';for await(const chunk of req){body+=chunk;if(body.length>8192)throw new AuthError('invalid_request','Body too large');}
        res.end(JSON.stringify(await store.call(url.pathname==='/v1/webhooks'?'webhook-configure':'ensure-room',{backend_authorization:req.headers.authorization,request:JSON.parse(body)})));return;
      }
      if(req.method==='POST' && ['/v1/recording/artifact','/v1/recording/ack','/v1/recording/delete','/v1/recording/delivery-status'].includes(url.pathname)){
        let body='';for await(const chunk of req){body+=chunk;if(body.length>2048)throw new AuthError('invalid_request','Body too large');}
        const request=JSON.parse(body), action=url.pathname.split('/').at(-1);
        const result=await store.call<{attempt:string;bytes:number;state:string;duration_ms:number}>('recording-'+action,
          {backend_authorization:req.headers.authorization,request});
        res.setHeader('Cache-Control','no-store');
        if(action==='artifact'){
          const path=resolve(process.env.FLOCK_DATA_DIR??resolve(repoRoot,'.dev/data'),'recordings',request.capture,result.attempt+'.mp4');
          const stream=createReadStream(path);
          await new Promise<void>((resolve,reject)=>{stream.once('open',()=>resolve());stream.once('error',reject);});
          res.setHeader('Content-Type','video/mp4');
          res.setHeader('Content-Disposition','attachment; filename="Recording.mp4"');
          res.setHeader('Content-Length',result.bytes);
          res.setHeader('X-Flock-Recording-State',result.state);
          res.setHeader('X-Flock-Recording-Duration-Ms',result.duration_ms);
          await pipeline(stream,res).catch(()=>{});
        }else res.end(JSON.stringify(result));
        return;
      }
      if(req.method==='POST' && ['/v1/transcription/artifact','/v1/transcription/ack'].includes(url.pathname)){
        let body='';for await(const chunk of req){body+=chunk;if(body.length>2048)throw new AuthError('invalid_request','Body too large');}
        const result=await store.call('transcription-'+url.pathname.split('/').at(-1),
          {backend_authorization:req.headers.authorization,request:JSON.parse(body)});
        res.setHeader('Cache-Control','no-store');
        res.end(JSON.stringify(result));return;
      }
      if (req.method === "POST" && ['/v1/sessions/ensure','/v1/sessions/get','/v1/sessions/end'].includes(url.pathname)) {
        let body = '';
        for await (const chunk of req) {body += chunk;if(body.length>8192)throw new AuthError('invalid_request','Body too large');}
        const method=url.pathname.split('/').at(-1)+'-session';
        res.end(JSON.stringify(await store.call(method,{backend_authorization:req.headers.authorization,request:JSON.parse(body)})));
        return;
      }
      if (req.method === "POST" && ["/v1/rooms/policy","/v1/rooms/manage"].includes(url.pathname)) {
        let body="";
        for await(const chunk of req){body+=chunk;if(body.length>8192)throw new AuthError("invalid_request","Body too large");}
        res.setHeader("Content-Type","application/json");
        const b=JSON.parse(body),result:any=await store.call(url.pathname.endsWith("manage")?"room-manage":"room-policy",{backend_authorization:req.headers.authorization,request:b});
        if(url.pathname.endsWith('manage')){
          // Project comes from authenticated control, never the request body.
          const current=rooms.get(roomKey(result.project,b.room));
          if(current && b.action==='role')for(const target of current.peers)if(target.grant.subject===result.subject){target.grant.role=result.role;send(target.ws,{event:'roleChanged',data:{role:result.role}});notifyParticipants(current,target);}
          notifyLobby(result.project,b.room);
          if(b.action==='decide' || b.action==='approve')wakeLobbyWaiters(result.project,b.room);
        }
        res.end(JSON.stringify(result));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/moderation") {
        let body = "";
        for await (const chunk of req) { body += chunk; if (body.length > 8192) throw new Error("Body too large"); }
        res.end(JSON.stringify(await store.call("moderate", {backend_authorization: req.headers.authorization, request: JSON.parse(body)})));
        return;
      }
      const operation = url.pathname.match(/^\/v1\/operations\/([^/]+)$/);
      if (req.method === "GET" && operation) {
        res.end(JSON.stringify(await store.call("operation",{backend_authorization:req.headers.authorization,operation_id:operation[1]})));
        return;
      }
      const match = url.pathname.match(
        /^\/v1\/projects\/([^/]+)\/rooms\/([^/]+)$/,
      );
      if (req.method === "GET" && match) {
        const row = await store.call("room", { backend_authorization: req.headers.authorization, project: match[1], room: match[2] });
        const project = row.project;
        res.end(
          JSON.stringify({
            ...row,
            participants:
              rooms.get(roomKey(project, match[2]))?.peers.size ?? 0,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: "not_found" }));
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof AuthError && e.code === "e2ee_unsupported") res.statusCode = 422;
      else if (e instanceof AuthError && e.code === "control_unavailable") res.statusCode = 503;
      else res.statusCode = e instanceof AuthError ? (e.code === "not_found" ? 404 : 403) : 400;
      res.end(
        JSON.stringify({
          code: e instanceof AuthError ? e.code : "invalid_request",
          message: (e as Error).message,
        }),
      );
    }
  });
  const wss = new WebSocketServer({
    server,
    path: "/signal",
    maxPayload: 65536,
  });
  // HTTP startup errors are rejected by start(), including the forwarded ws error.
  wss.on("error",()=>{});
  // Bounded per-room admission lanes: up to admissionConcurrency joins run their
  // consume/placement/activation concurrently per room instead of one at a time.
  // The reservation cap still bounds the backlog, overload stays a typed
  // room_busy, and grant single-use plus the authority/lease rules live in the
  // control app untouched. admissionConcurrency 1 is the legacy serialized lane.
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
  const createRoom=(grant:Grant):Room=>{
    const {project,session,room:roomId}=grant;
    const peers=new Set<Peer>();
    const find=(connection:string)=>[...peers].find(p=>p.grant.connection===connection);
    const run=processing?.room({project,room:roomId,session});
    const sources=function*(){
        for(const owner of peers)for(const producer of owner.producers.values()){
          if(producer.kind!=='audio'||producer.closed)continue;
          yield {id:producer.id,owner,producer,speaker:()=>{
            if(!peers.has(owner)||owner.captionRevoked||!dailyEligible(owner)||producer.closed||!owner.grant.actions.includes('publish_audio'))return;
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
      changed:state=>{for(const p of peers)if(dailyEligible(p))send(p.ws,{event:'transcription',data:state});},
      encode:captureEncoder,
      names:()=>[...new Set([...peers].filter(dailyEligible).map(p=>p.grant.display_name??p.grant.subject))].slice(0,100),
      sources:function*(){
        for(const source of sources())yield {id:source.id,speaker:()=>{
          const speaker=source.speaker();
          return speaker&&{...speaker,generation:source.owner.shard.generation};
        },tap:async(frame,lost,signal,gap)=>{
          let decoder:Awaited<ReturnType<typeof openCaptureDecoder>>|undefined,firstPacket:number|undefined;
          let lastSequence:number|undefined,lastTimestamp=0,lastArrival=0;
          const tap=await RtpTap.open(source.owner.shard.router,source.producer,packet=>{
            if(!source.speaker()||!decoder)return;
            const arrival=performance.now(),sequence=packet.readUInt16BE(2),timestamp=packet.readUInt32BE(4);
            firstPacket??=arrival;
            if(lastSequence!==undefined){
              const step=(sequence-lastSequence+65536)%65536;
              if(step===0||step>=32768)return;
              if(step>1){
                const delta=((timestamp-lastTimestamp)>>>0)/48;
                if(delta<=2000)gap(lastArrival,lastArrival+delta);
                else gap(lastArrival,arrival);
              }
            }
            lastSequence=sequence;lastTimestamp=timestamp;lastArrival=arrival;
            decoder.packet(packet);
          },signal,'capture');
          try{
            decoder=await openCaptureDecoder(tap.payloadType,captureDecoder,pcm=>frame(pcm,firstPacket),lost,signal);
            await tap.resume();
            return ()=>{tap.close();decoder?.close();};
          }catch(error){tap.close();decoder?.close();throw error;}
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
        // Yield to signaling traffic, including during a sustained burst.
        const backlog=p.ws.bufferedAmount;
        if(backlog<65536){
          p.captionOutputOverloaded=false;
          send(p.ws,{event:'caption',data:event});
        }else if(backlog<131072&&event.type==='text'&&!p.captionOutputOverloaded){
          p.captionOutputOverloaded=true;
          send(p.ws,{event:'caption',data:{type:'status',producerId:event.caption.producerId,status:'overloaded'}});
        }
      },
      sources,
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
    if(!cached)cached={project,room:roomId,session,data:new RoomData()};
    const fresh:Room={transcription,captionTitle:grant.caption_title??'',captions,data:cached.data,daily:new Daily(),pipes:new RoomPipes(),videos:new Map(),publisherDemand:new PublisherDemand(),audio:new AudioSelection(),shards:new Set(),volumeHandlers:new Map(),audioTimer:undefined as any,audioLead:'',audioSlots:new Map(),roster:new Roster(),rosterPending:[],rosterTimer:undefined,peers,session,project,inflight:0,stage:new SharedStage(SHARED_STAGE_SIZE),spotlightSubject:null,stageSpotlight:null,stageSent:''};
    fresh.audioTimer=setInterval(()=>{reconcileAudio(fresh);recomputeStage(fresh);},200);fresh.audioTimer.unref();
    fresh.stageSent=JSON.stringify(stageView(fresh));
    return fresh;
  };
  // Tear down an empty room only when no join is mid-flight and this object is
  // still the mapped one. Every check and mutation here is synchronous, so a
  // concurrent join entry either sees the room first or creates a fresh one.
  const teardownEmptyRoom=(laneKey:string,room:Room)=>{
    if(room.peers.size===0&&room.inflight===0&&rooms.get(laneKey)===room){
      clearInterval(room.audioTimer);clearTimeout(room.rosterTimer);room.rosterPending.length=0;room.publisherDemand.close();room.pipes.close();room.captions.close();
      for(const shard of room.shards){detachVolumeHandler(room,shard);ownCleanup(pool.retire(shard).catch(()=>{}));}
      room.shards.clear();rooms.delete(laneKey);
    }
  };
  const reservations = new Map<string,number>();
  wss.on("connection", (ws,req) => {
    const recorder=req.headers['x-flock-recorder-run'];
    if(recorder!==undefined){
      const fields={run:recorder,attempt:req.headers['x-flock-recorder-attempt'],
        credential:req.headers['x-flock-recorder-credential'],gateway:captureGateway};
      acceptRecorder(ws,action=>store.call('recording-'+action,fields),grant=>{
        const room=rooms.get(roomKey(grant.project,grant.room));
        if(!room||room.session!==grant.session||!room.transcription.acceptsRecorder(grant.capture))return;
        const peers=[...room.peers].filter(dailyEligible);
        const stage=stageView(room);
        const publications=peers.flatMap(peer=>[...peer.producers.values()].filter(producer=>!producer.closed&&!producer.paused&&
          peer.grant.actions.includes(producer.kind==='audio'?'publish_audio':producer.appData.source==='screen'?'publish_screen':'publish_video'))
          .map(producer=>({producer,shard:peer.shard,connection:peer.grant.connection,authority:peer.authority})));
        const audible=publications.filter(p=>p.producer.kind==='audio');
        const loudest=room.audio.rank(audible.map(p=>p.producer.id),performance.now())[0];
        const selected=stage.active?stage.members:publications.filter(p=>p.producer.kind==='video'&&p.producer.appData.source!=='screen').map(p=>p.producer.id);
        return {
          members:peers.slice(0,25).map(p=>({connection:p.grant.connection,name:p.grant.display_name??p.grant.subject})),
          spotlight:stage.spotlight, activeSpeaker:audible.find(p=>p.producer.id===loudest)?.connection??null,
          stage:selected, publications:publications.filter(p=>p.producer.kind==='audio'||p.producer.appData.source==='screen'||selected.includes(p.producer.id)),
        };
      });
      return;
    }
    let peer: Peer | undefined, room: Room | undefined;
    const authDeadline = setTimeout(
      () => ws.close(4001, "join timeout"),
      10000,
    );
    let lobbyGrant:Record<string,unknown>|undefined;
    let lobbyTimer:ReturnType<typeof setTimeout>|undefined;
    let queue = Promise.resolve();
    let queued=0;
    let readRoster:ReturnType<typeof rosterReader>|undefined;
    ws.on("message", (raw) => {
      if ((peer && (peer.ws !== ws || peer.signaling?.rebinding)) || ws.readyState !== WebSocket.OPEN) return;
      if(++queued>64){ws.close(4008,"slow_consumer");return;}
      queue = queue
        .then(async () => {
          let id: unknown;
          let method: unknown;
          let opId: string | undefined;
          let opKey: string | undefined;
          let opSignaling: SignalingContinuity | undefined;
          let opResolve: ((value: unknown) => void) | undefined;
          let opReject: ((error: unknown) => void) | undefined;
          let opPromise: Promise<unknown> | undefined;
          try {
            const m = JSON.parse(raw.toString());
            id = m.id;
            method = m.method;
            opId = typeof m.opId === 'string' && m.opId.length > 0 && m.opId.length <= 128 ? m.opId : undefined;
            const b = m.data ?? {};
            if (opId && peer?.signaling && IDEMPOTENT_METHODS.has(String(m.method))) {
              opSignaling = peer.signaling;
              opKey = opFingerprint(String(m.method), b);
              const cached = opSignaling.getReply(opId, opKey);
              if (cached) {
                if ('conflict' in cached) throw new AuthError('opid_conflict', 'Operation ID reused with different parameters');
                send(ws, { id, result: cached.result });
                return;
              }
              const active = opSignaling.getInflight(opId, opKey);
              if (active) {
                if ('conflict' in active) throw new AuthError('opid_conflict', 'Operation ID already in flight with different parameters');
                const result = await active.promise;
                send(ws, { id, result });
                return;
              }
              opPromise = new Promise<unknown>((resolve, reject) => {
                opResolve = resolve;
                opReject = reject;
              });
              void opPromise.catch(() => {});
              opSignaling.setInflight(opId, opKey, opPromise);
            }
            let result: unknown = {};
            if (m.method === "resumeSignal") {
              pool.assertAuthority();
              if (peer || lobbyGrant || typeof b.key !== 'string') throw new AuthError('resume_unavailable', 'Signaling cannot resume');
              const previous = resumable.get(b.key);
              const target = previous?.peer;
              const signaling = target?.signaling;
              if (!previous || !target || !signaling || bootMs() >= target.authority || bootMs() >= target.shard.lease || target.shard.worker.closed)
                throw new AuthError('resume_unavailable', 'Signaling cannot resume');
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
                if (!signaling.timer) connectionLog("signaling_recovery_start", target, "stale_socket");
                clearTimeout(signaling.timer);
                signaling.timer = undefined;
                socketSignaling.delete(previousSocket);
                target.ws = ws;
                target.drained = () => queue;
                peer = target;
                room = previous.room;
                readRoster = rosterReader(room.roster, target.grant.connection);
                socketSignaling.set(ws, signaling);
                previousSocket.close(4008, 'signal_replaced');
                send(ws, {id, result: {connection: target.grant.connection}});
                connectionLog("signaling_recovery_end", target, "resumed");
                for (const frame of replay) sendFrame(ws, frame);
                return;
              } finally {
                signaling.rebinding = false;
              }
            } else if(m.method==='enterLobby'){
              if(peer)throw new AuthError('invalid_state','Already joined');
              if(lobbyGrant && lobbyGrant.token!==b.token)throw new AuthError('invalid_state','Lobby identity is fixed for this socket');
              const firstEntry=!lobbyGrant;
              result=await store.call('lobby-enter',b);
              if(firstEntry && (result as any).status==='waiting')notifyLobby(b.project,b.room);
              if((result as any).status==='waiting')addLobbyWaiter(b.project,b.room,ws);
              else removeLobbyWaiter(b.project,b.room,ws);
              lobbyGrant={token:b.token,project:b.project,room:b.room,session:b.session,incarnation:b.incarnation};
              clearTimeout(authDeadline);clearTimeout(lobbyTimer);
              lobbyTimer=setTimeout(()=>ws.close(4003,'grant_expired'),Math.max(1,(Number((result as any).expires_at)*1000)-Date.now()));
            } else if (m.method === "join") {
              pool.assertAuthority();
              if (peer) throw new AuthError("invalid_state", "Already joined");

              if (b.protocol !== 1)
                throw new AuthError(
                  "unsupported_protocol",
                  "Only protocol 1 is supported",
                );
              // Commit explicit initial receiver intent before any room-wide layer aggregation.
              // Omission preserves protocol-1 default selection for existing clients.
              const admissionDemand=new ReceiverDemand(maxVisibleCameras);
              if(b.initialReceiverDemand!==undefined){
                if(b.receiverDemandProtocol!==1||!b.initialReceiverDemand||typeof b.initialReceiverDemand!=='object')throw new AuthError('invalid_demand','Initial intent requires receiver-demand protocol 1');
                admissionDemand.replace(b.initialReceiverDemand.revision,b.initialReceiverDemand.visible,b.initialReceiverDemand.pins??[]);
              }
              const admissionStarted=performance.now();
              const scaleTiming:{queueMs:number;admit?:unknown}={queueMs:0};
              if (!meter.spoolAlive()) throw new AuthError("metering_unavailable", "Metering spool unavailable; retry shortly");
              assertName(b.project);assertName(b.room);
              const admissionKey=roomKey(b.project,b.room);
              const reserved=reservations.get(admissionKey)??0;
              const available=participantLimit-(rooms.get(admissionKey)?.peers.size??0);
              // Keep one validation lane in a full Room for fresh replacement proofs.
              // Native capacity is still checked after authenticated attachment replacement.
              if(reserved>=Math.min(32,Math.max(1,available)))throw new AuthError("room_busy","Admission queue full; retry with jitter");
              reservations.set(admissionKey,reserved+1);
              let admitted:Grant|undefined;
              let attachment:Parameters<typeof attachments.add>[0]|undefined;
              let inflightRoom:Room|undefined;
              let home:Awaited<ReturnType<ExecutionPool["reserve"]>>|undefined;
              let key=admissionKey;
              try{
                // Only a still-queued request can expire here: the 750 ms budget
                // covers the wait for a lane permit. Once admission starts,
                // the join runs to its unambiguous commit outcome.
                await laneEnter(admissionKey);
                try{
                  if(ws.readyState!==WebSocket.OPEN)throw new AuthError("room_busy","Queued admission expired; retry with jitter");
                scaleTiming.queueMs=performance.now()-admissionStarted;
                if(process.env.SCALE_TRACE==='1')console.log('SCALE_JOIN_QUEUE',JSON.stringify({waitMs:performance.now()-admissionStarted}));
                // Placement reserves before the single admit transaction: the
                // proof is consumed only after a live execution assignment exists.
                // A reserve failure leaves the grant untouched and reusable.
                try{
                  const selected=await store.call<{session:string;connection:string}>('inspect-grant',b);
                  const mapped=rooms.get(admissionKey);
                  // A stopped native owner may still have signaling cleanup in
                  // flight. Retry before consuming this successor's grant.
                  if(mapped && mapped.session!==selected.session)throw new AuthError('room_busy','Prior call cleanup is still in progress');
                  home=await pool.reserve(b.project,selected.session);
                  if(!selected.connection)throw new AuthError('unsupported_protocol','Control must identify pending attachments');
                  attachment={connection:selected.connection,project:b.project,room:b.room,session:selected.session,shard:home.shard,revoked:false};
                  attachments.add(attachment);
                }catch(error){if(error instanceof AuthError&&['replacement_unavailable','fence_required'].includes(error.code)){clearTimeout(authDeadline);ws.close(4003,'replacement_unavailable');}throw error;}
                // One control transaction consumes the grant and activates the
                // intent (single use, ban fencing, idempotency, outbox atomicity).
                const g = await store.call<Grant>("admit", { token: b.token, project: b.project, room: b.room, protocol: b.protocol, generation: home.shard.generation, operation_id: randomUUID() }, timing=>{scaleTiming.admit=timing;});
                admitted=g;
                if (lobbyGrant) removeLobbyWaiter(lobbyGrant.project, lobbyGrant.room, ws);
                clearTimeout(lobbyTimer);lobbyGrant=undefined;
                pool.assertAuthority();
                if(attachment?.revoked)throw new AuthError('endpoint_closed','Endpoint closed during admission');
                if(b.initialReceiverDemand!==undefined&&!g.actions.includes('subscribe'))throw new AuthError('action_denied','Initial receiver intent requires subscribe');
                key = roomKey(g.project, g.room);
                // The read and the conditional insert share one synchronous
                // section, so concurrent first joins converge on one room.
                room=rooms.get(key);
                if(room && room.session!==g.session)throw new AuthError('session_ended','Prior incarnation is still draining');
                if(!room){room=createRoom(g);rooms.set(key,room);}
                room.inflight++;inflightRoom=room;
                if(!room.shards.has(home.shard)){
                  room.shards.add(home.shard);const currentRoom=room;
                  // Volume reports only feed the level history; selection and the
                  // shared stage recompute on the room's 200 ms cadence. Fanning
                  // a full reconciliation out to every peer per shard report
                  // (12 shards at 4 Hz) wedges the loop in large rooms while
                  // buying nothing for the sub-second switch budget.
                  // A change in the room's leading microphones reconciles at once,
                  // and again after the large-room challenger hold. Ordinary rooms
                  // already use a 100 ms averaged level window without an extra hold.
                  const onVolumes=(rows:any[])=>{
                    const now=performance.now();currentRoom.audio.observe(rows.filter(r=>!r.producer.closed).map(r=>({id:r.producer.id,db:r.volume})),now);
                    const lead=currentRoom.audio.rank([...audioOwners(currentRoom).keys()],now).slice(0,3).sort().join();
                    // A receiver excludes itself: its weakest slot can cross the configured
                    // margin without changing the global top-three set. Ordinary
                    // rooms reconcile that report immediately; large-room report
                    // coalescing and its 200 ms cadence remain bounded as before.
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
                // Fresh admitted proof excludes the previous attachment.
                for (const old of [...room.peers]) if (old.grant.subject === g.subject && old.grant.endpoint === g.endpoint) {
                  send(old.ws,{event:"authorityClosed",data:{reason:"attachment_replaced"}});
                  cleanup(old,room,true,false,"attachment_replaced"); old.ws.close(4003,"attachment_replaced");
                  await pool.barrier();
                }
                // cleanup may remove the empty router; allocate on the next fresh proof.
                if (home.shard.router.closed) throw new AuthError("retry_required","Previous attachment retired; request fresh grant");
                if (ws.readyState !== WebSocket.OPEN) throw new Error("Socket closed");
                // The limit check stays in the same synchronous section as the
                // insertion below, so concurrent joins cannot over-admit past it.
                // A rejected join releases its activation in the catch handler.
                if (room.peers.size >= participantLimit) throw new AuthError("room_full",`Room is full (maximum ${participantLimit} participants)`);

                pool.assertAuthority();
                if(attachment?.revoked)throw new AuthError('endpoint_closed','Endpoint closed during admission');
                const relay=turn.credentials(g);
                peer = {
                  shard:home.shard,releaseHome:home.release,drained:()=>queue,
                  demand:admissionDemand,demandProtocol:b.receiverDemandProtocol===1,
                  firefox:/\bFirefox\/\d/.test(req.headers['user-agent'] ?? ''),
                  ws,
                  authority: bootMs() + (g.exp * 1000 - Date.now()) - 100,
                  grant: g,
                  transports: new Map(),
                  producers: new Map(),
                  consumers: new Map(),
                };
                room.daily.attach(g);
                dailyBroadcast(room,'hands',room.daily.snapshot().hands);
                room.captionTitle ||= g.caption_title??'';
                room.peers.add(peer);reconcileAudio(room);reconcileVideo(room);recomputeStage(room);
                notifyParticipants(room,peer);
                readRoster=rosterReader(room.roster,g.connection);
                clearTimeout(authDeadline);
                peer.timer = setTimeout(
                  () => expire(peer!, room!, "grant_expired"),
                  Math.max(1, g.exp * 1000 - Date.now()),
                );
                result = {
                  transcription:room.transcription.state,daily:room.daily.snapshot(),session:g.session,incarnation:g.incarnation,
                  participants: [{connection:g.connection,subject:g.subject,local:true}],
                  ...(options.testParticipantLimit?{scaleTiming}:{}),
                  rosterProtocol:1,receiverDemandProtocol:1,receiverDemandRevision:peer.demand.revision,
                  maxVisibleCameras,sharedStage:stageView(room),
                  // Large rooms skip the eager full walk and converge at
                  // quiescence; the count lets viewers size the room now.
                  memberCount:room.peers.size,
                  ...relay,
                  execution:{shard:peer.shard.id,generation:peer.shard.generation},
                  rtpCapabilities: peer.shard.router.rtpCapabilities,
                  ...(receive332 ? { separateReceiveKinds: true } : {}),
                  producers: [...room.peers].flatMap((p) =>
                    p === peer
                      ? []
                      : [...p.producers.values()].filter(producer=>!producer.closed).map(producer=>({...describePublication(producer,p),expected:selected(room!,peer!,producer.id,producer.kind)})),
                  ),
                  expires_at: g.exp,
                  actions: g.actions,
                  connection: g.connection,
                  protocol: 1,
                };
                if (b.signalingContinuity === 1) {
                  const signaling = peer.signaling = new SignalingContinuity();
                  resumable.set(signaling.key, {peer, room});
                  socketSignaling.set(ws, signaling);
                  Object.assign(result as object, {signalingResumeKey: signaling.key});
                }
                connectionLog("connection_join", peer);
                }finally{
                  laneLeave(admissionKey);
                  if(inflightRoom){inflightRoom.inflight--;if(!peer)teardownEmptyRoom(key,inflightRoom);}
                }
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
              // All resources resolve through the authenticated connection; client scope never selects a room.
              if (b.project !== undefined || b.room !== undefined)
                scope(
                  peer.grant,
                  b.project ?? peer.grant.project,
                  b.room ?? peer.grant.room,
                );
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
                  if(typeof b.enabled!=='boolean')throw new AuthError('invalid_request','Expected enabled boolean');
                  if(m.method==='toggleCapture'&&b.enabled&&b.outputs===undefined)throw new AuthError('invalid_capture_request','Select capture outputs');
                  const actor=peer, activeRoom=room;
                  const address=server.address();
                  result=await room.transcription.toggle(b.enabled,{
                    role:actor.grant.role,encrypted:actor.grant.e2ee_required,title:room.captionTitle,
                    authorized:()=>activeRoom.peers.has(actor)&&dailyEligible(actor)&&['host','cohost'].includes(actor.grant.role??''),
                    recording:address&&typeof address!=='string'?{recording_url:'ws://127.0.0.1:'+address.port+'/signal',
                      connection:actor.grant.connection,generation:actor.shard.generation}:undefined,
                  },m.method==='toggleCapture'?b.outputs:undefined);
                  break;
                }
                case 'toggleCaptions': {
                  if(typeof b.enabled!=='boolean')throw new AuthError('invalid_request','Expected enabled boolean');
                  result=room.captions.toggle(peer.grant.connection,b.enabled);
                  break;
                }
                case 'roomDataConfigure': case 'roomDataWrite': case 'roomDataSnapshot': case 'roomDataReplay': {
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Room data authority expired');
                  if(m.method==='roomDataConfigure'){
                    if(!roomDataSessions.has(room.session)&&roomDataSessions.size>=64)throw new AuthError('capacity_exceeded','Room data session capacity reached');
                    result=room.data.configure(peer.grant,b.channel,b.policy);
                    roomDataSessions.set(room.session,{project:peer.grant.project,room:peer.grant.room,session:room.session,data:room.data});
                  }
                  else if(m.method==='roomDataWrite')result=room.data.write(peer.grant,b);
                  else if(m.method==='roomDataSnapshot')result=room.data.snapshot(peer.grant);
                  else result=room.data.replay(peer.grant,b.sequence);
                  if(m.method==='roomDataConfigure'||m.method==='roomDataWrite')for(const target of room.peers)if(dailyEligible(target)&&target.grant.actions.includes('read_data'))send(target.ws,{event:'roomDataChanged',data:{}});
                  break;
                }
                case 'moderateParticipant': {
                  result=await store.call('lobby-moderate',{connection:peer.grant.connection,subject:b.subject,kind:b.kind,operation_id:b.operation_id});
                  for(const target of room.peers)if(target.grant.subject===b.subject){target.captionRevoked=true;room.captions.remove(target.grant.connection);}
                  room.captions.reconcile();
                  break;
                }
                case 'lobbySnapshot': result=await store.call('lobby-snapshot',{connection:peer.grant.connection});break;
                case 'decideLobby': result=await store.call('lobby-decide',{connection:peer.grant.connection,decision:b.decision,entries:b.entries,operation_id:b.operation_id});notifyLobby(peer.grant.project,peer.grant.room);wakeLobbyWaiters(peer.grant.project,peer.grant.room);break;
                case 'setRole': {
                  result=await store.call('lobby-role',{connection:peer.grant.connection,subject:b.subject,role:b.role,operation_id:b.operation_id});
                  for(const target of room.peers)if(target.grant.subject===b.subject){
                    if(target.grant.role==='cohost'&&b.role==='member')room.captions.remove(target.grant.connection);
                    target.grant.role=b.role;send(target.ws,{event:'roleChanged',data:{role:b.role}});notifyParticipants(room,target);}
                  break;
                }
                case 'createPoll': case 'votePoll': case 'closePoll': case 'pinChat': {
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  if(m.method!=='votePoll' && peer.grant.role_policy)await store.call('lobby-snapshot',{connection:peer.grant.connection});
                  result=room.daily[m.method as 'createPoll'|'votePoll'|'closePoll'|'pinChat'](peer.grant,b);
                  dailyBroadcast(room,'dailyActivity',room.daily.snapshot());break;
                }
                case "dailySnapshot":
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  result=room.daily.snapshot();break;
                case "setHand":
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  if(peer.grant.role_policy && b.connection && b.connection!==peer.grant.connection){await store.call('lobby-snapshot',{connection:peer.grant.connection});}
                  result=room.daily.hand(peer.grant.role_policy && b.connection && b.connection!==peer.grant.connection?{...peer.grant,actions:[...peer.grant.actions,'moderate_hands']}:peer.grant,b);dailyBroadcast(room,'hands',result);break;
                case "react":
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  result=room.daily.reaction(peer.grant,b);dailyBroadcast(room,'reaction',result);break;
                case "sendChat":
                  if(!dailyEligible(peer))throw new AuthError('authority_expired','Messaging authority expired');
                  result=room.daily.chat(peer.grant,b);dailyBroadcast(room,'chat',result);break;
                case "rosterSnapshot": result=readRoster!(b);break;
                case "rosterDeltas": result=room.roster.deltas(b.cursor,Math.max(1,Math.min(64,Number.isSafeInteger(b.limit)?b.limit:64)));break;
                case "renew": {
                  const {grant:g,relay}=await renewParticipantConnection(peer,room.peers,b.token,{
                    nowBoot:bootMs,nowWall:Date.now,
                    consumeGrant:request=>store.call<Grant>("consume-grant",request),
                    assertAuthority:()=>pool.assertAuthority(),
                    refreshCaptions:(connection,demoted)=>{
                      if(demoted)room!.captions.remove(connection);
                      room!.captions.authorityChanged(connection);
                    },
                    producerClosed:(receiver,id)=>send(receiver.ws,{event:'producerClosed',data:{id}}),
                    receiverEvicted:producerId=>send(ws,{event:'receiverEvicted',data:{producerId}}),
                    barrier:()=>pool.barrier(),
                    reconcile:()=>{reconcileAudio(room!);reconcileVideo(room!);recomputeStage(room!);},
                    deadline:deadlines,
                    refreshOrigins:()=>refreshOrigins(room!,peer!),
                    relay:grant=>turn.credentials(grant),
                    meterRenewal:(connection,exp)=>meter.renew(connection,exp),
                    expire:()=>expire(peer!,room!,"grant_expired"),
                  });
                  connectionLog("authority_renewed", peer);
                  result = {renewed:true,expires_at:g.exp,actions:g.actions,connection:g.connection,
                    ...relay,rtpCapabilities:peer.shard.router.rtpCapabilities,
                    ...(receive332 ? { separateReceiveKinds: true } : {}),
                    participants:[{connection:g.connection,subject:g.subject,local:true}],rosterProtocol:1,receiverDemandProtocol:1,maxVisibleCameras,sharedStage:stageView(room!),
                    memberCount:room.peers.size,
                    producers:[...room.peers].flatMap(p=>p===peer?[]:[...p.producers.values()].filter(producer=>!producer.closed).map(producer=>({...describePublication(producer,p),expected:selected(room!,peer!,producer.id,producer.kind)}))),
                  };
                  break;
                }
                case "createTransport": {
                  if (b.direction === "recv") requireAction("subscribe");
                  if (b.direction === "send" && !peer.grant.actions.some(a=>a.startsWith("publish_"))) throw new AuthError("action_denied","publish");
                  const receiveKind = b.receiveKind;
                  if (receiveKind !== undefined &&
                      (!receive332 || b.direction !== 'recv' || !['audio', 'video'].includes(receiveKind))) {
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
                  const t = await peer.shard.router.createWebRtcTransport({
                    webRtcServer: peer.shard.rtc,
                    // Start with the negotiated three-layer camera budget;
                    // receiver congestion feedback can reduce the estimate.
                    initialAvailableOutgoingBitrate: 3_000_000,
                    enableUdp: true,
                    enableTcp: options.testRtcTcp??false,
                  });
                  try{await deadlines(t,peer.authority,peer.shard.lease);}catch(error){t.close();throw error;}
                  meter.track(t, {project:peer.grant.project,connection:peer.grant.connection,execution_generation:peer.shard.generation,jti:peer.grant.jti,exp:peer.grant.exp});
                  peer.transports.set(t.id, {
                    transport: t,
                    direction: b.direction,
                    receiveKind,
                    allocation: b.direction === 'recv' && receiveKind !== 'audio' ?
                      VideoAllocation.create(t, receive332) : undefined,
                  });
                  result = {
                    id: t.id,
                    iceParameters: t.iceParameters,
                    iceCandidates: t.iceCandidates,
                    dtlsParameters: t.dtlsParameters,
                  };
                  break;
                }
                case "closeTransport": {
                  const owned = peer.transports.get(b.transportId);
                  if (!owned) {
                    if ([...room.peers].some(p=>p!==peer && p.transports.has(b.transportId)))
                      throw new AuthError("scope_mismatch", "Transport not owned by connection");
                    break;
                  }
                  owned.transport.close();
                  await pool.barrier();
                  peer.transports.delete(b.transportId);
                  for (const [id,p] of peer.producers) if(p.closed) {
                    peer.signaling?.invalidateResultId("produce", id);
                    peer.producers.delete(id);
                    for(const other of room.peers) if(other!==peer) send(other.ws,{event:"producerClosed",data:{id}});
                  }
                  for(const [id,c] of peer.consumers) if(c.closed) peer.consumers.delete(id);
                  break;
                }
                case "restartIce":
                  await meter.checkpoint();
                  result = await ownTransport().transport.restartIce();
                  break;
                case "connectTransport":
                  await ownTransport().transport.connect({
                    dtlsParameters: b.dtlsParameters,
                  });
                  break;
                case "produce": {
                  requireAction(b.kind === "audio" ? "publish_audio" : b.source === "screen" ? "publish_screen" : "publish_video");
                  // Video without a source assertion needs both permissions; a malicious
                  // browser cannot prove camera versus display capture over RTP.
                  if (b.kind === "video" && b.source !== "screen") requireAction("publish_screen");
                  if (!meter.spoolAlive()) throw new AuthError("metering_unavailable", "Metering spool unavailable; retry shortly");
                  const t = ownTransport();
                  if (t.direction !== "send" || peer.producers.size >= 3)
                    throw new Error("Publication limit or wrong transport");
                  const firefoxCamera = receive332 && peer.firefox && b.kind === 'video' && b.source !== 'screen' &&
                    Array.isArray(b.rtpParameters?.encodings) && b.rtpParameters.encodings.length > 1;
                  const p = await t.transport.produce({
                    kind: b.kind,
                    keyFrameRequestDelay: firefoxCamera ? firefoxCameraKeyFrameDelayMs : undefined,
                    rtpParameters: b.rtpParameters,
                    appData:{source:b.kind==='audio'?'mic':b.source==='screen'?'screen':'camera'},
                  });
                  if (stallTrace) await stallTrace.watch(p, peer.shard.worker.pid);
                  const ingress = VideoAllocation.watchFirefoxCamera(p, firefoxCamera);
                  if (ingress) cameraIngress.set(p, ingress);
                  meter.mediaActive(peer.grant.connection);
                  peer.producers.set(p.id, p);if(p.kind==='video')room.videos.set(p.id,peer);
                  const publicationRoom=room;
                  p.observer.on('close',()=>{if(p.kind==='audio'){publicationRoom.captions.reconcile();publicationRoom.transcription.reconcile();}publicationRoom.videos.delete(p.id);publicationRoom.publisherDemand.remove(p.id);publicationRoom.audio.remove(p.id);reconcileAudio(publicationRoom);reconcileVideo(publicationRoom);recomputeStage(publicationRoom);});
                  if(p.kind==='audio'){room.captions.reconcile();room.transcription.reconcile();await peer.shard.observer.addProducer({producerId:p.id});reconcileAudio(room);}
                  for (const other of room.peers)
                    if (other !== peer)
                      send(other.ws, {
                        event: "producer",
                        data: {...describePublication(p,peer),expected:selected(room,other,p.id,p.kind)},
                      });
                  reconcileVideo(room);
                  recomputeStage(room);
                  result = { id: p.id };
                  break;
                }
                case "setReceiverDemand": {
                  requireAction("subscribe");
                  const previousVideo=new Map([...peer.demand.requests(()=>videoDefaults(room!,peer!))].filter(r=>room!.videos.has(r.producerId)&&room!.videos.get(r.producerId)!==peer).map(r=>[r.producerId,r]));
                  if(room!.peers.size>sharedStageThreshold){
                    // Personal camera pins sit inside the shared 16-camera budget;
                    // screenshares stay on top of it.
                    const cameras=new Set<string>();
                    for(const d of [...(b.visible??[]),...(b.pins??[])]){
                      const owner=room!.videos.get(d.producerId);
                      if(owner&&isScreenVideo(room!,d.producerId))continue;
                      cameras.add(d.producerId);
                    }
                    if(cameras.size>maxVisibleCameras)throw new AuthError('invalid_demand',`Shared stage limit ${maxVisibleCameras}`);
                  }
                  if(peer.demand.replace(b.revision,b.visible,b.pins)){
                    for(const [id,c] of peer.consumers){
                      if(c.kind!=='video')continue;
                      if(!selected(room,peer,c.producerId,c.kind)){
                        c.close();peer.consumers.delete(id);
                        send(ws,{event:"receiverPolicy",data:{producerId:c.producerId,selected:false,revision:peer.demand.revision}});
                      }else if(c.kind==='video'){
                        const layer=peer.demand.layer(c.producerId),old=previousVideo.get(c.producerId);
                        if(layer&&(!old||old.spatialLayer!==layer.spatialLayer||old.temporalLayer!==layer.temporalLayer)){
                          const allocation = peer.transports.get(String(c.appData.transportId))?.allocation;
                          if (allocation) await allocation.setPreference(c, layer);
                          else await c.setPreferredLayers(layer);
                        }
                      }
                    }
                    for(const request of peer.demand.requests(()=>videoDefaults(room!,peer!))){
                      const owner=room.videos.get(request.producerId);
                      if(owner&&owner!==peer&&!previousVideo.has(request.producerId))send(ws,{event:"receiverPolicy",data:{producerId:request.producerId,connection:owner.grant.connection,selected:true,revision:peer.demand.revision}});
                    }
                  }
                  reconcileVideo(room);
                  result={revision:peer.demand.revision};recomputeStage(room);break;
                }
                case "consume": {
                  requireAction("subscribe");
                  const t = ownTransport();
                  const source = [...room.peers].find(
                    (p) => p !== peer && p.producers.has(b.producerId),
                  );
                  if(t.direction!=='recv'||!source||
                    (t.receiveKind && t.receiveKind!==source.producers.get(b.producerId)!.kind))throw new AuthError('scope_mismatch','Producer unavailable in this room');
                  if(!selected(room,peer,b.producerId,source.producers.get(b.producerId)!.kind))throw new AuthError('policy_paused','Source outside receiver demand');
                  if (
                    [...peer.consumers.values()].some(
                      (c) => c.producerId === b.producerId,
                    )
                  )
                    throw new Error("Already subscribed");
                  if(source.producers.get(b.producerId)!.kind==='audio'&&[...peer.consumers.values()].filter(c=>c.kind==='audio').length>=3){
                    const warm=[...peer.consumers.values()].find(c=>c.kind==='audio'&&!selected(room!,peer!,c.producerId,'audio'));
                    if(!warm)throw new AuthError('policy_paused','No audio slot available');
                    warm.close();peer.consumers.delete(warm.id);send(ws,{event:'receiverEvicted',data:{producerId:warm.producerId}});
                  }
                  const origin=source.producers.get(b.producerId)!;
                  const pipe=await room.pipes.acquire({shard:source.shard,producer:origin,authority:()=>source.authority},peer.shard,randomUUID());
                  let c:mediasoup.types.Consumer|undefined;
                  try{
                    if(!peer.shard.router.canConsume({producerId:b.producerId,rtpCapabilities:b.rtpCapabilities}))throw new AuthError('scope_mismatch','Incompatible receiver');
                    c=await t.transport.consume({producerId:b.producerId,rtpCapabilities:b.rtpCapabilities,paused:true,appData:{transportId:t.transport.id,remote:source.shard!==peer.shard,origin:source}});
                    c.observer.once('close',pipe.release);
                    if (stallTrace) await stallTrace.watch(c, peer.shard.worker.pid);
                    await streamDeadlines(t.transport,c.id,source.authority,source.shard.lease,peer.shard.lease);
                  }catch(error){c?.close();pipe.release();throw error;}
                  try{
                    if (c.kind === 'video') {
                      const layer = peer.demand.layer(c.producerId);
                      if (layer) {
                        if (t.allocation) await t.allocation.setPreference(c, layer);
                        else await c.setPreferredLayers(layer);
                      }
                    }
                    if(c.closed||t.transport.closed||!room.peers.has(peer)||!room.peers.has(source)||!source.producers.has(b.producerId)||source.producers.get(b.producerId)!.closed)throw new AuthError('scope_mismatch','Subscription obsolete');
                    if(!selected(room,peer,c.producerId,c.kind))throw new AuthError('policy_paused','Demand changed');
                  }catch(error){c.close();throw error;}
                  peer.consumers.set(c.id, c);
                  const receiver=peer;
                  c.observer.on('close',()=>{if(receiver.consumers.get(c.id)===c)receiver.consumers.delete(c.id);});
                  c.on('layerschange',layers=>send(ws,{event:'consumerLayers',data:{consumerId:c.id,producerId:c.producerId,layers,revision:peer!.demand.revision}}));
                  const receiverRoom = room;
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
                  result = {
                    id: c.id,
                    producerId: c.producerId,
                    kind: c.kind,
                    rtpParameters: c.rtpParameters,
                  };
                  break;
                }
                // Only an explicitly constructed, isolated test instance exposes this fixture.
                case "testHangRequest": {
                  if(!options.testFaults || options.port===undefined)throw new Error("Unknown method");
                  const ms=Math.max(50,Math.min(10000,Number(b.durationMs??2500)||2500));
                  await new Promise(resolve=>setTimeout(resolve,ms));
                  result={waitedMs:ms};
                  break;
                }
                case "testPauseConsumer": {
                  if(!options.testFaults || options.port===undefined)throw new Error("Unknown method");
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
                  break;
                }
                case "requestKeyFrame": {
                  requireAction("subscribe");
                  const c=peer.consumers.get(b.consumerId);
                  if(!c)throw new AuthError("scope_mismatch","Unknown consumer");
                  if(c.kind!=="video")throw new Error("Video consumer required");
                  await c.requestKeyFrame();break;
                }
                case "mediaEvidence": {
                  // Health is a hot control-path read. OS/Worker diagnostics and
                  // outbound Consumer stats belong to explicit problem reports.
                  const healthOnly=b.detail==='health';
                  const counters=async (media:{getStats():Promise<any[]>})=>{
                    let timer:NodeJS.Timeout|undefined;
                    try {
                      const stats:any[]=await Promise.race([media.getStats(),new Promise<any[]>(r=>{timer=setTimeout(()=>r([]),1500);})]);
                      return stats.map(s=>({type:s.type,packetsReceived:s.packetCount,bytesReceived:s.byteCount,score:s.score}));
                    } catch {return [];} finally {clearTimeout(timer);}
                  };
                  const visible=[...room.peers].filter(p=>p===peer||peer!.grant.actions.includes("subscribe"));
                  result={observedAt:Date.now(),connection:peer.grant.connection,expiresAt:peer.grant.exp,...(healthOnly?{}:{udp:await pool.udp(),workers:await workerObservations()}),execution:{worker:peer.shard.index,shard:peer.shard.id,generation:peer.shard.generation},
                    producers:await Promise.all(visible.flatMap(p=>[...p.producers.values()].filter(producer=>p===peer||selected(room!,peer!,producer.id,producer.kind)).map(async producer=>({id:producer.id,connection:p.grant.connection,kind:producer.kind,expected:selected(room!,peer!,producer.id,producer.kind),paused:producer.paused,stats:await counters(producer)}))).slice(0,128)),
                    consumers:await Promise.all([...peer.consumers.values()].slice(0,128).map(async c=>({id:c.id,producerId:c.producerId,paused:c.paused,producerPaused:c.producerPaused,...(healthOnly?{}:{stats:await counters(c)})}))),
                    transports:[...peer.transports.values()].map(t=>({id:t.transport.id,direction:t.direction,ice:t.transport.iceState,dtls:t.transport.dtlsState})),
                  };
                  break;
                }
                case "mediaInventory":
                  result = {
                    transports:[...peer.transports].map(([id,t])=>({id,direction:t.direction})),
                    producers:[...peer.producers.values()].map(p=>({id:p.id,kind:p.kind})),
                    consumers:[...peer.consumers.values()].map(c=>({id:c.id,producerId:c.producerId,paused:c.paused,closed:c.closed,preferredLayers:c.preferredLayers,currentLayers:c.currentLayers})),
                  };
                  break;
                case "closeConsumer": {
                  const targets = b.consumerId ? [peer.consumers.get(b.consumerId)].filter(Boolean) :
                    [...peer.consumers.values()].filter(c=>c.producerId === b.producerId);
                  if (b.consumerId && !targets.length && [...room.peers].some(p=>p!==peer && p.consumers.has(b.consumerId)))
                    throw new AuthError("scope_mismatch", "Consumer not owned by connection");
                  for (const c of targets) { c!.close(); peer.consumers.delete(c!.id); }
                  break;
                }
                case "resume": {
                  requireAction("subscribe");
                  const c = peer.consumers.get(b.consumerId);
                  if (!c)
                    throw new AuthError("scope_mismatch", "Unknown consumer");
                  if(!selected(room,peer,c.producerId,c.kind))throw new AuthError('policy_paused','Demand changed before readiness');
                  const blackhole=testBlackholes.get(peer.grant.connection+":"+c.producerId);
                  if(blackhole!==true && blackhole!==c.appData.transportId)await c.resume();
                  meter.mediaActive(peer.grant.connection);
                  c.appData.ready=true;
                  if (c.closed || peer.consumers.get(c.id) !== c) throw new AuthError("scope_mismatch", "Consumer closed during readiness");
                  peer.transports.get(String(c.appData.transportId))?.allocation?.ready(c);
                  break;
                }
                case "closeProducer": {
                  const p = peer.producers.get(b.producerId);
                  if (!p)
                    throw new AuthError("scope_mismatch", "Unknown producer");
                  p.close();
                  peer.signaling?.invalidateResultId("produce", p.id);
                  peer.producers.delete(p.id);room.audio.remove(p.id);room.publisherDemand.remove(p.id);reconcileAudio(room);reconcileVideo(room);recomputeStage(room);
                  for (const other of room.peers)
                    if (other !== peer)
                      send(other.ws, {
                        event: "producerClosed",
                        data: { id: p.id },
                      });
                  break;
                }
                case "leave":
                  cleanup(peer, room);
                  break;
                default:
                  throw new Error("Unknown method");
              }
            }
            if (opId && opKey && opSignaling && opPromise) {
              opSignaling.setReply(opId, opKey, result);
              opSignaling.clearInflight(opId, opPromise);
              opResolve?.(result);
            }
            send(ws, { id, result });
          } catch (e) {
            if (opId && opSignaling && opPromise) {
              opSignaling.clearInflight(opId, opPromise);
              opReject?.(e);
            }
            if (method === "renew" && peer) connectionLog("authority_renewal_failed", peer, e instanceof AuthError ? e.code : "internal_error");
            const errorPayload = {
              code: e instanceof AuthError ? e.code : "invalid_request",
              message: (e as Error).message,
            };
            send(ws, {
              id,
              error: errorPayload,
            });
          }
        })
        .catch(() => ws.close(1011)).finally(()=>{queued--;});
    });
    ws.on("close", (code) => {
      clearTimeout(authDeadline);clearTimeout(lobbyTimer);
      ownCleanup(queue.finally(() => {
        if (lobbyGrant) {
          const grant = lobbyGrant;
          removeLobbyWaiter(grant.project, grant.room, ws);
          ownCleanup(store.call('lobby-leave',grant).then(()=>notifyLobby(grant.project,grant.room)).catch(()=>{}));
        }
        const current = peer, currentRoom = room;
        if (!current || !currentRoom || current.ws !== ws || !currentRoom.peers.has(current)) return;
        const signaling = current.signaling;
        if (!closing && signaling && ![4003, 4008].includes(code) && bootMs() < current.authority) {
          connectionLog("signaling_recovery_start", current, String(code));
          signaling.timer = setTimeout(() => cleanup(current, currentRoom, false, true, "signal_timeout"), signalingGraceMs);
        } else cleanup(current, currentRoom, false, true, "signal_closed");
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
  }catch(error){clearInterval(lagWindowTimer);loopDelay.disable();await processing?.close();await stopWebhooks();clearInterval(delivery);clearInterval(transcriptionTimer);await transcriptionMaintenance;wss.close();await pool.close();await meter.close().catch(e=>console.error("Metering shutdown pending:",String(e)));
    if (stallTrace) await stallTrace.close().catch(() => console.error("Stall trace write failed"));
    throw error;
  }
  console.log(
    `Flock signaling ready on ${JSON.stringify(server.address())}; UDP ${options.rtcPort ?? process.env.RTC_PORT ?? 50000}`,
  );
  return {
    server,
    store,
    ...(options.testFaults ? {testKillSpoolWorker: () => meter.testKillSpoolWorker()} : {}),
    close() {return closing??=(async()=>{
      clearInterval(lagWindowTimer);
      loopDelay.disable();
      await stopWebhooks();
      clearInterval(delivery);clearInterval(transcriptionTimer);
      await transcriptionMaintenance;
      await deliveryFlight;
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
        for (const p of [...room.peers]) cleanup(p, room, false, false, "gateway_shutdown");}
      while(cleanupTasks.size)await Promise.all([...cleanupTasks]);
      await pool.close();
      for(const room of rooms.values())for(const shard of room.shards)await store.call("retire",{project:room.project,session:room.session,generation:shard.generation}).catch(()=>{});
      await new Promise<void>((r) => server.close(() => r()));
      if (stallTrace) await stallTrace.close().catch(() => console.error("Stall trace write failed"));

    })();},
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const app = await start(process.argv.includes('--fixture-ports')?{rtcPort:Number(process.env.RTC_PORT),workerCount:Number(process.env.FLOCK_WORKERS??1),...(process.env.FLOCK_TEST_NATIVE_LEASE_MS?{testFaults:true,testNativeLeaseMs:Number(process.env.FLOCK_TEST_NATIVE_LEASE_MS)}:{})}:{});
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => void app.close().then(() => process.exit(0)));
}
