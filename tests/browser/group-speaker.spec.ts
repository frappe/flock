import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {observeGroupTiming,speakerEnergy} from './group-network';

test('speaker handoff does not wait for an evicted audio transceiver stop negotiation',async({browser})=>{
 test.setTimeout(30000);
 const context=await browser.newContext();await observeGroupTiming(context);const pages=[];const room='handoff-'+randomUUID();
 try{
  for(let i=0;i<5;i++){
   const p=await context.newPage();pages.push(p);
   await p.addInitScript(index=>{
    navigator.mediaDevices.getUserMedia=async()=>{const context=new AudioContext(),oscillator=context.createOscillator(),gain=context.createGain(),destination=context.createMediaStreamDestination();gain.gain.value=[.08,.16,.32,.01][index]??0;oscillator.connect(gain).connect(destination);oscillator.start();await context.resume();(window as any).handoffSource={context,oscillator,gain,destination};return destination.stream;};
    if(index===4){const remote:(description:RTCSessionDescriptionInit)=>Promise<void>=RTCPeerConnection.prototype.setRemoteDescription;RTCPeerConnection.prototype.setRemoteDescription=async function(this:RTCPeerConnection,description:RTCSessionDescriptionInit){const sdp=description?.sdp??'';if(description?.type==='offer'&&sdp.includes('a=inactive')){(window as any).slowStops=((window as any).slowStops??0)+1;await new Promise(r=>setTimeout(r,1000));}return remote.call(this,description);} as typeof RTCPeerConnection.prototype.setRemoteDescription;}
   },i);
   await p.goto('http://127.0.0.1:7881');await p.locator('#room').fill(room);await p.locator('#subject').fill('handoff-'+i);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
   if(i<4){await p.locator('#mic').click();await expect.poll(()=>p.evaluate(()=>!!(window as any).finch.localTracks().mic)).toBe(true);}
  }
  const receiver=pages[4],id=await pages[3].evaluate(async()=>(await (window as any).finch.mediaInventory()).producers[0].id);
  await expect.poll(async()=>(await receiver.evaluate(()=>(window as any).finch.inboundStats())).filter((s:any)=>s.kind==='audio'&&s.totalAudioEnergy>0).length).toBe(3);
  const at=Date.now();await pages[3].evaluate(()=>{(window as any).handoffSource.gain.gain.value=.8;});
  await expect.poll(async()=>await speakerEnergy(receiver,id),{timeout:3000,intervals:[25]}).toBeGreaterThan(0);
  const switchMs=Date.now()-at;
  await expect.poll(()=>receiver.evaluate(()=>(window as any).groupPeers.flatMap((p:RTCPeerConnection)=>p.getReceivers()).filter((r:RTCRtpReceiver)=>r.track.kind==='audio'&&r.track.readyState==='live').length),{timeout:3000}).toBe(3);
  expect((await receiver.evaluate(()=>(window as any).finch.mediaInventory())).consumers).toHaveLength(3);
  await expect.poll(()=>receiver.evaluate(()=>(window as any).slowStops??0)).toBeGreaterThan(0);
  console.log('GROUP_HANDOFF_PROOF',JSON.stringify({switchMs,slowStops:await receiver.evaluate(()=>(window as any).slowStops??0),trace:await receiver.evaluate(()=>(window as any).groupTrace)}));
  expect(switchMs).toBeLessThan(1000);
 }finally{for(const page of pages)await page.locator('#leave').click({timeout:1000}).catch(()=>{});await context.close();}
});
