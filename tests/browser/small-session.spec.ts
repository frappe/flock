import {gatewayOrigin} from './stack-urls';
import {directIce} from './direct-ice';
import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

test('packed sessions preserve failed input, replace successfully, recover pinned room and automatically resume playback',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 if(process.env.SESSION_ICE==='direct')await directIce(context);
 await context.addInitScript(()=>{
 const w=window as any;w.captured=[];w.captureCount=0;
 const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
 navigator.mediaDevices.getUserMedia=async c=>{w.captureCount++;const stream=await gum(c);for(const track of stream.getTracks()){const stop=track.stop.bind(track);const record={track,stops:0};w.captured.push(record);track.stop=()=>{record.stops++;stop();};}return stream;};
 const Native=WebSocket;(window as any).WebSocket=class extends Native{constructor(url:string,protocols?:string|string[]){super(url,protocols);(window as any).testSocket=this;}};});
 const pages=[await context.newPage(),await context.newPage()];
 try{
  const room='session-'+randomUUID();
  for(const [i,p] of pages.entries()){
   await p.goto(`http://127.0.0.1:${7892+i}/${process.env.SESSION_ICE==='relay'?'?ice=relay':''}`);
   await p.locator('#room').fill(room);await p.locator('#subject').fill('session-'+i);await p.locator('#join').click();
   await expect(p.locator('[data-finch-meeting=joined]')).toBeVisible();
   for(const name of ['Unmute','Start video'])await p.getByRole('button',{name,exact:true}).click();
  }
  async function progress(p:typeof pages[0]){
   await expect.poll(()=>p.evaluate(async()=>{const rows=await (window as any).call.diagnostics.inboundStats();return ['mic','camera'].every(k=>rows.some((r:any)=>r.source===k&&r.bytesReceived>0&&(k==='mic'||r.framesDecoded>0)));})).toBe(true);
   const before=await p.evaluate(()=>(window as any).call.diagnostics.inboundStats());
   await expect.poll(()=>p.evaluate(async old=>{const rows=await (window as any).call.diagnostics.inboundStats();return old.every((b:any)=>rows.some((r:any)=>r.participantId===b.participantId&&r.source===b.source&&r.bytesReceived>b.bytesReceived&&(r.source==='mic'||r.framesDecoded>b.framesDecoded)));},before)).toBe(true);
   console.log('SESSION_MEDIA',browser.browserType().name(),JSON.stringify(await p.evaluate(()=>(window as any).call.diagnostics.inboundStats())));
  }
  for(const p of pages)await progress(p);
  for(const [i,p] of pages.entries()){
   const result=await p.evaluate(async()=>{
    const w=window as any,s=w.call,old=s.snapshot.mic.track;
    try{await s.mic.setDevice('missing-device-for-test');}catch{}
    return {same:s.snapshot.mic.track===old,live:old.readyState};
   });
   expect(result).toEqual({same:true,live:'live'});await progress(pages[1-i]);
   expect(await p.evaluate(async()=>{const s=(window as any).call,old=s.snapshot.mic.track;await s.mic.setDevice(old.getSettings().deviceId);return {different:s.snapshot.mic.track!==old,old:old.readyState};})).toEqual({different:true,old:'ended'});
   await progress(pages[1-i]);
   expect(await p.evaluate(async()=>{
    const s=(window as any).call,old=s.snapshot.camera.track,gum=navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Injected permission denial','NotAllowedError');};
    try{await s.camera.setDevice('denied');}catch{}finally{navigator.mediaDevices.getUserMedia=gum;}
    return s.snapshot.camera.track===old&&old.readyState==='live';
   })).toBe(true);
   const publicationFailure=await p.evaluate(async()=>{
    const s=(window as any).call,old=s.snapshot.camera.track;
    const replace=RTCRtpSender.prototype.replaceTrack;
    RTCRtpSender.prototype.replaceTrack=async function(){throw new Error('Injected native replacement failure');};
    try{await s.camera.setDevice(old.getSettings().deviceId);}catch{}finally{RTCRtpSender.prototype.replaceTrack=replace;}
    return {same:s.snapshot.camera.track===old,live:old.readyState};
   });
   expect(publicationFailure).toEqual({same:true,live:'live'});await progress(pages[1-i]);
   expect(await p.evaluate(async()=>{
    const s=(window as any).call,old=s.snapshot.mic.track;
    const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices),releases:(()=>void)[]=[];
    let requested=0,secondReady!:()=>void;const secondCaptured=new Promise<void>(r=>secondReady=r);
    navigator.mediaDevices.getUserMedia=async c=>{
     const request=requested++,held=new Promise<void>(r=>releases[request]=r),stream=await gum(c);
     if(request===0)await secondCaptured;else secondReady();
     await held;return stream;
    };
    const first=s.mic.setDevice(old.getSettings().deviceId).then(()=>false,()=>true);
    const second=s.mic.setDevice(old.getSettings().deviceId);
    while(releases.length<2)await new Promise(r=>setTimeout(r,10));
    releases[1]();await second;releases[0]();const rejected=await first;navigator.mediaDevices.getUserMedia=gum;
    return {rejected,live:s.snapshot.mic.track.readyState,old:old.readyState};
   })).toEqual({rejected:true,live:'live',old:'ended'});
   await p.evaluate(()=>{const proto=HTMLMediaElement.prototype,play=proto.play;let rejected=false;proto.play=function(){if(!this.muted&&!rejected){rejected=true;this.pause();(window as any).blockedElement=this;(window as any).blockedPlaying=false;this.addEventListener('playing',()=>{(window as any).blockedPlaying=true;},{once:true});return Promise.reject(new DOMException('Injected autoplay rejection','NotAllowedError'));}return play.call(this);};});
   const other=pages[1-i];await other.evaluate(async()=>{const {mic}=(window as any).call;await mic.disable();await mic.enable();});
   const captureCount=await p.evaluate(()=>(window as any).captureCount);
   const connections=await p.evaluate(()=>(window as any).call.snapshot.participants.map((r:any)=>r.id).sort());
   await progress(p);
   await p.evaluate(()=>{const e=(window as any).blockedElement as HTMLMediaElement;(window as any).retryElement=e;(window as any).retryTime=e.currentTime;});
   if(i===0)await p.getByRole('button',{name:'Devices',exact:true}).click();
   else await p.locator('#subject').press('Shift');
   await expect.poll(()=>p.evaluate(()=>{const w=window as any,e=w.retryElement as HTMLMediaElement;return w.blockedPlaying&&!e.paused&&e.readyState>=2&&e.currentTime>w.retryTime;})).toBe(true);
   await progress(p);
   expect(await p.evaluate(()=>(window as any).captureCount)).toBe(captureCount);
   expect(await p.evaluate(()=>(window as any).call.snapshot.participants.map((r:any)=>r.id).sort())).toEqual(connections);
   await expect(p.getByRole('button',{name:'Turn on sound',exact:true})).toHaveCount(0);
   if(browser.browserType().name()==='chromium')await p.getByRole('button',{name:'Share screen',exact:true}).click();
   await p.locator('#room').fill('edited-room-must-not-recover');
   await p.evaluate(()=>{const w=window as any;w.recoveryPhases=[];w.call.subscribe(()=>w.recoveryPhases.push(w.call.snapshot.status));w.testSocket.close(4008, 'Owned activation loss');});
   await expect.poll(()=>p.evaluate(()=>(window as any).recoveryPhases)).toContain('reconnecting');
   await expect.poll(()=>p.evaluate(()=>{const {status,connection,mic,camera}=(window as any).call.snapshot;return status==='joined'&&!connection.isRestoringMedia&&!mic.pending&&!camera.pending;})).toBe(true);
   await expect(p.locator('[data-finch-meeting=joined]')).toBeVisible();
   expect(await p.evaluate(()=>(window as any).call.snapshot.screen.track)).toBeUndefined();
   await progress(pages[1-i]);
   await progress(p);
   expect(await p.evaluate(()=>{const t=(window as any).call.snapshot;return ['mic','camera'].every(k=>t[k].track?.readyState==='live');})).toBe(true);
  }
  for(const p of pages){
    await p.evaluate(()=>{
     const w=window as any,s=w.call,gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
     w.captureHeld=false;navigator.mediaDevices.getUserMedia=async c=>{const stream=await gum(c);w.captureHeld=true;await new Promise<void>(r=>w.releaseCapture=r);return stream;};
     w.pendingSwitch=s.camera.setDevice(s.snapshot.camera.track.getSettings().deviceId).then(()=>false,()=>true);
    });
    await expect.poll(()=>p.evaluate(()=>(window as any).captureHeld)).toBe(true);
    await p.getByRole('button',{name:'Leave',exact:true}).click();await expect(p.locator('[data-finch-meeting=ended]')).toBeVisible();expect(await p.evaluate(async()=>{const w=window as any;w.releaseCapture();return await w.pendingSwitch;})).toBe(true);expect(await p.evaluate(()=>{const {mic,camera,screen}=(window as any).call.snapshot;return [mic,camera,screen].some(input=>input.track);})).toBe(false);
    const cleanup=await p.evaluate(()=>(window as any).captured.map((r:any)=>({state:r.track.readyState,stops:r.stops})));console.log('SESSION_CLEANUP',JSON.stringify(cleanup));expect(cleanup.every((r:any)=>r.state==='ended'&&r.stops===1)).toBe(true);}
 }catch(error){
  for(const [participant,p] of pages.entries())try{console.error('SESSION_FAILURE_PROOF',JSON.stringify({participant,...await p.evaluate(async()=>{const w=window as any;return {directIceConfigurations:w.directIceConfigurations,status:w.call.snapshot.status,error:w.call.snapshot.error,diagnostics:JSON.parse(await w.call.diagnostics.createReport())};})}));}catch(e){console.error('SESSION_FAILURE_DIAGNOSTICS',String(e));}
  throw error;
 }finally{await context.close();}
});

