import {nodeControl} from '../node-control.js'
import {start} from '../../../packages/server/src/index.js'
import {chromium, expect, type Browser, type Page} from '@playwright/test'
import {writeFileSync,readFileSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {test} from 'node:test'
import {expectRemoteAudio, checkDecodedAudio, checkMovingVideo, writeTone} from './decoded-media.js'
const fixture=await nodeControl(import.meta.url)
test('everyday Suite calls rejoin, remove/readmit, expire login and start the next call',async(t)=>{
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
  const pages:Page[]=[];const sockets:Array<()=>void>=[];
  const admissionRequests:any[]=[];
  for(const user of state.users){
   const ctx=await browser.newContext({extraHTTPHeaders:{'X-Frappe-Site-Name':'suite-adapter-review.localhost'},permissions:['microphone','camera']});
   const position=pages.length;await ctx.routeWebSocket('**/signal',ws=>{
    const server=ws.connectToServer();
    sockets[position]=()=>{
     const close={code:4008,reason:'Fresh grant required'};
     void server.close(close);void ws.close(close);
    };
   });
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
  const host=pages[0],member=pages[1];
  await expect(host.getByRole('button',{name:'Remove participant',exact:true})).toBeVisible();
  await expect(member.getByRole('region',{name:'Call management'})).toHaveCount(0);
  const original=(await (await admissionRequests[1].response())!.json()).data.route;
  const enable=async(page:any)=>{
   await page.getByRole('button',{name:'Enable microphone',exact:true}).click();
   await page.getByRole('button',{name:'Enable camera',exact:true}).click();
   await expect(page.getByRole('button',{name:'Disable camera',exact:true})).toBeEnabled();
  };
  const join=async(page:any)=>{await page.getByRole('button',{name:'Join',exact:true}).click();await page.getByRole('button',{name:'Enable microphone',exact:true}).waitFor();await enable(page);};
  await host.getByRole('button',{name:'Enable camera',exact:true}).click();
  await member.getByRole('button',{name:'Leave',exact:true}).click();
  await expect(member.getByRole('button',{name:'Join',exact:true})).toBeEnabled({timeout:15000});
  await join(member);
  const rejoined=(await (await admissionRequests.at(-1).response())!.json()).data.route;
  expect(rejoined).toEqual(original);
  console.log('VOLUNTARY_REJOIN_DECODED_AUDIO',JSON.stringify(await checkDecodedAudio(host)));
  console.log('VOLUNTARY_REJOIN_MOVING_VIDEO',JSON.stringify(await checkMovingVideo(host)));
  console.log('EVERYDAY_LEAVE_REJOIN_SAME_CALL');
  await host.getByRole('button',{name:'Remove participant',exact:true}).click();
  await expect(host.getByRole('button',{name:'Allow to join',exact:true})).toBeEnabled({timeout:15000});
  await expect(member.getByRole('button',{name:'Enable microphone',exact:true})).toBeDisabled({timeout:15000});
  await expectRemoteAudio(host, 0);
  await member.getByRole('button',{name:'Leave',exact:true}).click();
  await expect(member.getByRole('button',{name:'Join',exact:true})).toBeEnabled({timeout:15000});
  await member.getByRole('button',{name:'Join',exact:true}).click();
  await expect(member.getByText('Waiting for host approval.',{exact:false})).toBeVisible();
  await expect(member.getByRole('button',{name:'Enable microphone',exact:true})).toBeDisabled();
  await expectRemoteAudio(member, 0);
  await expectRemoteAudio(host, 0);
  await member.getByRole('button',{name:'Leave',exact:true}).click();
  await host.getByRole('button',{name:'Allow to join',exact:true}).click();
  await expect(host.getByRole('button',{name:'Remove participant',exact:true})).toBeEnabled();
  await join(member);
  console.log('READMITTED_AUDIO',JSON.stringify(await checkDecodedAudio(host)));
  console.log('READMITTED_VIDEO',JSON.stringify(await checkMovingVideo(host)));
  console.log('EVERYDAY_REMOVE_REQUIRES_HOST_READMISSION_WITHOUT_BAN');
  const expired=member.waitForResponse((r:any)=>r.url().endsWith('/suite.meet.api.internal_sdk.fresh_grant'));
  await member.context().clearCookies();sockets[1]();
  expect([401,403]).toContain((await expired).status());
  await expectRemoteAudio(host, 0, 15000);
  const login=await member.context().request.post(url+'/api/method/login',{form:{usr:state.users[1],pwd:state.password}});expect(login.ok()).toBe(true);
  await new Promise(r=>setTimeout(r,5000));
  await expectRemoteAudio(host, 0);
  await member.goto(url+'/meet/internal-sdk/'+state.room);
  await expect(member.getByRole('button',{name:'Join',exact:true})).toBeEnabled({timeout:15000});
  await expect(member.locator('audio')).toHaveCount(0);await expect(member.locator('video')).toHaveCount(0);
  await join(member);console.log('EVERYDAY_COOKIE_EXPIRY_FENCED_UNTIL_EXPLICIT_JOIN');
  await host.getByRole('button',{name:'End call',exact:true}).click();
  await expect(host.getByRole('button',{name:'Start next call',exact:true})).toBeEnabled({timeout:15000});
  await expect(member.getByRole('button',{name:'Enable microphone',exact:true})).toBeDisabled();
  await member.getByRole('button',{name:'Leave',exact:true}).click();
  await host.getByRole('button',{name:'Start next call',exact:true}).click();
  await expect(host.getByRole('button',{name:'Start next call',exact:true})).toHaveCount(0);
  await join(host);await join(member);
  const next=(await (await admissionRequests.at(-1).response())!.json()).data.route;
  expect(next.incarnation).toBe(original.incarnation+1);expect(next.session).not.toBe(original.session);expect(next.version).not.toBe(original.version);
  for(let i=0;i<pages.length;i++){
   console.log('NEXT_CALL_AUDIO',i,JSON.stringify(await checkDecodedAudio(pages[i])));
   console.log('NEXT_CALL_VIDEO',i,JSON.stringify(await checkMovingVideo(pages[i])));
  }
  console.log('EVERYDAY_END_AND_NEXT_CALL_NEW_INCARNATION');
  for(const page of pages){await page.getByRole('button',{name:'Leave',exact:true}).click();await expect(page.getByRole('button',{name:'Join',exact:true})).toBeEnabled({timeout:15000});}
 }finally{await browser?.close();server.kill('SIGTERM');await app.close();execFileSync(root+'/.dev/control-bench/env/bin/python',[root+'/tests/fixtures/suite-adapter/browser_cleanup.py'],{env,cwd:bench+'/sites',stdio:'pipe'});}
})
