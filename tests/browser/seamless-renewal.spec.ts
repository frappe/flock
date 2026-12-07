import {demoOrigin,turnPort,turnTlsPort} from './stack-urls';
import {test, expect, type Page} from '@playwright/test';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {startRenewalObserver} from './renewal-observer';
import {freePort,freeRtcBase} from './free-ports';
import {inRenewal, observeRenewalIce, observeScreenIce, observeSenderEncodings, observeTrack, readStallTrace,
  type EncodingSample, type IceRestart, type LayerChange, type ScreenPath} from './renewal-continuity';

const externalGateway = process.env.SEAMLESS_GATEWAY;
const demo = process.env.SEAMLESS_DEMO ?? demoOrigin;
const controlDuration = Number(process.env.SEAMLESS_CONTROL_MS);
const traceEnabled = process.env.SEAMLESS_TRACE === '1';
const fault = process.env.SEAMLESS_TEST_STALL;
const rawGaps = process.env.SEAMLESS_RAW_GAPS === '1';
const relayProtocol = process.env.SEAMLESS_TURN ?? 'udp';

const titles = {
  scheduled: 'scheduled renewal preserves camera mic and screen across three renewals',
  reduction: 'permission reduction stops denied video immediately and preserves allowed media',
  control: 'no-renewal control preserves camera mic and screen',
};
const modes: (keyof typeof titles)[] = ['scheduled', 'reduction'];
if (process.env.SEAMLESS_CONTROL_MS) modes.push('control');

