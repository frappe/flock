import {readFileSync} from 'node:fs';
import {WebSocket} from 'ws';
import {randomUUID} from 'node:crypto';
import {chromium,firefox,expect} from '@playwright/test';
const accounts=JSON.parse(readFileSync('.dev/suite-pilot/private/accounts.json','utf8'));
const browserType=process.env.FAULT_BROWSER==='firefox'?firefox:chromium;
const browser=await browserType.launch({headless:true,...browserType===firefox?{firefoxUserPrefs:{'media.navigator.streams.fake':true,'media.navigator.permission.disabled':true,'media.autoplay.default':0}}:{args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']}});
try{
 const context=await browser.newContext(),[user,password]=Object.entries(accounts.accounts)[0];
 expect((await context.request.post('http://127.0.0.1:18082/api/method/login',{form:{usr:user,pwd:String(password)}})).ok()).toBe(true);
 const page=await context.newPage();page.setDefaultTimeout(15000);
 let snapshots=0;
 page.on('websocket',ws=>ws.on('framesent',frame=>{try{if(JSON.parse(String(frame.payload)).method==='lobbySnapshot')snapshots++}catch{}}));
 await page.goto(accounts.url);const joined=page.waitForResponse(r=>r.url().endsWith('internal_sdk.join')&&r.ok());await page.getByRole('button',{name:'Join',exact:true}).click();
 const admission=(await (await joined).json()).data;
 await expect(page.getByRole('button',{name:'Enable microphone',exact:true})).toBeEnabled();
 await page.waitForTimeout(1000);const before=snapshots;
 await page.waitForTimeout(3000);
 console.log('PILOT_IDLE_LOBBY_READS',snapshots-before);
 expect(snapshots-before,'health snapshots must not poll the waiting list').toBeLessThanOrEqual(1);
 const state=JSON.parse(readFileSync('.dev/suite-pilot/state.json','utf8'));
 const config=JSON.parse(readFileSync(`.dev/suite-pilot/bench/sites/${state.site}/site_config.json`,'utf8')).meet_internal_sdk;
 const credential=JSON.parse(readFileSync(config.credential_file,'utf8'));
 const timings:number[]=[];
 for(let i=0;i<10;i++){
  const name='Freshness visitor '+i;
  const response=await fetch(config.api_url+'/v1/grants',{method:'POST',headers:{authorization:'Bearer '+credential.secret},body:JSON.stringify({room:admission.grant.room,session:admission.grant.session,incarnation:admission.grant.incarnation,subject:'freshness-'+randomUUID(),role:'guest',display_name:name,ttl:60})});
  expect(response.ok).toBe(true);const grant=await response.json();
  const ws=new WebSocket(config.signaling_url);
  try{
   await new Promise<void>((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)});
   const began=Date.now();ws.send(JSON.stringify({id:1,method:'enterLobby',data:grant}));
   await expect(page.getByRole('region',{name:'Waiting room'})).toContainText(name,{timeout:1000});
   timings.push(Date.now()-began);
  }finally{ws.close()}
  await expect(page.getByRole('region',{name:'Waiting room'})).toHaveCount(0);
 }
 timings.sort((a,b)=>a-b);
 console.log('PILOT_RENDERED_WAITING_TIMING',JSON.stringify({browser:browserType.name(),samples:10,p50:timings[4],p95:timings[9],max:timings[9],timings}));
 expect(timings[9]).toBeLessThan(1000);
 await page.getByRole('button',{name:'Leave',exact:true}).click();
}finally{await browser.close()}
