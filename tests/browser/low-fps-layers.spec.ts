import {expect, test, type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';

type LayerChange = {at: number; receiver: number; consumer: string; producer: string;
  spatial: number | null; temporal: number | null; revision: number};
type SenderDemand = {at: number; producer: string; layer: number; revision: number};

test.skip(!process.env.LAYER_FPS, 'Run under the paired low-fps harness');

test('steady camera layer timing', async ({browser}) => {
  const fps = Number(process.env.LAYER_FPS);
  const canvasCamera = browser.browserType().name() === 'firefox';
  const durationMs = Number(process.env.LAYER_DURATION_MS ?? 120000);
  expect([5, 7.5, 10, 30]).toContain(fps);
  test.setTimeout(durationMs + 60000);
  const demo = process.env.SEAMLESS_DEMO!;
  const gateway = process.env.SEAMLESS_GATEWAY!;
  const {secret} = JSON.parse(readFileSync('.dev/data/backend-alpha.json', 'utf8'));
  const layers: LayerChange[] = [];
  const demands: SenderDemand[] = [];
  const receiverChanges: {at: number; peer: number; method: string}[] = [];
  const room = 'low-fps-' + Date.now();
  const contexts = [];
  const pages: Page[] = [];
  try {
    for (let peer = 0; peer < 3; peer++) {
      const context = await browser.newContext({
        permissions: browser.browserType().name() === 'firefox' ? [] : ['camera', 'microphone'],
      });
      contexts.push(context);
      const page = await context.newPage();
      pages.push(page);
      await page.addInitScript(useCanvas => {
        const peers: RTCPeerConnection[] = [];
        (window as any).layerProbePeers = peers;
        const Native = window.RTCPeerConnection;
        window.RTCPeerConnection = new Proxy(Native, {
          construct(target, args: [RTCConfiguration]) {
            const pc = new target(...args);
            peers.push(pc);
            return pc;
          },
        });
        if (!useCanvas) return;
        const nativeCapture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async constraints => {
          if (!constraints?.video || constraints.audio) return nativeCapture(constraints);
          const canvas = document.createElement('canvas');
          canvas.width = 1280;
          canvas.height = 720;
          const context = canvas.getContext('2d')!;
          const settings = {fps: 30, painted: 0};
          (window as any).layerProbeCanvas = settings;
          let due = performance.now();
          const draw = () => {
            const n = settings.painted++;
            context.fillStyle = '#8a99ab';
            context.fillRect(0, 0, canvas.width, canvas.height);
            for (let i = 0; i < 12; i++) {
              context.fillStyle = `hsl(${i * 30} 75% 45%)`;
              context.fillRect(i * 110, (n * 7 + i * 97) % 600, 100, 120);
            }
            const now = performance.now();
            due = Math.max(now, due) + 1000 / settings.fps;
            setTimeout(draw, Math.max(0, due - performance.now()));
          };
          draw();
          return canvas.captureStream(30);
        };
      }, canvasCamera && peer === 0);
      await page.route('**/join-token', async route => {
        const response = await fetch(gateway + '/v1/grants', {
          method: 'POST',
          headers: {authorization: `Bearer ${secret}`, 'content-type': 'application/json'},
          body: JSON.stringify({...route.request().postDataJSON(), ttl: 300}),
        });
        await route.fulfill({status: response.status, contentType: 'application/json', body: await response.text()});
      });
      await page.routeWebSocket('**/signal', socket => {
        const server = socket.connectToServer();
        socket.onMessage(raw => {
          const {method} = JSON.parse(String(raw));
          if (['setReceiverDemand', 'setPreferredLayers', 'renew', 'closeConsumer', 'consume'].includes(method)) {
            receiverChanges.push({at: Date.now(), peer, method});
          }
          server.send(raw);
        });
        server.onMessage(raw => {
          const {event, data} = JSON.parse(String(raw));
          if (event === 'consumerLayers') layers.push({
            at: Date.now(), receiver: peer, consumer: data.consumerId, producer: data.producerId,
            spatial: data.layers?.spatialLayer ?? null, temporal: data.layers?.temporalLayer ?? null,
            revision: data.revision,
          });
          if (event === 'producerDemand') demands.push({
            at: Date.now(), producer: data.producerId, layer: data.spatialLayer, revision: data.revision,
          });
          socket.send(raw);
        });
      });
      await page.goto(demo);
      await page.locator('#room').fill(room);
      await page.locator('#subject').fill('p' + peer);
      await page.locator('#join').click();
      await expect(page.locator('#status')).toHaveText('joined');
    }

    const [publisher, ...receivers] = pages;
    await publisher.evaluate(() => (window as any).finch.publishCamera());
    const producer = await publisher.evaluate(async () => {
      const inventory = await (window as any).finch.mediaInventory();
      return inventory.producers.find((entry: {kind: string}) => entry.kind === 'video').id as string;
    });
    const inventory = (page: Page) => page.evaluate(async id => {
      const inventory = await (window as any).finch.mediaInventory();
      return inventory.consumers.find((entry: {producerId: string}) => entry.producerId === id);
    }, producer);
    const initial = [];
    for (const page of receivers) {
      await expect.poll(async () => (await inventory(page))?.currentLayers?.spatialLayer ?? -1,
        {timeout: 18000}).toBeGreaterThan(0);
      initial.push(await inventory(page));
      await page.evaluate(id => {
        const video = document.getElementById(id) as HTMLVideoElement;
        const frames: number[] = [];
        (window as any).layerProbeFrames = frames;
        const frame: VideoFrameRequestCallback = (_now, info) => {
          frames.push(performance.timeOrigin + info.presentationTime);
          video.requestVideoFrameCallback(frame);
        };
        video.requestVideoFrameCallback(frame);
      }, producer);
    }

    const expectedEncodings = browser.browserType().name() === 'chromium' ? 3 : 2;
    await expect.poll(() => publisher.evaluate(async () => {
      const sender = ((window as any).layerProbePeers as RTCPeerConnection[])
        .flatMap(pc => pc.getSenders()).find(s => s.track?.kind === 'video')!;
      const stats = await sender.getStats();
      return [...stats.values()].filter(row => row.type === 'outbound-rtp' &&
        (row.kind ?? row.mediaType) === 'video' && (row.framesSent ?? row.framesEncoded ?? 0) > 5 &&
        !/rtx$/i.test(stats.get(row.codecId)?.mimeType ?? '')).length;
    }), {timeout: 18000}).toBeGreaterThanOrEqual(expectedEncodings);

    const camera = await publisher.evaluate(async rate => {
      const sender = ((window as any).layerProbePeers as RTCPeerConnection[])
        .flatMap(pc => pc.getSenders()).find(s => s.track?.kind === 'video')!;
      const track = sender.track!;
      const original = track.getSettings();
      const canvas = (window as any).layerProbeCanvas;
      if (canvas) canvas.fps = rate;
      else await track.applyConstraints({width: {ideal: original.width}, height: {ideal: original.height},
        frameRate: {exact: rate}});
      const samples: object[] = [];
      const probe = {done: false, samples};
      (window as any).layerProbe = probe;
      const poll = async () => {
        const stats = await sender.getStats();
        const encodings = sender.getParameters().encodings;
        const streams = [...stats.values()].filter(row => row.type === 'outbound-rtp' &&
          (row.kind ?? row.mediaType) === 'video' && !/rtx$/i.test(stats.get(row.codecId)?.mimeType ?? ''));
        samples.push({
          at: performance.timeOrigin + performance.now(), painted: canvas?.painted, demand: (window as any).finch.senderDemand.get(
            [...(window as any).finch.publications.values()].find((p: any) => p.rtpSender === sender)?.id),
          parameters: encodings.map(e => ({rid: e.rid, active: e.active, scale: e.scaleResolutionDownBy})),
          streams: streams.map(r => ({rid: r.rid, ssrc: r.ssrc, at: r.timestamp, width: r.frameWidth,
            framesSent: r.framesSent, framesEncoded: r.framesEncoded, packets: r.packetsSent,
            pli: r.pliCount, fir: r.firCount, qualityLimitationReason: r.qualityLimitationReason})),
        });
        if (!probe.done) setTimeout(poll, 100);
      };
      await poll();
      return {original, constrained: track.getSettings()};
    }, fps);
    await publisher.waitForTimeout(3000);
    const start = Date.now();
    await publisher.waitForTimeout(durationMs + 500);
    const end = start + durationMs;
    const samples = await publisher.evaluate(() => {
      const probe = (window as any).layerProbe;
      probe.done = true;
      return probe.samples;
    });
    const frames = await Promise.all(receivers.map(page => page.evaluate(() => (window as any).layerProbeFrames as number[])));
    const final = await Promise.all(receivers.map(inventory));
    console.log('LOW_FPS_DATA', JSON.stringify({
      fps, camera: {source: canvasCamera ? 'canvas' : 'fake webcam',
        original: camera.original.frameRate, constrained: camera.constrained.frameRate},
      durationMs, start, end, producer, initial, final, layers, demands, receiverChanges, samples, frames,
    }));
    expect(receiverChanges.filter(event => event.at >= start && event.at <= end)).toEqual([]);
    expect(final.map(c => c?.id)).toEqual(initial.map(c => c.id));
    expect(frames.every(list => list.some(at => at >= start && at <= end))).toBe(true);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
});
