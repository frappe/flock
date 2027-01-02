import {test,expect} from '@playwright/test';
test('disable during capture cancels old intent; concurrent enables share one publication',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 const a=await context.newPage(),b=await context.newPage();
 try {
  const room='publication-'+Date.now();
  for(const [page,subject] of [[a,'a'],[b,'b']] as const){
   await page.goto('http://127.0.0.1:7894');await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');
  }
  const cancelled=await a.evaluate(async()=>{
   const media=navigator.mediaDevices,original=media.getUserMedia.bind(media);
   let release!:()=>void,started!:()=>void;
   const barrier=new Promise<void>(r=>release=r),capturing=new Promise<void>(r=>started=r);
   media.getUserMedia=async options=>{const stream=await original(options);started();await barrier;return stream;};
   const call=(window as any).finch;
   const pending=call.publishMic().then(()=>false,()=>true);
   await capturing;await call.unpublish('mic');release();
   const cancelled=await pending;media.getUserMedia=original;
   return cancelled;
  });
  expect(cancelled).toBe(true);
  await a.evaluate(async()=>{const call=(window as any).finch;const tracks=await Promise.all([call.publishMic(),call.publishMic()]);if(tracks[0]!==tracks[1])throw new Error('Concurrent enables returned different tracks');await call.publishCamera();});
  expect(await a.evaluate(async()=> (await (window as any).finch.mediaInventory()).producers.length)).toBe(2);
  const sample=()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()));
  await expect.poll(async()=> (await sample()).filter((s:any)=>s.bytesReceived>0 && (s.kind!=="video" || s.framesDecoded>0)).length).toBe(2);
  const before=await sample();await expect.poll(async()=>{const after=await sample();return before.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(v.kind!=="video"||v.framesDecoded>s.framesDecoded)&&(typeof s.totalAudioEnergy!=="number"||v.totalAudioEnergy>s.totalAudioEnergy)));}).toBe(true);
 }finally{await context.close();}
});

test('capture from a departed activation stops after a fresh join without publishing',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});const a=await context.newPage(),b=await context.newPage();
 try{
  const room='capture-activation-'+Date.now();for(const [page,subject] of [[a,'a'],[b,'b']] as const){await page.goto('http://127.0.0.1:7894');await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');}
  await a.evaluate(()=>{
   const w=window as any,media=navigator.mediaDevices,original=media.getUserMedia.bind(media);let first=true;const barrier=new Promise<void>(r=>w.release=r);
   media.getUserMedia=async options=>{const stream=await original(options);if(first){first=false;w.oldTracks=stream.getTracks();w.captured=true;await barrier;}return stream;};
   w.oldResult=w.finch.publishMic().then(()=>false,()=>true);
  });
  await expect.poll(()=>a.evaluate(()=>(window as any).captured)).toBe(true);
  await a.locator('#leave').click();await a.locator('#join').click();await expect(a.locator('#status')).toHaveText('joined');
  for(const page of [a,b]){await page.locator('#mic').click();await page.locator('#camera').click();}
  expect(await a.evaluate(async()=>{const w=window as any;w.release();return await w.oldResult && w.oldTracks.every((t:MediaStreamTrack)=>t.readyState==='ended');})).toBe(true);
  for(const page of [a,b]){
   const sample=()=>page.evaluate(async()=> (window as any).finch.inboundStats());await expect.poll(async()=> (await sample()).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);const before=await sample();await expect.poll(async()=>{const after=await sample();return before.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(s.kind!=='video'||v.framesDecoded>s.framesDecoded)));}).toBe(true);
   expect(await page.evaluate(async()=> (await (window as any).finch.mediaInventory()).producers.length)).toBe(2);
  }
 }finally{await context.close();}
});
