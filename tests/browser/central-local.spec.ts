import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

test('local Central receives a sealed real call once through retries', async ({ browser }) => {
  test.skip(process.env.FLOCK_CENTRAL_LIVE !== '1', 'explicit local Central opt-in');
  const project = 'central-' + randomUUID();
  const python = '.dev/control-bench/env/bin/python';
  const run = (action: string) => execFileSync(python, ['scripts/central-local-flow.py', action, project], {encoding:'utf8', env:{...process.env, NO_PROXY:'*'}});
  run('prepare');
  const { spawn } = await import('node:child_process');
  const demo = spawn(process.execPath, ['backend.mjs'], {cwd:'examples/two-person', env:{...process.env, DEMO_PORT:'7882', FLOCK_CREDENTIALS:`../../.dev/data/backend-${project}.json`}, stdio:'ignore'});
  const context = await browser.newContext({permissions:['camera','microphone']});
  try {
    await expect.poll(async()=>{try {return (await fetch('http://127.0.0.1:7882/config')).status;}catch{return 0;}}).toBe(200);
    for (let i=0;i<2;i++) {
      const page = await context.newPage();
      await page.goto('http://127.0.0.1:7882');
      await page.locator('#room').fill(project);
      await page.locator('#subject').fill('person-'+i);
      await page.locator('#join').click();
      await expect(page.locator('#status')).toHaveText('joined');
      await page.locator('#camera').click();
      await page.locator('#mic').click();
    }
    await expect.poll(()=>Number(run('quantity').trim())).toBeGreaterThan(50000);
    for(const page of context.pages()) await page.locator('#leave').click();
    console.log('CENTRAL_LOCAL_FLOW', run('publish').trim());
  } finally {
    await context.close(); demo.kill();
    await expect.poll(()=>run('cleanup').trim(),{timeout:30_000}).toBe('cleaned');
  }
});
