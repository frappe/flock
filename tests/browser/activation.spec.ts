import {test,expect} from '@playwright/test';
test('late native receiver setup cannot mutate a later activation',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});const a=await context.newPage(),b=await context.newPage();
 try{
  const room='activation-'+Date.now();for(const [page,subject] of [[a,'a'],[b,'b']] as const){await page.goto('http://127.0.0.1:7881');await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');}
  await b.evaluate(()=>{
   const w=window as any;const original:(description:RTCSessionDescriptionInit)=>Promise<void>=RTCPeerConnection.prototype.setRemoteDescription;let once=true;w.held=false;const barrier=new Promise<void>(r=>w.release=r);
   RTCPeerConnection.prototype.setRemoteDescription=async function(this:RTCPeerConnection,description:RTCSessionDescriptionInit){await original.call(this,description);if(once){once=false;w.held=true;await barrier;}} as typeof RTCPeerConnection.prototype.setRemoteDescription;
  });
  await a.locator('#mic').click();await expect.poll(()=>b.evaluate(()=>(window as any).held)).toBe(true);
  await b.locator('#leave').click();await b.locator('#join').click();await expect(b.locator('#status')).toHaveText('joined');
  await a.locator('#camera').click();await b.locator('#mic').click();await b.locator('#camera').click();
  for(const page of [a,b]){
   const sample=()=>page.evaluate(async()=> (window as any).finch.inboundStats());await expect.poll(async()=> (await sample()).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  }
  await b.evaluate(()=>(window as any).release());
  for(const page of [a,b]){
   const sample=()=>page.evaluate(async()=> (window as any).finch.inboundStats());const before=await sample();await expect.poll(async()=>{const after=await sample();return before.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(s.kind!=='video'||v.framesDecoded>s.framesDecoded)));}).toBe(true);await expect(page.locator('#status')).toHaveText('joined');
   const inventory=await page.evaluate(async()=> (window as any).finch.mediaInventory());expect(inventory.producers).toHaveLength(2);expect(inventory.consumers).toHaveLength(2);
  }
 }finally{await context.close();}
});
