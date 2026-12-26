import {expect, test} from '@playwright/test';
import {build} from 'esbuild';

test('a recording shows a shared document as a card until a screen share takes the main tile', async ({page}) => {
  const {outputFiles} = await build({entryPoints: ['workers/recording/renderer.ts'], bundle: true, format: 'iife', write: false});
  await page.addInitScript(() => {
    const state = {texts: [] as string[], revision: 0, screen: false, shared: true, title: 'Plan ' + 'x'.repeat(190)};
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
      state.texts.push(text);
      return fillText.call(this, text, ...rest);
    };
    Object.assign(window, {
      card: state,
      recorderSegment: async () => {},
      recorderRequest: async (method: string) => {
        if (method === 'transport') throw new Error('codec_unsupported');
        if (method !== 'snapshot') return undefined;
        return {
          version: 1, revision: ++state.revision, observedMs: 0, stage: [], spotlight: null, activeSpeaker: null,
          members: [{connection: 'ana', name: 'Ana'}],
          contentShare: state.shared ? {title: state.title, sharer_name: 'Ana', kind: 'document'} : null,
          publications: state.screen ? [{id: 'screen', connection: 'ana', shard: '0', kind: 'video', source: 'screen'}] : [],
        };
      },
    });
  });
  await page.goto('about:blank');
  await page.addScriptTag({content: outputFiles[0].text});
  const drawn = () => page.evaluate(() => (window as any).card.texts.splice(0) as string[]);
  await page.evaluate(() => (window as any).flockCapture.start());
  const card = await drawn();
  expect(card).toContain('Shared document');
  expect(card).toContain('Ana is sharing this');
  expect(card.some(text => /^Plan x+…$/.test(text))).toBe(true);

  await page.evaluate(() => { (window as any).card.screen = true; });
  await expect.poll(async () => {
    const texts = await drawn();
    return texts.includes('Ana · Screen share') && !texts.includes('Shared document');
  }).toBe(true);

  await page.evaluate(() => Object.assign((window as any).card, {screen: false, shared: false}));
  await expect.poll(async () => {
    const texts = await drawn();
    return texts.includes('Ana') && !texts.some(text => text.includes('Shared') || text.includes('Screen share'));
  }).toBe(true);
  expect(await page.evaluate(() => (window as any).flockCapture.failure())).toBeUndefined();
});

test('a recording repaints only the tiles that changed', async ({page}) => {
  const {outputFiles} = await build({entryPoints: ['workers/recording/renderer.ts'], bundle: true, format: 'iife', write: false});
  await page.addInitScript(() => {
    const state = {texts: [] as string[], revision: 0, speaker: null as string | null};
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
      state.texts.push(text);
      return fillText.call(this, text, ...rest);
    };
    Object.assign(window, {
      stage: state,
      recorderSegment: async () => {},
      recorderRequest: async (method: string) => method !== 'snapshot' ? undefined : {
        version: 1, revision: ++state.revision, observedMs: 0, stage: [], spotlight: null, activeSpeaker: state.speaker,
        members: [{connection: 'ana', name: 'Ana'}, {connection: 'ben', name: 'Ben'}], contentShare: null, publications: [],
      },
    });
  });
  await page.goto('about:blank');
  await page.addScriptTag({content: outputFiles[0].text});
  await page.evaluate(() => (window as any).flockCapture.start());
  const counts = async (ms: number) => page.evaluate(async wait => {
    const {stage} = window as any;
    stage.texts.length = 0;
    await new Promise(done => setTimeout(done, wait));
    return {ana: stage.texts.filter((text: string) => text === 'Ana').length, ben: stage.texts.filter((text: string) => text === 'Ben').length};
  }, ms);
  const still = await counts(3000);
  expect(still.ana).toBeGreaterThanOrEqual(1);
  expect(still.ana).toBeLessThanOrEqual(10);

  const changing = await page.evaluate(async () => {
    const {stage} = window as any;
    stage.texts.length = 0;
    for (let i = 0; i < 8; i++) {
      stage.speaker = i % 2 ? null : 'ben';
      await new Promise(done => setTimeout(done, 700));
    }
    return {ana: stage.texts.filter((text: string) => text === 'Ana').length, ben: stage.texts.filter((text: string) => text === 'Ben').length};
  });
  expect(changing.ben).toBeGreaterThan(changing.ana);
  expect(await page.evaluate(() => (window as any).flockCapture.failure())).toBeUndefined();
});

