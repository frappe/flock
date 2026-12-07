import {gatewayOrigin,signalUrl} from './stack-urls';
import {test,expect,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
// This file's six-person timing test is already CPU-heavy; keep its three
// cases in one worker so they do not starve each other on a shared runner.
test('host, three members and two guests: fenced lobby, admission, denial and live cohost',async({browser})=>{
 test.setTimeout(120000);
 const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
 const room='browser-lobby-'+crypto.randomUUID(),context=await browser.newContext(),pages:Page[]=[];
 const snap=(p:Page)=>p.evaluate(()=>(window as any).finch.getSnapshot());
 async function join(subject:string,role:string){
  const response=await fetch(gatewayOrigin+'/v1/grants',{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify({room,subject,role,display_name:subject,...role==='host'?{meeting_type:'restricted'}:{}})});
  const grant=await response.json();expect(response.ok,grant.code).toBe(true);
  const p=await context.newPage();pages.push(p);await p.goto('http://127.0.0.1:7892');
  await p.evaluate(([grant,signal])=>{const w=window as any;w.joinError=undefined;w.joining=w.finch.join(signal,grant).catch((e:any)=>{w.joinError=e.code});},[grant,signalUrl] as const);
  await expect.poll(async()=>(await snap(p)).admission?.status,{intervals:[20]}).toBe(role==='host'?'admitted':'waiting');return p;
 }
 try{
  const host=await join('host','host');await expect.poll(async()=>(await snap(host)).state,{intervals:[20]}).toBe('joined');
  // The five lobby applicants are independent; joining them concurrently
  // removes a serial page-load/admission round-trip per participant.
  const waiters=await Promise.all([['member1','member'],['member2','member'],['member3','member'],['visitor1','guest'],['visitor2','guest']].map(([subject,role])=>join(subject,role)));
  const entries=await host.evaluate(()=>(window as any).finch.lobbySnapshot());expect(entries.waiting).toHaveLength(5);
  const denied=entries.waiting.find((e:any)=>e.subject==='visitor2');
  await host.evaluate(e=>(window as any).finch.decideLobby('deny',[e]),denied);
  await expect.poll(()=>waiters[4].evaluate(()=>(window as any).joinError)).toBe('lobby_denied');
  const stale=await host.evaluate(async e=>{try{await (window as any).finch.decideLobby('admit',[e]);return 'accepted'}catch(error:any){return error.code}},denied);expect(stale).toBe('stale_lobby');
  await host.evaluate(()=>(window as any).finch.admitAll());
  await Promise.all(waiters.slice(0,4).map(p=>expect.poll(async()=>(await snap(p)).state,{intervals:[20]}).toBe('joined')));
  const guestAction=await waiters[3].evaluate(async()=>{try{await (window as any).finch.moderateParticipant('host','ban_subject');return 'accepted'}catch(e:any){return e.code}});expect(guestAction).toBe('action_denied');
  await host.evaluate(()=>(window as any).finch.setRole('member1','cohost'));
  await expect.poll(async()=>(await snap(waiters[0])).admission?.role,{intervals:[20]}).toBe('cohost');
  const replacement=await join('visitor3','guest');await waiters[0].evaluate(()=>(window as any).finch.admitAll());await expect.poll(async()=>(await snap(replacement)).state,{intervals:[20]}).toBe('joined');
  const active=[host,...waiters.slice(0,4),replacement];
  await Promise.all(active.map(p=>p.evaluate(async()=>{await (window as any).finch.setSource('mic',true);await (window as any).finch.setSource('camera',true)})));
  await Promise.all(active.map(p=>expect.poll(()=>p.evaluate(async()=>{const rows=await (window as any).finch.inboundStats();return rows.filter((r:any)=>r.kind==='video'&&r.framesDecoded>0).length}),{timeout:15000,intervals:[50]}).toBe(5)));
  console.log('GUESTS_LOBBY_BROWSER',JSON.stringify({browser:browser.browserType().name(),participants:active.length,decodedRemoteCameras:5,denied:'terminal',stale:'rejected',promotion:'live'}));
 }finally{for(const p of pages)await p.evaluate(()=>(window as any).finch.leave()).catch(()=>{});await context.close();}
});


test('waiting survives absent host and host departure; live cohost can admit',async({browser})=>{
 test.setTimeout(60000);
 const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
 const room='absent-host-'+crypto.randomUUID(),context=await browser.newContext(),pages:Page[]=[];
 const snap=(p:Page)=>p.evaluate(()=>(window as any).finch.getSnapshot());
 async function join(subject:string,role:string){
  const grant=await(await fetch(gatewayOrigin+'/v1/grants',{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify({room,subject,role,...role==='host'?{meeting_type:'restricted'}:{}})})).json();
  const p=await context.newPage();pages.push(p);await p.goto('http://127.0.0.1:7892');
  await p.evaluate(([g,signal])=>{const w=window as any;w.joining=w.finch.join(signal,g).catch((e:any)=>w.joinError=e.code)},[grant,signalUrl] as const);
  return p;
 }
 try{
  // Establish restricted policy without a host connection.
  await fetch(gatewayOrigin+'/v1/grants',{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify({room,subject:'host',role:'host',meeting_type:'restricted'})});
  const waiter=await join('waiter','guest');
  await expect.poll(async()=>(await snap(waiter)).admission?.status,{intervals:[20]}).toBe('waiting');
  expect((await snap(waiter)).remoteTracks).toHaveLength(0);
  const host=await join('host','host');await expect.poll(async()=>(await snap(host)).state,{intervals:[20]}).toBe('joined');
  await host.evaluate(()=>(window as any).finch.admitAll());
  await expect.poll(async()=>(await snap(waiter)).state,{intervals:[20]}).toBe('joined');
  const member=await join('member','member');await expect.poll(async()=>(await snap(member)).admission?.status,{intervals:[20]}).toBe('waiting');
  await host.evaluate(()=>(window as any).finch.admitAll());await expect.poll(async()=>(await snap(member)).state,{intervals:[20]}).toBe('joined');
  await host.evaluate(()=>(window as any).finch.setRole('member','cohost'));
  const pending=await join('pending','guest');await expect.poll(async()=>(await snap(pending)).admission?.status,{intervals:[20]}).toBe('waiting');
  await host.evaluate(()=>(window as any).finch.leave());
  await member.evaluate(()=>(window as any).finch.admitAll());await expect.poll(async()=>(await snap(pending)).state,{intervals:[20]}).toBe('joined');
  await member.evaluate(()=>(window as any).finch.leave());
  const orphan=await join('orphan','guest');await expect.poll(async()=>(await snap(orphan)).admission?.status,{intervals:[20]}).toBe('waiting');
  expect((await snap(orphan)).admission.expires_at*1000).toBeGreaterThan(Date.now());
  expect((await snap(orphan)).remoteTracks).toHaveLength(0);
  console.log('ABSENT_HOST_PROOF',browser.browserType().name(),'waiting without host; cohost admits after host leaves; expiry bounded');
 }finally{for(const p of pages)await p.evaluate(()=>(window as any).finch.leave()).catch(()=>{});await context.close();}
});

test('ten six-person admissions deliver decoded video and rotating-speaker audio within budget',async({browser})=>{
 test.setTimeout(180000);
 const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
 const room='admit-timing-'+crypto.randomUUID(),context=await browser.newContext(),pages:Page[]=[],measurements:any[]=[];
 const snap=(p:Page)=>p.evaluate(()=>(window as any).finch.getSnapshot());
 async function prepare(subject:string,role:string){
  const grant=await(await fetch(gatewayOrigin+'/v1/grants',{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify({room,subject,role,...role==='host'?{meeting_type:'restricted'}:{}})})).json();
  const p=await context.newPage();pages.push(p);await p.goto('http://127.0.0.1:7892');
  await p.evaluate(()=>{
   const w=window as any,native=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices),ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain(),dest=ctx.createMediaStreamDestination();gain.gain.value=0;osc.connect(gain).connect(dest);osc.start();w.lobbyTone={ctx,gain};
   navigator.mediaDevices.getUserMedia=async constraints=>{if(constraints.audio){await ctx.resume();return dest.stream.clone()}return native(constraints)};
  });
  return {p,enter:()=>p.evaluate(([g,signal])=>{const w=window as any;w.joining=w.finch.join(signal,g).catch((e:any)=>w.joinError=e.code)},[grant,signalUrl] as const)};
 }
 try{
  const host=await prepare('host','host');await host.enter();await expect.poll(async()=>(await snap(host.p)).state,{intervals:[20]}).toBe('joined');
  const stable=[host.p];
  const members=await Promise.all([0,1,2,3].map(async i=>{const member=await prepare('member'+i,'member');await member.enter();await expect.poll(async()=>(await snap(member.p)).admission?.status,{intervals:[20]}).toBe('waiting');return member.p}));
  stable.push(...members);
  await host.p.evaluate(()=>(window as any).finch.admitAll());
  // All pages already exist; waiting for each admission and publishing its
  // sources concurrently removes a serial round-trip per participant.
  await Promise.all(stable.map(async p=>{await expect.poll(async()=>(await snap(p)).state,{intervals:[20]}).toBe('joined');await p.evaluate(async()=>{await (window as any).finch.setSource('camera',true);await (window as any).finch.setSource('mic',true)})}));
  // Each guest page load is independent of the current admission. Kick off the
  // next applicant while the current one is being admitted and observed so the
  // measured p95 still covers admission-to-media, not a serial page load.
  const guests=new Map<number,ReturnType<typeof prepare>>();
  const guest=(sample:number)=>{let prepared=guests.get(sample);if(!prepared){prepared=prepare('guest'+sample,'guest');prepared.catch(()=>{});guests.set(sample,prepared)}return prepared};
  for(let sample=0;sample<10;sample++){
   await Promise.all(stable.map((p,i)=>p.evaluate(active=>{(window as any).lobbyTone.gain.gain.value=active ? .15 : 0},i===sample%stable.length)));
   const waiter=await guest(sample);
   const previous=(await snap(host.p)).lobbyRevision??0,arrived=Date.now();await waiter.enter();
   await expect.poll(async()=>(await snap(host.p)).lobbyRevision??0,{intervals:[10],timeout:1000}).toBeGreaterThan(previous);
   const freshness=Date.now()-arrived;
   await expect.poll(async()=>(await snap(waiter.p)).admission?.status,{intervals:[10],timeout:2000}).toBe('waiting');
   // Prefetch the next applicant only after both freshness gates: a concurrent
   // page load plus its grant would starve this host page inside the 1000ms
   // lobby-revision window measured above.
   if(sample<9)void guest(sample+1);
   const entry=await host.p.evaluate(async()=>((await (window as any).finch.lobbySnapshot()).waiting)[0]);
   await host.p.evaluate(entry=>{const w=window as any,button=document.createElement('button');button.id='admit-timing';button.textContent='Admit';button.onclick=()=>{w.admitClicked=Date.now();w.finch.decideLobby('admit',[entry])};document.body.append(button)},entry);
   // Observe decoded media inside the admitted browser, independently of join state.
   await waiter.p.evaluate(()=>{
    const w=window as any;w.mediaObserved={};w.mediaObservation=(async()=>{
     const ctx=new AudioContext();await ctx.resume();const analysers=new Map<string,AnalyserNode>(),deadline=Date.now()+10000;
     try{while(Date.now()<deadline){
      const rows=await w.finch.inboundStats();
      if(!w.mediaObserved.video && rows.some((r:any)=>r.kind==='video'&&r.framesDecoded>0))w.mediaObserved.video=Date.now();
      for(const remote of w.finch.getSnapshot().remoteTracks)if(remote.track.kind==='audio'&&!analysers.has(remote.id)){const source=ctx.createMediaStreamSource(new MediaStream([remote.track])),analyser=ctx.createAnalyser();source.connect(analyser);analysers.set(remote.id,analyser)}
      for(const analyser of analysers.values()){const data=new Float32Array(analyser.fftSize);analyser.getFloatTimeDomainData(data);if(!w.mediaObserved.audio&&data.some(v=>Math.abs(v)>.005))w.mediaObserved.audio=Date.now()}
      if(w.mediaObserved.video&&w.mediaObserved.audio)return;
      await new Promise(r=>setTimeout(r,10));
     }}finally{await ctx.close()}
    })();
   });
   await host.p.locator('#admit-timing').click();
   const clicked=await host.p.evaluate(()=>(window as any).admitClicked);
   await waiter.p.evaluate(()=>(window as any).mediaObservation);
   const observed=await waiter.p.evaluate(()=>(window as any).mediaObserved);
   expect(observed.video,'first decoded video').toBeTruthy();expect(observed.audio,'first real audio energy').toBeTruthy();
   measurements.push({video:observed.video-clicked,audio:observed.audio-clicked,freshness,speaker:sample%stable.length});
   console.log('ADMISSION_SAMPLE',browser.browserType().name(),JSON.stringify(measurements.at(-1)));
   await host.p.locator('#admit-timing').evaluate(e=>e.remove());await waiter.p.close();
  }
  const summary=Object.fromEntries(['video','audio','freshness'].map(key=>{const values=measurements.map(r=>r[key]).sort((a,b)=>a-b);return [key,{p50:values[4],p95:values[9],max:values[9]}]}));
  console.log('ADMISSION_TIMING',JSON.stringify({browser:browser.browserType().name(),participants:6,admissions:10,summary}));
  expect(summary.video.p95).toBeLessThan(2000);expect(summary.audio.p95).toBeLessThan(2000);expect(summary.freshness.p95).toBeLessThan(1000);
 }finally{for(const p of pages)if(!p.isClosed())await p.evaluate(()=>(window as any).finch.leave()).catch(()=>{});await context.close();}
});
