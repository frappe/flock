import {test,expect} from '@playwright/test';
import {open} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {progressUntil,observeReceiveEpochs,expectMediaProgress,sampleInbound} from './progress';
import {advancedFrom,delay,pollAdvanced} from './progress-wait';

test.describe.configure({mode:'parallel'});

for(const scenario of ['stopped','encoder','never','missing','brief','post-pause','post-pause-relay','transport','permanent'])test(`video sender ${scenario}: bounded repair and exact unaffected progression`,async({browser})=>{
 const forcedRelay=scenario==='post-pause-relay';
 const firefox=browser.browserType().name()==='firefox';
 // Coturn's error responses are recorded by the isolated fixture with verbose
 // protocol logging. Firefox does not reliably expose TURN 486 via DOM events.
 const turnProtocolLog=process.env.TEST_TURN_PROTOCOL_LOG;
 test.skip(forcedRelay&&(!firefox||!turnProtocolLog),'requires Firefox and the fixture coturn protocol log');
 const mode=forcedRelay?'post-pause':scenario;
 test.setTimeout(90000);
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 await observeReceiveEpochs(context);
 const a=await context.newPage(),b=await context.newPage();let hideSourceStats=false,hideIngress=false;const layers:any[]=[];
 await a.routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();server.onMessage(raw=>{const m=JSON.parse(String(raw));if(m.event==='consumerLayers')layers.push({at:Date.now(),peer:'a',...m.data});if((hideSourceStats||hideIngress)&&m.result?.observedAt)for(const p of m.result.producers)if(p.connection===m.result.connection&&p.kind==='video')p.stats=[];socket.send(JSON.stringify(m));});});
 await b.routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();server.onMessage(raw=>{const m=JSON.parse(String(raw));if(m.event==='consumerLayers')layers.push({at:Date.now(),peer:'b',...m.data});socket.send(raw);});});
 const turnLog=forcedRelay?await open(turnProtocolLog!,'r'):undefined;
 try{
  const turnLogStart=turnLog?(await turnLog.stat()).size:0;
  await a.addInitScript(({mode,firefox})=>{
   const w=window as any;w.senders=[];w.blockVideo=mode==='never';
   const owners=new WeakMap<RTCRtpSender,RTCPeerConnection>();w.senderOwners=owners;let first:RTCPeerConnection|undefined;
   const stats=RTCRtpSender.prototype.getStats;
   RTCRtpSender.prototype.getStats=async function(){if(w.hideSourceStats&&this.track?.kind==='video')return new Map() as any;const report=await stats.call(this);return w.counterOffset&&this.track?.kind==='video'?new Map([...report].map(([id,r]:[string,any])=>[id,r.type==='outbound-rtp'?{...r,packetsSent:r.packetsSent+1000000}:r])):report;};
   const replace=RTCRtpSender.prototype.replaceTrack;
   RTCRtpSender.prototype.replaceTrack=function(track){if(mode==='never'&&track)w.blockVideo=false;return replace.call(this,w.blockVideo&&track?.kind==='video'&&(mode==='permanent'||owners.get(this)===first)?null:track);};
   const local=RTCPeerConnection.prototype.setLocalDescription;
   RTCPeerConnection.prototype.setLocalDescription=async function(...args){
    await local.apply(this,args);
    if(this.getSenders().some(s=>s.track?.kind==='video')&&!w.hasFault&&(!first||first.connectionState==='closed'))first=this;
    if(w.blockVideo&&(mode==='permanent'||this===first))for(const sender of this.getSenders())if(sender.track?.kind==='video'){
      w.hasFault=true;
      if(firefox){const params=sender.getParameters();params.encodings.forEach(e=>e.active=false);await sender.setParameters(params);}else await replace.call(sender,null);if(!w.impairedAt)w.impairedAt=Date.now();
    }
   };
   const add=RTCPeerConnection.prototype.addTransceiver;
   RTCPeerConnection.prototype.addTransceiver=function(...args){const result=add.apply(this,args);w.senders.push(result.sender);owners.set(result.sender,this);return result;};
   const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
   navigator.mediaDevices.getUserMedia=async options=>{
    if(!options?.video)return original(options);
    const canvas=document.createElement('canvas');canvas.width=160;canvas.height=120;const c=canvas.getContext('2d')!;let n=0;w.staticVideo=false;
    setInterval(()=>{if(!w.staticVideo){n=(n+7)%256;c.fillStyle=`rgb(${n},${255-n},0)`;c.fillRect(0,0,160,120);}},80);
    return canvas.captureStream(20);
   };
  },{mode,firefox:browser.browserType().name()==='firefox'});
  const readSendRelay=(capture:boolean)=>a.evaluate(async capture=>{
    const w=window as any;
    if(capture){
      const mic=w.senders.find((s:RTCRtpSender)=>s.track?.kind==='audio');
      w.originalSendPc=w.senderOwners.get(mic);
    }
    const pc:RTCPeerConnection|undefined=w.originalSendPc;
    if(!pc||pc.getConfiguration().iceTransportPolicy!=='relay'||!['connected','completed'].includes(pc.iceConnectionState))return null;
    const stats=await pc.getStats();
    const transport=[...stats.values()].find(row=>row.type==='transport'&&row.selectedCandidatePairId);
    const pair=transport?stats.get(transport.selectedCandidatePairId):
      [...stats.values()].find(row=>row.type==='candidate-pair'&&row.selected);
    const candidate=pair&&stats.get(pair.localCandidateId);
    return pair?.state==='succeeded'&&candidate?.candidateType==='relay'&&candidate.port?
      {port:candidate.port as number}:null;
  },capture);
  const room='sender-health-'+crypto.randomUUID();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){await p.goto(`http://127.0.0.1:${process.env.DEMO_PORT??7881}${forcedRelay?'/?ice=relay':''}`);await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();}
  const sample=sampleInbound;
  if(mode!=='never')await expect.poll(async()=> (await sample(b)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  await expect.poll(async()=> (await sample(a)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  const before=await sample(b),reverse=await sample(a);const inventory=await a.evaluate(async()=> (window as any).finch.mediaInventory());const originalSend=inventory.transports.find((t:any)=>t.direction==='send').id;const affected={...before.find((s:any)=>s.kind==='video'),producerId:inventory.producers.find((s:any)=>s.kind==='video').id},healthyAudio=before.find((s:any)=>s.kind==='audio');
  let originalRelay:number|undefined;
  if(forcedRelay){
    expect(healthyAudio.producerId).toBe(inventory.producers.find((p:any)=>p.kind==='audio').id);
    const relay=await readSendRelay(true);
    expect(relay,'original send PeerConnection selected a relay').not.toBeNull();
    originalRelay=relay!.port;
    console.log('ORIGINAL_SEND_RELAY',originalRelay);
  }
  if(mode!=="never")await a.evaluate(async()=>{(window as any).staticVideo=true;});
  await a.evaluate(async({mode,firefox})=>{const w=window as any;const sender=w.senders.find((s:RTCRtpSender)=>s.track?.kind==='video'&&w.senderOwners.get(s)?.connectionState!=='closed');if(!sender){if(mode==='never')return;throw Error('No native video sender');}w.hasFault=true;w.pauseSender=sender;w.pauseTrack=sender.track;w.counterOffset=mode==='encoder';if(firefox||mode==='encoder'||mode==='missing'){const params=sender.getParameters();params.encodings.forEach(e=>e.active=false);await sender.setParameters(params);}else await sender.replaceTrack(null);if(mode==='transport'||mode==='permanent')w.blockVideo=true;},{mode,firefox:browser.browserType().name()==='firefox'});
  const faultAt=Date.now();
  hideIngress=mode==='encoder';
  const advances=(old:any[],next:any[])=>old.every((r:any)=>{const v=next.find((v:any)=>v.producerId===r.producerId);return !!v&&v.bytesReceived>r.bytesReceived&&(r.kind!=='video'||v.framesDecoded>r.framesDecoded);});
  const unaffected=async()=>{
    const [x,y]=await Promise.all([sample(a),sample(b)]);
    if(forcedRelay)expect(y.find((s:any)=>s.kind==='audio')).toMatchObject({
      producerId:healthyAudio.producerId,consumerId:healthyAudio.consumerId,
    });
    const bOld=y.filter((s:any)=>s.kind!=='video');
    // Transport replacement needs its own observation window: the receive
    // Consumer legitimately changes identity while the old transport closes.
    // Poll for that settlement instead of sleeping a fixed second, so a path
    // that is already flowing (or already replaced) costs only one sample.
    if(mode==='transport'||mode==='permanent'){
      await pollAdvanced(
        async()=>{
          if(!advances(x,await sample(a)))return false;
          const inventory=await a.evaluate(async()=> (window as any).finch.mediaInventory());
          if(!inventory.transports.some((t:any)=>t.id===originalSend))return true;
          return advances(bOld,await sample(b));
        },
        Boolean,
        {timeoutMs:1000,intervalMs:100,label:'transport window'},
      );
      for(const [page,old] of [[a,x],[b,bOld]] as const){
        const next=await sample(page);const inventory=page===b?await a.evaluate(async()=> (window as any).finch.mediaInventory()):undefined;if(page===b&&!inventory!.transports.some((t:any)=>t.id===originalSend))continue;expect(old).toHaveLength(page===a?2:1);
        for(const r of old){const v=next.find((v:any)=>v.producerId===r.producerId)??(page===b?next.find((v:any)=>v.producerId===inventory!.producers.find((p:any)=>p.kind===r.kind)?.id):undefined);expect(v).toBeTruthy();if(v.producerId!==r.producerId){expect(v.bytesReceived).toBeGreaterThan(0);continue;}expectMediaProgress(r,v);}
      }
      return;
    }
    const [nextA,nextB]=await Promise.all([
      advancedFrom(x,()=>sample(a),advances,{label:'sender progress'}),
      advancedFrom(bOld,()=>sample(b),advances,{label:'receiver progress'}),
    ]);
    for(const [page,old,next] of [[a,x,nextA],[b,bOld,nextB]] as const){
      expect(old).toHaveLength(page===a?2:1);
      for(const r of old){const v=next.find((v:any)=>v.producerId===r.producerId);expect(v).toBeTruthy();expectMediaProgress(r,v);}
    }
  };
  if(mode!=="never"){
    // Exercise the unaffected paths for the whole detector threshold instead of
    // a fixed sample count plus an idle tail. Every iteration still asserts real
    // progression, and the window spans the full 3s detector (>=4s here).
    while(Date.now()-faultAt<4000){
      const sampledAt=Date.now();
      await unaffected();
      if(Date.now()-sampledAt<250&&Date.now()-faultAt<4000)await delay(250-(Date.now()-sampledAt));
    }
    expect(await a.evaluate(()=>(window as any).finch.mediaHealth().some((p:any)=>p.attempts>0))).toBe(false);
  }
  // Different counter origins need not share an offset. Expose one genuine
  // native counter with a deliberate observation offset, then restore SFU ingress.
  if(mode==='encoder'){const values=await a.evaluate(()=>(window as any).finch.mediaHealth());expect(values.find((p:any)=>p.id===affected.producerId).packets).toBeGreaterThan(1000000);console.log('COUNTER_ORIGIN_OFFSET_OBSERVED');hideIngress=false;await a.evaluate(()=>{(window as any).counterOffset=false;});}
  if(mode==='missing'){hideSourceStats=true;await a.evaluate(()=>{(window as any).hideSourceStats=true;});}
  await a.evaluate(async()=>{(window as any).staticVideo=false;});
  if(mode==='missing'){
    const missingAt=Date.now();
    // Negative control: no repair may fire inside the 3s detector threshold;
    // keep sampling healthy progression for >=4s rather than idling.
    while(Date.now()-missingAt<4000){
      const sampledAt=Date.now();
      await unaffected();
      if(Date.now()-sampledAt<250&&Date.now()-missingAt<4000)await delay(250-(Date.now()-sampledAt));
    }
    const health=await a.evaluate(()=>(window as any).finch.mediaHealth());
    expect(health.find((p:any)=>p.id===affected.producerId)).toMatchObject({state:'unknown',attempts:0});
    hideSourceStats=false;await a.evaluate(()=>{(window as any).hideSourceStats=false;});
  }
  const start=mode==='never'?await a.evaluate(()=>(window as any).impairedAt):Date.now();
  if(mode==='brief'){
    const paused=(await sample(b)).find((s:any)=>s.producerId===affected.producerId);
    const pausedAt=Date.now();
    await unaffected();await unaffected();
    if(Date.now()-pausedAt<1200)await delay(1200-(Date.now()-pausedAt));
    const pauseMs=Date.now()-start;
    await a.evaluate(async()=>{const w=window as any,sender=w.pauseSender as RTCRtpSender;const params=sender.getParameters();params.encodings.forEach(e=>e.active=true);await sender.setParameters(params);await sender.replaceTrack(w.pauseTrack);});
    const report=JSON.parse(await a.evaluate(async()=>(window as any).finch.exportDiagnostics()));
    console.log('SHORT_PAUSE_PROOF',JSON.stringify({pauseMs,recovery:report.recovery}));
    expect(report.recovery).toEqual([]);
    await progressUntil(5000,unaffected,async()=>(await sample(b)).some((s:any)=>s.producerId===affected.producerId&&s.consumerId===affected.consumerId&&s.framesDecoded>paused.framesDecoded));
    return;
  }
  // The flat window stays inside the detector's six-observation confidence
  // gate (3s), so it still proves a genuine stall before the repair is allowed.
  if(mode!=="never")await unaffected();const stopped=(await sample(b)).find((s:any)=>s.producerId===affected.producerId);if(mode!=="never"){await delay(1000);await unaffected();}if(mode!=="never")expect((await sample(b)).find((s:any)=>s.producerId===affected.producerId).bytesReceived).toBe(stopped.bytesReceived);
  if(mode==='permanent'){
    await progressUntil(45000,unaffected,async()=> (await a.locator('#status').textContent())?.includes('media_recovery_exhausted')??false);
    const report=JSON.parse(await a.evaluate(async()=> (window as any).finch.exportDiagnostics()));
    expect(report.recovery.map((e:any)=>e.action)).toEqual(['replace_track','restart_send_ice','republish','replace_send_transport','exhausted']);
    console.log('sender permanent give-up/observed ms',report.recovery.find((e:any)=>e.action==='exhausted').at-start,Date.now()-start);
    const count=report.recovery.length;
    const inventory=await a.evaluate(async()=> (window as any).finch.mediaInventory());const audioId=inventory.producers.find((p:any)=>p.kind==='audio').id;
    await progressUntil(15000,unaffected,async()=> (await sample(b)).some((s:any)=>s.producerId===audioId&&s.bytesReceived>0));
    for(let i=0;i<2;i++){const before=(await sample(b)).find((s:any)=>s.producerId===audioId);await unaffected();expectMediaProgress(before,(await sample(b)).find((s:any)=>s.producerId===audioId));}
    expect(JSON.parse(await a.evaluate(async()=> (window as any).finch.exportDiagnostics())).recovery).toHaveLength(count);return;
  }
  // A republish can leak one frame before the old-transport fault is reapplied.
  // Full transport recovery requires a new native send transport as well as decode.
  await progressUntil(35000,unaffected,async()=>{const rows=await sample(b);const current=await a.evaluate(async()=> (window as any).finch.mediaInventory());const expected=current.producers.find((p:any)=>p.kind==='video')?.id;if(mode==='transport'&&current.transports.some((t:any)=>t.id===originalSend))return false;return rows.some((s:any)=>s.producerId===expected&&(mode!=='transport'||s.producerId!==affected.producerId)&&s.framesDecoded>(mode==='transport'||mode==='never'?0:stopped.framesDecoded)&&s.bytesReceived>(mode==='transport'||mode==='never'?0:stopped.bytesReceived)&&(typeof stopped?.totalAudioEnergy!=='number'||s.totalAudioEnergy>stopped.totalAudioEnergy));});
  const repairMs=Date.now()-start;const report=JSON.parse(await a.evaluate(async()=> (window as any).finch.exportDiagnostics()));if(mode==='transport')console.log('SENDER_PHASE_PROOF',JSON.stringify({mode,start,repairMs,recovery:report.recovery,phases:report.recoveryPhases,layers}));if(mode==='transport')expect(repairMs).toBeLessThan(9000);const attempt=report.recovery.find((e:any)=>e.id===affected.producerId&&e.action==='replace_track');expect(attempt).toBeTruthy();if(mode==='transport')expect(report.recovery.some((e:any)=>e.action==='replace_send_transport')).toBe(true);console.log('sender',mode,'detection/repair ms',attempt.at-start,repairMs);
  // Two rounds prove sustained post-repair progression on both audio and the
  // rebuilt video without re-observing the same window a third time.
  for(let i=0;i<2;i++){const x=await sample(b);await unaffected();
   // After repair audio and the rebuilt video are both live again. Wait for
   // that progress instead of sampling once: `unaffected()` only waits on the
   // audio path while a fault is still active, so an immediate second sample
   // can still show the freshly rebuilt video at its first frame.
   const transportInventory=mode==='transport'?await a.evaluate(async()=> (window as any).finch.mediaInventory()):null;
   const y=mode==='transport'
     ?await advancedFrom(x,()=>sample(b),(before:any[],after:any[])=>transportInventory.producers.every((p:any)=>{const old=before.find((r:any)=>r.producerId===p.id);const next=after.find((r:any)=>r.producerId===p.id);return Boolean(old&&next&&next.bytesReceived>old.bytesReceived&&(p.kind!=='video'||next.framesDecoded>old.framesDecoded));}),{label:'recovered transport receiver progress',timeoutMs:3000})
     :await advancedFrom(x,()=>sample(b),advances,{label:'recovered receiver progress',timeoutMs:3000});
   if(mode==='transport'){const current=await a.evaluate(async()=> (window as any).finch.mediaInventory());for(const p of current.producers){const old=x.find((r:any)=>r.producerId===p.id),next=y.find((r:any)=>r.producerId===p.id);expect(next.bytesReceived).toBeGreaterThan(old.bytesReceived);if(p.kind==='video')expect(next.framesDecoded).toBeGreaterThan(old.framesDecoded);}continue;}expect(y.find((s:any)=>s.producerId===healthyAudio.producerId).bytesReceived).toBeGreaterThan(x.find((s:any)=>s.producerId===healthyAudio.producerId).bytesReceived);expect(y.find((s:any)=>s.kind==='video').bytesReceived).toBeGreaterThan(x.find((s:any)=>s.kind==='video').bytesReceived);}
  if(forcedRelay){
    expect(report.recovery.some((e:any)=>e.id===affected.producerId&&e.action==='restart_send_ice')).toBe(true);
    const relay=await readSendRelay(false);
    expect(relay,'original send PeerConnection selected a replacement relay').not.toBeNull();
    expect(relay!.port).not.toBe(originalRelay);
    console.log('RESTARTED_SEND_RELAY',relay!.port);
  }
  if(mode==='post-pause'){
    const count=JSON.parse(await a.evaluate(async()=>(window as any).finch.exportDiagnostics())).recovery.length;
    const before=(await sample(b)).find((s:any)=>s.kind==='video');
    const restore=a.evaluate(async()=>{
      const w=window as any;
      const sender=w.senders.find((s:RTCRtpSender)=>s.track?.kind==='video'&&w.senderOwners.get(s)?.getTransceivers().some((t:RTCRtpTransceiver)=>t.sender===s&&['sendonly','sendrecv'].includes(t.currentDirection??''))) as RTCRtpSender;
      if(!sender)throw Error('No active video sender after repair');
      const params=sender.getParameters();params.encodings.forEach(e=>e.active=false);await sender.setParameters(params);
      const at=Date.now();await new Promise(r=>setTimeout(r,2000));
      if(w.senderOwners.get(sender)?.connectionState!=='closed'){const fresh=sender.getParameters();fresh.encodings.forEach(e=>e.active=true);await sender.setParameters(fresh);}
      return Date.now()-at;
    });
    void restore.catch(()=>{});
    await unaffected();await unaffected();const pauseMs=await restore;
    const restored=forcedRelay?(await sample(b)).find((s:any)=>s.kind==='video'):before;
    expect(restored).toMatchObject({producerId:before.producerId,consumerId:before.consumerId});
    const report=JSON.parse(await a.evaluate(async()=>(window as any).finch.exportDiagnostics()));
    console.log('POST_REPAIR_PAUSE_PROOF',JSON.stringify({pauseMs,before:count,after:report.recovery.length,recovery:report.recovery}));
    expect(report.recovery).toHaveLength(count);
    await progressUntil(5000,unaffected,async()=>(await sample(b)).some((s:any)=>s.producerId===before.producerId&&s.consumerId===before.consumerId&&s.framesDecoded>restored.framesDecoded));
  }
  if(turnLog){
    const mic=(await sample(b)).find((s:any)=>s.kind==='audio');
    expectMediaProgress(healthyAudio,mic);
    const current=await a.evaluate(async()=> (window as any).finch.mediaInventory());
    expect(current.producers.find((p:any)=>p.kind==='audio').id).toBe(healthyAudio.producerId);
    expect(current.transports.find((t:any)=>t.direction==='send').id).toBe(originalSend);
    // Read only this test's window. Keep protocol log contents out of reports.
    const stream=turnLog.createReadStream({start:turnLogStart,autoClose:false});
    let successes=0,rejections=0;
    for await(const line of createInterface({input:stream,crlfDelay:Infinity})){
      if(line.includes('incoming packet ALLOCATE processed, success'))successes++;
      if(/incoming packet ALLOCATE processed, error 486\b/.test(line))rejections++;
    }
    console.log('POST_REPAIR_RELAY_PROOF',JSON.stringify({originalRelay,successes,rejections,
      micProducer:mic.producerId,micConsumer:mic.consumerId}));
    expect(successes,'fixture log recorded TURN allocations').toBeGreaterThan(0);
    expect(rejections,'TURN ALLOCATE 486 responses').toBe(0);
  }
  const after=await sample(a);expect(reverse.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived))).toBe(true);
 }catch(error){console.log('FAULT ERROR',String(error));console.log('SENDER_LAYER_PROOF',JSON.stringify({mode,layers}));console.log(await a.evaluate(async()=> (window as any).finch.exportDiagnostics()));throw error;}finally{await turnLog?.close();await context.close();}
});
