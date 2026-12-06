import {test,expect} from '@playwright/test';
import {reactDemoOrigin} from './stack-urls';
import {randomUUID} from 'node:crypto';
import {observeGroupTiming} from './group-network';

test('camera-only senders publish and decode without opening a microphone',async({browser})=>{
 test.setTimeout(90000);
 const context=await browser.newContext();await observeGroupTiming(context);
 const pages=[],room='camera-only-'+randomUUID();
 await context.addInitScript(()=>{
  const capture=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia=constraints=>capture(constraints.video?{audio:false,video:{width:{exact:160},height:{exact:120},frameRate:{exact:10}}}:constraints);
 });
 try{
  for(let i=0;i<3;i++){
   const p=await context.newPage();pages.push(p);await p.goto(reactDemoOrigin);
   await p.locator('#room').fill(room);await p.locator('#subject').fill('camera-only-'+i);
   await p.locator('#join').click();await expect(p.getByLabel('Connection state')).toHaveText('joined');
   const at=Date.now();await p.getByRole('button',{name:'Camera',exact:true}).click();
   await expect.poll(()=>p.evaluate(()=>!!(window as any).finch.getSnapshot().localTracks.camera)).toBe(true);
   console.log('CAMERA_ONLY_PUBLISH',JSON.stringify({i,ms:Date.now()-at}));
  }
  for(const p of pages)await expect.poll(()=>p.evaluate(async()=>
   (await (window as any).finch.inboundStats()).filter((r:any)=>r.kind==='video'&&r.framesDecoded>0).length
  ),{timeout:15000}).toBe(2);
 }finally{
  for(const [i,p] of pages.entries())console.log('CAMERA_ONLY_DIAGNOSTIC',JSON.stringify({i,details:await p.evaluate(async()=>({trace:(window as any).groupTrace,peers:await Promise.all((window as any).groupPeers.map(async(pc:RTCPeerConnection)=>({connection:pc.connectionState,ice:pc.iceConnectionState,signaling:pc.signalingState,senders:pc.getSenders().map(s=>({track:s.track?.kind,live:s.track?.readyState,muted:s.track?.muted,enabled:s.track?.enabled,encodings:s.getParameters().encodings})),stats:pc.signalingState==='closed'?[]:[...(await pc.getStats()).values()].filter(r=>['inbound-rtp','outbound-rtp'].includes(r.type))})))})).catch(()=>null)}));
  for(const p of pages)await p.evaluate(()=>(window as any).finch?.leave()).catch(()=>{});await context.close();
 }
});
