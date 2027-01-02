import {gatewayOrigin} from './stack-urls';
import {observeMediaTiming,mediaTiming} from './media-timing';
import {test,expect,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
test.describe.configure({mode:'parallel'});
const snapshot=(p:Page)=>p.evaluate(()=>(window as any).call.snapshot);
for(const size of [3,10])test(`daily activity ${size}: delivery, history, hands, reactions and input continuity`,async({browser})=>{
 test.setTimeout(180000);
 const context=await browser.newContext(),pages:Page[]=[],room='daily-browser-'+crypto.randomUUID();
 await observeMediaTiming(context);
 async function join(index:number){
  const p=await context.newPage();pages.push(p);
  await p.addInitScript(()=>{const w=window as any;w.chatEvents=[];const Native=WebSocket;w.WebSocket=class extends Native {constructor(...args:ConstructorParameters<typeof WebSocket>){super(...args);this.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.event==='chat')w.chatEvents.push({message:m.data,at:Date.now()});});}};});
  await p.goto('http://127.0.0.1:7892');await p.locator('#room').fill(room);await p.locator('#subject').fill('daily-'+index);await p.locator('#join').click();await expect(p.locator('[data-finch-meeting=joined]')).toBeVisible();return p;
 }
 try{
  for(let i=0;i<size-1;i++)await join(i);
  const text='<img src=x onerror=alert(1)>',sent=Date.now();
  await pages[0].evaluate(text=>(window as any).call.chat.send(text),text);
  const latencies=[];
  for(const p of pages){await expect.poll(async()=>(await snapshot(p)).chat.messages.length).toBe(1);latencies.push(await p.evaluate(()=>(window as any).chatEvents[0].at)-sent);}
  const late=await join(size-1);await expect.poll(async()=>(await snapshot(late)).chat.messages[0]?.text).toBe(text);
  for(let i=0;i<3;i++)await pages[0].evaluate(i=>(window as any).call.chat.send('ordered-'+i),i);
  for(const p of pages){await expect.poll(async()=>(await snapshot(p)).chat.messages.map((m:any)=>m.text)).toEqual([text,'ordered-0','ordered-1','ordered-2']);await expect.poll(async()=>(await snapshot(p)).chat.unreadCount).toBe(p===pages[0]?0:p===late?3:4);await p.getByRole('button',{name:/^Chat/}).click();await expect.poll(async()=>(await snapshot(p)).chat.unreadCount).toBe(0);await expect(p.getByRole('region',{name:'Chat',exact:true})).toContainText(text);expect(await p.locator('img[src="x"]').count()).toBe(0);}
  await Promise.all(pages.map(p=>p.evaluate(()=>(window as any).call.hands.raise())));
  for(const p of pages)await expect.poll(async()=>(await snapshot(p)).hands.length).toBe(size);
  const hands=(await snapshot(pages[0])).hands;
  expect(new Set(hands.map((h:any)=>h.participantId)).size).toBe(size);
  for(const p of pages.slice(1))expect((await snapshot(p)).hands.map((h:any)=>h.participantId)).toEqual(hands.map((h:any)=>h.participantId));
  await pages[1].evaluate(()=>(window as any).call.reactions.send('👍'));
  for(const p of pages)await expect.poll(async()=>(await snapshot(p)).reactions[0]?.emoji).toBe('👍');
  await pages[0].evaluate(async()=>{const {camera,mic}=(window as any).call;await camera.enable();await mic.enable();});
  for(const p of pages.slice(1))await expect.poll(()=>p.evaluate(async()=>{const rows=await (window as any).call.diagnostics.inboundStats();return rows.some((r:any)=>r.source==='camera'&&r.framesDecoded>0)&&rows.some((r:any)=>r.source==='mic'&&r.totalAudioEnergy>0);})).toBe(true);
  await Promise.all(pages.slice(1).map(p=>p.evaluate(()=>{const w=window as any;w.continuity={last:{},gaps:[],ids:[],samples:[]};w.continuityTimer=setInterval(async()=>{for(const r of await w.call.diagnostics.inboundStats()){const c=w.continuity,key=r.participantId+' '+r.source,prev=c.last[key],value=r.source==='camera'?r.framesDecoded:r.totalAudioEnergy;c.samples.push({at:Date.now(),kind:r.source,value,visibility:document.visibilityState});if(c.samples.length>200)c.samples.shift();if(prev&&value>prev.value)c.gaps.push(Date.now()-prev.time);if(!prev||value>prev.value)c.last[key]={time:Date.now(),value,kind:r.source};c.ids.push(key);}},50);})));
  await pages[0].waitForTimeout(400);
  await pages[0].bringToFront();
  const devices=await pages[0].evaluate(async()=>{const c=(window as any).call,found=await c.devices.refresh();if(!found.cameras[0]||!found.mics[0])throw Error('Missing fake device');await c.camera.setDevice(found.cameras[0].id);await c.mic.setDevice(found.mics[0].id);if(c.snapshot.speaker.canSelect)await c.speaker.setDevice('');return {mics:found.mics.length,cameras:found.cameras.length};});
  await pages[0].evaluate(async()=>{const c=(window as any).call,media=navigator.mediaDevices,native=media.enumerateDevices.bind(media),ids=[c.snapshot.mic.deviceId,c.snapshot.camera.deviceId];media.enumerateDevices=async()=>(await native()).filter(d=>!ids.includes(d.deviceId));media.dispatchEvent(new Event('devicechange'));await new Promise(r=>setTimeout(r,400));media.enumerateDevices=native;});
  await pages[0].waitForTimeout(1500);
  console.log('DAILY_MEDIA_TIMING',JSON.stringify(await Promise.all(pages.map(mediaTiming))));
  const continuity=[];
  for(const p of pages.slice(1)){const row=await p.evaluate(()=>{const w=window as any;clearInterval(w.continuityTimer);return w.continuity;});console.log('DAILY_CONTINUITY_DIAGNOSTIC',JSON.stringify({browser:browser.browserType().name(),size,row}));expect(Object.keys(row.last)).toHaveLength(2);expect(row.gaps.length).toBeGreaterThan(0);expect(Math.max(...row.gaps)).toBeLessThan(1000);for(const last of Object.values(row.last) as any[])expect(Date.now()-last.time).toBeLessThan(1000);continuity.push({maximumGap:Math.max(...row.gaps),publications:[...new Set(row.ids)]});}
  for(const p of pages)await expect.poll(async()=>(await snapshot(p)).reactions.length).toBe(0);
  const supported=(await snapshot(pages[0])).speaker.canSelect;await pages[0].getByRole('button',{name:'Devices'}).click();expect(await pages[0].getByLabel('Speaker').count()).toBe(supported?1:0);
  const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
  const removed=pages.at(-1)!,before=await removed.evaluate(()=>(window as any).chatEvents.length);
  await fetch(gatewayOrigin+'/v1/moderation',{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify({kind:'ban_subject',room,subject:'daily-'+(size-1),operation_id:crypto.randomUUID()})});
  await expect.poll(async()=>(await snapshot(removed)).status).toBe('ended');
  await pages[1].evaluate(()=>(window as any).call.chat.send('after ban'));
  await expect.poll(async()=>(await snapshot(pages[0])).chat.messages.at(-1)?.text).toBe('after ban');
  expect(await removed.evaluate(()=>(window as any).chatEvents.length)).toBe(before);
  for(const p of pages)latencies.push(...await p.evaluate(()=>(window as any).chatEvents.map((e:any)=>e.at-e.message.time)));
  const sorted=latencies.sort((a,b)=>a-b),p95=sorted[Math.ceil(sorted.length*.95)-1];expect(p95).toBeLessThan(500);
  console.log('DAILY_RESULT',JSON.stringify({browser:browser.browserType().name(),size,p95,latencies,devices,continuity}));
 }finally{for(const p of pages)await p.evaluate(()=>(window as any).call?.leave()).catch(()=>{});await context.close();}
});

