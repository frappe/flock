import {nodeControl} from '../node-control.js'
import {start} from '../../../packages/server/src/index.js'
import {chromium, expect, type Browser, type Page} from '@playwright/test'
import {writeFileSync,readFileSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {test} from 'node:test'
import {expectRemoteAudio, checkDecodedAudio, checkMovingVideo, writeTone} from './decoded-media.js'
const fixture=await nodeControl(import.meta.url)
test('two isolated normal users join internal page and decode bidirectional media and enforce a live ban',async(t)=>{
 const root=process.cwd(),base=resolve('.dev/suite-adapter'),bench=base+'/test-bench';
 const app=await start({port:0,rtcPort:50572,workerCount:1});
 t.after(()=>app.close());
 const port=(app.server.address() as any).port;
 const env={...process.env,PYTHONPATH:[base+'/full-source',base+'/python-deps',root+'/.dev/control-bench/apps/frappe',bench].join(':')};
 mkdirSync(base+'/browser-private',{mode:0o700,recursive:true});
 writeFileSync(base+'/browser-private/credential.json',JSON.stringify(fixture.alpha),{mode:0o600});
 writeFileSync(base+'/browser-private/input.json',JSON.stringify({port,password:crypto.randomUUID(),credential:base+'/browser-private/credential.json',project:fixture.alpha.id}),{mode:0o600});
 execFileSync(root+'/.dev/control-bench/env/bin/python',[root+'/tests/fixtures/suite-adapter/browser_boot.py'],{env,cwd:bench+'/sites',stdio:'pipe'});
 const state=JSON.parse(readFileSync(base+'/browser-private/output.json','utf8'));
 writeFileSync(bench+'/review_wsgi.py',`import frappe.app\nfrappe.app._sites_path=${JSON.stringify(bench+'/sites')}\napplication=frappe.app.application_with_statics()\n`);
 const server=spawn(root+'/.dev/control-bench/env/bin/gunicorn',['--bind','127.0.0.1:18079','--chdir',bench+'/sites','review_wsgi:application'],{cwd:bench,env,stdio:'ignore'});
 let browser:Browser|undefined;
 try{
  const url='http://127.0.0.1:18079';
  for(let i=0;i<50;i++){try{await fetch(url+'/api/method/ping',{headers:{'X-Frappe-Site-Name':'suite-adapter-review.localhost'}});break}catch{await new Promise(r=>setTimeout(r,100))}}
  const tone=resolve(base,'browser-private/tone.wav');writeTone(tone);
  browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+tone]});
  const pages:Page[]=[];
  const admissionRequests:any[]=[];
  for(const user of state.users){
   const ctx=await browser.newContext({extraHTTPHeaders:{'X-Frappe-Site-Name':'suite-adapter-review.localhost'},permissions:['microphone','camera']});
   const login=await ctx.request.post(url+'/api/method/login',{form:{usr:user,pwd:state.password}});if(!login.ok())throw Error('Isolated login failed: '+login.status());
   const page=await ctx.newPage();page.on('request',r=>{if(r.url().endsWith('/suite.meet.api.internal_sdk.join'))admissionRequests.push(r);});page.on('pageerror', e=>console.log('PAGE_ERROR',e.name,e.message));page.on('response',async r=>{if(r.url().includes('suite.meet.api.internal_sdk.')){const d=await r.json().catch(()=>({}));console.log('ADAPTER_STATUS',r.status(),d.exc_type,typeof d.message==='string'&&/^[a-z_]+$/.test(d.message)?d.message:'');}});await page.goto(url+'/meet/internal-sdk/'+state.room);
   await page.getByRole('button',{name:'Join',exact:true}).click({timeout:20000});
   await page.getByRole('button',{name:'Enable microphone',exact:true}).waitFor({state:'visible',timeout:15000});
   await page.getByRole('button',{name:'Enable microphone',exact:true}).click();
   await page.getByRole('button',{name:'Mute microphone',exact:true}).waitFor({state:'visible',timeout:10000});
   pages.push(page);
   console.log('NORMAL_USER_MIC_ENABLED');
  }
  for (const page of pages) await expectRemoteAudio(page, 1, 10000);
  for(const page of pages) await page.getByRole('button',{name:'Enable camera',exact:true}).click();
  for(let i=0;i<pages.length;i++) {
   console.log('DECODED_AUDIO',i,JSON.stringify(await checkDecodedAudio(pages[i])));
   console.log('MOVING_REMOTE_VIDEO',i,JSON.stringify(await checkMovingVideo(pages[i])));
  }
  for(const page of pages){
   await page.getByRole('button',{name:'Disable camera',exact:true}).click();
   await page.getByRole('button',{name:'Enable camera',exact:true}).waitFor();
  }
  for(const page of pages){
   await page.getByRole('button',{name:'Mute microphone',exact:true}).click();
   await page.getByRole('button',{name:'Enable microphone',exact:true}).waitFor();
   await page.getByRole('button',{name:'Enable camera',exact:true}).click();
   await page.getByRole('button',{name:'Disable camera',exact:true}).waitFor();
   await page.getByRole('button',{name:'Disable camera',exact:true}).click();
   await page.getByRole('button',{name:'Enable camera',exact:true}).waitFor();
  }
  for(const page of pages) await page.getByRole('button',{name:'Enable microphone',exact:true}).click();
  for (const page of pages) await expectRemoteAudio(page, 1);
  const host=pages[0], target=pages[1];
  const headers=await admissionRequests[0].allHeaders();
  const csrf=headers['x-frappe-csrf-token'];
  if(!csrf)throw Error('Real CSRF-backed admission header absent');
  const moderate=await host.request.post(url+'/api/v2/method/suite.meet.api.internal_sdk.moderate',{
   headers:{'X-Frappe-CSRF-Token':csrf},data:{meeting_id:state.room,target:state.users[1],kind:'ban_subject'}});
  if(!moderate.ok())throw Error('Live host ban failed: '+moderate.status());
  const moderationStatus=(await moderate.json()).data?.status;
  if(!['pending','enforced'].includes(moderationStatus))throw Error('Invalid moderation receipt status');
  console.log('LIVE_BAN_ACCEPTED',moderate.status(),moderationStatus);
  const admission=(await (await admissionRequests[0].response())!.json()).data;
  const hostParams=admissionRequests[0].postDataJSON();
  await expect.poll(async()=>{
   const renewed=await host.request.post(url+'/api/v2/method/suite.meet.api.internal_sdk.fresh_grant',{
    headers:{'X-Frappe-CSRF-Token':csrf},
    data:{...hostParams,version:admission.route.version}});
   if(renewed.status()===417)return 'pending';
   if(!renewed.ok())throw Error('Host ordinary grant failed: '+renewed.status());
   const data=(await renewed.json()).data;
   if(data.route.session!==admission.route.session)throw Error('Host session changed during moderation');
   return 'reconciled';
  },{timeout:20000}).toBe('reconciled');
  console.log('ORDINARY_GRANT_RECONCILED_DELIVERY');
  await expectRemoteAudio(host, 0, 20000);
  await expect(target.getByRole('button',{name:'Enable microphone',exact:true})).toBeDisabled({timeout:20000});
  await expect(target.locator('audio')).toHaveCount(0);
  const deniedHeaders=await admissionRequests[1].allHeaders();
  const denied=await target.request.post(url+'/api/v2/method/suite.meet.api.internal_sdk.join',{
   headers:{'X-Frappe-CSRF-Token':deniedHeaders['x-frappe-csrf-token']},
   data:{meeting_id:state.room,activation:crypto.randomUUID()}});
  if(denied.status()!==403)throw Error('Banned admission was not forbidden: '+denied.status());
  await expect(host.getByRole('button',{name:'Mute microphone',exact:true})).toBeEnabled();
  console.log('LIVE_BAN_MEDIA_REMOVED_AND_REJOIN_DENIED');
  for(const page of pages){await page.getByRole('button',{name:'Leave',exact:true}).click();await page.getByRole('button',{name:'Join',exact:true}).waitFor();}
 }finally{await browser?.close();server.kill('SIGTERM');await app.close();execFileSync(root+'/.dev/control-bench/env/bin/python',[root+'/tests/fixtures/suite-adapter/browser_cleanup.py'],{env,cwd:bench+'/sites',stdio:'pipe'});}

})
