import {test,expect} from '@playwright/test';

test('receive health uses an exact transport snapshot when individual receiver stats are unavailable',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['microphone','camera']});
 const pages=[await context.newPage(),await context.newPage()];
 try{
  const room='health-snapshot-'+Date.now();
  for(const [i,p] of pages.entries()){
   await p.goto('http://127.0.0.1:7894');await p.locator('#room').fill(room);await p.locator('#subject').fill('snapshot-'+i);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();
  }
  const receiver=pages[1];
  await expect.poll(()=>receiver.evaluate(async()=>(await (window as any).finch.inboundStats()).filter((s:any)=>s.bytesReceived>0).length)).toBe(2);
  const ids=await receiver.evaluate(async()=>(await (window as any).finch.inboundStats()).map((s:any)=>s.consumerId));
  await receiver.evaluate(()=>{RTCRtpReceiver.prototype.getStats=async()=>{throw Error('Owned individual stats failure');};});
  await receiver.waitForTimeout(1200);
  await expect.poll(()=>receiver.evaluate(ids=>{const health=(window as any).finch.mediaHealth();return ids.every((id:string)=>health.some((h:any)=>h.id===id&&h.state==='healthy'));},ids),{timeout:5000}).toBe(true);
 }finally{await context.close();}
});
