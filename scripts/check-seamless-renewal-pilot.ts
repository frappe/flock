import {chromium, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';

type RenewalGap = {
  kind: string;
  count: number;
  last: number;
  sampled: number;
  worst: number;
  samplingGap: number;
  worstAt?: number;
};

declare global {
  interface Window {
    renewalPeers?: RTCPeerConnection[];
    renewalGaps?: Record<string, RenewalGap>;
    renewalReading?: boolean;
    renewalSample?: Promise<void>;
    renewalMonitor?: ReturnType<typeof setInterval>;
    renewalSamplingError?: string;
  }
}

const share=execFileSync('./scripts/suite-pilot.sh',['share-status'],{encoding:'utf8'});
if(!share.startsWith('Pilot not shared'))throw Error('Pilot is still shared');
const state=JSON.parse(readFileSync('.dev/suite-pilot/state.json','utf8'));
const accounts={...JSON.parse(readFileSync('.dev/suite-pilot/private/accounts.json','utf8')).accounts,
 ...JSON.parse(readFileSync('.dev/suite-pilot/private/group-accounts.json','utf8'))};
const users=Object.entries(accounts).slice(0,3);
if(users.length!==3)throw Error('Three pilot accounts required');
const browsers:Awaited<ReturnType<typeof chromium.launch>>[]=[];
const pages:import('@playwright/test').Page[]=[];
const acknowledgements:number[][]=[[],[],[]];
let progressTimer:ReturnType<typeof setInterval>|undefined;
const renewals=[0,0,0],resources:number[]=[0,0,0],closures:string[][]=[[],[],[]];
try{
 for(const [index,[user,password]] of users.entries()){
  const browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});browsers.push(browser);
  const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage();pages.push(page);
  await page.addInitScript(index=>{
   const Native=RTCPeerConnection,peers:RTCPeerConnection[]=[];window.renewalPeers=peers;
   window.RTCPeerConnection=class extends Native{constructor(...args:ConstructorParameters<typeof RTCPeerConnection>){super(...args);peers.push(this);}};
   const capture=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
   navigator.mediaDevices.getUserMedia=async options=>{
    if(options?.video)return capture({video:{width:640,height:360,frameRate:20}});
    const context=new AudioContext(),tone=context.createOscillator(),destination=context.createMediaStreamDestination();tone.frequency.value=300+index*30;tone.connect(destination);tone.start();await context.resume();return destination.stream;
   };
   navigator.mediaDevices.getDisplayMedia=async()=>{
    const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
    const x=canvas.getContext('2d')!;let n=0;setInterval(()=>{x.fillStyle=n++%2?'#06f':'#f06';x.fillRect(0,0,640,360);},50);return canvas.captureStream(20);
   };
  },index);
  await context.routeWebSocket('**/signal',socket=>{
   const server=socket.connectToServer(),pending=new Map<number,string>();
   socket.onMessage(raw=>{const m=JSON.parse(String(raw));pending.set(m.id,m.method);if(['createTransport','produce','consume'].includes(m.method))resources[index]++;server.send(raw);});
   server.onMessage(raw=>{const m=JSON.parse(String(raw)),method=pending.get(m.id);pending.delete(m.id);if(method==='renew'&&m.result){renewals[index]++;acknowledgements[index].push(Date.now());}if(['producerClosed','receiverEvicted','authorityClosed'].includes(m.event))closures[index].push(m.event);socket.send(raw);});
  });
  await page.goto(state.url);await page.locator('#login_email').fill(user);await page.locator('#login_password').fill(String(password));await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Group call',exact:true})).toBeVisible({timeout:10000});
  await page.getByRole('button',{name:'Join',exact:true}).click();
  await expect(page.getByRole('button',{name:'Enable microphone',exact:true})).toBeEnabled({timeout:5000});
  await page.getByRole('button',{name:'Enable microphone',exact:true}).click();await page.getByRole('button',{name:'Enable camera',exact:true}).click();
 }
 await pages[0].getByRole('button',{name:'Share screen',exact:true}).click();
 for(const page of pages)await expect.poll(()=>page.getByRole('region',{name:'Screen sharing'}).locator('video').evaluateAll((els:HTMLVideoElement[])=>els.filter(v=>v.videoWidth>0&&!v.paused).length),{timeout:10000}).toBe(1);
 for(const [index,page] of pages.entries())await expect.poll(()=>page.evaluate(async()=>{
  let n=0;for(const pc of window.renewalPeers??[])for(const receiver of pc.getReceivers())if(receiver.track.readyState==='live')for(const row of (await receiver.getStats()).values())if(row.type==='inbound-rtp'&&(row.framesDecoded>0||row.totalSamplesReceived>0))n++;return n;
 }),{timeout:10000}).toBe(index===0?4:5);
 const holdStarted=Date.now(),started=[...renewals],initialResources=[...resources];closures.forEach(rows=>rows.splice(0));
 for(const page of pages)await page.evaluate(()=>{
  const gaps:Record<string,RenewalGap>={};window.renewalGaps=gaps;window.renewalReading=false;
  window.renewalMonitor=setInterval(()=>{
   if(window.renewalReading)return;
   window.renewalReading=true;
   window.renewalSample=(async()=>{
    for(const pc of window.renewalPeers??[]){
     if(pc.signalingState==='closed')continue;
     const tracks=new Set(pc.getReceivers().filter((r:RTCRtpReceiver)=>r.track.readyState==='live').map((r:RTCRtpReceiver)=>r.track.id));
     for(const row of (await pc.getStats()).values())if(row.type==='inbound-rtp'&&tracks.has(row.trackIdentifier)){
      const kind=row.kind,count=kind==='video'?row.framesDecoded:row.totalSamplesReceived;
      if(!Number.isFinite(count)||count<=0)continue;
      const now=row.timestamp-performance.timeOrigin;
      const state=gaps[row.trackIdentifier]??={kind,count,last:now,sampled:now,worst:0,samplingGap:0};
      if(now<state.sampled)continue;
      state.samplingGap=Math.max(state.samplingGap,now-state.sampled);state.sampled=now;
      if(now-state.last>state.worst){state.worst=now-state.last;state.worstAt=Date.now();}
      if(count!==state.count){state.last=now;state.count=count;}
     }
    }
    const now=performance.now();
    for(const state of Object.values(gaps)){
     state.samplingGap=Math.max(state.samplingGap,now-state.sampled);
     if(now-state.last>state.worst){state.worst=now-state.last;state.worstAt=Date.now();}
    }
   })().catch(()=>{window.renewalSamplingError='native_receive_stats_unavailable';}).finally(()=>{window.renewalReading=false;});
  },20);
 });
 for(const [index,page] of pages.entries())await expect.poll(()=>page.evaluate(()=>Object.keys(window.renewalGaps??{}).length),{timeout:3000}).toBe(index===0?4:5);
 progressTimer=setInterval(()=>{
  void Promise.all(pages.map(page=>page.evaluate(()=>{const rows=Object.values(window.renewalGaps??{});return {tracks:rows.length,gap:Math.max(...rows.map(s=>s.worst)),sampling:Math.max(...rows.map(s=>s.samplingGap)),error:window.renewalSamplingError};})))
   .then(metrics=>console.log('PILOT_HOLD_PROGRESS',JSON.stringify({elapsedSeconds:Math.round((Date.now()-holdStarted)/1000),renewals,metrics}))).catch(()=>{});
 },60000);
 const deadline=Date.now()+1000000;
 while(Math.min(...renewals.map((n,i)=>n-started[i]))<3){
  const windows=await Promise.all(pages.map(page=>page.evaluate(()=>({error:window.renewalSamplingError,tracks:window.renewalGaps??{}}))));
  try{
   for(const win of windows){
    expect(win.error).toBeUndefined();
    for(const gap of Object.values(win.tracks)){
     expect(gap.samplingGap,'Native sampling coverage').toBeLessThanOrEqual(100);
     expect(gap.worst,'Decoded media gap').toBeLessThanOrEqual(300);
    }
   }
  }catch(error){console.log('PILOT_HOLD_EARLY_FAILURE',JSON.stringify({elapsedSeconds:Math.round((Date.now()-holdStarted)/1000),renewals,acknowledgements,windows}));throw error;}
  if(Date.now()>=deadline)throw Error('Three scheduled pilot renewals did not complete');
  await new Promise(resolve=>setTimeout(resolve,1000));
 }
 const observations=await Promise.all(pages.map(page=>page.evaluate(async()=>{clearInterval(window.renewalMonitor);await window.renewalSample;return {tracks:window.renewalGaps??{},error:window.renewalSamplingError};})));
 const proof=observations.map(row=>row.tracks);
 expect(observations.map(row=>row.error)).toEqual([undefined,undefined,undefined]);
 console.log('PILOT_SEAMLESS_RENEWAL_PROOF',JSON.stringify({elapsedSeconds:Math.round((Date.now()-holdStarted)/1000),renewals,started,acknowledgements,initialResources,resources,closures,proof}));
 expect(resources).toEqual(initialResources);expect(closures).toEqual([[],[],[]]);
 for(const [index,tracks] of proof.entries()){
  expect(Object.keys(tracks)).toHaveLength(index===0?4:5);
  for(const gap of Object.values(tracks)){
   expect(gap.samplingGap,'Native sampling coverage: '+JSON.stringify(gap)).toBeLessThanOrEqual(100);
   expect(gap.worst,JSON.stringify(gap)).toBeLessThanOrEqual(300);
  }
 }
}catch(error){
 let message=String(error);
 for(const [user,password] of users)for(const value of [user,String(password)])if(value)message=message.split(value).join('<REDACTED>');
 throw new Error(message);
}finally{
 clearInterval(progressTimer);
 for(const page of pages)await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:2000}).catch(()=>{});
 await Promise.all(browsers.map(browser=>browser.close()));
}
