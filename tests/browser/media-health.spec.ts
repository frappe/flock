import {test,expect} from '@playwright/test';
import {advancedFrom} from './progress-wait';

test('live microphone with detached RTP sender is repaired without interrupting camera or reverse audio',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 const a=await context.newPage(),b=await context.newPage();
 try{
  await a.addInitScript(()=>{
   const w=window as any;w.senders=[];
   const add=RTCPeerConnection.prototype.addTransceiver;
   RTCPeerConnection.prototype.addTransceiver=function(...args){const result=add.apply(this,args);w.senders.push(result.sender);return result;};
   const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
   navigator.mediaDevices.getUserMedia=async options=>{
    if(!options?.audio)return original(options);
    w.capture=await original(options);const ctx=new AudioContext();void ctx.resume();const osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();osc.connect(dest);osc.start();w.oscillator=ctx;return dest.stream;
   };
  });
  const room='sender-health-'+Date.now();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){await p.goto('http://127.0.0.1:7881');await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();}
  await a.evaluate(()=>{const button=document.createElement('button');button.id='start-oscillator';button.textContent='Start test audio';button.onclick=()=>{void (window as any).oscillator.resume();};document.body.append(button);});
  await a.locator('#start-oscillator').click();
  await expect.poll(()=>a.evaluate(()=>(window as any).oscillator.state)).toBe('running');
  const sample=(p:typeof a)=>p.evaluate(async()=> (window as any).finch.inboundStats());
  await expect.poll(async()=> (await sample(b)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  const before=await sample(b),reverse=await sample(a);const audio=before.find((s:any)=>s.kind==='audio'),video=before.find((s:any)=>s.kind==='video');
  await a.evaluate(async()=>{await (window as any).oscillator.suspend();});
  await a.evaluate(async()=>{const w=window as any;const sender=w.senders.find((s:RTCRtpSender)=>s.track?.kind==='audio');if(!sender)throw Error('No native audio sender');await sender.replaceTrack(null);});
  // Silence with flat RTP is intentionally ineligible (DTX-safe negative control).
  await b.waitForTimeout(4500);
  expect(await a.evaluate(()=>(window as any).finch.mediaHealth().some((p:any)=>p.attempts>0))).toBe(false);
  const stopped=(await sample(b)).find((s:any)=>s.producerId===audio.producerId);await b.waitForTimeout(1100);expect((await sample(b)).find((s:any)=>s.producerId===audio.producerId).bytesReceived).toBe(stopped.bytesReceived);
  const start=Date.now();
  await a.evaluate(async()=>{await (window as any).oscillator.resume();});
  await expect.poll(async()=>{const rows=await sample(b);const movingVideo=rows.find((s:any)=>s.producerId===video.producerId);expect(movingVideo.consumerId).toBe(video.consumerId);expect(movingVideo.framesDecoded).toBeGreaterThan(video.framesDecoded);return rows.some((s:any)=>s.kind==='audio'&&s.bytesReceived>stopped.bytesReceived&&(typeof stopped.totalAudioEnergy!=='number'||s.totalAudioEnergy>stopped.totalAudioEnergy));},{timeout:15000}).toBe(true);
  const repairMs=Date.now()-start;const report=JSON.parse(await a.evaluate(async()=> (window as any).finch.exportDiagnostics()));const attempt=report.recovery.find((e:any)=>e.id===audio.producerId&&e.action==='replace_track');expect(attempt).toBeTruthy();console.log('sender detection/repair ms',attempt.at-start,repairMs);
  for(let i=0;i<3;i++){const x=await sample(b);const y=await advancedFrom(x,()=>sample(b),(before,next)=>before.every((r:any)=>{const v=next.find((v:any)=>v.producerId===r.producerId);return !!v&&(r.kind==='video'?v.framesDecoded>r.framesDecoded:v.bytesReceived>r.bytesReceived);}),{label:'audio/video progress'});expect(y.find((s:any)=>s.producerId===video.producerId).framesDecoded).toBeGreaterThan(x.find((s:any)=>s.producerId===video.producerId).framesDecoded);expect(y.find((s:any)=>s.kind==='audio').bytesReceived).toBeGreaterThan(x.find((s:any)=>s.kind==='audio').bytesReceived);}
  const after=await sample(a);expect(reverse.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived))).toBe(true);
 }finally{await context.close();}
});

