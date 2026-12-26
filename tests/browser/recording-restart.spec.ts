import {once} from 'node:events';
import {expect, test} from '@playwright/test';
import {build} from 'esbuild';
import type {types} from 'mediasoup';
import {WebSocket, WebSocketServer} from 'ws';
import {bootMs, createAuthorityWorker} from '../../packages/server/src/authority/native.js';
import type {ExecutionShard} from '../../packages/server/src/execution.js';
import {decodeRawData} from '../../packages/server/src/ws-data.js';
import {acceptRecorder, type RecorderHandle} from '../../packages/server/src/recording/receiver.js';

const sender = `
import {Device} from 'mediasoup-client';
window.camera = async (options, count) => {
  const {routerRtpCapabilities, ...parameters} = options;
  const device = new Device();
  await device.load({routerRtpCapabilities});
  const transport = device.createSendTransport(parameters);
  transport.on('connect', ({dtlsParameters}, ok, fail) => { window.connectSender(dtlsParameters).then(ok, fail); });
  transport.on('produce', ({rtpParameters}, ok, fail) => { window.produceCamera(rtpParameters).then(id => ok({id}), fail); });
  window.cameras = new Map();
  for (let i = 0; i < count; i++) {
    const stream = await navigator.mediaDevices.getUserMedia({video: {width: 1280, height: 720, frameRate: 30}});
    const producer = await transport.produce({track: stream.getVideoTracks()[0], encodings: [
      {active: false, scaleResolutionDownBy: 4, maxBitrate: 80000, scalabilityMode: 'L1T3'},
      {active: false, scaleResolutionDownBy: 2, maxBitrate: 500000, scalabilityMode: 'L1T3'},
      {active: false, scaleResolutionDownBy: 1, maxBitrate: 1800000, scalabilityMode: 'L1T3'},
    ]});
    window.cameras.set(producer.id, producer);
  }
};
window.setSending = async (id, active) => {
  const {rtpSender} = window.cameras.get(id), parameters = rtpSender.getParameters();
  for (const encoding of parameters.encodings) encoding.active = active;
  await rtpSender.setParameters(parameters);
};`;

test('a recording shows every camera that nobody was watching, at the start and after they stop and return', async ({browser}) => {
  const worker = await createAuthorityWorker();
  const server = new WebSocketServer({port: 0, host: '127.0.0.1'});
  const context = await browser.newContext({permissions: ['camera']});
  const pages = {sender: await context.newPage(), recorder: await context.newPage()};
  let handle: RecorderHandle | undefined;
  try {
    const rtc = await worker.createWebRtcServer({listenInfos: [{protocol: 'udp', ip: '127.0.0.1'}]});
    const router = await worker.createRouter({mediaCodecs: [{kind: 'video', mimeType: 'video/VP8', clockRate: 90_000}]});
    const observer = await router.createAudioLevelObserver();
    const shard: ExecutionShard = {id: 's', generation: 'g', project: 'p', session: 's', worker, rtc, router, observer, lease: bootMs() + 60_000, index: 0, participants: 1};
    const ingress = await router.createWebRtcTransport({webRtcServer: rtc});
    const cameras: types.Producer[] = [];
    await pages.sender.exposeFunction('connectSender', (dtlsParameters: types.DtlsParameters) => ingress.connect({dtlsParameters}));
    await pages.sender.exposeFunction('produceCamera', async (rtpParameters: types.RtpParameters) => {
      const producer = await ingress.produce({kind: 'video', rtpParameters, appData: {source: 'camera'}});
      cameras.push(producer);
      return producer.id;
    });
    const bundled = async (contents: string) => (await build({stdin: {contents, resolveDir: 'packages/core', loader: 'js'}, bundle: true, format: 'iife', write: false})).outputFiles[0].text;
    const origin = 'http://127.0.0.1:7892/config';
    await pages.sender.goto(origin);
    await pages.sender.addScriptTag({content: await bundled(sender)});
    await pages.sender.evaluate(async options => (window as any).camera(options, 3), {
      id: ingress.id, iceParameters: ingress.iceParameters, iceCandidates: ingress.iceCandidates, dtlsParameters: ingress.dtlsParameters, routerRtpCapabilities: router.rtpCapabilities,
    } as any);

    const awake = new Set<string>();
    const wake = () => {
      for (const {id} of cameras) if (!awake.has(id) && handle?.wantedLayer(id, false) !== undefined) {
        awake.add(id);
        void pages.sender.evaluate(async camera => (window as any).setSending(camera, true), id);
      }
    };
    server.on('connection', ws => {
      handle = acceptRecorder(ws, async () => ({capture: 'c', project: 'p', room: 'r', session: 's', remaining_ms: 30_000}), () => ({
        members: cameras.map((_, i) => ({connection: 'm' + i, name: 'Member ' + i})), spotlight: null, activeSpeaker: null, stage: cameras.map((_, i) => 'm' + i),
        publications: cameras.map((producer, i) => ({producer, shard, connection: 'm' + i, authority: bootMs() + 60_000})),
      }), {onAttach: () => setTimeout(wake, 300), onLayersChanged: wake});
    });
    if (!server.address()) await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No recorder port');
    const socket = new WebSocket('ws://127.0.0.1:' + address.port);
    await once(socket, 'open');
    const pending = new Map<number, (reply: {result?: unknown; error?: unknown}) => void>();
    socket.on('message', raw => { const reply = JSON.parse(decodeRawData(raw)); pending.get(reply.id)?.(reply); pending.delete(reply.id); });
    let sequence = 0;
    await pages.recorder.exposeFunction('recorderRequest', async (method: string, data: unknown) => {
      const id = ++sequence, answer = new Promise<{result?: unknown; error?: unknown}>(resolve => pending.set(id, resolve));
      socket.send(JSON.stringify({id, method, data}));
      const reply = await answer;
      if (reply.error) throw new Error(JSON.stringify(reply.error));
      return reply.result;
    });
    await pages.recorder.exposeFunction('recorderSegment', async () => {});
    await pages.recorder.addInitScript(() => {
      const Native = window.RTCPeerConnection;
      (window as any).connections = [];
      window.RTCPeerConnection = class extends Native { constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) { super(...args); (window as any).connections.push(this); } };
    });
    await pages.recorder.goto(origin);
    const {outputFiles} = await build({entryPoints: ['workers/recording/renderer.ts'], bundle: true, format: 'iife', write: false});
    await pages.recorder.addScriptTag({content: outputFiles[0].text});
    const decoded = () => pages.recorder.evaluate(async () => {
      const rows: number[] = [];
      for (const connection of (window as any).connections as RTCPeerConnection[]) for (const row of (await connection.getStats() as any).values()) if (row.type === 'inbound-rtp' && row.kind === 'video' && row.mid !== 'probator') rows.push(row.framesDecoded ?? 0);
      return rows;
    });
    await pages.recorder.evaluate(async () => (window as any).flockCapture.start());
    expect((await decoded()).filter(frames => frames > 0)).toHaveLength(3);
    const setSending = (active: boolean) => pages.sender.evaluate(async ([ids, value]) => { for (const id of ids) await (window as any).setSending(id, value); }, [cameras.map(camera => camera.id), active] as const);
    await setSending(false);
    await expect.poll(() => cameras.every(camera => camera.score.every(({score}) => score === 0)), {timeout: 10_000}).toBe(true);
    const before = await decoded();
    await setSending(true);
    await expect.poll(async () => (await decoded()).filter((frames, i) => frames > before[i]).length, {timeout: 5_000}).toBe(3);
    socket.close();
  } finally {
    await context.close();
    server.close();
    worker.close();
  }
});
