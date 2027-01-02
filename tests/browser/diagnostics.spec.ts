import {test,expect} from '@playwright/test';
test('one bounded report correlates exact media IDs without credentials or network addresses',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});const a=await context.newPage(),b=await context.newPage();
 try{
  const room='diagnostics-'+Date.now();for(const [p,subject] of [[a,'a'],[b,'b']] as const){await p.goto('http://127.0.0.1:7894');await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();}
  await expect.poll(()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()).filter((s:any)=>s.bytesReceived>0).length)).toBe(2);
  const raw=await b.evaluate(async()=> (window as any).finch.exportDiagnostics());const report=JSON.parse(raw);
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(65536);expect(raw).not.toMatch(/127\.0\.0\.1|credential|password|candidateId|deviceId|token|sdp/i);
  const received=report.media.filter((s:any)=>s.direction==='recv');expect(received).toHaveLength(2);
  for(const row of received){expect(row.delta.bytesReceived).toBeGreaterThan(0);expect(report.server.producers.some((p:any)=>p.id===row.producerId)).toBe(true);expect(report.server.consumers.some((c:any)=>c.id===row.consumerId&&c.producerId===row.producerId)).toBe(true);if(row.kind==='video')expect(row.delta.framesDecoded).toBeGreaterThan(0);}
  await b.evaluate(()=>{RTCRtpReceiver.prototype.getStats=()=>new Promise(()=>{});});
  const start=Date.now();const unavailable=JSON.parse(await b.evaluate(async()=> (window as any).finch.exportDiagnostics()));expect(Date.now()-start).toBeLessThan(6500);expect(unavailable.media.filter((s:any)=>s.direction==='recv').every((s:any)=>s.delta.bytesReceived===null)).toBe(true);
 }finally{await context.close();}
});
