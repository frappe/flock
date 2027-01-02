import {test,expect,type Page} from '@playwright/test';
import {observeJoins,joinObservations,joinNetworkObservations} from './join-observations';
import {cleanupControl} from './cleanup-control';
test.describe.configure({mode:'parallel'});
const variants=process.env.RECOVERY_CONTROL_BURST===undefined?[false,true]:[process.env.RECOVERY_CONTROL_BURST==='1'];
for(let iteration=0;iteration<Number(process.env.RECOVERY_LOOP??1);iteration++)for(const cleanupBurst of variants)test((process.env.RECOVERY_LOOP?'recovery iteration '+iteration+': ':'')+'fresh-grant recovery restores both audio directions without a mic toggle'+(cleanupBurst?' during bulk gateway cleanup':''),async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 const pages:Page[]=[];let grants=0,disconnectAt=0,joinedObservedAt=0,closingContext=false;const grantEvents:any[]=[];
 let control:Awaited<ReturnType<typeof cleanupControl>>|undefined;
 let disconnect:()=>void=()=>{},held=false,release:()=>void=()=>{};
 try{
 await observeJoins(context);pages.push(await context.newPage(),await context.newPage());
 if(cleanupBurst){
  control=await cleanupControl();
  for(const page of pages)await page.route('**/config',route=>route.fulfill({json:{signaling:control!.signaling}}));
  await pages[1].route('**/join-token',async route=>{const r=await control!.grant(route.request().postDataJSON());if(!closingContext)await route.fulfill({status:r.status,contentType:'application/json',body:r.body});});
 }
 await pages[0].route('**/join-token',async route=>{
  const ordinal=++grants;grantEvents.push({at:Date.now(),event:'request',grant:ordinal,injected:ordinal===2});
  if(ordinal===2)return route.fulfill({status:503,json:{message:'Injected lost first fresh-grant response'}});
  const delay=ordinal===3?Number(process.env.RECOVERY_GRANT_DELAY_MS??0):0;
  if(control){const r=await control.grant(route.request().postDataJSON());if(delay)await new Promise(r=>setTimeout(r,delay));if(!closingContext)return route.fulfill({status:r.status,contentType:'application/json',body:r.body});return;}
  if(delay){const response=await route.fetch();await new Promise(r=>setTimeout(r,delay));if(!closingContext)return route.fulfill({response});return;}
  return route.continue();
 });
 pages[0].on('response',response=>{if(response.url().endsWith('/join-token'))grantEvents.push({at:Date.now(),event:'response',status:response.status()});});
 await pages[0].routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();disconnect=()=>{void server.close({code:4008,reason:'Owned signaling fault'});void socket.close({code:4008,reason:'Owned signaling fault'});};});
 await pages[1].routeWebSocket('**/signal',socket=>{
  const server=socket.connectToServer();const consumes=new Set<number>();
  socket.onMessage(raw=>{if(closingContext)return;const m=JSON.parse(String(raw));if(m.method==='consume')consumes.add(m.id);server.send(raw);});
  server.onMessage(raw=>{if(closingContext)return;const m=JSON.parse(String(raw));if(consumes.has(m.id)&&!held){held=true;release=()=>socket.send(raw);}else socket.send(raw);});
 });
  const room='recovery-'+crypto.randomUUID();
  for(const [i,p] of pages.entries()){
   await p.goto('http://127.0.0.1:7894?recovery=1');await p.locator('#room').fill(room);await p.locator('#subject').fill('p'+i);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
  }
  for(const page of pages){await page.locator('#mic').click();await page.locator('#camera').click();}
  const progressing=async()=>{for(const p of pages){const sample=()=>p.evaluate(async()=> (window as any).finch.inboundStats());await expect.poll(async()=> (await sample()).filter((s:any)=>s.bytesReceived>0 && (s.kind!=="video" || s.framesDecoded>0)).length).toBe(2);const before=await sample();await expect.poll(async()=>{const after=await sample();return before.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(v.kind!=="video"||v.framesDecoded>s.framesDecoded)&&(typeof s.totalAudioEnergy!=="number"||v.totalAudioEnergy>s.totalAudioEnergy)));}).toBe(true);}};
  if(browser.browserType().name()==='chromium'){
   await pages[0].evaluate(()=>{const original=navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);(window as any).screenCaptures=0;navigator.mediaDevices.getDisplayMedia=async options=>{(window as any).screenCaptures++;return original(options);};});
   await pages[0].locator('#screen').click();
  }
  if(control)await expect.poll(async()=>(await pages[0].evaluate(async()=>(window as any).finch.inboundStats())).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  await expect.poll(()=>held).toBe(true);disconnectAt=Date.now();if(control)void control.begin();disconnect();
  await expect(pages[0].locator('#status')).toHaveText('joined');joinedObservedAt=Date.now();release();await progressing();
  expect(grants).toBeGreaterThanOrEqual(3);
  if(browser.browserType().name()==='chromium')expect(await pages[0].evaluate(()=>(window as any).screenCaptures)).toBe(1);
  for(const [i,p] of pages.entries()){
   await expect(p.locator('#status')).toHaveText('joined');
   const mine=await p.evaluate(async()=> (window as any).finch.mediaInventory());
   const peer=await pages[1-i].evaluate(async()=> (window as any).finch.mediaInventory());
   expect(mine.consumers.map((c:any)=>c.producerId).sort()).toEqual(peer.producers.map((p:any)=>p.id).sort());
   const stats=await p.evaluate(async()=> (window as any).finch.inboundStats());
   expect(stats.map((s:any)=>s.producerId).sort()).toEqual(peer.producers.map((p:any)=>p.id).sort());
  }
  const observations=await joinNetworkObservations(pages[0]);
  const closed=observations.browser.states.find((s:any)=>s.at>=disconnectAt&&s.status==='closed');
  const fresh=closed&&observations.browser.states.find((s:any)=>s.at>=closed.at&&s.status==='joined');
  expect(fresh,'A fresh joined transition must follow the owned disconnect').toBeTruthy();
  expect(fresh.at-disconnectAt).toBeLessThan(5000);
  console.log('RECOVERY_PROOF',JSON.stringify({disconnectAt,joinedObservedAt,freshJoinedMs:fresh.at-disconnectAt,grants,grantEvents,cleanup:control?.state(),observations}));
 }catch(error){console.log('RECOVERY_FAILURE',JSON.stringify({disconnectAt,joinedObservedAt,grants,grantEvents,cleanup:control?.state(),held,observations:await Promise.all(pages.map(joinObservations))}));throw error;}
 finally{closingContext=true;try{await context.close();}finally{await control?.close();}}
});