for(const size of [3,10])test(`polls and pinned chat ${size}: roles, changing votes, close and late join`,async({browser})=>{
 test.setTimeout(120000);
 const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
 const room='polls-'+crypto.randomUUID(),context=await browser.newContext(),pages:Page[]=[];
 async function join(index:number){
  const role=index===0?'host':index===1?'cohost':'guest';
  const grantBody=index===0?{room,subject:'poll-'+index,role,meeting_type:'open'}:{room,subject:'poll-'+index,role};
  const response=await fetch(`http://127.0.0.1:${process.env.SERVER_PORT??7880}/v1/grants`,{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify(grantBody)});
  const grant=await response.json();expect(response.ok).toBe(true);
  const page=await context.newPage();pages.push(page);await page.goto('http://127.0.0.1:7892');
  await page.evaluate(grant=>(window as any).call.join({getGrant:async()=>grant}),grant);return page;
 }
 try{
  for(let i=0;i<size-1;i++)await join(i);
  const host=pages[0],cohost=pages[1];
  const poll=await host.evaluate(()=>(window as any).call.polls.create({question:'Choose?',options:['First','Second']}));
  const message=await host.evaluate(()=>(window as any).call.chat.send('Pinned for everyone'));
  await cohost.evaluate(id=>(window as any).call.chat.pin(id),message.id);
  const late=await join(size-1);
  for(const page of pages){await expect.poll(async()=>(await snapshot(page)).polls[0]?.id).toBe(poll.id);await page.getByRole('button',{name:/^Chat/}).click();await expect(page.getByLabel('Pinned message')).toContainText('Pinned for everyone');}
  const guest=late;
  expect(await guest.evaluate(async()=>{try{await (window as any).call.polls.create({question:'forged',options:['A','B']});return 'accepted'}catch(e:any){return e.detail}})).toBe('action_denied');
  for(const page of pages)await page.evaluate(id=>(window as any).call.polls.vote(id,0),poll.id);
  await guest.evaluate(id=>(window as any).call.polls.vote(id,0),poll.id);
  expect((await snapshot(host)).polls[0].options.map((o:any)=>o.votes)).toEqual([size,0]);
  expect(await guest.evaluate(async id=>{try{await (window as any).call.polls.vote(id,99);return 'accepted'}catch(e:any){return e.detail}},poll.id)).toBe('invalid_option');
  await guest.evaluate(id=>(window as any).call.polls.vote(id,1),poll.id);
  for(const page of pages)await expect.poll(async()=>(await snapshot(page)).polls[0].options.map((o:any)=>o.votes)).toEqual([size-1,1]);
  await cohost.evaluate(id=>(window as any).call.polls.close(id),poll.id);
  expect(await guest.evaluate(async id=>{try{await (window as any).call.polls.vote(id,0);return 'accepted'}catch(e:any){return e.detail}},poll.id)).toBe('poll_closed');
  await host.evaluate(()=>(window as any).call.chat.unpin());
  for(const page of pages)await expect.poll(async()=>(await snapshot(page)).chat.pinned).toBe(undefined);
  const report=await guest.evaluate(()=>(window as any).call.diagnostics.createReport());
  expect(Buffer.byteLength(report)).toBeLessThanOrEqual(32768);expect(report).not.toContain('Pinned for everyone');expect(report).not.toContain('poll-'+(size-1));
  console.log('POLLS_RESULT',JSON.stringify({browser:browser.browserType().name(),size,tallies:[size-1,1],reportBytes:Buffer.byteLength(report)}));
 }finally{for(const page of pages)await page.evaluate(()=>(window as any).call.leave()).catch(()=>{});await context.close();}
});
