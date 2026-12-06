import {gatewayOrigin,reactDemoOrigin} from './stack-urls';
import {observeMediaTiming,mediaTiming} from './media-timing';
import {test,expect,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
test.describe.configure({mode:'parallel'});
const snapshot=(p:Page)=>p.evaluate(()=>(window as any).finch.getSnapshot());
for(const size of [3,10])test(`daily activity ${size}: delivery, history, hands, reactions and input continuity`,async({browser})=>{
 test.setTimeout(180000);
 const context=await browser.newContext(),pages:Page[]=[],room='daily-browser-'+crypto.randomUUID();
 await observeMediaTiming(context);
 async function join(index:number){
  const p=await context.newPage();pages.push(p);
  await p.addInitScript(()=>{const w=window as any;w.chatEvents=[];const Native=WebSocket;w.WebSocket=class extends Native {constructor(...args:ConstructorParameters<typeof WebSocket>){super(...args);this.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.event==='chat')w.chatEvents.push({message:m.data,at:Date.now()});});}};});
  await p.goto(reactDemoOrigin);await p.locator('#room').fill(room);await p.locator('#subject').fill('daily-'+index);await p.locator('#join').click();await expect(p.getByLabel('Connection state')).toHaveText('joined');return p;
 }
 try{
  for(let i=0;i<size-1;i++)await join(i);
  const text='<img src=x onerror=alert(1)>',sent=Date.now();
  await pages[0].evaluate(text=>(window as any).finch.sendChat(text),text);
  const latencies=[];
  for(const p of pages){await expect.poll(async()=>(await snapshot(p)).daily.messages.length).toBe(1);latencies.push(await p.evaluate(()=>(window as any).chatEvents[0].at)-sent);}
  const late=await join(size-1);await expect.poll(async()=>(await snapshot(late)).daily.messages[0]?.text).toBe(text);
  for(let i=0;i<3;i++)await pages[0].evaluate(i=>(window as any).finch.sendChat('ordered-'+i),i);
  for(const p of pages){await expect.poll(async()=>(await snapshot(p)).daily.messages.map((m:any)=>m.text)).toEqual([text,'ordered-0','ordered-1','ordered-2']);expect((await snapshot(p)).unreadChat).toBeGreaterThan(0);await p.getByRole('button',{name:/^Chat/}).click();expect((await snapshot(p)).unreadChat).toBe(0);await expect(p.getByRole('region',{name:'Chat',exact:true})).toContainText(text);expect(await p.locator('img[src="x"]').count()).toBe(0);}
  await Promise.all(pages.map(p=>p.evaluate(()=>(window as any).finch.setHand(true))));
  for(const p of pages)await expect.poll(async()=>(await snapshot(p)).daily.hands.length).toBe(size);
  const hands=(await snapshot(pages[0])).daily.hands;
  expect(new Set(hands.map((h:any)=>h.connection)).size).toBe(size);
  expect(hands.map((h:any)=>h.order)).toEqual(Array.from({length:size},(_,i)=>i+1));
  await pages[1].evaluate(()=>(window as any).finch.react('👍'));
  for(const p of pages)await expect.poll(async()=>(await snapshot(p)).daily.reactions[0]?.emoji).toBe('👍');
  // Only one sender publishes: every receiver must continue decoding the same
  // publication while capture changes, sampled at 50 ms through public stats.
  await pages[0].evaluate(async()=>{const s=(window as any).finch;await s.setSource('camera',true);await s.setSource('mic',true);});
  for(const p of pages.slice(1))await expect.poll(()=>p.evaluate(async()=>{const rows=await (window as any).finch.inboundStats();return rows.some((r:any)=>r.kind==='video'&&r.framesDecoded>0)&&rows.some((r:any)=>r.kind==='audio'&&r.totalAudioEnergy>0);})).toBe(true);
  await Promise.all(pages.slice(1).map(p=>p.evaluate(()=>{const w=window as any;w.continuity={last:{},gaps:[],ids:[],samples:[]};w.continuityTimer=setInterval(async()=>{for(const r of await w.finch.inboundStats()){const c=w.continuity,key=r.producerId,prev=c.last[key],value=r.kind==='video'?r.framesDecoded:r.totalAudioEnergy;c.samples.push({at:Date.now(),kind:r.kind,statsId:r.statsId,value,visibility:document.visibilityState});if(c.samples.length>200)c.samples.shift();if(prev&&value>prev.value)c.gaps.push(Date.now()-prev.time);if(!prev||value>prev.value)c.last[key]={time:Date.now(),value,kind:r.kind,statsId:r.statsId};c.ids.push(key);}},50);})));
  await pages[0].waitForTimeout(400);
  // Firefox defers enumerateDevices for hidden documents. Device settings
  // are an action in the foreground page, just as in the pilot UI.
  await pages[0].bringToFront();
  const devices=await pages[0].evaluate(async()=>{const s=(window as any).finch,d=await s.devices();for(const kind of ['camera','mic']){const device=d.find((d:any)=>d.kind===(kind==='camera'?'videoinput':'audioinput'));if(!device)throw Error('Missing fake device');await s.selectDevice(kind,device.deviceId);}if(s.speakerSupported)await s.selectSpeaker('');return d.map((d:any)=>d.kind);});
  await pages[0].evaluate(async()=>{const s=(window as any).finch,media=navigator.mediaDevices,native=media.enumerateDevices.bind(media),ids=['mic','camera'].map(k=>s.getSnapshot().localTracks[k].getSettings().deviceId);media.enumerateDevices=async()=>(await native()).filter(d=>!ids.includes(d.deviceId));media.dispatchEvent(new Event('devicechange'));await new Promise(r=>setTimeout(r,400));media.enumerateDevices=native;});
  await pages[0].waitForTimeout(1500);
  console.log('DAILY_MEDIA_TIMING',JSON.stringify(await Promise.all(pages.map(mediaTiming))));
  const continuity=[];
  for(const p of pages.slice(1)){const row=await p.evaluate(()=>{const w=window as any;clearInterval(w.continuityTimer);return w.continuity;});console.log('DAILY_CONTINUITY_DIAGNOSTIC',JSON.stringify({browser:browser.browserType().name(),size,row}));expect(Object.keys(row.last)).toHaveLength(2);expect(row.gaps.length).toBeGreaterThan(0);expect(Math.max(...row.gaps)).toBeLessThan(1000);for(const last of Object.values(row.last) as any[])expect(Date.now()-last.time).toBeLessThan(1000);continuity.push({maximumGap:Math.max(...row.gaps),publications:[...new Set(row.ids)]});}
  for(const p of pages)await expect.poll(async()=>(await snapshot(p)).daily.reactions.length).toBe(0);
  const supported=await pages[0].evaluate(()=>(window as any).finch.speakerSupported);expect(await pages[0].getByLabel('Speaker device').count()).toBe(supported?1:0);
  const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
  const removed=pages.at(-1)!,before=await removed.evaluate(()=>(window as any).chatEvents.length);
  await fetch(gatewayOrigin+'/v1/moderation',{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify({kind:'ban_subject',room,subject:'daily-'+(size-1),operation_id:crypto.randomUUID()})});
  await expect.poll(async()=>(await snapshot(removed)).state).toBe('closed');
  await pages[1].evaluate(()=>(window as any).finch.sendChat('after ban'));
  await expect.poll(async()=>(await snapshot(pages[0])).daily.messages.at(-1)?.text).toBe('after ban');
  expect(await removed.evaluate(()=>(window as any).chatEvents.length)).toBe(before);
  for(const p of pages)latencies.push(...await p.evaluate(()=>(window as any).chatEvents.map((e:any)=>e.at-e.message.time)));
  const sorted=latencies.sort((a,b)=>a-b),p95=sorted[Math.ceil(sorted.length*.95)-1];expect(p95).toBeLessThan(500);
  console.log('DAILY_RESULT',JSON.stringify({browser:browser.browserType().name(),size,p95,latencies,devices,continuity}));
 }finally{for(const p of pages)await p.evaluate(()=>(window as any).finch?.leave()).catch(()=>{});await context.close();}
});

