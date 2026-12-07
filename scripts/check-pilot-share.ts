import {readFileSync} from 'node:fs';
import {chromium,firefox,expect,type Browser} from '@playwright/test';
import {writeTone} from '../tests/fixtures/suite-adapter/decoded-media.js';
const root=process.cwd()+'/.dev/suite-pilot',state=JSON.parse(readFileSync(root+'/state.json','utf8'));
const origin=process.env.PILOT_CHECK_ORIGIN??'http://127.0.0.1:18085';
const count=Number(process.env.PILOT_CHECK_COUNT??2),type=process.env.PILOT_CHECK_BROWSER==='firefox'?firefox:chromium;
const team=Object.entries(JSON.parse(readFileSync(root+'/private/team-accounts.json','utf8')));
const withOwner=process.env.PILOT_CHECK_WITH_OWNER==='1';
const owner=withOwner?Object.entries(JSON.parse(readFileSync(root+'/private/accounts.json','utf8')).accounts)[0]:undefined;
const accounts=withOwner?[owner!,...team.slice(0,count-1)]:team.slice(0,count);
if(!Number.isInteger(count)||count<2||accounts.length!==count||accounts.some(account=>!account))throw Error('Request at least two available pilot accounts');
console.log('PILOT_CHECK_LAYOUT',JSON.stringify({browser:type.name(),count,ownerIncluded:withOwner,participantsPerBrowser:1}));
const tone=root+'/private/share-tone.wav';writeTone(tone);
const launchOptions={headless:true,...type===firefox?{firefoxUserPrefs:{'media.navigator.streams.fake':true,'media.navigator.permission.disabled':true,'media.autoplay.default':0,'media.autoplay.block-webaudio':false}}:{args:['--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+tone]}};
const browsers:Browser[]=[];
const pages=[];
try{
 for(const [user,password] of accounts){
  const browser=await type.launch(launchOptions);browsers.push(browser);
  const context=await browser.newContext(type===chromium?{permissions:['camera','microphone']}:{});
  await context.addInitScript(()=>{
   const peers:RTCPeerConnection[]=[];
   Object.assign(globalThis,{__name:(fn:unknown)=>fn});
   Object.assign(window,{__pilotPeers:peers});
   const Native=RTCPeerConnection;
   window.RTCPeerConnection=class extends Native{constructor(config?:RTCConfiguration){super(config);peers.push(this);}};
  });
  const page=await context.newPage();pages.push(page);const signals:string[]=[];
  page.on('websocket',socket=>{if(new URL(socket.url()).pathname==='/signal'){signals.push(socket.url());console.log('PILOT_SIGNAL',socket.url())}});
  page.on('response',r=>{if(r.status()>=400)console.log('HTTP_FAILURE',r.status(),new URL(r.url()).pathname)});
  await page.goto(origin+'/meet/internal-sdk/'+state.room);
  console.log('LOGIN_PAGE',page.url());await page.locator('#login_email').fill(user);await page.locator('#login_password').fill(String(password));
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  console.log('LOGIN_SUBMITTED');await expect(page.getByRole('button',{name:'Join',exact:true})).toBeVisible({timeout:20000});
  if(withOwner&&pages.length===1)await expect(page.getByRole('region',{name:'Call management',exact:true})).toBeVisible({timeout:15000});
  else await expect(page.getByRole('region',{name:'Call management',exact:true})).toHaveCount(0);
  console.log('JOIN_READY');await page.getByRole('button',{name:'Join',exact:true}).click();
  await page.getByRole('button',{name:'Enable microphone',exact:true}).click();
  await page.getByRole('button',{name:'Enable camera',exact:true}).click();
  expect(signals).toEqual([(process.env.PILOT_CHECK_SIGNAL_ORIGIN??origin).replace(/^http/,'ws')+'/signal']);
 }
 for(const [receiver,page] of pages.entries()){
  await page.bringToFront();await page.getByRole('heading',{name:'Group call',exact:true}).click();
  await expect.poll(()=>page.locator('video').evaluateAll((els:HTMLVideoElement[])=>els.filter(e=>!e.muted&&e.videoWidth>0&&!e.paused).length),{timeout:15000}).toBe(count-1);
  const rows=await page.evaluate(async()=>{
   const videos=[...document.querySelectorAll('video')].filter(e=>!e.muted);
   const canvas=document.createElement('canvas');canvas.width=160;canvas.height=120;const x=canvas.getContext('2d',{willReadFrequently:true})!;
   const hashes=videos.map(()=>new Set<number>()),frames=videos.map(()=>0),tokens=videos.map(()=>0);
   videos.forEach((v,i)=>{const tick=()=>{frames[i]++;tokens[i]=v.requestVideoFrameCallback(tick)};tokens[i]=v.requestVideoFrameCallback(tick)});
   for(let n=0;n<8;n++){await new Promise(r=>setTimeout(r,250));for(const [i,v] of videos.entries()){x.drawImage(v,0,0,160,120);let h=2166136261;for(const value of x.getImageData(0,0,160,120).data)h=Math.imul(h^value,16777619);hashes[i].add(h)}}
   videos.forEach((v,i)=>v.cancelVideoFrameCallback(tokens[i]));
   return videos.map((v,i)=>({frames:frames[i],unique:hashes[i].size}));
  });
  expect(rows).toHaveLength(count-1);
  await expect.poll(()=>page.locator('audio').evaluateAll((elements:HTMLAudioElement[])=>elements.filter(a=>!a.muted&&!a.paused&&a.srcObject instanceof MediaStream&&a.srcObject.getAudioTracks().some(t=>t.readyState==='live')).length),{timeout:15000}).toBe(count-1);
  const audioStats=()=>page.evaluate(async()=>{
   type InboundStat={type?:unknown;kind?:unknown;mediaType?:unknown;id?:unknown;totalAudioEnergy?:unknown;totalSamplesReceived?:unknown;totalSamplesDuration?:unknown};
   const peers='__pilotPeers'in window&&Array.isArray(window.__pilotPeers)?window.__pilotPeers.filter((pc):pc is RTCPeerConnection=>pc instanceof RTCPeerConnection&&pc.connectionState==='connected'):[];
   const stats=await Promise.all(peers.map(async pc=>Array.from((await pc.getStats()).values()).flatMap((s:InboundStat)=>
    s.type==='inbound-rtp'&&(s.kind??s.mediaType)==='audio'
      ? [{id:typeof s.id==='string'?s.id:'',energy:Number(s.totalAudioEnergy??0),samples:Number(s.totalSamplesReceived??0),duration:Number(s.totalSamplesDuration??0)}]
      : [],
   )));
   return stats.flat();
  });
  await expect.poll(async()=>{const stats=await audioStats();return stats.filter(r=>r.energy>0&&r.samples>0).length},{timeout:15000}).toBe(count-1);
  const before=await audioStats();await new Promise(r=>setTimeout(r,1000));const after=await audioStats();
  expect(after).toHaveLength(count-1);
  for(const row of after){const initial=before.find(r=>r.id===row.id);expect(initial).toBeDefined();expect(row.energy).toBeGreaterThan(initial!.energy);expect(row.samples).toBeGreaterThan(initial!.samples);const durationDelta=row.duration-initial!.duration;expect(durationDelta).toBeGreaterThan(0);const rms=Math.sqrt((row.energy-initial!.energy)/durationDelta);expect(rms).toBeGreaterThan(.005);console.log('PILOT_SHARE_DECODED_AUDIO',JSON.stringify({browser:type.name(),count,receiver,energyDelta:row.energy-initial!.energy,samplesDelta:row.samples-initial!.samples,rms}))}
  for(const [remote,result] of rows.entries()){expect(result.frames).toBeGreaterThan(10);expect(result.unique).toBeGreaterThan(3);console.log('PILOT_SHARE_DECODED_VIDEO',JSON.stringify({browser:type.name(),count,receiver,remote,...result}))}

 }
 console.log('PILOT_SHARE_BROWSER_PASS',type.name(),count);
}catch(error){
 for(const [receiver,page] of pages.entries())console.log('PILOT_PROBE_FAILURE_STATE',JSON.stringify({receiver,state:await page.evaluate(async()=>{
  type InboundStat={type?:unknown;kind?:unknown;mediaType?:unknown;totalAudioEnergy?:unknown;totalSamplesReceived?:unknown;totalSamplesDuration?:unknown};
  const peers='__pilotPeers'in window&&Array.isArray(window.__pilotPeers)?window.__pilotPeers.filter((pc):pc is RTCPeerConnection=>pc instanceof RTCPeerConnection):[];
  return {
   audio:[...document.querySelectorAll('audio')].map(a=>({muted:a.muted,paused:a.paused,src:!!a.srcObject,tracks:a.srcObject instanceof MediaStream?a.srcObject.getTracks().map(t=>({kind:t.kind,state:t.readyState,enabled:t.enabled})):undefined})),
   pc:peers.map(pc=>pc.connectionState),
   stats:await Promise.all(peers.filter(pc=>pc.connectionState==='connected').map(async pc=>Array.from((await pc.getStats()).values()).flatMap((s:InboundStat)=>
    s.type==='inbound-rtp'&&(s.kind??s.mediaType)==='audio'
      ? [{energy:s.totalAudioEnergy,samples:s.totalSamplesReceived,duration:s.totalSamplesDuration}]
      : [],
   ))),
  };
 }).catch(()=>({unavailable:true}))}));
 throw error;
}finally{
 for(const page of pages)await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:2000}).catch(()=>{});
 await Promise.all(browsers.map(browser=>browser.close()));
}