test('muting while a fresh grant is delayed prevents microphone recapture', async ({page,browserName}) => {
  if(browserName!=='firefox')await page.context().grantPermissions(['microphone']);
  let grants = 0;
  let grantHeld = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/join-token', async route => {
    if (++grants === 2) {
      grantHeld = true;
      await gate;
    }
    await route.continue();
  });
  let disconnect!: () => void;
  await page.routeWebSocket('**/signal', socket => {
    const remote = socket.connectToServer();
    disconnect = () => {
      const close = {code: 4008, reason: 'Rebuild'};
      void remote.close(close);
      void socket.close(close);
    };
  });
  await page.addInitScript(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    (window as any).micRequests = 0;
    navigator.mediaDevices.getUserMedia = options => {
      if (options?.audio) (window as any).micRequests++;
      return capture(options);
    };
  });
  try {
    await page.goto('http://127.0.0.1:7894?recovery=1');
    await page.locator('#room').fill('mute-recovery-' + crypto.randomUUID());
    await page.locator('#subject').fill('publisher');
    await page.evaluate(() => {
      const w = window as any;
      const previous = w.finch.onRecoveryChange;
      w.finch.onRecoveryChange = (state: string) => {
        (w.recoveryPhases ??= []).push(state ?? 'done');
        previous?.(state);
      };
    });
    await page.locator('#join').click();
    await expect(page.locator('#status')).toHaveText('joined');
    await page.locator('#mic').click();
    const inventory = () => page.evaluate(async () => (await (window as any).finch.mediaInventory()).producers);
    await expect.poll(inventory).toHaveLength(1);
    disconnect();
    await expect.poll(() => grantHeld).toBe(true);
    await page.evaluate(() => (window as any).finch.unpublish('mic'));
    release();
    await expect(page.locator('#status')).toHaveText('joined');
    await expect.poll(() => page.evaluate(() => (window as any).recoveryPhases)).toEqual(expect.arrayContaining(['media_pending', 'done']));
    expect(await page.evaluate(() => (window as any).micRequests)).toBe(1);
    expect(await inventory()).toEqual([]);
  } finally {
    release();
  }
});

