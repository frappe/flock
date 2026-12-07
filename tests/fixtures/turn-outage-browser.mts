import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync, renameSync, copyFileSync} from 'node:fs';
import {promisify} from 'node:util';
import {expect} from '@playwright/test';
import {chromium, firefox, type BrowserContext, type Page} from 'playwright';
import {build} from 'esbuild';
import {directIce} from '../browser/direct-ice.js';
import {start} from '../../packages/server/src/index.js';

const browserName = process.argv[2];
assert.ok(browserName === 'chromium' || browserName === 'firefox');
const healthFile = process.env.TURN_HEALTH_FILE!;
const launcher = Number(process.env.TURN_TEST_LAUNCHER_PID);
assert.ok(Number.isSafeInteger(launcher) && launcher > 1);
const controlData = process.env.TURN_TEST_CONTROL_DATA ?? '.dev/data';
const {secret, id:project} = JSON.parse(readFileSync(controlData+'/backend-alpha.json','utf8'));
copyFileSync(controlData+'/fleet-secret', process.env.FLOCK_DATA_DIR+'/fleet-secret');

const bundle = await build({
  stdin:{contents:`export {Call} from './packages/core/src/index.ts';`, resolveDir:process.cwd()},
  bundle:true, format:'esm', write:false, define:{'process.env.NODE_ENV':'"production"'},
});
const browser = await (browserName === 'firefox' ? firefox.launch({
  firefoxUserPrefs:{
    'media.navigator.streams.fake':true, 'media.navigator.permission.disabled':true,
    'media.autoplay.default':0, 'media.autoplay.block-webaudio':false,
    'media.peerconnection.ice.loopback':true,
  },
}) : chromium.launch({args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required']}));
let app: Awaited<ReturnType<typeof start>> | undefined;
let launcherPaused = false;
let context: BrowserContext | undefined;
let directContext: BrowserContext | undefined;
try {
  app = await start({port:0, rtcPort:50195, workerCount:1});
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:'+address.port;
  const health = async () => {
    const response = await fetch(base+'/health');
    assert.equal(response.status,200);
    const {turnAvailable,turn}=await response.json();
    assert.equal(turnAvailable, turn.status==='ready');
    return turn;
  };
  const setupContext = async (useDirectIce: boolean) => {
    const created = await browser.newContext();
    await created.addInitScript("globalThis.__name = value => value");
    if (useDirectIce) await directIce(created);
    await created.route(base+'/', route => route.fulfill({contentType:'text/html', body:'<!doctype html><title>Relay outage test</title>'}));
    await created.route(base+'/sdk.js', route => route.fulfill({contentType:'text/javascript', body:bundle.outputFiles[0].text}));
    return created;
  };
  context = await setupContext(false);
  directContext = await setupContext(true);

  const open = async (room: string, iceTransportPolicy: 'all'|'relay', targetContext: BrowserContext = context!) => {
    const subject = randomUUID();
    const page = await targetContext.newPage();
    await page.exposeFunction('freshGrant', async (renew: boolean) => {
      const result = await fetch(base+'/v1/grants', {
        method:'POST', headers:{authorization:'Bearer '+secret},
        body:JSON.stringify({room,subject,ttl:renew?240:120,actions:['publish_audio','publish_video','publish_screen','subscribe']}),
      });
      assert.equal(result.status,200);
      const {token,session,incarnation} = await result.json();
      return {token,project,room,session,incarnation};
    });
    const requests: string[] = [];
    const authority: {method:string; unavailable:boolean; servers:number}[] = [];
    await page.routeWebSocket('**/signal', socket => {
      const server = socket.connectToServer();
      const methods = new Map<number,string>();
      socket.onMessage(raw => {
        const {id,method}=JSON.parse(String(raw));
        requests.push(method);
        if (method==='join' || method==='renew') methods.set(id,method);
        server.send(raw);
      });
      server.onMessage(raw => {
        const {id,result}=JSON.parse(String(raw));
        const method=methods.get(id);
        if (method && result) authority.push({method,unavailable:result.relayUnavailable===true,servers:result.iceServers.length});
        methods.delete(id);
        socket.send(raw);
      });
    });
    await page.goto(base);
    await page.evaluate(async ({sdk,iceTransportPolicy}) => {
      const w = window as any;
      const {Call} = await import(sdk);
      const configure = RTCPeerConnection.prototype.setConfiguration;
      w.configChanges = 0;
      RTCPeerConnection.prototype.setConfiguration = function(configuration) {
        w.configChanges++;
        return configure.call(this,configuration);
      };
      const call = w.call = new Call({iceTransportPolicy,recovery:{freshGrant:()=>w.freshGrant(true)}});
      call.onTrack = (track:MediaStreamTrack) => {
        const element = document.createElement(track.kind === 'video' ? 'video' : 'audio');
        element.autoplay = true;
        element.srcObject = new MediaStream([track]);
        document.body.append(element);
      };
      await call.connect(location.origin.replace('http:','ws:')+'/signal');
      await call.join(await w.freshGrant(false));
      await call.publishMic();
      await call.publishCamera();
    }, {sdk:base+'/sdk.js',iceTransportPolicy});
    return {page, requests, authority};
  };
  const sample = (page:Page) => page.evaluate(() => (window as any).call.inboundStats()) as Promise<{
    kind:string;consumerId:string;bytesReceived:number;framesDecoded?:number;
  }[]>;
  const media = async (page:Page, relay:boolean) => {
    await expect.poll(async () => (await sample(page)).filter(row =>
      row.bytesReceived>0 && (row.kind!=='video' || (row.framesDecoded??0)>0)).map(row=>row.kind).sort(),
      {timeout:8000}).toEqual(['audio','video']);
    await expect.poll(() => page.evaluate(async () => (await (window as any).call.selectedCandidates())
      .map((pair:any) => pair.local.candidateType === 'relay')), {timeout:8000}).toEqual([relay,relay]);
  };
  const pair = async (policy:'all'|'relay', targetContext: BrowserContext = context!) => {
    const room = 'outage-'+randomUUID();
    const participants = [await open(room,policy,targetContext), await open(room,policy,targetContext)];
    await Promise.all(participants.map(({page})=>media(page,policy==='relay')));
    return participants;
  };
  const renew = async ({page,requests,authority}:Awaited<ReturnType<typeof open>>, outage:boolean) => {
    const before = await sample(page);
    assert.equal(before.length,2);
    const changes = await page.evaluate(()=>(window as any).configChanges);
    const restarts = requests.filter(method=>method==='restartIce').length;
    await page.evaluate(()=>(window as any).call.renew());
    assert.equal(await page.evaluate(()=>(window as any).call.state),'joined');
    assert.deepEqual(authority.at(-1),{method:'renew',unavailable:outage,servers:outage?0:1});
    assert.equal(requests.filter(method=>method==='restartIce').length,restarts+(outage?0:2));
    assert.equal(await page.evaluate(()=>(window as any).configChanges),changes+(outage?0:2));
    await expect.poll(async () => {
      const after=await sample(page);
      return before.every(a=>after.some(b=>a.consumerId===b.consumerId && b.bytesReceived>a.bytesReceived &&
        (a.kind!=='video' || b.framesDecoded!>a.framesDecoded!)));
    }, {timeout:5000}).toBe(true);
  };

  const direct = await pair('all', directContext);
  const generation = (await health()).generation;
  const {supervisorPid,coturnPid} = JSON.parse(readFileSync(healthFile,'utf8'));
  process.kill(launcher,'SIGSTOP');
  launcherPaused = true;
  process.kill(supervisorPid,'SIGKILL');
  await expect.poll(async ()=>(await health()).status, {timeout:3000}).toBe('unavailable');
  await expect.poll(() => {
    try {process.kill(coturnPid,0);return false;} catch (error) {return (error as NodeJS.ErrnoException).code==='ESRCH';}
  }, {timeout:3000}).toBe(true);
  await assert.rejects(promisify(execFile)(process.execPath,['scripts/check-stack.mjs'],{
    env:{...process.env,SERVER_PORT:String(address.port),DEMO_PORT:String(address.port)},
  }), {code:1,stderr:`Browser gate refused: stack unhealthy at ${base}/health: invalid or degraded response; run ./scripts/dev.sh start and verify health\n`});
  console.log(browserName+': /health remained HTTP 200 and check-stack reported degraded TURN');
  await Promise.all(direct.map(member=>renew(member,true)));
  console.log(browserName+': existing direct call renewed without ICE changes and both media directions advanced');
  const admitted = await pair('all');
  for (const {authority} of admitted) assert.deepEqual(authority[0],{method:'join',unavailable:true,servers:0});
  console.log(browserName+': new direct call received audio and decoded video in both directions while coturn was down');

  process.kill(launcher,'SIGCONT');
  launcherPaused = false;
  await expect.poll(async ()=>(await health()).status, {timeout:8000}).toBe('ready');
  assert.notEqual((await health()).generation,generation);
  await Promise.all(admitted.map(member=>renew(member,false)));
  await Promise.all([...admitted,...direct].map(({page})=>page.close()));
  await directContext.close();
  directContext = undefined;
  const relayed = await pair('relay');
  console.log(browserName+': recovery refreshed ICE for outage joins and a new forced-relay call received audio and decoded video in both directions');

  // Hide only the readiness result to isolate the SDK behavior while the old
  // relay allocations are still forwarding media through a brief readiness gap.
  renameSync(healthFile,healthFile+'.held');
  try {
    assert.equal((await health()).status,'unavailable');
    await Promise.all(relayed.map(member=>renew(member,true)));
    await Promise.all(relayed.map(({page})=>media(page,true)));
  } finally {
    renameSync(healthFile+'.held',healthFile);
  }
  await Promise.all(relayed.map(member=>renew(member,false)));
  console.log(browserName+': relayed renewal preserved ICE and media during the readiness gap and refreshed after recovery');
} finally {
  if (launcherPaused) process.kill(launcher,'SIGCONT');
  await directContext?.close();
  await context?.close();
  await browser.close();
  await app?.close();
}