for(const size of [3,10])test(`polls and pinned chat ${size}: roles, changing votes, close and late join`,async({browser})=>{
 test.setTimeout(120000);
 const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
 const room='polls-'+crypto.randomUUID(),context=await browser.newContext(),pages:Page[]=[];
 async function join(index:number){
  const role=index===0?'host':index===1?'cohost':'guest';
  const response=await fetch(`http://127.0.0.1:${process.env.SERVER_PORT??7880}/v1/grants`,{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify({room,subject:'poll-'+index,role,...index===0?{meeting_type:'open'}:{}})});
  const grant=await response.json();expect(response.ok).toBe(true);
  const page=await context.newPage();pages.push(page);await page.goto(reactDemoOrigin);
  await page.evaluate(({grant,url})=>(window as any).finch.join(url,grant),{grant,url:`ws://127.0.0.1:${process.env.SERVER_PORT??7880}/signal`});return page;
 }
 try{
  for(let i=0;i<size-1;i++)await join(i);
  const host=pages[0],cohost=pages[1];
  const poll=await host.evaluate(()=>(window as any).finch.createPoll('Choose?', ['First','Second']));
  const message=await host.evaluate(()=>(window as any).finch.sendChat('Pinned for everyone'));
  await cohost.evaluate(id=>(window as any).finch.pinChat(id),message.id);
  const late=await join(size-1);
  for(const page of pages){await expect.poll(async()=>(await snapshot(page)).daily.polls?.[0]?.id).toBe(poll.id);await expect(page.getByRole('region',{name:'Pinned message'})).toContainText('Pinned for everyone');}
  const guest=late;
  expect(await guest.evaluate(async()=>{try{await (window as any).finch.createPoll('forged',['A','B']);return 'accepted'}catch(e:any){return e.code}})).toBe('action_denied');
  for(const page of pages)await page.evaluate(id=>(window as any).finch.votePoll(id,0),poll.id);
  await guest.evaluate(id=>(window as any).finch.votePoll(id,0),poll.id);
  expect((await snapshot(host)).daily.polls[0].tallies).toEqual([size,0]);
  expect(await guest.evaluate(async id=>{try{await (window as any).finch.votePoll(id,99);return 'accepted'}catch(e:any){return e.code}},poll.id)).toBe('invalid_option');
  await guest.evaluate(id=>(window as any).finch.votePoll(id,1),poll.id);
  for(const page of pages)await expect.poll(async()=>(await snapshot(page)).daily.polls[0].tallies).toEqual([size-1,1]);
  await cohost.evaluate(id=>(window as any).finch.closePoll(id),poll.id);
  expect(await guest.evaluate(async id=>{try{await (window as any).finch.votePoll(id,0);return 'accepted'}catch(e:any){return e.code}},poll.id)).toBe('poll_closed');
  await host.evaluate(()=>(window as any).finch.pinChat(null));
  for(const page of pages)await expect.poll(async()=>(await snapshot(page)).daily.pinned).toBe(null);
  const report=await guest.evaluate(()=>(window as any).finch.createProblemReport());
  expect(Buffer.byteLength(report)).toBeLessThanOrEqual(32768);expect(report).not.toContain('Pinned for everyone');expect(report).not.toContain('poll-'+(size-1));
  console.log('POLLS_RESULT',JSON.stringify({browser:browser.browserType().name(),size,tallies:[size-1,1],reportBytes:Buffer.byteLength(report)}));
 }finally{for(const page of pages)await page.evaluate(()=>(window as any).finch.leave()).catch(()=>{});await context.close();}
});