for (const timing of ['during resume', 'before losing the close reply'] as const)
test(`muting ${timing} retires the publication before unmuting`, async ({page, context, browserName}) => {
  if (browserName !== 'firefox') await context.grantPermissions(['microphone']);
  const peer = await context.newPage();
  const room = 'mute-resume-' + crypto.randomUUID();
  let disconnect!: () => void;
  let resumeHeld = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.routeWebSocket('**/signal', socket => {
    const remote = socket.connectToServer();
    let closeRequest: number | undefined;
    disconnect = () => socket.close({code: 1001, reason: 'Temporary disconnect'});
    remote.onMessage(raw => {
      if (closeRequest !== undefined && JSON.parse(String(raw)).id === closeRequest) disconnect();
      else socket.send(raw);
    });
    socket.onMessage(async raw => {
      const request = JSON.parse(String(raw));
      if (timing === 'before losing the close reply' && !resumeHeld && request.method === 'closeProducer') closeRequest = request.id;
      if (request.method === 'resumeSignal') {
        resumeHeld = true;
        await gate;
      }
      remote.send(raw);
    });
  });
  try {
    for (const [participant, subject] of [[page, 'publisher'], [peer, 'listener']] as const) {
      await participant.goto('http://127.0.0.1:7894?recovery=1');
      await participant.locator('#room').fill(room);
      await participant.locator('#subject').fill(subject);
      await participant.locator('#join').click();
      await expect(participant.locator('#status')).toHaveText('joined');
    }
    await page.locator('#mic').click();
    await expect(peer.locator('#remote audio')).toHaveCount(1);
    const transports = () => page.evaluate(async () => (await (window as any).finch.mediaInventory()).transports);
    const originalTransports = await transports();
    if (timing === 'during resume') {
      disconnect();
      await expect.poll(() => resumeHeld).toBe(true);
    }
    const capture = await page.evaluate(async () => {
      const call = (window as any).finch;
      const track = call.localTracks().mic;
      await call.unpublish('mic');
      return track.readyState;
    });
    expect(capture).toBe('ended');
    await expect.poll(() => resumeHeld).toBe(true);
    release();
    await expect(peer.locator('#remote audio')).toHaveCount(0);
    const inventory = () => page.evaluate(async () => (await (window as any).finch.mediaInventory()).producers);
    await expect.poll(async () => inventory().catch(() => undefined)).toEqual([]);
    expect(await transports()).toEqual(originalTransports);
    await page.evaluate(() => (window as any).finch.publishMic());
    expect(await inventory()).toHaveLength(1);
    await expect(peer.locator('#remote audio')).toHaveCount(1);
  } finally {
    release();
  }
});

test('a subscription that loses its connection during join is replayed after the codec list it depends on', async ({page, context, browserName}) => {
  if (browserName !== 'firefox') await context.grantPermissions(['microphone']);
  const viewer = await context.newPage(), room = 'caps-replay-' + crypto.randomUUID();
  const replayed: string[] = [], failures: unknown[] = [];
  let connections = 0;
  await viewer.routeWebSocket('**/signal', socket => {
    const remote = socket.connectToServer(), connection = ++connections, consumes = new Set<number>();
    remote.onMessage(raw => {
      const reply = JSON.parse(String(raw));
      if (consumes.has(reply.id) && reply.error) failures.push(reply.error);
      socket.send(raw);
    });
    socket.onMessage(raw => {
      const request = JSON.parse(String(raw));
      if (connection === 1) {
        if (request.method === 'setReceiveCapabilities') return;
        if (request.method === 'consume') {
          expect(request.data.rtpCapabilities).toBeUndefined();
          void socket.close({code: 1001, reason: 'Temporary disconnect'});
          return;
        }
      } else if (request.method === 'consume' || request.method === 'setReceiveCapabilities') replayed.push(request.method);
      if (request.method === 'consume') consumes.add(request.id);
      remote.send(raw);
    });
  });
  for (const [participant, subject] of [[page, 'publisher'], [viewer, 'viewer']] as const) {
    await participant.goto('http://127.0.0.1:7894?recovery=1');
    await participant.locator('#room').fill(room);
    await participant.locator('#subject').fill(subject);
    await participant.locator('#join').click();
    if (participant === page) {
      await expect(page.locator('#status')).toHaveText('joined');
      await page.locator('#mic').click();
      await expect.poll(() => page.evaluate(async () => (await (window as any).finch.mediaInventory()).producers.length)).toBe(1);
    }
  }
  await expect(viewer.locator('#remote audio')).toHaveCount(1);
  expect(connections).toBe(2);
  expect(replayed.slice(0, 2)).toEqual(['setReceiveCapabilities', 'consume']);
  expect(failures).toEqual([]);
});