test('a recording keeps a picture while a share changes codec', async ({page}) => {
  const {outputFiles} = await build({
    entryPoints: ['workers/recording/renderer.ts'], bundle: true, format: 'iife', write: false,
    plugins: [{name: 'local-tracks', setup(bundle) {
      bundle.onResolve({filter: /^mediasoup-client$/}, () => ({path: 'local-tracks', namespace: 'local-tracks'}));
      bundle.onLoad({filter: /.*/, namespace: 'local-tracks'}, () => ({contents: `export class Device {
        async load() {}
        createRecvTransport() { return {id: 'recv', on() {}, consume: async ({id}) => ({id, track: window.share.tracks[id], close() {}})}; }
      }`}));
    }}],
  });
  await page.addInitScript(() => {
    const state = {tracks: {} as Record<string, MediaStreamTrack>, painting: new Set<string>(), publications: ['old'], revision: 0, videos: [] as HTMLVideoElement[], seen: [] as string[]};
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this instanceof HTMLVideoElement) state.videos.push(this);
      return play.call(this);
    };
    const capture = HTMLCanvasElement.prototype.captureStream;
    for (const [id, colour] of [['old', '#f00'], ['next', '#00f']]) {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const paint = canvas.getContext('2d')!;
      state.tracks[id] = capture.call(canvas, 30).getTracks()[0];
      setInterval(() => {
        if (!state.painting.has(id)) return;
        paint.fillStyle = colour;
        paint.fillRect(0, 0, 640, 360);
      }, 30);
    }
    HTMLCanvasElement.prototype.captureStream = function (rate) {
      const recorded = this.getContext('2d')!;
      const look = () => {
        const [red, , blue] = recorded.getImageData(501, 360, 1, 1).data;
        state.seen.push(red > 200 ? 'old' : blue > 200 ? 'next' : 'none');
        requestAnimationFrame(look);
      };
      look();
      return capture.call(this, rate);
    };
    Object.assign(window, {
      share: state,
      recorderSegment: async () => {},
      recorderRequest: async (method: string, data: {publication?: string}) => method === 'transport' ? {} : method === 'consume' ? {id: data.publication}
        : method !== 'snapshot' ? undefined : {
          version: 1, revision: ++state.revision, observedMs: 0, stage: [], spotlight: null, activeSpeaker: null, contentShare: null,
          members: [{connection: 'ana', name: 'Ana'}],
          publications: state.publications.map(id => ({id, connection: 'ana', shard: '0', kind: 'video', source: 'screen'})),
        },
    });
    state.painting.add('old');
  });
  await page.goto('about:blank');
  await page.addScriptTag({content: outputFiles[0].text});
  const seen = () => page.evaluate(() => [...new Set((window as any).share.seen as string[])]);
  await page.evaluate(() => (window as any).flockCapture.start());
  await page.evaluate(() => { (window as any).share.publications = ['next', 'old']; });
  await expect.poll(() => page.evaluate(() => (window as any).share.videos.length)).toBe(2);
  const attached = await page.evaluate(() => (window as any).share.revision);
  await expect.poll(() => page.evaluate(() => (window as any).share.revision)).toBeGreaterThan(attached + 1);
  expect(await seen()).toEqual(['old']);
  await page.evaluate(() => { (window as any).share.painting.add('next'); });
  await expect.poll(() => page.evaluate(() => (window as any).share.videos[1].readyState)).toBeGreaterThanOrEqual(2);
  await page.evaluate(() => { (window as any).share.publications = ['next']; });
  await expect.poll(() => page.evaluate(() => (window as any).share.seen.at(-1))).toBe('next');
  await page.waitForTimeout(500);
  expect(await seen()).toEqual(['old', 'next']);
  expect(await page.evaluate(() => (window as any).flockCapture.failure())).toBeUndefined();
});
