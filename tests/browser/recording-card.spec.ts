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
