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