// Preserve each authorized track across renewal. A gap overlapping any grant
// or renewal request through both ICE restarts (connected/completed with a
// selected pair), plus 500 ms, has a 300 ms budget including reductions.
// Gaps elsewhere have a 1,000 ms budget. A dev/test native trace additionally
// fails any >300 ms egress-only gap. Every >150 ms gap is logged with its window
// and source classification. Outside renewal, a gap fully accounted for by
// a proven sender encoding stop and native downswitch is recorded separately.
// Firefox screen gaps with proven capture/encoder divergence use only the
// delay beyond the matched input interval. SEAMLESS_RAW_GAPS retains the raw gate.
for (const mode of modes) test(titles[mode], async ({browser}) => {
  const reduced = mode === 'reduction';
  const control = mode === 'control';
  const screenEvidence = browser.browserType().name() === 'firefox' && process.env.SEAMLESS_PACKET_TRACE !== '0' && !externalGateway;
  if (control && !(controlDuration > 0 && controlDuration <= 65000)) throw new Error('Invalid control duration');
  test.setTimeout(100000);
  const browsers: import('@playwright/test').Browser[]=[];
  const traceDirectory = !externalGateway && !process.env.SEAMLESS_PACKET_OUTPUT && process.env.SEAMLESS_PACKET_TRACE !== '0'
    ? mkdtempSync(join(tmpdir(), 'flock-renewal-trace-')) : undefined;
  const tracePath = !externalGateway && process.env.SEAMLESS_PACKET_TRACE !== '0'
    ? process.env.SEAMLESS_PACKET_OUTPUT ?? (traceDirectory && join(traceDirectory, 'packets.csv.gz')) : undefined;
  let app: Awaited<ReturnType<typeof import('../../packages/server/dist/index.js').start>> | undefined;
  let gateway = externalGateway;
  const config = ['NODE_ENV', 'FLOCK_STALL_TRACE', 'TURN_SECRET_FILE', 'TURN_URLS'] as const;
  const previous = config.map(name => process.env[name]);
  const activeGrants: (number | undefined)[] = [];
  const renewalStarts: number[][] = [[], [], []];
  const inject: Array<(consumerId: string, durationMs: number) => Promise<void>> = [];
  let injected: Promise<void> | undefined;
  let injectionConsumer: string | undefined;
  let injectionLayer: number | undefined;
  const layerChanges = new Map<string, LayerChange[]>();
  const layerFault = fault === 'layer-inside' || fault === 'layer-outside';
  function stopEnhancement(page: Page, layer: number) {
    return page.evaluate(async layer => {
      const sender = (window as any).finch.publications.get('camera').rtpSender as RTCRtpSender;
      const parameters = sender.getParameters();
      if (!parameters.encodings[layer]?.active || !parameters.encodings.slice(0, layer).some(e => e.active))
        throw new Error('Layer-stop control requires an active enhancement and a live lower encoding');
      for (const encoding of parameters.encodings.slice(layer)) encoding.active = false;
      await sender.setParameters(parameters);
    }, layer);
  }
  const secret=JSON.parse(readFileSync(process.env.FLOCK_CREDENTIALS ?? '.dev/data/backend-alpha.json','utf8')).secret;
  const room='seamless-'+Date.now();let monitoring=false,reductionAcknowledged:number|undefined;
  const phases: {peer:number;phase:string;at:number;id?:number;transport?:string;consumer?:string;producer?:string;spatial?:number|null}[]=[];
  const phase=(peer:number,name:string,details?:{id?:number;transport?:string;consumer?:string;producer?:string;spatial?:number|null})=>
    phases.push({peer,phase:name,at:Date.now(),...details});
  const pages: Page[]=[];const acknowledgements:number[][]=[[],[],[]];const removals:{id:string;at:number}[][]=[[],[],[]];const renewals=[0,0,0];const closed:string[][]=[[],[],[]];
  const trace=traceEnabled?await import('./renewal-trace'):undefined;
  const closeBrowsers = async () => {
    if (!browsers.length) return;
    try {
      if (trace) {
        const traces = await Promise.all(pages.map(p => p.evaluate(trace.finishRenewalTrace)));
        console.log('SEAMLESS_RENEWAL_TRACE', JSON.stringify(traces));
      }
    } finally {
      await Promise.all(browsers.splice(0).map(browser => browser.close()));
    }
  };
  let gatewayClosed = false;
  const closeGateway = async () => {
    if (!app || gatewayClosed) return;
    gatewayClosed = true;
    try {
      await expect.poll(async () => {
        const response = await fetch(gateway + '/health');
        const {metering} = await response.json();
        return metering.pending === 0 && !metering.deferred && !metering.rejected;
      }, {timeout: 10000, message: 'Renewal fixture metering drained'}).toBe(true);
    } catch (error) {
      if (process.env.SEAMLESS_TEST_RTC_PORT) writeFileSync('.dev/retain-for-metering', '');
      throw error;
    } finally {
      await app.close();
    }
  };
  try {
    if (!gateway) {
      process.env.NODE_ENV = 'test';
      if (tracePath) process.env.FLOCK_STALL_TRACE = tracePath;
      else delete process.env.FLOCK_STALL_TRACE;
      process.env.TURN_SECRET_FILE ??= resolve('.dev/data/turn-secret');
      process.env.TURN_URLS ??= `turn:127.0.0.1:${turnPort}?transport=udp,turn:127.0.0.1:${turnPort}?transport=tcp,turns:127.0.0.1:${turnTlsPort}?transport=tcp`;
      const {start} = await import('../../packages/server/dist/index.js');
      const port = await freePort();
      const rtcPort = process.env.SEAMLESS_TEST_RTC_PORT
        ? Number(process.env.SEAMLESS_TEST_RTC_PORT)
        : await freeRtcBase(Number(process.env.FLOCK_WORKERS ?? 7));
      app = await start({port, rtcPort,
        workerCount: Number(process.env.FLOCK_WORKERS ?? 7), testFaults: Boolean(fault)});
      gateway = 'http://127.0.0.1:' + port;
    }
    if (fault && !app) throw new Error('Stall injection requires the isolated renewal gateway');
    for(let i=0;i<3;i++) {
      const peerBrowser=await browser.browserType().launch(test.info().project.use.launchOptions);browsers.push(peerBrowser);
      const context=await peerBrowser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
      if(process.env.SEAMLESS_CONSUMER_DIR)await context.route(demo+'/**',async route=>{
        const path=new URL(route.request().url()).pathname;
        if(path!=='/'&&!/^\/assets\/[a-zA-Z0-9_.-]+$/.test(path))return route.fallback();
        await route.fulfill({path:process.env.SEAMLESS_CONSUMER_DIR+'/'+(path==='/'?'index.html':path.slice(1))});
      });
      const page=await context.newPage();pages.push(page);
      await page.addInitScript(()=>{
        const w=window as any;w.peers=[];
        const Native=RTCPeerConnection;
        w.RTCPeerConnection=new Proxy(Native,{construct(target,args){const pc=new target(...args as [RTCConfiguration]);w.peers.push(pc);return pc;}});
        navigator.mediaDevices.getDisplayMedia=async()=>{
          const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
          const x=canvas.getContext('2d')!;let n=0;
          setInterval(()=>{x.fillStyle=n++%2?'#06f':'#f06';x.fillRect(0,0,640,360);},33);
          return canvas.captureStream(30);
        };
      });
      await page.addInitScript(observeRenewalIce);
      if(trace)await page.addInitScript(trace.installRenewalTrace);
      if (app) await page.route('**/config', route => route.fulfill({json: {
        signaling: gateway!.replace(/^http/, 'ws') + '/signal',
      }}));
      await page.route('**/join-token',async route=>{
        const data=route.request().postDataJSON();
        phase(i,'grant:request');
        activeGrants[i] = Date.now();
        if (fault === 'inside' && monitoring && i === 0 && injectionConsumer && !injected) {
          injected = inject[1](injectionConsumer, 400);
        }
        if (fault === 'layer-inside' && monitoring && i === 0 && injectionLayer !== undefined && !injected) {
          injected = stopEnhancement(page, injectionLayer);
          await injected;
          // Keep the grant request in flight until native inactivity can
          // trigger a downswitch. Renewal otherwise reapplies sender demand.
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
        const response=await fetch(gateway+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({...data,ttl:control?300:9,...(reduced&&i===0&&monitoring&&renewals[0]>=1?{actions:['publish_audio','subscribe']}: {})})});
        const body=await response.text();
        phase(i,'grant:response');
        await route.fulfill({status:response.status,contentType:'application/json',body});
      });
      await page.routeWebSocket('**/signal',socket=>{
        const server=socket.connectToServer();
        let faultReply: ((message: {error?: unknown}) => void) | undefined;
        inject[i] = (consumerId, durationMs) => new Promise<void>((done, reject) => {
          faultReply = message => message.error ? reject(new Error('Test Consumer pause failed')) : done();
          server.send(JSON.stringify({id: 999999, method: 'testPauseConsumer', data: {consumerId, durationMs}}));
        });
        const pending=new Map<number,{method:string;transport?:string;consumer?:string;producer?:string}>();
        socket.onMessage(raw=>{
          const m=JSON.parse(String(raw));
          if (m.method === 'renew') {
            renewalStarts[i].push(activeGrants[i] ?? Date.now());
            activeGrants[i] = undefined;
          }
          if(m.method==='renew'||m.method==='restartIce'||(traceEnabled&&['requestKeyFrame','resume','consume','setConsumerPaused'].includes(m.method))) {
            const transport=m.data?.transportId;
            const details={transport,consumer:m.data?.consumerId,producer:m.data?.producerId};
            pending.set(m.id,{method:m.method,...details});
            phase(i,m.method+':request',{id:m.id,...details});
          }
          server.send(raw);
        });
        server.onMessage(raw=>{
          const m=JSON.parse(String(raw)),request=pending.get(m.id);
          if (m.id === 999999 && faultReply) {
            faultReply(m);
            faultReply = undefined;
            return;
          }
          if(request){
            pending.delete(m.id);
            const {method,...details}=request;
            phase(i,method+(m.error?':error':':response'),{id:m.id,...details});
            if(request.method==='renew'&&m.result){
              renewals[i]++;acknowledgements[i].push(Date.now());
              if(reduced&&i===0&&!m.result.actions.includes('publish_video'))reductionAcknowledged??=Date.now();
            }
          }
          if (m.event === 'consumerLayers') {
            const {producerId, consumerId, layers} = m.data;
            const spatial = layers?.spatialLayer ?? null;
            const changes = layerChanges.get(consumerId) ?? [];
            if (changes.at(-1)?.spatial !== spatial) changes.push({at: Date.now(), spatial});
            layerChanges.set(consumerId, changes);
            if (traceEnabled) phase(i, 'consumerLayers', {producer: producerId, consumer: consumerId, spatial});
          }
          if(m.event==='producerClosed'){closed[i].push(m.data.id);removals[i].push({id:m.data.id,at:Date.now()});}
          socket.send(raw);
        });
      });
      await page.goto(demo+'?recovery=1'+(process.env.SEAMLESS_ICE==='relay'?'&ice=relay&turn='+relayProtocol:''));
    }
    // Open all browser processes before any short-lived initial grant is issued.
    for (const [i, page] of pages.entries()) {
      await page.locator('#room').fill(room);await page.locator('#subject').fill('p'+i);await page.locator('#join').click();
      await expect(page.locator('#status')).toHaveText('joined');
      await page.evaluate(async()=>{const c=(window as any).finch;await c.publishMic();await c.publishCamera();if((document.querySelector('#subject') as HTMLInputElement).value==='p0')await c.publishScreen();});
    }
    for(const p of pages)await expect.poll(()=>p.evaluate(async()=>(await (window as any).finch.inboundStats()).filter((s:any)=>s.kind==='video'?s.framesDecoded>0:s.totalAudioEnergy>0).length)).toBe(p===pages[0]?4:5);
    if (layerFault) {
      const producerId = await pages[0].evaluate(() => (window as any).finch.publications.get('camera').id);
      await expect.poll(async () => {
        const inventory = await pages[1].evaluate(() => (window as any).finch.mediaInventory());
        injectionLayer = inventory.consumers.find((row: any) => row.producerId === producerId)?.currentLayers?.spatialLayer;
        return injectionLayer ?? -1;
      }, {timeout: 12000, message: 'Layer-stop control starts on an active enhancement encoding'}).toBeGreaterThan(0);
    }
    const before=await Promise.all(pages.map(p=>p.evaluate(()=>(window as any).finch.mediaInventory())));
    for (const inventory of before) {
      for (const consumer of inventory.consumers) {
        if (!layerChanges.has(consumer.id) && consumer.currentLayers)
          layerChanges.set(consumer.id, [{at: Date.now(), spatial: consumer.currentLayers.spatialLayer}]);
      }
    }
    const started=[...renewals];
    const injectionProducer = before[0].producers.find((producer:any) => producer.kind === 'audio');
    injectionConsumer = before[1].consumers.find((consumer:any) => consumer.producerId === injectionProducer?.id)?.id;
    const denied=reduced?before[0].producers.filter((p:any)=>p.kind==='video').map((p:any)=>p.id):[];
    if(trace) for(const p of pages)await p.evaluate(trace.startRenewalTrace);
    if (screenEvidence) await Promise.all(pages.map(p => p.evaluate(observeScreenIce)));
    for(const p of pages)await p.evaluate(startRenewalObserver,{denied,collectIntervals: true});
    if (tracePath) await Promise.all(pages.map(p => p.evaluate(observeSenderEncodings, {screen: screenEvidence})));
    monitoring = true;
    const waitStarted = performance.now();
    try {
      if (fault === 'outside' && control && injectionConsumer) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        injected = inject[1](injectionConsumer, 450);
      }
      if (fault === 'layer-outside' && control && injectionLayer !== undefined) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        injected = stopEnhancement(pages[0], injectionLayer);
      }
      if (control) await new Promise(resolve => setTimeout(resolve, controlDuration));
      else await expect.poll(()=>Math.min(...renewals.map((n,i)=>n-started[i])),{timeout:65000}).toBeGreaterThanOrEqual(3);
    } finally {
      console.log(`SEAMLESS_WAIT_MS ${performance.now() - waitStarted}`);
      console.log('SEAMLESS_RENEWAL_OBSERVATION',JSON.stringify({renewals,started,phases,observations:await Promise.all(pages.map(p=>p.evaluate(()=>(window as any).renewalObservation())))}));
    }
    const readIce = () => Promise.all(pages.map(page =>
      page.evaluate(() => (window as any).renewalIce as IceRestart[])));
    let ice: IceRestart[][] = [];
    const windows: {peer: number; since: number; at: number}[] = [];
    if (!control) {
      // Match restart observations to renewal requests per participant. Include
      // the trailing 500 ms in the observation while all media is still live.
      await expect.poll(async () => {
        ice = await readIce();
        return renewalStarts.every((requests, peer) => requests.every((since, index) => {
          const next = requests[index + 1] ?? Infinity;
          const completed = new Set(ice[peer].filter(restart => restart.started >= since &&
            restart.started < next && restart.completed && restart.completed + 500 <= Date.now())
            .map(restart => restart.pc));
          return completed.size >= before[peer].transports.length;
        }));
      }, {timeout: 9000, message: 'Each renewal must finish ICE on both transports and confirm the selected pairs'}).toBe(true);
      for (const [peer, requests] of renewalStarts.entries()) {
        for (const [index, since] of requests.entries()) {
          const next = requests[index + 1] ?? Infinity;
          const completed = ice[peer].filter(restart => restart.started >= since && restart.started < next)
            .map(restart => restart.completed ?? Number.NEGATIVE_INFINITY);
          windows.push({peer, since, at: Math.max(...completed) + 500});
        }
      }
    }
    if (fault) {
      expect(injected, 'The requested continuity negative control ran').toBeDefined();
      await injected;
    }
    const after=await Promise.all(pages.map(p=>p.evaluate(()=>(window as any).finch.mediaInventory())));
    const proof=await Promise.all(pages.map(p=>p.evaluate(()=>(window as any).finishRenewalObservation())));
    const encodings: Record<string, EncodingSample[]> = tracePath
      ? Object.assign({}, ...await Promise.all(pages.map(p => p.evaluate(() => (window as any).finishSenderEncodings()))))
      : {};
    const screenPaths = screenEvidence ? await Promise.all(pages.map(page =>
      page.evaluate(() => (window as any).finishScreenIce() as {
        paths: Record<string, ScreenPath['samples']>; restarts: IceRestart[];
      }))) : [];
    const screenPath = (key: string, peer?: number): ScreenPath | undefined => {
      const snapshot = peer === undefined ? screenPaths.find(row => row.paths[key]) : screenPaths[peer];
      return snapshot?.paths[key] && {samples: snapshot.paths[key], restarts: snapshot.restarts};
    };
    if (screenEvidence) {
      const screenCounters = Object.fromEntries(Object.entries(encodings).filter(([id]) => screenPath('send:' + id)));
      console.log('SEAMLESS_SCREEN_EVIDENCE', JSON.stringify({screenCounters, screenPaths}));
    }
    console.log(`SEAMLESS_OBSERVED_MS ${performance.now() - waitStarted}`);
    console.log('SEAMLESS_RENEWAL_PROOF',JSON.stringify({renewals,started,phases,before,after,proof,closed,acknowledgements,removals,reductionAcknowledged,windows,ice}));
    if (control) {
      expect(phases.filter(p => p.phase === 'grant:request')).toHaveLength(3);
      expect(phases.filter(p => p.phase === 'renew:request')).toHaveLength(0);
    }
    await closeBrowsers();
    await closeGateway();
    let packetTrace: ReturnType<typeof readStallTrace> | undefined;
    try {
      if (tracePath) packetTrace = readStallTrace(tracePath);
    } catch {
      console.log('SEAMLESS_STALL_TRACE unavailable (capture could not be read or was incomplete)');
    }
    if (!tracePath) console.log('SEAMLESS_STALL_TRACE unavailable (no capture on this fixture)');
    const browserViolations: object[] = [];
    const nativeViolations: object[] = [];
    let matchedLayerStop = false;
    for(let i=0;i<pages.length;i++){
      const expectedClosed=i===0?[]:denied;
      expect(proof[i].closed.sort()).toEqual([...expectedClosed].sort());expect(closed[i].sort()).toEqual([...expectedClosed].sort());
      for(const key of ['producers','consumers','transports'])expect(after[i][key].map((v:any)=>v.id).sort()).toEqual(before[i][key].filter((v:any)=>!denied.includes(key==='consumers'?v.producerId:v.id)).map((v:any)=>v.id).sort());
      expect(proof[i].sampleError).toBeUndefined();
      expect(Object.keys(proof[i].gaps)).toHaveLength(i===0?4:5);
      for (const [track, gap] of Object.entries(proof[i].gaps) as [string, any][]) {
        const consumer = before[i].consumers.find((row: any) => row.producerId === gap.producerId);
        const interval = {since: gap.startedAt, at: gap.endedAt};
        const observation = observeTrack(packetTrace, gap.producerId, consumer?.id, gap.kind, interval,
          encodings[gap.producerId], layerChanges.get(consumer?.id));
        if (packetTrace && !observation.available) console.log('SEAMLESS_STALL_TRACE missing track', i, track);
        for (const row of gap.intervals ?? []) {
          const inWindow = inRenewal(row, windows);
          const budget = inWindow ? 300 : 1000;
          const layerStop = observation.layerStop(row);
          const screen = screenEvidence && track.endsWith(':screen') ? observation.screenGap(row,
            screenPath('send:' + gap.producerId), screenPath('recv:' + gap.producerId, i)) : undefined;
          const ms = row.at - row.since;
          const countedMs = !rawGaps && screen?.encoderDrop ? screen.additionalMs : ms;
          const classification = layerStop ? 'sender-layer-stop' :
            screen?.encoderDrop ? 'encoder-drop' : observation.classification(row);
          const entry = {peer: i, track, ...row, inWindow, class: classification, ms, countedMs, budget, layerStop, screen};
          console.log('SEAMLESS_GAP', JSON.stringify(entry));
          if (layerStop && entry.ms > budget && inWindow === (fault === 'layer-inside')) matchedLayerStop = true;
          if (countedMs > budget && (inWindow || !layerStop)) browserViolations.push(entry);
        }
        for (const row of observation.nativeGaps) {
          const entry = {peer: i, track, producerId: gap.producerId, consumerId: consumer?.id,
            ...row, ms: row.at - row.since, inWindow: inRenewal(row, windows),
            class: row.layerStop ? 'sender-layer-stop' : 'egress-only'};
          console.log('SEAMLESS_NATIVE_GAP', JSON.stringify(entry));
          if (!row.layerStop) nativeViolations.push(entry);
        }
      }
    }
    if (layerFault)
      expect(matchedLayerStop, 'Captured a proven sender layer stop exceeding the applicable browser budget').toBe(true);
    expect(browserViolations, 'Browser gap exceeded its renewal window budget').toEqual([]);
    expect(nativeViolations, 'Egress-only native gap exceeded 300 ms').toEqual([]);
    if(reduced){
      expect(after[0].producers.map((p:any)=>p.kind)).toEqual(['audio']);
      // Remote closure notifications precede the reducing renewal ACK on the
      // origin; all are emitted only after the SFU has stopped those Producers.
      expect(reductionAcknowledged).toBeDefined();
      for(const rows of removals.slice(1))for(const row of rows)expect(row.at-reductionAcknowledged!).toBeLessThanOrEqual(300);
    }
  } catch (error) {
    if (!monitoring) console.log('SEAMLESS_SETUP_PHASES', JSON.stringify({phases, renewals}));
    throw error;
  } finally {
    try {
      await closeBrowsers();
    } finally {
      try {
        await closeGateway();
      } finally {
        for (const [index, name] of config.entries()) {
          const value = previous[index];
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        if (traceDirectory) rmSync(traceDirectory, {recursive: true, force: true});
      }
    }
  }
});