test('packed two-person call ends and rejoins the same durable room in a new incarnation',async({browser})=>{
 const {readFileSync}=await import('node:fs');
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const post=async(method:string,b:any)=>{const response=await fetch(`${gatewayOrigin}/v1/sessions/${method}`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify(b)});expect(response.ok).toBe(true);return response.json();};
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 if(process.env.SESSION_ICE==='direct')await directIce(context);
 const pages=[await context.newPage(),await context.newPage()];const room='incarnation-'+randomUUID();
 try{
  for(const [i,p] of pages.entries()){
   await p.goto(`http://127.0.0.1:${7892+i}/${process.env.SESSION_ICE==='relay'?'?ice=relay':''}`);
   await p.locator('#room').fill(room);await p.locator('#subject').fill('lifecycle-'+i);
  }
  const identities:any[]=[];
  for(let cycle=1;cycle<=2;cycle++){
   for(const p of pages){await p.locator('#join').click();await expect(p.locator('[data-finch-meeting=joined]')).toBeVisible();for(const name of ['Unmute','Start video'])await p.getByRole('button',{name,exact:true}).click();}
   const selected=await post('get',{room});identities.push(selected);expect(selected.incarnation).toBe(cycle);
   for(const p of pages)await expect.poll(()=>p.evaluate(async()=>{const rows=await (window as any).call.diagnostics.inboundStats();return ['mic','camera'].every(source=>rows.some((r:any)=>r.source===source&&r.bytesReceived>0&&(source==='mic'||r.framesDecoded>0)));})).toBe(true);
   await post('end',{room,session:selected.session,operation_id:randomUUID()});
   for(const p of pages)await expect(p.locator('[data-finch-meeting=ended]')).toBeVisible();
   await expect.poll(async()=> (await post('get',{room})).status).toBe('ended');
  }
  expect(identities[0].session).not.toBe(identities[1].session);
  console.log('SESSION_INCARNATIONS',JSON.stringify(identities));
 }finally{await context.close();}
});