async function losingSignal(page: Page, {method, part, faults = 1}: {method: string; part: string; faults?: number}) {
  const state = {faults, grants: 0};
  let offlineUntil = 0;
  page.on('request', request => { if (request.url().endsWith('/join-token')) state.grants++; });
  await page.routeWebSocket('**/signal', socket => {
    if (Date.now() < offlineUntil) { void socket.close({code: 1001, reason: 'Still offline'}); return; }
    const remote = socket.connectToServer();
    let watched: number | undefined, dead = false;
    const drop = () => {
      state.faults--;
      dead = true;
      offlineUntil = Date.now() + 1500;
      void socket.close({code: 1001, reason: 'Temporary disconnect'});
    };
    remote.onMessage(raw => {
      if (dead) return;
      if (watched !== undefined && JSON.parse(String(raw)).id === watched) drop();
      else socket.send(raw);
    });
    socket.onMessage(raw => {
      if (dead) return;
      const request = JSON.parse(String(raw));
      if (state.faults && request.method === method) {
        if (part === 'request') { drop(); return; }
        watched = request.id;
      }
      remote.send(raw);
    });
  });
  return state;
}

async function joinRoom(page: Page, room: string, subject: string) {
  await page.goto('http://127.0.0.1:7894?recovery=1');
  await page.locator('#room').fill(room);
  await page.locator('#subject').fill(subject);
  await page.locator('#join').click();
}

const watchCapture = (page: Page) => page.addInitScript(() => {
  const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  (window as any).captured = [];
  navigator.mediaDevices.getUserMedia = async constraints => {
    const stream = await capture(constraints);
    (window as any).captured.push(...stream.getTracks());
    return stream;
  };
});

const hears = (page: Page) => page.evaluate(async () => (await (window as any).finch.inboundStats()).some((row: any) => row.packetsReceived > 0));

for (const [method, part, faults] of [
  ['consume', 'request', 1], ['consume', 'reply', 1], ['connectTransport', 'request', 1], ['connectTransport', 'reply', 1],
  ['resume', 'request', 1], ['resume', 'reply', 1], ['connectTransport', 'request', 2],
] as const)
test(`a new subscription is heard after an outage that loses the ${method} ${part}${faults > 1 ? ' twice' : ''}`, async ({page, context, browserName}) => {
  if (browserName !== 'firefox') await context.grantPermissions(['microphone']);
  const viewer = await context.newPage(), room = 'subscribe-outage-' + crypto.randomUUID();
  const signal = await losingSignal(viewer, {method, part, faults});
  await joinRoom(page, room, 'publisher');
  await expect(page.locator('#status')).toHaveText('joined');
  await page.locator('#mic').click();
  await expect.poll(() => page.evaluate(async () => (await (window as any).finch.mediaInventory()).producers.length)).toBe(1);
  await joinRoom(viewer, room, 'viewer');
  await expect(viewer.locator('#remote audio')).toHaveCount(1, {timeout: 15_000});
  await expect.poll(() => hears(viewer)).toBe(true);
  expect(signal).toEqual({faults: 0, grants: 1});
});

