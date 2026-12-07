import {readFileSync} from 'node:fs';
import {chromium,expect} from '@playwright/test';
const accounts=JSON.parse(readFileSync('.dev/suite-pilot/private/accounts.json','utf8'));
const browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
try{
 const context=await browser.newContext({permissions:['camera','microphone']});
 const [usr,pwd]=Object.entries(accounts.accounts)[0];
 expect((await context.request.post('http://127.0.0.1:18082/api/method/login',{form:{usr,pwd:String(pwd)}})).ok()).toBe(true);
 const page=await context.newPage();await page.goto(accounts.url);
 await page.getByRole('button',{name:'Preview camera and microphone',exact:true}).click();
 await expect.poll(()=>page.locator('video').evaluateAll((videos:HTMLVideoElement[])=>videos.some(v=>v.muted&&v.videoWidth>0))).toBe(true);
 const previewId=await page.locator('video').first().evaluate((video:HTMLVideoElement)=>video.srcObject instanceof MediaStream?video.srcObject.getVideoTracks()[0]?.id:undefined);
 await page.getByRole('button',{name:'Join',exact:true}).click();
 await expect(page.getByRole('button',{name:'Mute microphone',exact:true})).toBeEnabled({timeout:15000});
 await expect.poll(()=>page.locator('video').evaluateAll((videos:HTMLVideoElement[],id)=>videos.some(v=>v.muted&&v.srcObject instanceof MediaStream&&v.srcObject.getVideoTracks()[0]?.id===id),previewId)).toBe(true);
 await page.getByRole('button',{name:'Leave',exact:true}).click();
 console.log('PILOT_PREVIEW_SAME_TRACK_PASS');
}finally{await browser.close();}
