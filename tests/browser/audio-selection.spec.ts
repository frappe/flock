import {demoOrigin,turnUdpUrl} from './stack-urls';
import {test,expect,type Page} from '@playwright/test';
import {freePort,freeRtcBase} from './free-ports';
import {useTurnEnv} from './turn-env';
test('louder fourth microphone replaces a selected speaker within one second without deselection repairs',async({browser})=>{
 const restoreTurn=useTurnEnv(turnUdpUrl);
 const {start}=await import('../../packages/server/dist/index.js');const {readFileSync}=await import('node:fs');
 const port=await freePort();
 let app:Awaited<ReturnType<typeof start>>;
 try{app=await start({port,rtcPort:await freeRtcBase(1),testParticipantLimit:6,testFaults:true});}catch(error){restoreTurn();throw error;}
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const context=await browser.newContext();const pages=[];const consumeAttempts:string[]=[];let pauseAudio:(id:string)=>void=()=>{throw Error('No receiver socket');};
 const fullHealth=process.env.SPEAKER_FULL_HEALTH==='1',diagnosticDelayMs=Number(process.env.SPEAKER_DIAGNOSTIC_DELAY_MS??0),evidenceMs:number[]=[],signal:any[]=[];let loudAt=0,closing=false;
 try{
  const room='selection-'+Date.now();
  // Page load and route setup are the slow part; overlap them for all five
  // pages. Publications still start in level order (quiet fourth last) so the
  // initial selection proof is unchanged.
  const setUp=async(i:number)=>{
   const p=await context.newPage();
   await p.routeWebSocket('**/signal',socket=>{
    const server=socket.connectToServer(),pending=new Map<number,number>();let queue=Promise.resolve();
    if(i===4)pauseAudio=id=>server.send(JSON.stringify({id:999999,method:'testPauseConsumer',data:{consumerId:id}}));
    socket.onMessage(raw=>{
     const m=JSON.parse(String(raw));
     if(m.method==='mediaEvidence'){pending.set(m.id,Date.now());if(fullHealth)delete m.data.detail;}
     if(i===4&&m.method==='consume'){consumeAttempts.push(m.data.producerId);signal.push({at:Date.now(),event:'consume',producerId:m.data.producerId});}
     queue=queue.then(async()=>{
      if(i===4&&fullHealth&&m.method==='mediaEvidence'&&diagnosticDelayMs)await new Promise(r=>setTimeout(r,diagnosticDelayMs));
      if(!closing)server.send(JSON.stringify(m));
     });
    });
    server.onMessage(raw=>{
     const m=JSON.parse(String(raw)),at=pending.get(m.id);
     if(at!==undefined){pending.delete(m.id);evidenceMs.push(Date.now()-at);if(evidenceMs.length>200)evidenceMs.shift();}
     if(i===4&&m.event==='receiverPolicy')signal.push({at:Date.now(),event:m.event});
     if(!closing)socket.send(raw);
    });
   });
   await p.addInitScript(()=>{const w=window as any;w.testSenders=[];const add=RTCPeerConnection.prototype.addTransceiver;RTCPeerConnection.prototype.addTransceiver=function(...args){const t=add.apply(this,args);w.testSenders.push(t.sender);return t;};});
   await p.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
   await p.route('**/join-token',async r=>{const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:r.request().postData()});await r.fulfill({status:response.status,contentType:'application/json',body:await response.text()});});
   await p.goto(demoOrigin);
   await p.evaluate((i)=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),dest=ctx.createMediaStreamDestination();gain.gain.value=[.04,.08,.16,.01][i]??0;osc.connect(gain).connect(dest);osc.start();(window as any).speakerGain=gain;(window as any).speakerContext=ctx;navigator.mediaDevices.getUserMedia=async()=>{await ctx.resume();return dest.stream;};},i);
   return p;
  };
  pages.push(...await Promise.all([0,1,2,3,4].map(setUp)));
  const joinPage=async(p:Page,i:number)=>{
   await p.locator('#room').fill(room);await p.locator('#subject').fill('speaker-'+i);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');if(i<4){await p.evaluate(()=>{const b=document.createElement('button');b.id='start-speaker';b.textContent='Start speaker';b.onclick=()=>{void (window as any).speakerContext.resume();};document.body.append(b);});await p.locator('#start-speaker').click();await expect.poll(()=>p.evaluate(()=>(window as any).speakerContext.state)).toBe('running');await p.locator('#mic').click();}
  };
  for(let i=0;i<5;i++)await joinPage(pages[i],i);
  const receiver=pages[4];const sample=()=>receiver.evaluate(async()=>(window as any).finch.inboundStats());
  const ids=await Promise.all(pages.slice(0,4).map(p=>p.evaluate(async()=>(await (window as any).finch.mediaInventory()).producers[0].id)));
  await expect.poll(async()=>(await sample()).filter((s:any)=>s.bytesReceived>0).length,{intervals:[50]}).toBe(3);
  await expect.poll(async()=>(await sample()).some((s:any)=>s.producerId===ids[3])).toBe(false);
  console.log('SPEAKER_IDS',ids);
  // A short quiet window (two 250ms speaker-selection frames) is enough to prove
  // the quiet fourth microphone was never requested before the loud switch.
  await receiver.waitForTimeout(600);
  expect(consumeAttempts.includes(ids[3])).toBe(false);
  const began=loudAt=Date.now();await pages[3].evaluate(()=>{(window as any).speakerGain.gain.value=.8;});
  await expect.poll(async()=>(await sample()).some((s:any)=>s.producerId===ids[3]&&s.bytesReceived>0),{timeout:1000,intervals:[25]}).toBe(true);
  const switchMs=Date.now()-began;console.log('SPEAKER_SWITCH_MS',switchMs);expect(switchMs).toBeLessThan(1000);
  const quietBegan=Date.now();
  await pages[3].evaluate(async()=>{(window as any).speakerGain.gain.value=0;const s=(window as any).testSenders.find((s:RTCRtpSender)=>s.track?.kind==='audio');(window as any).detachedAudio={sender:s,track:s.track};await s.replaceTrack(null);});
  await expect.poll(async()=>(await sample()).some((s:any)=>s.producerId===ids[0]&&s.bytesReceived>0),{timeout:1000,intervals:[25]}).toBe(true);
  const quietSwitchMs=Date.now()-quietBegan;console.log('QUIETER_SPEAKER_SWITCH_MS',quietSwitchMs);expect(quietSwitchMs).toBeLessThan(1000);
  console.log('SPEAKER_TIMING_PROOF',JSON.stringify({fullHealth,diagnosticDelayMs,began,switchMs,quietSwitchMs,evidenceMs,signal}));
  // Focused distribution runs keep the same setup, switches and latency budget.
  if(process.env.SPEAKER_TIMING_ONLY==='1')return;
  // The warm pool is already present; wait for its third Consumer instead of a
  // fixed 5s settle, then keep a short quiet window for a delayed deselect
  // repair to surface before asserting that none occurred.
  await expect.poll(async()=>(await receiver.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.length,{timeout:3000,intervals:[50]}).toBe(3);
  await receiver.waitForTimeout(1500);
  const report=JSON.parse(await receiver.evaluate(async()=>(window as any).finch.exportDiagnostics()));
  expect(report.recovery.filter((e:any)=>e.action==='recreate_consumer')).toHaveLength(0);
  expect((await receiver.evaluate(async()=>(window as any).finch.mediaInventory())).consumers).toHaveLength(3);
  const chosen=(await sample()).find((s:any)=>s.producerId===ids[0]);
  await Promise.all(pages.slice(0,4).map(p=>p.evaluate(()=>{(window as any).speakerGain.gain.value=0;})));
  await expect.poll(async()=>(await receiver.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.filter((c:any)=>c.paused).length,{timeout:3000}).toBe(3);
  const warmIds=(await receiver.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.map((c:any)=>c.id).sort();
  await receiver.evaluate(async()=>(window as any).finch.setReceiverDemand(1,{visible:[]}));
  expect((await receiver.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.map((c:any)=>c.id).sort()).toEqual(warmIds);
  await pages[3].evaluate(async()=>{const w=window as any;w.speakerGain.gain.value=.8;await w.detachedAudio.sender.replaceTrack(w.detachedAudio.track);});
  await expect.poll(async()=>(await sample()).some((s:any)=>s.producerId===ids[3]&&s.bytesReceived>0),{timeout:1000,intervals:[25]}).toBe(true);
  const pool=await receiver.evaluate(async()=>(window as any).finch.mediaInventory());
  expect(pool.consumers).toHaveLength(3);expect(pool.consumers.filter((c:any)=>c.paused)).toHaveLength(2);
  console.log('WARM_POOL_AFTER_NEW_SPEAKER',JSON.stringify(pool.consumers));
  expect((await sample()).find((s:any)=>s.producerId===ids[0]).consumerId).toBe(chosen.consumerId);
  const frozenChosen=(await sample()).find((s:any)=>s.producerId===ids[0]);
  await pages[0].evaluate(()=>{(window as any).speakerGain.gain.value=.8;});
  await expect.poll(async()=>{const c=(await sample()).find((s:any)=>s.producerId===ids[0]);return c?.consumerId===chosen.consumerId&&c.bytesReceived>frozenChosen.bytesReceived;},{timeout:2500,intervals:[25]}).toBe(true);
  console.log('WARM_POOL_REUSED',chosen.consumerId);
  const beforeOther=(await pages[1].evaluate(async()=>(window as any).finch.inboundStats())).find((s:any)=>s.producerId===ids[0]);
  const affected=(await sample()).find((s:any)=>s.producerId===ids[0]);
  await receiver.evaluate(()=>{const w=window as any;let revision=1;w.demandChurnErrors=[];w.demandChurn=setInterval(()=>{void w.finch.setReceiverDemand(++revision,{visible:[]}).catch((e:any)=>w.demandChurnErrors.push(e.code));},250);});
  const repairBegan=Date.now();pauseAudio(affected.consumerId);
  await expect.poll(async()=>(await sample()).some((s:any)=>s.producerId===ids[0]&&s.consumerId!==affected.consumerId&&s.bytesReceived>0),{timeout:10000}).toBe(true);
  await receiver.evaluate(()=>clearInterval((window as any).demandChurn));
  expect(await receiver.evaluate(()=>(window as any).demandChurnErrors)).toEqual([]);
  const afterOther=(await pages[1].evaluate(async()=>(window as any).finch.inboundStats())).find((s:any)=>s.producerId===ids[0]);
  expect(afterOther.consumerId).toBe(beforeOther.consumerId);expect(afterOther.bytesReceived).toBeGreaterThan(beforeOther.bytesReceived);
  console.log('AUDIO_REPAIR_DURING_VIDEO_DEMAND_MS',Date.now()-repairBegan);


 }catch(error){console.log('SPEAKER_TIMING_FAILURE',JSON.stringify({fullHealth,diagnosticDelayMs,loudAt,evidenceMs,signal}));console.log('SPEAKER_FAILURE',JSON.stringify(await Promise.all(pages.map(p=>p.evaluate(async()=>({context:(window as any).speakerContext?.state,gain:(window as any).speakerGain?.gain.value,report:JSON.parse(await (window as any).finch.exportDiagnostics())}))))));throw error;}finally{closing=true;try{await context.close();}finally{try{await app.close();}finally{restoreTurn();}}}
});
