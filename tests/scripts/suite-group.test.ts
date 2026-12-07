import {test,expect,chromium} from '@playwright/test';
import {readFileSync,mkdtempSync} from 'node:fs';
import {resolve} from 'node:path';
import {writeTone} from '../../tests/fixtures/suite-adapter/decoded-media';
for(const size of (process.env.GROUP_PILOT_SIZES??'3,6').split(',').map(Number))test(`pilot login and group tiles at ${size}`,async()=>{
 test.setTimeout(180000);
 const state=JSON.parse(readFileSync('.dev/suite-pilot/private/accounts.json','utf8'));
 const extra=JSON.parse(readFileSync('.dev/suite-pilot/private/group-accounts.json','utf8'));
 const accounts=Object.entries({...state.accounts,...extra}).slice(0,size);
 const tone=mkdtempSync(resolve('.dev/pilot-group-media-'))+'/tone.wav';writeTone(tone);
 const browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--use-file-for-fake-audio-capture='+tone]});
 const pages=[];const joins=[];let removed=false;
 try {
  for(const [user,password] of accounts){
   const page=await browser.newPage({viewport:{width:1440,height:1000}});pages.push(page);
   await page.addInitScript((index)=>{const w=window as any;w.pilotPeers=[];const PC=RTCPeerConnection;w.RTCPeerConnection=class extends PC{constructor(...args:ConstructorParameters<typeof RTCPeerConnection>){super(...args);w.pilotPeers.push(this);}};w.pilotSignals=[];const Native=WebSocket;w.WebSocket=class extends Native{constructor(url:string,protocols?:string|string[]){super(url,protocols);this.addEventListener('message',event=>{const m=JSON.parse(event.data);if(['receiverPolicy','producer','producerClosed'].includes(m.event))w.pilotSignals.push(m);});}};const native=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=async c=>{if(c?.video)return native({video:{width:640,height:360,frameRate:15}});const context=new AudioContext(),oscillator=context.createOscillator(),gain=context.createGain(),destination=context.createMediaStreamDestination();oscillator.frequency.value=300+index*30;gain.gain.value=[.8,.4,.2,.08,.02,.01][index];oscillator.connect(gain).connect(destination);oscillator.start();await context.resume();(window as any).pilotInput={context,gain,index};return destination.stream;};navigator.mediaDevices.getDisplayMedia=async()=>{const c=document.createElement('canvas');c.width=640;c.height=360;const x=c.getContext('2d')!;let n=0;setInterval(()=>{x.fillStyle=n++%2?'#f06':'#06f';x.fillRect(0,0,640,360);},100);return c.captureStream(10);};},pages.length-1);
   await page.goto(state.url);await page.locator('#login_email').fill(user);await page.locator('#login_password').fill(String(password));await page.getByRole('button',{name:'Continue',exact:true}).click();
   await expect(page.getByRole('heading',{name:'Group call',exact:true})).toBeVisible({timeout:5000});
   const began=Date.now();await page.getByRole('button',{name:'Join',exact:true}).click();await expect(page.getByRole('button',{name:'Enable microphone',exact:true})).toBeEnabled({timeout:3000});joins.push(Date.now()-began);
   await page.getByRole('button',{name:'Enable microphone',exact:true}).click();await page.getByRole('button',{name:'Enable camera',exact:true}).click();
  }
  for(const [receiver,page] of pages.entries()){
   await page.bringToFront();
   const grid=page.getByRole('region',{name:'Participant grid'});await expect(grid.locator('article')).toHaveCount(size);
   if(receiver===0)await expect(grid.locator('article').filter({hasText:'Speaking'})).toHaveCount(Math.min(size,4));
   if(receiver<3)await expect(grid.locator('article').filter({hasText:'(You)'})).toContainText('Speaking');
   await expect.poll(()=>grid.locator('video').evaluateAll((els:HTMLVideoElement[])=>els.filter(v=>v.videoWidth>0&&!v.paused).length)).toBe(size);
   let video:any[]=[];const videoDeadline=Date.now()+10000;
   for(;;){
   video=await grid.locator('video').evaluateAll(async(els:HTMLVideoElement[])=>Promise.all(els.map(async v=>{
    const track=(v.srcObject as MediaStream)?.getVideoTracks()[0];let frames=0,token=0;const frame=()=>{frames++;token=v.requestVideoFrameCallback(frame);};token=v.requestVideoFrameCallback(frame);
    const c=document.createElement('canvas');c.width=80;c.height=45;const x=c.getContext('2d')!;const hashes=[];
    for(let i=0;i<10;i++){await new Promise(r=>setTimeout(r,250));x.drawImage(v,0,0,80,45);const pixels=x.getImageData(0,0,80,45).data;let hash=2166136261;for(let j=0;j<pixels.length;j+=4)hash=Math.imul(hash^pixels[j],16777619);hashes.push(hash>>>0);}
    v.cancelVideoFrameCallback(token);return {frames,unique:new Set(hashes).size,width:v.videoWidth,height:v.videoHeight,connected:v.isConnected,sourceChanged:track!==(v.srcObject as MediaStream)?.getVideoTracks()[0]};
   })));
   if(video.length===size&&video.every(row=>row.connected&&!row.sourceChanged&&row.width>0))break;
   console.log('PILOT_VIDEO_EPOCH_RESET',JSON.stringify({size,receiver,video}));if(Date.now()>videoDeadline)throw Error('Pilot video attachments did not settle');
   }
   console.log('PILOT_VIDEO',JSON.stringify({size,receiver,video}));
   for(const row of video){expect(row.frames).toBeGreaterThanOrEqual(2);expect(row.unique).toBeGreaterThan(1);}
   await expect.poll(()=>page.locator('audio:not([muted])').evaluateAll((els:HTMLAudioElement[])=>els.filter(e=>!e.muted&&!e.paused).length)).toBe(Math.min(3,size-1));
   let audio:any[]=[];const audioDeadline=Date.now()+10000;
   for(;;){
   audio=await page.locator('audio').evaluateAll(async(els:HTMLAudioElement[])=>{
    const context=new AudioContext();await context.resume();
    const sampleAudio=async(e:HTMLAudioElement)=>{
     const input=context.createMediaStreamSource(e.srcObject as MediaStream),analyser=context.createAnalyser();input.connect(analyser);const samples=new Float32Array(analyser.fftSize),rms=[];
     try{for(let i=0;i<6;i++){await new Promise(r=>setTimeout(r,150));analyser.getFloatTimeDomainData(samples);rms.push(Math.sqrt(samples.reduce((sum,v)=>sum+v*v,0)/samples.length));}return {rms,paused:e.paused,context:context.state,connected:e.isConnected,enabled:(e.srcObject as MediaStream)?.getAudioTracks()[0]?.enabled,track:(e.srcObject as MediaStream)?.getAudioTracks()[0]?.id};}finally{input.disconnect();}
    };
    try{return await Promise.all(els.flatMap(e=>e.muted?[]:[sampleAudio(e)]));}finally{await context.close();}
   });
   if(audio.length===Math.min(3,size-1)&&audio.every(row=>row.connected))break;
   console.log('PILOT_AUDIO_EPOCH_RESET',JSON.stringify({size,receiver,audio}));if(Date.now()>audioDeadline)throw Error('Pilot audio attachments did not settle');
   }
   console.log('PILOT_AUDIO',JSON.stringify({size,receiver,audio}));
   expect(audio).toHaveLength(Math.min(3,size-1));for(const row of audio){expect(row.paused).toBe(false);expect(row.rms.filter((v:number)=>v>.005).length).toBeGreaterThanOrEqual(5);}
   console.log('PILOT_GROUP_RESULT',JSON.stringify({size,receiver,joins,video,audio}));
  }

  const host=pages[0],target=pages.at(-1)!,management=host.getByRole('region',{name:'Call management'});
  await expect(management).toBeVisible();
  await host.getByRole('button',{name:'Share screen',exact:true}).click();
  for(const page of pages)await expect.poll(()=>page.getByRole('region',{name:'Screen sharing'}).locator('video').evaluateAll((els:HTMLVideoElement[])=>els.filter(v=>v.videoWidth>0&&!v.paused).length)).toBe(1);
  const label=await target.getByRole('region',{name:'Participant grid'}).locator('article').filter({hasText:'(You)'}).getAttribute('aria-label');
  await target.getByRole('button',{name:'Mute microphone',exact:true}).click();
  await expect(host.getByRole('region',{name:'Participant grid'}).getByRole('article',{name:label!,exact:true})).toContainText('Muted');
  await target.getByRole('button',{name:'Enable microphone',exact:true}).click();
  const row=management.getByText(accounts.at(-1)![0],{exact:true}).locator('..');
  const removedAt=Date.now();await row.getByRole('button',{name:'Remove participant',exact:true}).click();removed=true;
  await expect(target.getByRole('alert')).toContainText('unavailable',{timeout:10000});
  for(const page of pages.slice(0,-1))await expect(page.getByRole('region',{name:'Participant grid'}).locator('article')).toHaveCount(size-1);
  await row.getByRole('button',{name:'Allow to join',exact:true}).click();removed=false;
  await target.getByRole('button',{name:'Leave',exact:true}).click();const readmitAt=Date.now();await target.getByRole('button',{name:'Join',exact:true}).click();
  await expect(target.getByRole('button',{name:'Enable microphone',exact:true})).toBeEnabled({timeout:3000});
  await target.getByRole('button',{name:'Enable microphone',exact:true}).click();await target.getByRole('button',{name:'Enable camera',exact:true}).click();
  for(const page of pages)await expect(page.getByRole('region',{name:'Participant grid'}).locator('article')).toHaveCount(size);
  const readmitMs=Date.now()-readmitAt;expect(readmitMs).toBeLessThan(10000);
  await host.getByRole('button',{name:'End call',exact:true}).click();
  for(const page of pages.slice(1))await expect(page.getByRole('alert')).toContainText('unavailable',{timeout:10000});
  for(const page of pages.slice(1))await page.getByRole('button',{name:'Leave',exact:true}).click();
  await host.getByRole('button',{name:'Start next call',exact:true}).click();await expect(host.getByRole('button',{name:'Start next call',exact:true})).not.toBeVisible();await expect(host.getByRole('button',{name:'Join',exact:true})).toBeVisible();
  console.log('PILOT_GROUP_CONTROLS',JSON.stringify({size,removedAt,readmitMs,screenshare:true,muted:true,ended:true,nextCallReady:true}));
 }catch(error){for(const [index,p] of pages.entries()){console.log('PILOT_NATIVE',JSON.stringify(await p.evaluate(async()=>Promise.all((window as any).pilotPeers.map(async(pc:RTCPeerConnection)=>[...(await pc.getStats()).values()].filter((r:any)=>r.type==='inbound-rtp'&&(r.kind??r.mediaType)==='audio'||r.type==='media-source'&&(r.kind??r.mediaType)==='audio'))))));console.log('PILOT_INPUT',JSON.stringify(await p.evaluate(index=>({index,state:(window as any).pilotInput?.context.state,gain:(window as any).pilotInput?.gain.gain.value,signal:(window as any).pilotSignals}),index)));console.log('PILOT_FAILURE_PAGE',await p.locator('body').innerText());}throw error;}finally{if(removed)await pages[0].getByRole('region',{name:'Call management'}).getByText(accounts.at(-1)![0],{exact:true}).locator('..').getByRole('button',{name:'Allow to join',exact:true}).click({timeout:5000}).catch(()=>{});for(const page of pages)await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:2000}).catch(()=>{});if(await pages[0]?.getByRole('button',{name:'Start next call',exact:true}).isVisible())await pages[0].getByRole('button',{name:'Start next call',exact:true}).click();await browser.close();}
});
