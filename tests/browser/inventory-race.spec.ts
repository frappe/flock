import {demoOrigin} from './stack-urls';
import {test,expect} from '@playwright/test';

test('a delayed inventory snapshot cannot remove a newer announced publication',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 const a=await context.newPage(),b=await context.newPage();let armed=false,held=false,release=()=>{};
 try{
  await b.routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();server.onMessage(raw=>{
   const m=JSON.parse(String(raw));if(armed&&(m.result?.observedAt||m.result?.seq)){armed=false;held=true;release=()=>socket.send(raw);return;}socket.send(raw);
  });});
  const room='inventory-race-'+Date.now();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){await p.goto(demoOrigin);await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();}
  const sample=(p:typeof a)=>p.evaluate(async()=> (window as any).finch.inboundStats());
  for(const p of [a,b])await expect.poll(async()=> (await sample(p)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  const old=(await sample(b)).find((s:any)=>s.kind==='video');armed=true;await expect.poll(()=>held).toBe(true);
  await a.evaluate(async()=>{await (window as any).finch.unpublish('camera');await (window as any).finch.publishCamera();});
  const expected=(await a.evaluate(async()=> (window as any).finch.mediaInventory())).producers.find((p:any)=>p.kind==='video').id;
  expect(expected).not.toBe(old.producerId);
  await expect.poll(async()=> (await sample(b)).some((s:any)=>s.producerId===expected&&s.framesDecoded>0)).toBe(true);
  release();
  for(let i=0;i<5;i++){
   const x=await sample(a),y=await sample(b);await b.waitForTimeout(1000);
   for(const [p,rows] of [[a,x],[b,y]] as const){expect(rows).toHaveLength(2);const next=await sample(p);for(const r of rows){const v=next.find((s:any)=>s.producerId===r.producerId);expect(v,`exact producer ${r.producerId}`).toBeTruthy();expect(v.consumerId).toBe(r.consumerId);expect(v.bytesReceived).toBeGreaterThan(r.bytesReceived);if(r.kind==='video')expect(v.framesDecoded).toBeGreaterThan(r.framesDecoded);}}
  }
 }finally{release();await context.close();}
});
