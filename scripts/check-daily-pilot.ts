import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {chromium,expect} from '@playwright/test';
import {writeTone} from '../tests/fixtures/suite-adapter/decoded-media.js';
execFileSync('python3',['scripts/check-suite-pilot-assets.py'],{stdio:'inherit'});
const root=resolve('.dev/suite-pilot');
const extra=JSON.parse(readFileSync(root+'/private/group-accounts.json','utf8'));
const state=JSON.parse(readFileSync(root+'/private/accounts.json','utf8'));
const tone=root+'/private/check-tone.wav';writeTone(tone);
const browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+tone]});
const pages=[];
try{
 for(const [user,password] of Object.entries({...state.accounts,...extra}).slice(0,3)){
  const context=await browser.newContext({permissions:['microphone','camera']});
  if(process.env.PILOT_CHECK_ICE==='relay')await context.addInitScript(()=>{
   const Native=window.RTCPeerConnection,peers:RTCPeerConnection[]=[];Object.assign(window,{__pilotPeers:peers});
   window.RTCPeerConnection=class extends Native {
    constructor(config?:RTCConfiguration){super({...config,iceTransportPolicy:'relay'});peers.push(this);}
    setConfiguration(config:RTCConfiguration){super.setConfiguration({...config,iceTransportPolicy:'relay'});}
   };
  });
  const page=await context.newPage();pages.push(page);
  await page.goto(state.url);
  await page.locator('#login_email').fill(user);
  await page.locator('#login_password').fill(String(password));
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByRole('button',{name:'Join',exact:true})).toBeVisible({timeout:20000});
  await page.getByRole('button',{name:'Join',exact:true}).click();
  await page.getByRole('button',{name:'Enable microphone',exact:true}).click();
  await page.getByRole('button',{name:'Enable camera',exact:true}).click();
 }
 await pages[0].getByRole('button',{name:/^Chat/}).click();
 await pages[0].getByLabel('Message',{exact:true}).fill('<img src=x onerror=alert(1)>');
 await pages[0].getByRole('button',{name:'Send',exact:true}).click();
 for(const p of pages.slice(1))await p.getByRole('button',{name:/^Chat/}).click();
 for(const p of pages){await expect(p.getByRole('complementary',{name:'Chat',exact:true})).toContainText('<img src=x onerror=alert(1)>');expect(await p.locator('img[src="x"]').count()).toBe(0);}
 await pages[1].getByRole('button',{name:'Raise hand',exact:true}).click();
 for(const p of pages)await expect(p.getByRole('list',{name:'Raised hands'}).locator('li')).toHaveCount(1);
 await pages[0].getByRole('button',{name:'Lower hand',exact:true}).click();
 for(const p of pages)await expect(p.getByRole('list',{name:'Raised hands'}).locator('li')).toHaveCount(0);
 await pages[1].getByRole('button',{name:'React 👍',exact:true}).click();
 for(const p of pages)await expect(p.getByLabel('Reaction',{exact:true})).toContainText('👍');
 await pages[0].getByRole('button',{name:'Devices',exact:true}).click();
 const camera=pages[0].getByLabel('Camera',{exact:true});
 await camera.click();
 await pages[0].getByRole('option',{name:'Default',exact:true}).click();
 for(const [receiver,p] of pages.entries()){
  await expect.poll(()=>p.locator('video').evaluateAll((els:HTMLVideoElement[])=>els.filter(e=>!e.muted&&e.videoWidth>0&&!e.paused).length)).toBe(2);
  const rows=await p.locator('video').evaluateAll(async(els:HTMLVideoElement[])=>{
   const videos=els.filter(e=>!e.muted),hashes=videos.map(()=>new Set<number>()),before=videos.map(e=>e.getVideoPlaybackQuality().totalVideoFrames);
   const canvas=document.createElement('canvas');canvas.width=160;canvas.height=120;const c=canvas.getContext('2d',{willReadFrequently:true})!;
   for(let i=0;i<8;i++){await new Promise(r=>setTimeout(r,250));for(const [n,v] of videos.entries()){c.drawImage(v,0,0,160,120);let hash=2166136261;const pixels=c.getImageData(0,0,160,120).data;for(let k=0;k<pixels.length;k+=4)hash=Math.imul(hash^pixels[k],16777619);hashes[n].add(hash);}}
   return videos.map((v,n)=>({frames:v.getVideoPlaybackQuality().totalVideoFrames-before[n],unique:hashes[n].size}));
  });
  for(const row of rows){expect(row.frames).toBeGreaterThan(10);expect(row.unique).toBeGreaterThan(3);}
  console.log('DAILY_PILOT_MEDIA',JSON.stringify({receiver,rows}));
 }
 console.log('DAILY_PILOT_FEATURES_PASS');
 for(const page of pages){await page.getByRole('button',{name:'Leave',exact:true}).click();await expect(page.getByRole('button',{name:'Join',exact:true})).toBeEnabled({timeout:15000});}
 console.log('PERSISTENT_PILOT_LOGIN_AND_CALL_PASS');
}finally{
 for(const page of pages){if(!page.isClosed())await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:1000}).catch(()=>{});}
 await browser.close();
}
