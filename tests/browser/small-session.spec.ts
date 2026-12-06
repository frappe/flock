import {gatewayOrigin,reactDemoOrigin,vueDemoOrigin} from './stack-urls';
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
   await p.goto(`${[reactDemoOrigin,vueDemoOrigin][i]}/${process.env.SESSION_ICE==='relay'?'?ice=relay':''}`);
   await p.locator('#room').fill(room);await p.locator('#subject').fill('session-'+i);await p.locator('#join').click();
   await expect(p.getByLabel('Connection state')).toHaveText('joined');
   for(const name of ['Microphone','Camera'])await p.getByRole('button',{name,exact:true}).click();
  }
  async function progress(p:typeof pages[0]){
   await expect.poll(()=>p.evaluate(async()=>{const rows=await (window as any).finch.inboundStats();return ['audio','video'].every(k=>rows.some((r:any)=>r.kind===k&&r.bytesReceived>0&&(k==='audio'||r.framesDecoded>0)));})).toBe(true);
   const before=await p.evaluate(()=>(window as any).finch.inboundStats());
   await expect.poll(()=>p.evaluate(async old=>{const rows=await (window as any).finch.inboundStats();return old.every((b:any)=>rows.some((r:any)=>r.producerId===b.producerId&&r.bytesReceived>b.bytesReceived&&(r.kind==='audio'||r.framesDecoded>b.framesDecoded)));},before)).toBe(true);
   console.log('SESSION_MEDIA',browser.browserType().name(),JSON.stringify(await p.evaluate(()=>(window as any).finch.inboundStats())));
  }
  for(const p of pages)await progress(p);
  for(const [i,p] of pages.entries()){
   const result=await p.evaluate(async()=>{
    const w=window as any,s=w.finch,old=s.getSnapshot().localTracks.mic;
    try{await s.selectDevice('mic','missing-device-for-test');}catch{}
    return {same:s.getSnapshot().localTracks.mic===old,live:old.readyState};
   });
   expect(result).toEqual({same:true,live:'live'});await progress(pages[1-i]);
   expect(await p.evaluate(async()=>{const s=(window as any).finch,old=s.getSnapshot().localTracks.mic;await s.selectDevice('mic',old.getSettings().deviceId);return {different:s.getSnapshot().localTracks.mic!==old,old:old.readyState};})).toEqual({different:true,old:'ended'});
   await progress(pages[1-i]);
   expect(await p.evaluate(async()=>{
    const s=(window as any).finch,old=s.getSnapshot().localTracks.camera,gum=navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Injected permission denial','NotAllowedError');};
    try{await s.selectDevice('camera','denied');}catch{}finally{navigator.mediaDevices.getUserMedia=gum;}
    return s.getSnapshot().localTracks.camera===old&&old.readyState==='live';
   })).toBe(true);
   const publicationFailure=await p.evaluate(async()=>{
    const s=(window as any).finch,old=s.getSnapshot().localTracks.camera;
    const replace=RTCRtpSender.prototype.replaceTrack;
    RTCRtpSender.prototype.replaceTrack=async function(){throw new Error('Injected native replacement failure');};
    try{await s.selectDevice('camera',old.getSettings().deviceId);}catch{}finally{RTCRtpSender.prototype.replaceTrack=replace;}
    return {same:s.getSnapshot().localTracks.camera===old,live:old.readyState};
   });
   expect(publicationFailure).toEqual({same:true,live:'live'});await progress(pages[1-i]);
   expect(await p.evaluate(async()=>{
    const s=(window as any).finch,old=s.getSnapshot().localTracks.mic;
    const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices),releases:(()=>void)[]=[];
    let requested=0,secondReady!:()=>void;const secondCaptured=new Promise<void>(r=>secondReady=r);
    navigator.mediaDevices.getUserMedia=async c=>{
     // Index gates by request, since native captures may complete out of order.
     const request=requested++,held=new Promise<void>(r=>releases[request]=r),stream=await gum(c);
     // Exercise second-capture-first completion deterministically in both browsers.
     if(request===0)await secondCaptured;else secondReady();
     await held;return stream;
    };
    const first=s.selectDevice('mic',old.getSettings().deviceId).then(()=>false,()=>true);
    const second=s.selectDevice('mic',old.getSettings().deviceId);
    while(releases.length<2)await new Promise(r=>setTimeout(r,10));
    releases[1]();await second;releases[0]();const rejected=await first;navigator.mediaDevices.getUserMedia=gum;
    return {rejected,live:s.getSnapshot().localTracks.mic.readyState,old:old.readyState};
   })).toEqual({rejected:true,live:'live',old:'ended'});
   // Reject only this element's next play; a later user gesture retries it.
   await p.evaluate(()=>{const proto=HTMLMediaElement.prototype,play=proto.play;let rejected=false;proto.play=function(){if(!this.muted&&!rejected){rejected=true;this.pause();(window as any).blockedElement=this;(window as any).blockedPlaying=false;this.addEventListener('playing',()=>{(window as any).blockedPlaying=true;},{once:true});return Promise.reject(new DOMException('Injected autoplay rejection','NotAllowedError'));}return play.call(this);};});
   // New receive attachment invokes play again without touching capture.
   const other=pages[1-i];await other.getByRole('button',{name:'Microphone',exact:true}).click();await other.getByRole('button',{name:'Microphone',exact:true}).click();
   const captureCount=await p.evaluate(()=>(window as any).captureCount);
   const connections=await p.evaluate(()=>(window as any).finch.getSnapshot().participants.map((r:any)=>r.connection).sort());
   await progress(p);
   await p.evaluate(()=>{const e=(window as any).blockedElement as HTMLMediaElement;(window as any).retryElement=e;(window as any).retryTime=e.currentTime;});
   if(i===0)await p.getByRole('button',{name:'Refresh devices',exact:true}).click();
   else await p.locator('#subject').press('Shift');
   await expect.poll(()=>p.evaluate(()=>{const w=window as any,e=w.retryElement as HTMLMediaElement;return w.blockedPlaying&&e.isConnected&&!e.paused&&e.readyState>=2&&e.currentTime>w.retryTime;})).toBe(true);
   await progress(p);
   expect(await p.evaluate(()=>(window as any).captureCount)).toBe(captureCount);
   expect(await p.evaluate(()=>(window as any).finch.getSnapshot().participants.map((r:any)=>r.connection).sort())).toEqual(connections);
   await expect(p.getByRole('button',{name:'Enable playback',exact:true})).toHaveCount(0);
   if(browser.browserType().name()==='chromium')await p.getByRole('button',{name:'Screen share',exact:true}).click();
   await p.locator('#room').fill('edited-room-must-not-recover');
   await p.evaluate(()=>{const w=window as any;w.testSocket.close(4008, 'Owned activation loss');});
   await expect.poll(()=>p.evaluate(()=>(window as any).finch.getSnapshot().recovery)).toBe('media_pending');
   await expect(p.getByLabel('Connection state')).toHaveText('joined');
   expect(await p.evaluate(()=>(window as any).finch.getSnapshot().localTracks.screen)).toBeUndefined();
   await progress(pages[1-i]);
   await progress(p);
   expect(await p.evaluate(()=>{const t=(window as any).finch.getSnapshot().localTracks;return ['mic','camera'].every(k=>t[k]?.readyState==='live');})).toBe(true);
  }
  for(const p of pages){
    await p.evaluate(()=>{
     const w=window as any,s=w.finch,gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
     w.captureHeld=false;navigator.mediaDevices.getUserMedia=async c=>{const stream=await gum(c);w.captureHeld=true;await new Promise<void>(r=>w.releaseCapture=r);return stream;};
     w.pendingSwitch=s.selectDevice('camera',s.getSnapshot().localTracks.camera.getSettings().deviceId).then(()=>false,()=>true);
    });
    await expect.poll(()=>p.evaluate(()=>(window as any).captureHeld)).toBe(true);
    await p.getByRole('button',{name:'Leave',exact:true}).click();await expect(p.getByLabel('Connection state')).toHaveText('closed');expect(await p.evaluate(async()=>{const w=window as any;w.releaseCapture();return await w.pendingSwitch;})).toBe(true);expect(await p.evaluate(()=>Object.keys((window as any).finch.getSnapshot().localTracks))).toEqual([]);
    const cleanup=await p.evaluate(()=>(window as any).captured.map((r:any)=>({state:r.track.readyState,stops:r.stops})));console.log('SESSION_CLEANUP',JSON.stringify(cleanup));expect(cleanup.every((r:any)=>r.state==='ended'&&r.stops===1)).toBe(true);}
 }catch(error){
  for(const [participant,p] of pages.entries())try{console.error('SESSION_FAILURE_PROOF',JSON.stringify({participant,...await p.evaluate(async()=>{const w=window as any;return {directIceConfigurations:w.directIceConfigurations,snapshot:w.finch.getSnapshot(),diagnostics:JSON.parse(await w.finch.call.exportDiagnostics())};})}));}catch(e){console.error('SESSION_FAILURE_DIAGNOSTICS',String(e));}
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
   await p.goto(`${[reactDemoOrigin,vueDemoOrigin][i]}/${process.env.SESSION_ICE==='relay'?'?ice=relay':''}`);
   await p.locator('#room').fill(room);await p.locator('#subject').fill('lifecycle-'+i);
  }
  const identities:any[]=[];
  for(let cycle=1;cycle<=2;cycle++){
   for(const p of pages){await p.locator('#join').click();await expect(p.getByLabel('Connection state')).toHaveText('joined');for(const name of ['Microphone','Camera'])await p.getByRole('button',{name,exact:true}).click();}
   const selected=await post('get',{room});identities.push(selected);expect(selected.incarnation).toBe(cycle);
   for(const p of pages)await expect.poll(()=>p.evaluate(async()=>{const rows=await (window as any).finch.inboundStats();return ['audio','video'].every(kind=>rows.some((r:any)=>r.kind===kind&&r.bytesReceived>0&&(kind==='audio'||r.framesDecoded>0)));})).toBe(true);
   await post('end',{room,session:selected.session,operation_id:randomUUID()});
   for(const p of pages)await expect(p.getByLabel('Connection state')).toHaveText('closed');
   await expect.poll(async()=> (await post('get',{room})).status).toBe('ended');
  }
  expect(identities[0].session).not.toBe(identities[1].session);
  console.log('SESSION_INCARNATIONS',JSON.stringify(identities));
 }finally{await context.close();}
});
