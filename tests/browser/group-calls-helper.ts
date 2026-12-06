import {observeReceiveEpochs,sampleInbound} from './progress';
import {groupNetwork,observeGroupTiming,cameraPixels,armSpeakerWaveform,speakerWaveformTime} from './group-network';
import {test,expect,type Browser,type Page} from '@playwright/test';
import {reactDemoOrigin} from './stack-urls';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
async function toggleMicrophone(page:Page){
 const button=page.getByRole('button',{name:'Microphone',exact:true});
 await expect(button).toBeEnabled({timeout:5000});
 await button.press('Enter');
}

/** Separate title and body let each spec file register the cases itself, so
 * Playwright attributes the tests to the spec rather than this module. */
export function groupCallTitle(count:number){
 return `ordinary group ${count} has per-receiver moving video and decoded audio`;
}

export function groupCallBody(count:number){
 const groupCase=async({browser}:{browser:Browser})=>{
 test.setTimeout(240000);
 const isolated:Browser[]=[];
 const launch=test.info().project.use.launchOptions??{};
 // Playwright's browser inherits the three anti-throttling flags from
 // playwright.config.ts; no extra Chromium process is needed here.
 const capture=browser;
 const context=await capture.newContext();await observeReceiveEpochs(context);await observeGroupTiming(context);const pages=[];const joins:number[]=[];
 // Related Firefox popups share serialized JSEP work. Keep the same ten-client
 // media workload while bounding synthetic clients per browser process.
 const families=[context],batch=Number(process.env.GROUP_BROWSER_BATCH??(browser.browserType().name()==='firefox'?5:0));
 console.log('GROUP_FIXTURE_LAYOUT',JSON.stringify({browser:browser.browserType().name(),count,maxParticipantsPerBrowser:batch||count,browsers:batch>0?Math.ceil(count/batch):1}));
 const room='group-'+randomUUID();let network:Awaited<ReturnType<typeof groupNetwork>>|undefined;
 const serverPid=readFileSync('.dev/server.pid','utf8').trim();
 const cpu=()=>[serverPid,...readFileSync(`/proc/${serverPid}/task/${serverPid}/children`,'utf8').trim().split(/\s+/)].filter(Boolean).map(pid=>{
  const fields=readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ');return {pid,ticks:Number(fields[11])+Number(fields[12])};
 });
 const cpuStart=cpu(),cpuAt=Date.now();
 try {
  for(let i=0;i<count;i++){
   const family=batch>0?Math.floor(i/batch):0;
   if(!families[family]){
    const person=await browser.browserType().launch({headless:true,...launch});isolated.push(person);
    const own=await person.newContext();await observeReceiveEpochs(own);await observeGroupTiming(own);families[family]=own;
   }
   const participantContext=families[family],opener=pages.find(p=>p.context()===participantContext);
   let p;if(opener){const opened=participantContext.waitForEvent('page');await opener.evaluate(()=>{let button=document.getElementById('open-group-window');if(!button){button=document.createElement('button');button.id='open-group-window';button.textContent='Open participant';button.onclick=()=>{window.open('about:blank');};document.body.append(button);}});await opener.locator('#open-group-window').click();p=await opened;}else p=await participantContext.newPage();pages.push(p);
   if(i===count-1)network=await groupNetwork(p);
   await p.addInitScript((index) => {
    const Native=WebSocket;(window as any).groupSignal=[];
    (window as any).WebSocket=class extends Native {constructor(url:string,protocols?:string|string[]){super(url,protocols);this.addEventListener('close',event=>(window as any).groupSignal.push({event:'socketClosed',data:{code:event.code,reason:event.reason}}));this.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.event==='receiverPolicy'||m.event==='receiverEvicted'||m.error)(window as any).groupSignal.push({...m,at:Date.now()});});}};
    navigator.mediaDevices.getDisplayMedia=async()=>{const c=document.createElement('canvas');c.width=640;c.height=360;const x=c.getContext('2d')!;let n=0;const timer=setInterval(()=>{x.fillStyle=n++%2?'#f06':'#06f';x.fillRect(0,0,640,360);},100);const stream=c.captureStream(10);stream.getVideoTracks()[0].addEventListener('ended',()=>clearInterval(timer));return stream;};
    navigator.mediaDevices.getUserMedia=async constraints=>{
     if(constraints.video){const canvas=document.createElement('canvas');canvas.width=160;canvas.height=120;const x=canvas.getContext('2d')!;let frame=0;const draws:number[]=[];const draw=()=>{draws.push(Date.now());if(draws.length>100)draws.shift();x.fillStyle=frame++%2?'#f06':'#06f';x.fillRect(0,0,160,120);x.fillStyle='#fff';x.fillRect(frame%120,40,30,30);};draw();const timer=setInterval(draw,100),stream=canvas.captureStream(10),track=stream.getVideoTracks()[0],stop=track.stop.bind(track);track.stop=()=>{clearInterval(timer);stop();};(window as any).groupCamera={canvas,stream,draws};return stream;}
     const w=window as any,owner=window.opener?.groupToneFactory?window.opener:window;
     if(!owner.groupToneFactory)owner.groupToneFactory=(index:number)=>{
      const master=owner.groupToneMaster??={context:new AudioContext()};const context=master.context;
      if(!master.clock){master.clock=context.createScriptProcessor(512,1,1);master.clock.onaudioprocess=(event:AudioProcessingEvent)=>event.outputBuffer.getChannelData(0).fill(0);master.clock.connect(context.destination);}
      const oscillator=context.createOscillator(),gain=context.createGain(),destination=context.createMediaStreamDestination();oscillator.frequency.value=300+index*30;gain.gain.value=[.8,.4,.2,.08][index]??.001;
      oscillator.connect(gain).connect(destination);gain.connect(master.clock);oscillator.start();
      const stream=destination.stream,track=stream.getAudioTracks()[0],stop=track.stop.bind(track);let stopped=false;
      track.stop=()=>{if(stopped)return;stopped=true;oscillator.stop();gain.disconnect();stop();};
      return {context,gain,oscillator,destination,stream};
     };
     w.groupAudio=owner.groupToneFactory(index);await w.groupAudio.context.resume();return w.groupAudio.stream;
    };
   },i);
   await p.goto(reactDemoOrigin);
   await p.evaluate(()=>{const w=window as any,join=w.finch.join.bind(w.finch);w.finch.join=async(...args:any[])=>{w.groupJoinResult=undefined;try{await join(...args);w.groupJoinResult={ok:true,at:Date.now()};}catch(error:any){w.groupJoinResult={ok:false,code:error.code};throw error;}};w.groupErrors=[];let last:unknown;w.finch.subscribe(()=>{const error=w.finch.getSnapshot().error;if(error&&error!==last){last=error;w.groupErrors.push({name:error.name,code:error.code,message:error.message});}});});
   await p.locator('#room').fill(room);await p.locator('#subject').fill('group-'+i);
   const began=Date.now();await p.locator('#join').click();await expect.poll(()=>p.evaluate(()=>(window as any).groupJoinResult?.ok),{timeout:4000}).toBe(true);await expect(p.getByLabel('Connection state')).toHaveText('joined');joins.push((await p.evaluate(()=>(window as any).groupJoinResult.at))-began);expect(joins.at(-1)).toBeLessThan(3000);
   if(i<4||i===count-1){await toggleMicrophone(p);await expect.poll(()=>p.evaluate(()=>!!(window as any).finch.getSnapshot().localTracks.mic)).toBe(true);}
   const cameraAt=Date.now();
   await p.getByRole('button',{name:'Camera',exact:true}).click({timeout:5000});
   try{await expect.poll(()=>p.evaluate(()=>!!(window as any).finch.getSnapshot().localTracks.camera)).toBe(true);}
   finally{console.log('GROUP_CAMERA_TIMING',JSON.stringify({count,participant:i,ms:Date.now()-cameraAt,details:await p.evaluate(()=>({trace:(window as any).groupTrace,draws:(window as any).groupCamera?.draws,errors:(window as any).groupErrors,hostVisibility:document.visibilityState})),host:{cpuPressure:readFileSync('/proc/pressure/cpu','utf8'),memoryPressure:readFileSync('/proc/pressure/memory','utf8')}}));}
   console.log('GROUP_JOIN',JSON.stringify({count,participant:i,ms:joins.at(-1)}));
  }
  await Promise.all(pages.map(p=>expect.poll(()=>p.evaluate(()=>(window as any).finch.getSnapshot().participants.length)).toBe(count)));
  const microphoneIds=await Promise.all(pages.map((_,i)=>i>=4&&i!==count-1?null:pages[i===0?1:0].evaluate(i=>{const s=(window as any).finch.getSnapshot(),connection=s.participants.find((p:any)=>p.subject==='group-'+i).connection;return s.publications.find((p:any)=>p.connection===connection&&p.source==='mic').id;},i)));
  console.log('GROUP_CAPTURE_CADENCE',JSON.stringify(await Promise.all(pages.map(p=>p.evaluate(()=>{
   const w=window as any,s=w.finch.getSnapshot(),subject=(document.querySelector('#subject') as HTMLInputElement)?.value;
   const connection=s.participants.find((p:any)=>p.subject===subject)?.connection;
   return {subject,producerId:s.publications.find((p:any)=>p.connection===connection&&p.source==='camera')?.id,visibility:document.visibilityState,
    clock:w.groupCamera?.clock??'timer',draws:w.groupCamera?.draws,ownAudioContext:w.groupToneMaster?.context.state};
  })))));
  // Observe receivers in bounded batches. Running all ten loops at once used to
  // starve one peer's VP8 decoder/encoder on a four-vCPU runner: every page
  // polled stats and drew canvases simultaneously, and the last video track
  // never reached its decoded frame. Three at a time still overlaps the work
  // (~3x faster than serial) without slamming every renderer at once.
  const rows=[];
  for(let batchStart=0;batchStart<pages.length;batchStart+=3){
   rows.push(...await Promise.all(pages.slice(batchStart,batchStart+3).map(async(p,batchOffset)=>{
    const receiver=batchStart+batchOffset;
    const videoCount=Math.min(16,count-1),audioCount=Math.min(3,count-1);
    const stats=()=>sampleInbound(p);
    // Unsettled observation is unknown, not a failed progression window. Keep
    // the existing setup/stability deadlines; never retry a stable flat window.
    const observed=async()=>{try{return await stats();}catch(error){if(error instanceof Error&&error.message.includes('Native receive stats did not settle within 1500ms')){console.log('GROUP_STATS_PENDING',JSON.stringify({count,receiver,at:Date.now()}));return undefined;}throw error;}};
    let initial:Awaited<ReturnType<typeof sampleInbound>>|undefined;
    // The last cameras can take longer to produce a decodable frame while the
    // shard's other worker is still busy. Passing media still returns at once;
    // this only bounds the wait. The settle budget inside `sampleInbound` is
    // page-side (1500ms), so a starved renderer reports "unknown" instead of
    // progress; the larger group gets a longer bound so a transiently starved
    // decoder can still finish once its CPU neighbour is done.
    const decodeTimeout=count>=10?90000:60000;
    await expect.poll(async()=>{const s=await observed();if(!s)return -1;initial=s;return s.filter((r:any)=>r.kind==='video'&&r.framesDecoded>0).length;},{timeout:decodeTimeout}).toBe(videoCount);
    let before=initial!,after=before,hasBefore=true;
    const deadline=Date.now()+10000;
    // Keep the fast 250ms cadence, but accept a window only once every expected
    // track has genuinely advanced in it. A just-attached video can send its
    // first frame and then pause before the next slice; requiring progress in
    // exactly one 250ms window was a race, and the caller's progression
    // assertions still run once on the accepted window.
    const progressed=(from:any[],to:any[],kind:'video'|'audio')=>to.filter((r:any)=>r.kind===kind&&from.some((b:any)=>b.producerId===r.producerId&&b.consumerId===r.consumerId&&b.receiveEpoch===r.receiveEpoch&&(kind==='video'?r.framesDecoded>b.framesDecoded:r.totalAudioEnergy>b.totalAudioEnergy))).length;
    for(;;){
     await p.waitForTimeout(250);const candidate=await observed();
     if(Date.now()>deadline)throw Error('No stable receive epoch for measurement');
     if(!candidate){hasBefore=false;continue;}
     after=candidate;
     if(hasBefore&&after.length===before.length&&after.every((a:any)=>before.some((b:any)=>a.producerId===b.producerId&&a.consumerId===b.consumerId&&a.receiveEpoch===b.receiveEpoch))&&progressed(before,after,'video')>=videoCount&&progressed(before,after,'audio')>=audioCount)break;
     before=after;hasBefore=true;
    }
    const video=after.filter((r:any)=>r.kind==='video'&&before.some((b:any)=>b.producerId===r.producerId&&r.framesDecoded>b.framesDecoded));
    const audio=after.filter((r:any)=>r.kind==='audio'&&before.some((b:any)=>b.producerId===r.producerId&&r.totalAudioEnergy>b.totalAudioEnergy));
    console.log('GROUP_RECEIVER',JSON.stringify({count,receiver,before,after,host:{cpuPressure:readFileSync('/proc/pressure/cpu','utf8'),memoryPressure:readFileSync('/proc/pressure/memory','utf8')}}));
    if(video.length!==videoCount)console.log('GROUP_CAPTURE_PLATEAU',JSON.stringify(await Promise.all(pages.map(p=>p.evaluate(()=>({subject:(document.querySelector('#subject') as HTMLInputElement)?.value,visibility:document.visibilityState,draws:(window as any).groupCamera?.draws,track:(window as any).groupCamera?.stream.getVideoTracks()[0]?.readyState,outbound:[...(window as any).nativeOutboundReports.values()]}))))));
    expect(video.length,`receiver ${receiver} video`).toBe(videoCount);
    expect(audio.length,`receiver ${receiver} audio`).toBe(audioCount);
    expect(audio.map((r:any)=>r.producerId).sort(),`receiver ${receiver} expected speakers`).toEqual(microphoneIds.filter((id,i)=>id&&i!==receiver).slice(0,3).sort());
    const pixels=await cameraPixels(p,videoCount);for(const row of pixels){expect(row.width).toBeGreaterThan(0);expect(row.height).toBeGreaterThan(0);expect(row.paused).toBe(false);expect(row.uniqueFrames,`receiver ${receiver} camera ${row.producerId}`).toBeGreaterThan(1);}
    const seconds=(after[0].observation.wall-before[0].observation.wall)/1000;
    const bitrate=after.reduce((sum:number,r:any)=>sum+Math.max(0,r.bytesReceived-(before.find((b:any)=>b.producerId===r.producerId)?.bytesReceived??r.bytesReceived))*8,0)/seconds;
    return {receiver,video:video.length,audio:audio.length,bitrate,pixels,stats:after};
   })));
  }
  console.log('GROUP_RESULT',JSON.stringify({cpu:cpu().map(row=>({pid:row.pid,percent:100*(row.ticks-(cpuStart.find(r=>r.pid===row.pid)?.ticks??row.ticks))/(Date.now()-cpuAt)*10})),browser:browser.browserType().name(),count,joins,microphoneIds,receivers:rows}));
  // Promote a previously quiet publisher, then require its decoded audio at
  // every other receiver inside the speaker-selection budget.
  const promoted=count-1;
  // Use the complete pre-promotion sample, so speaker SDP cannot silently
  // shrink the baseline. Only the departing camera may acquire a new Consumer.
  const departingCamera=await pages[1].evaluate(()=>{const s=(window as any).finch.getSnapshot(),connection=s.participants.find((p:any)=>p.subject==='group-'+(s.participants.length-1)).connection;return s.publications.find((p:any)=>p.connection===connection&&p.source==='camera').id;});
  const unaffectedBefore=rows[1].stats.filter((r:any)=>r.kind==='video'&&r.producerId!==departingCamera);
  expect(unaffectedBefore).toHaveLength(count-2);

  let promotedId=microphoneIds[promoted]!,switchAt=0;
  let switches:{receiver:number;ms:number|null}[]=[];
  const measured:{receiver:number;ms:number|null}[][]=[];
  for(let run=0;run<Number(process.env.GROUP_SPEAKER_RUNS??1);run++){
   if(run){
    // Each repetition is a new publication: every remote consumer is cold.
    await toggleMicrophone(pages[promoted]);
    await expect.poll(()=>pages[0].evaluate(id=>(window as any).finch.getSnapshot().publications.some((p:any)=>p.id===id),promotedId)).toBe(false);
    await toggleMicrophone(pages[promoted]);
    await expect.poll(()=>pages[promoted].evaluate(()=>!!(window as any).finch.getSnapshot().localTracks.mic)).toBe(true);
    promotedId=await pages[0].evaluate(()=>{const s=(window as any).finch.getSnapshot(),c=s.participants.find((p:any)=>p.subject==='group-'+(s.participants.length-1)).connection;return s.publications.find((p:any)=>p.connection===c&&p.source==='mic')?.id;});
    expect(promotedId).toBeTruthy();
    await pages[0].waitForTimeout(1000);
   }
   await Promise.all(pages.slice(0,-1).map(p=>armSpeakerWaveform(p,promotedId)));
   switchAt=Date.now();await pages[promoted].evaluate(()=>{(window as any).groupAudio.gain.gain.value=.95;});
   switches=await Promise.all(pages.slice(0,-1).map(async(p,receiver)=>{const at=await speakerWaveformTime(p);return {receiver,ms:at===null?null:at-switchAt};}));
   measured.push(switches);
   console.log('GROUP_SWITCH_DIAGNOSTIC',JSON.stringify({count,run,switchAt,switches,traces:await Promise.all(pages.map(p=>p.evaluate(()=>({trace:(window as any).groupTrace,probe:(window as any).groupSpeakerProbe}))))}));
  }
  if(process.env.GROUP_SPEAKER_RUNS){
   const values=measured.flat().map(r=>r.ms).filter((n):n is number=>n!==null).sort((a,b)=>a-b);
   const percentile=(q:number)=>values[Math.ceil(values.length*q)-1];
   const summary={browser:browser.browserType().name(),count,runs:measured.length,samples:values.length,p50:percentile(.5),p95:percentile(.95),max:values.at(-1)};
   console.log('GROUP_SWITCH_SUMMARY',JSON.stringify(summary));
   if(measured.length>=30)expect(summary.p95).toBeLessThan(800);
   for(const sample of measured)for(const row of sample){expect(row.ms).not.toBeNull();expect(row.ms!).toBeLessThan(1000);}
   return;
  }
  // Leave/rejoin one member. The other members retain their existing paths.
  const target=pages.at(-1)!,observer=pages[0];
  await target.getByRole('button',{name:'Leave',exact:true}).click();
  await Promise.all(pages.slice(0,-1).map(p=>expect.poll(()=>p.evaluate(()=>(window as any).finch.getSnapshot().participants.length)).toBe(count-1)));
  const rejoinAt=Date.now();await target.getByRole('button',{name:'Join',exact:true}).click();await expect.poll(()=>target.evaluate(()=>(window as any).groupJoinResult?.ok),{timeout:4000}).toBe(true);await expect(target.getByLabel('Connection state')).toHaveText('joined');
  await target.getByRole('button',{name:'Microphone',exact:true}).click();await target.getByRole('button',{name:'Camera',exact:true}).click();
  await expect.poll(async()=>(await sampleInbound(target)).filter((r:any)=>r.kind==='video'&&r.framesDecoded>0).length,{timeout:Math.max(1,10000-(Date.now()-rejoinAt))}).toBe(count-1);
  await Promise.all(pages.map(p=>expect.poll(()=>p.evaluate(()=>(window as any).finch.getSnapshot().participants.length)).toBe(count)));
  const rejoinMs=Date.now()-rejoinAt;expect(rejoinMs).toBeLessThan(10000);
  const unaffectedAfter=await sampleInbound(pages[1],unaffectedBefore.map((r:any)=>r.producerId));
  for(const r of unaffectedBefore){const after=unaffectedAfter.find((a:any)=>a.producerId===r.producerId);expect(after,`retained video ${r.producerId}`).toBeTruthy();expect(after.consumerId).toBe(r.consumerId);}
  // Drop both real UDP directions for this member only, retaining WebSocket.
  await expect.poll(()=>target.evaluate(()=>!!(window as any).finch.getSnapshot().localTracks.camera)).toBe(true);
  await expect.poll(()=>observer.evaluate(()=>(window as any).finch.getSnapshot().publications.filter((p:any)=>p.source==='camera').length)).toBe(count-1);
  const targetConnection=await observer.evaluate(()=>(window as any).finch.getSnapshot().participants.find((p:any)=>p.subject==='group-'+((window as any).finch.getSnapshot().participants.length-1)).connection);
  const targetCameraId=await observer.evaluate(connection=>(window as any).finch.getSnapshot().publications.find((p:any)=>p.connection===connection&&p.source==='camera').id,targetConnection);
  const baseline=await sampleInbound(target),otherBefore=await sampleInbound(observer),dropAt=Date.now();network!.state.drop=true;
  await target.waitForTimeout(3000);network!.state.drop=false;
  expect(network!.state.droppedUp).toBeGreaterThan(0);expect(network!.state.droppedDown).toBeGreaterThan(0);
  await expect.poll(async()=>{const before=await sampleInbound(target);await target.waitForTimeout(250);const after=await sampleInbound(target);return baseline.every((source:any)=>after.some((r:any)=>r.producerId===source.producerId&&before.some((b:any)=>b.producerId===r.producerId&&b.consumerId===r.consumerId&&b.receiveEpoch===r.receiveEpoch&&(r.kind==='video'?r.framesDecoded>b.framesDecoded:r.totalAudioEnergy>b.totalAudioEnergy))));},{timeout:Math.max(1,10000-(Date.now()-dropAt)),intervals:[100]}).toBe(true);
  const recoveryMs=Date.now()-dropAt;expect(recoveryMs).toBeLessThan(10000);
  const otherAfter=await sampleInbound(observer);
  for(const before of otherBefore.filter((r:any)=>r.kind==='video'&&r.producerId!==targetCameraId)){const after=otherAfter.find((r:any)=>r.producerId===before.producerId);expect(after.consumerId).toBe(before.consumerId);expect(after.framesDecoded).toBeGreaterThan(before.framesDecoded);}
  await observer.getByRole('button',{name:'Screen share',exact:true}).click();
  await expect.poll(()=>observer.evaluate(()=>!!(window as any).finch.getSnapshot().localTracks.screen)).toBe(true);
  const screenRows=await Promise.all(pages.slice(1).map(async(p,receiver)=>{
   await expect.poll(async()=>(await sampleInbound(p)).filter((r:any)=>r.kind==='video'&&r.framesDecoded>0).length).toBe(count);
   const screenId=await p.evaluate(()=>(window as any).finch.getSnapshot().publications.find((p:any)=>p.source==='screen').id);
   const before=(await sampleInbound(p)).find((r:any)=>r.producerId===screenId);await p.waitForTimeout(500);const after=(await sampleInbound(p)).find((r:any)=>r.producerId===screenId);
   expect(after.framesDecoded).toBeGreaterThan(before.framesDecoded);return {receiver:receiver+1,screenId,before:before.framesDecoded,after:after.framesDecoded};
  }));
  console.log('GROUP_FAULT_RESULT',JSON.stringify({count,browser:browser.browserType().name(),switches,rejoinMs,recoveryMs,screenRows,network:network!.state}));
  for(const row of switches){expect(row.ms).not.toBeNull();expect(row.ms!).toBeLessThan(1000);}

 }catch(error){for(const [receiver,p] of pages.entries())console.error('GROUP_FAILURE',JSON.stringify({count,receiver,snapshot:await p.evaluate(async()=>({snapshot:(window as any).finch?.getSnapshot(),errors:(window as any).groupErrors,waveError:(window as any).groupWaveError,probe:(window as any).groupSpeakerProbe,trace:(window as any).groupTrace,signal:(window as any).groupSignal,audioContext:(window as any).groupAudio?.context.state,sourceEndedAt:(window as any).groupSourceEndedAt,sourceActive:(window as any).groupAudio?.stream.active,sourceTime:(window as any).groupAudio?.context.currentTime,peers:((window as any).groupPeers??[]).map((pc:RTCPeerConnection)=>({connection:pc.connectionState,ice:pc.iceConnectionState,signaling:pc.signalingState,senders:pc.getSenders().map(s=>({kind:s.track?.kind,live:s.track?.readyState,muted:s.track?.muted,enabled:s.track?.enabled,encodings:s.getParameters().encodings}))})),rtc:await Promise.race([Promise.all(((window as any).groupPeers??[]).map(async(pc:RTCPeerConnection)=>[...(await pc.getStats()).values()].filter(r=>['inbound-rtp','outbound-rtp','remote-inbound-rtp','transport'].includes(r.type))).map((p:Promise<any>)=>p.catch(()=>[]))),new Promise(r=>setTimeout(()=>r('stats_timeout'),1500))]),capture:{draws:(window as any).groupCamera?.draws,track:(window as any).groupCamera?.stream.getVideoTracks()[0]?.readyState,visibility:document.visibilityState},native:[...((window as any).nativeProgressReports?.entries()??[])],outbound:[...((window as any).nativeOutboundReports?.entries()??[])],audioElements:[...document.querySelectorAll('video,audio')].filter((e:any)=>e.srcObject?.getAudioTracks().length).map((e:any)=>({paused:e.paused,muted:e.muted,ready:e.readyState,enabled:e.srcObject.getAudioTracks()[0].enabled}))})).catch(()=>null)}));throw error;}finally{for(const p of pages)await p.getByRole('button',{name:'Leave',exact:true}).click({timeout:1000}).catch(()=>{});await context.close();for(const own of isolated)await own.close();network?.close();}
};
 return groupCase;
}

/** Optional GROUP_SIZES override; each spec file registers only its own sizes. */
export function groupCallSizes(){
 return (process.env.GROUP_SIZES??'3,6,10').split(',').map(Number);
}
