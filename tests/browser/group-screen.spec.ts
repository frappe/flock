import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
test('late group listener receives an existing screenshare with explicit empty camera demand',async({browser})=>{
 const context=await browser.newContext();const pages=[];const room='group-screen-'+randomUUID();
 try{
  for(let i=0;i<3;i++){
   const p=await context.newPage();pages.push(p);
   await p.addInitScript(()=>{navigator.mediaDevices.getDisplayMedia=async()=>{const c=document.createElement('canvas');c.width=640;c.height=360;const x=c.getContext('2d')!;let n=0;const timer=setInterval(()=>{x.fillStyle=n++%2?'#06f':'#f06';x.fillRect(0,0,640,360);},100);const stream=c.captureStream(10);stream.getVideoTracks()[0].addEventListener('ended',()=>clearInterval(timer));return stream;};});
   if(i===2)await p.route('**/join-token',async r=>{const response=await r.fetch();const grant=await response.json();await r.fulfill({response,json:{...grant,initialReceiverDemand:{revision:1,visible:[],pins:[]}}});});
   await p.goto('http://127.0.0.1:7881');await p.locator('#room').fill(room);await p.locator('#subject').fill('group-screen-'+i);if(i===2)await p.evaluate(()=>{const w=window as any,c=w.finch,join=c.join.bind(c);c.join=async(...args:any[])=>{const result=await join(...args);w.joinInventory=await c.mediaInventory();return result;};});await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
   if(i===0){await p.locator('#camera').click();await p.locator('#screen').click();await expect.poll(()=>p.evaluate(()=>!!(window as any).finch.localTracks().screen)).toBe(true);}
  }
  const listener=pages[2];
  const screen=await listener.evaluate(()=>(window as any).finch.getPublications().find((p:any)=>p.source==='screen').id);
  await expect.poll(()=>listener.evaluate(()=>(window as any).joinInventory!==undefined)).toBe(true);
  expect(await listener.evaluate(screen=>(window as any).joinInventory.consumers.filter((c:any)=>c.producerId===screen).length,screen)).toBe(1);
  await expect.poll(async()=>(await listener.evaluate(()=>(window as any).finch.inboundStats())).filter((s:any)=>s.kind==='video'&&s.framesDecoded>0).map((s:any)=>s.producerId)).toEqual([screen]);
  const before=await listener.evaluate(()=>(window as any).finch.inboundStats());await listener.waitForTimeout(1000);
  const after=await listener.evaluate(()=>(window as any).finch.inboundStats());expect(after.find((s:any)=>s.producerId===screen).framesDecoded).toBeGreaterThan(before.find((s:any)=>s.producerId===screen).framesDecoded);
  const camera=await listener.evaluate(()=>(window as any).finch.getPublications().find((p:any)=>p.source==='camera').id);
  await listener.evaluate(async camera=>{await (window as any).finch.setReceiverDemand(2,{visible:[{producerId:camera,spatialLayer:0,temporalLayer:0}]});},camera);
  await expect.poll(async()=>(await listener.evaluate(()=>(window as any).finch.inboundStats())).flatMap((s:any)=>s.kind==='video'&&s.framesDecoded>0?[s.producerId]:[]).sort((a:any,b:any)=>String(a).localeCompare(String(b)))).toEqual([camera,screen].sort((a,b)=>String(a).localeCompare(String(b))));

 }finally{for(const p of pages)await p.locator('#leave').click({timeout:1000}).catch(()=>{});await context.close();}
});