for (const [method, part] of [['connectTransport', 'request'], ['connectTransport', 'reply'], ['produce', 'request'], ['produce', 'reply']] as const)
test(`a first microphone is heard after an outage that loses the ${method} ${part}`, async ({page, context, browserName}) => {
  if (browserName !== 'firefox') await context.grantPermissions(['microphone']);
  const listener = await context.newPage(), room = 'publish-outage-' + crypto.randomUUID();
  const signal = await losingSignal(page, {method, part});
  await joinRoom(page, room, 'publisher');
  await expect(page.locator('#status')).toHaveText('joined');
  await joinRoom(listener, room, 'listener');
  await expect(listener.locator('#status')).toHaveText('joined');
  await page.locator('#mic').click();
  await expect(listener.locator('#remote audio')).toHaveCount(1, {timeout: 15_000});
  await expect.poll(() => hears(listener)).toBe(true);
  expect(signal).toEqual({faults: 0, grants: 1});
});

test('a first microphone turned on during an outage fails at once without opening it', async ({page, context, browserName}) => {
  if (browserName !== 'firefox') await context.grantPermissions(['microphone']);
  let online = true, disconnect!: () => void;
  await watchCapture(page);
  await page.routeWebSocket('**/signal', socket => {
    if (!online) { void socket.close({code: 1001, reason: 'Still offline'}); return; }
    socket.connectToServer();
    disconnect = () => { online = false; void socket.close({code: 1001, reason: 'Temporary disconnect'}); };
  });
  await joinRoom(page, 'offline-mic-' + crypto.randomUUID(), 'publisher');
  await expect(page.locator('#status')).toHaveText('joined');
  disconnect();
  const result = await page.evaluate(async () => {
    const began = performance.now();
    const outcome = await (window as any).finch.publishMic().then(() => 'published', (error: any) => error.code);
    return {outcome, quick: performance.now() - began < 3000, tracks: (window as any).captured.map((track: MediaStreamTrack) => track.readyState)};
  });
  expect(result).toEqual({outcome: 'not_connected', quick: true, tracks: []});
  online = true;
  await expect.poll(() => page.evaluate(async () => (await (window as any).finch.mediaInventory()).producers.length).catch(() => -1), {timeout: 15_000}).toBe(0);
  await page.evaluate(() => (window as any).finch.publishMic());
  expect(await page.evaluate(async () => (await (window as any).finch.mediaInventory()).producers.length)).toBe(1);
});

for (const method of ['connectTransport', 'produce'])
test(`turning a microphone off during an outage releases it when ${method} was under way`, async ({page, context, browserName}) => {
  if (browserName !== 'firefox') await context.grantPermissions(['microphone']);
  await watchCapture(page);
  const signal = await losingSignal(page, {method, part: 'request'});
  await joinRoom(page, 'cancelled-mic-' + crypto.randomUUID(), 'publisher');
  await expect(page.locator('#status')).toHaveText('joined');
  await page.evaluate(() => { (window as any).publishing = (window as any).finch.publishMic().then(() => 'published', (error: any) => error.code); });
  await expect.poll(() => signal.faults).toBe(0);
  const released = await page.evaluate(async () => {
    const call = (window as any).finch, before = (window as any).captured.map((track: MediaStreamTrack) => track.readyState);
    await call.unpublish('mic');
    return {before, after: (window as any).captured.map((track: MediaStreamTrack) => track.readyState), shown: Object.keys(call.localTracks()), online: call.socket.readyState === WebSocket.OPEN};
  });
  expect(released).toEqual({before: ['live'], after: ['ended'], shown: [], online: false});
  const again = await page.evaluate(async () => {
    const call = (window as any).finch, online = call.socket.readyState === WebSocket.OPEN;
    const outcome = await call.publishMic().then(() => 'published', (error: any) => error.code);
    return {online, outcome, stillOffline: call.socket.readyState !== WebSocket.OPEN, opened: (window as any).captured.length};
  });
  expect(again).toEqual({online: false, outcome: 'not_connected', stillOffline: true, opened: 1});
  expect(await page.evaluate(() => (window as any).publishing)).toBe('obsolete_capture');
  const producers = () => page.evaluate(async () => (await (window as any).finch.mediaInventory()).producers.length).catch(() => -1);
  await expect.poll(producers, {timeout: 15_000}).toBe(0);
  await page.evaluate(() => (window as any).finch.publishMic());
  expect(await producers()).toBe(1);
  expect(signal).toEqual({faults: 0, grants: 1});
});
