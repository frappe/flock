import {directIce} from './direct-ice';
import {test,expect} from '@playwright/test';
import {observeReceiveEpochs,sampleInbound} from './progress';
import {readFileSync} from 'node:fs';
const cycles=Number(process.env.RENEWAL_CYCLES??2);
if(!Number.isSafeInteger(cycles)||cycles<2||cycles>30)throw Error('RENEWAL_CYCLES must be from 2 to 30');
// Baseline SDK predates replaceInput; opt out only for matched SDK comparisons.
const replacement=process.env.RENEWAL_REPLACEMENT!=='0';
const direct=process.env.RENEWAL_ICE==='direct';
const relay=!direct&&process.env.RENEWAL_ICE!=='all';
const protocols=process.env.TEST_TURN?[process.env.TEST_TURN]:relay?['udp','tcp']:['udp'];
for(const protocol of protocols)test(`${relay?`forced relay (${protocol})`:direct?'no-TURN direct':'all-candidate direct assertion'} keeps both media directions through ${cycles===2?'two':cycles} authority and credential renewals`,async({browser})=>{
 test.setTimeout(Math.max(65000,cycles*10000));
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 if(direct)await directIce(context);
 // Serve an isolated consumer build without changing the running demo or SDK.
 if(process.env.RENEWAL_CONSUMER_DIR)await context.route('http://127.0.0.1:7881/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  if(path!=='/'&&!/^\/assets\/[a-zA-Z0-9_.-]+$/.test(path))return route.fallback();
  await route.fulfill({path:process.env.RENEWAL_CONSUMER_DIR+'/'+(path==='/'?'index.html':path.slice(1))});
 });
 await observeReceiveEpochs(context);
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const room='renewal-'+Date.now();
 const holdInitial=process.env.RENEWAL_HOLD_INITIAL_VIDEO!=='0';let heldId:number|undefined,releaseHeld:(()=>void)|undefined,readyHeld!:()=>void;const heldReady=new Promise<void>(r=>readyHeld=r);
 const pages=[await context.newPage(),await context.newPage()];
 let phase='setup';const traces:any[][]=[[],[]];const methods=[new Map<number,string>(),new Map<number,string>()];
 const record=(i:number,value:any)=>{traces[i].push(value);if(traces[i].length>160)traces[i].shift();};
 const allocations=[new Set<number>(),new Set<number>()];
 // Relay ports are not allocation identities: coturn can hand a freed port to
 // the next allocation, and one transport may pick up the other's previous
 // port. Track every selected port per direction, including the established
 // pre-renewal pair, so a pool that returns the same port on the next renewal
 // still shows movement from the initial allocation, matching the SDK's own
 // nomination freshness check.
 const directionPorts=[new Map<string,Set<number>>(),new Map<string,Set<number>>()];
 const observePorts=(i:number,pairs:any[])=>{for(const pair of pairs){if(relay&&pair.local.candidateType!=='relay')continue;allocations[i].add(pair.local.port);let ports=directionPorts[i].get(pair.direction);if(!ports)directionPorts[i].set(pair.direction,ports=new Set());ports.add(pair.local.port);}};
 const connections=[new Set<string>(),new Set<string>()];
 const epochs=[0,0]; const usernames=[new Set<string>(),new Set<string>()];
 try{
 for(const [i,p] of pages.entries()){
  await p.route('**/join-token',async route=>{
   const data=route.request().postDataJSON();
   const response=await fetch('http://127.0.0.1:7880/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({...data,ttl:300})});
   await route.fulfill({status:response.status,contentType:'application/json',body:await response.text()});
  });
  await p.routeWebSocket('**/signal',socket=>{
   const server=socket.connectToServer();const renews=new Set<number>();
   socket.onMessage(raw=>{const m=JSON.parse(String(raw));methods[i].set(m.id,m.method);if(holdInitial&&i===1&&m.method==='produce'&&m.data.kind==='video'&&heldId===undefined)heldId=m.id;record(i,{at:Date.now(),request:m.method,id:m.id,transport:m.data?.transportId,producer:m.data?.producerId,consumer:m.data?.consumerId,kind:m.data?.kind});if(m.method==='renew')renews.add(m.id);server.send(raw);});
   server.onMessage(raw=>{const m=JSON.parse(String(raw));record(i,{at:Date.now(),response:methods[i].get(m.id),id:m.id,event:m.event,error:m.error?.code,result:m.result?{id:m.result.id,producerId:m.result.producerId,kind:m.result.kind}:undefined,data:m.data?{id:m.data.id,producerId:m.data.producerId,selected:m.data.selected,expected:m.data.expected,kind:m.data.kind}:undefined});if(m.result?.connection)connections[i].add(m.result.connection);if(m.result?.iceServers?.[0])usernames[i].add(m.result.iceServers[0].username);if(renews.has(m.id)&&m.result)epochs[i]++;if(holdInitial&&i===1&&heldId!==undefined&&m.id===heldId&&!releaseHeld){releaseHeld=()=>socket.send(raw);readyHeld();return;}socket.send(raw);});
  });
  await p.goto('http://127.0.0.1:7881?recovery=1&ice='+(relay?'relay':'all')+'&turn='+protocol);
  await p.locator('#room').fill(room);await p.locator('#subject').fill('p'+i);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();
 }
 if(holdInitial)await heldReady;
 // UI clicks start asynchronous capture; they do not establish the call. Keep
 // this renewal proof's precondition explicit. The legacy opt-in reproduces
 // the separate pending-capture lifecycle defect recorded in issue 30.
 const unsettled=process.env.RENEWAL_UNSETTLED_STARTUP!=='0';
 if(!unsettled){
  releaseHeld?.();
  for(const p of pages)await p.evaluate(async()=>{await Promise.all([(window as any).finch.publishMic(),(window as any).finch.publishCamera()]);});
  for(const p of pages)await expect.poll(async()=>(await sampleInbound(p)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
 }
 for(const [i,p] of pages.entries()){
  const pairs=await p.evaluate(()=>(window as any).finch.selectedCandidates());
  console.log('RENEWAL_SELECTED_PAIRS',JSON.stringify({phase:'before-renewal',participant:i,pairs}));
  observePorts(i,pairs);
 }
 // Exercise two real renewals without scheduling a third reconstruction inside
 // a fixed-identity media proof. Automatic scheduling is covered separately.
 for(let cycle=1;cycle<=cycles;cycle++){
  // Hold the browser's native replacement completion across renewal. The
  // source fixture separately exercises the narrower resolved-AwaitQueue window.
  if(cycle===2&&replacement)for(const p of pages){
   await p.evaluate(()=>{
    const w=window as any,call=w.finch,old=call.localTracks().mic;
    w.replacementOld=old;w.replacementEntered=false;
    const native=RTCRtpSender.prototype.replaceTrack;
    RTCRtpSender.prototype.replaceTrack=async function(track){
     RTCRtpSender.prototype.replaceTrack=native;
     w.replacementCandidate=track;await native.call(this,track);
     w.replacementEntered=true;await new Promise<void>(r=>w.releaseReplacement=r);
    };
    w.replacementResult=call.replaceInput('mic',old.getSettings().deviceId).then(()=>false,()=>true);
   });
   await expect.poll(()=>p.evaluate(()=>(window as any).replacementEntered)).toBe(true);
  }
  phase='renew-'+cycle;const renewal=Promise.all(pages.map(p=>p.evaluate(()=>(window as any).finch.renew())));
  if(holdInitial&&unsettled&&cycle===1){await expect.poll(()=>Math.min(...epochs)).toBeGreaterThanOrEqual(1);const inventory=await pages[1].evaluate(()=>(window as any).finch.mediaInventory());console.log('RENEWAL_CAPTURE_ORDER_PROOF',JSON.stringify({heldId,epochs,inventory}));releaseHeld!();}
  if(cycle===2&&replacement){
   await expect.poll(()=>Math.min(...epochs)).toBeGreaterThanOrEqual(cycle);
   for(const p of pages)await p.evaluate(()=>(window as any).releaseReplacement());
  }
  await renewal;
  if(cycle===2&&replacement)for(const p of pages){
   expect(await p.evaluate(async()=>{const w=window as any;return {obsolete:await w.replacementResult,same:w.finch.localTracks().mic===w.replacementOld,old:w.replacementOld.readyState,candidate:w.replacementCandidate.readyState};})).toEqual({obsolete:true,same:true,old:'live',candidate:'ended'});
  }
  await expect.poll(()=>Math.min(...epochs),{timeout:20000}).toBeGreaterThanOrEqual(cycle);
  for(const [i,p] of pages.entries()){
   phase='cycle-'+cycle+'-receiver-'+i;const sample=()=>sampleInbound(p);
   const immediatePairs=await p.evaluate(()=>(window as any).finch.selectedCandidates());
   console.log('RENEWAL_SELECTED_PAIRS',JSON.stringify({phase:'immediately-after-renewal',cycle,participant:i,pairs:immediatePairs}));
   observePorts(i,immediatePairs);
   await expect.poll(async()=> (await sample()).filter((s:any)=>s.bytesReceived>0 && (s.kind!=="video" || s.framesDecoded>0)).length).toBe(2);
   const before=await sample();await expect.poll(async()=>{const after=await sample();return before.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(v.kind!=="video"||v.framesDecoded>s.framesDecoded)&&(typeof s.totalAudioEnergy!=="number"||v.totalAudioEnergy>s.totalAudioEnergy)));}).toBe(true);
   const pairs=await p.evaluate(async()=> (window as any).finch.selectedCandidates());
   console.log('RENEWAL_SELECTED_PAIRS',JSON.stringify({phase:'after-renewal',cycle,participant:i,pairs}));
   expect(pairs).toHaveLength(2);for(const pair of pairs){if(relay)expect(pair.local.candidateType).toBe('relay');else expect(pair.local.candidateType).not.toBe('relay');allocations[i].add(pair.local.port);}observePorts(i,pairs);
  }
 }
 // Every renewal must refresh BOTH transports: across the initial pair and the
 // selected pairs from every cycle, each direction must show at least `cycles`
 // distinct ports and the relay pool must hand out at least three distinct
 // ports. A port used earlier is fine (the TURN server owns the pool and may
 // hand a freed port straight back), so this catches a direction that never
 // moved without flaking on reuse. With the default unsettled startup p1's
 // initial video produce is held until cycle 1, so `before-renewal` can show
 // only `send`; if coturn immediately returns `recv`'s freed cycle-1 port on
 // cycle 2, `recv` sees 1 port across cycles 1 and 2 while `send` sees 3 and
 // the combined allocation sees 4. The credential assertion below
 // independently proves each renewal rotated its TURN username, so reuse
 // cannot mask a skipped renewal.
 for(let i=0;i<2;i++){
  expect(connections[i].size).toBe(1);
  expect([...directionPorts[i].keys()].sort()).toEqual(['recv','send']);
  expect(Math.max(...[...directionPorts[i].values()].map(ports=>ports.size)),`participant ${i} max direction ports across initial + ${cycles} renewals`).toBeGreaterThanOrEqual(cycles);
  expect(allocations[i].size,`participant ${i} distinct relay ports across initial + ${cycles} renewals`).toBeGreaterThanOrEqual(3);
 }
 if(direct)for(const p of pages){const configs=await p.evaluate(()=>(window as any).directIceConfigurations);expect(configs.length).toBeGreaterThanOrEqual(6);for(const config of configs)expect(config.iceServers).toEqual([]);}
 expect(usernames[0].size).toBeGreaterThanOrEqual(3);expect(usernames[1].size).toBeGreaterThanOrEqual(3);
 console.log('RENEWAL_COMPLETE_PROOF',JSON.stringify({cycles,epochs,connections:connections.map(v=>v.size),relayPorts:allocations.map(v=>v.size),directionPorts:directionPorts.map(m=>Object.fromEntries([...m].map(([direction,ports])=>[direction,ports.size]))),credentials:usernames.map(v=>v.size)}));
 }catch(error){
  if(direct)for(const [participant,p] of pages.entries())try{console.error('DIRECT_ICE_FAILURE',JSON.stringify({participant,peers:await p.evaluate(()=>(window as any).directIceDiagnostics())}));}catch(e){console.error('DIRECT_ICE_FAILURE',String(e));}
  const evidence=[];
  for(const p of pages)try{evidence.push({stats:await sampleInbound(p),...await p.evaluate(async()=>({directIceConfigurations:(window as any).directIceConfigurations,inventory:await(window as any).finch.mediaInventory(),diagnostics:JSON.parse(await(window as any).finch.exportDiagnostics()),publications:(window as any).finch.getPublications(),events:document.querySelector('#events')?.textContent}))});}catch(e){evidence.push({error:String(e)});}
  console.error('RENEWAL_FAILURE_PROOF',JSON.stringify({phase,epochs,traces,evidence}));throw error;
 }finally{await context.close();}
});
