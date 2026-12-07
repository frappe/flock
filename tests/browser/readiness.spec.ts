import {test, expect, type Page} from '@playwright/test';
import {observeJoins,joinObservations,joinNetworkObservations} from './join-observations';
test.describe.configure({mode:'parallel'});
const demo='http://127.0.0.1:7881';
async function join(page: Page, room: string, subject: string, requestTimeoutMs?: number) {
  await page.goto(requestTimeoutMs ? `${demo}?requestTimeout=${requestTimeoutMs}` : demo);
  await page.locator('#room').fill(room);
  await page.locator('#subject').fill(subject);
  const start=Date.now();let grantAt=0,joined=false;
  await page.evaluate(()=>{
    const w=window as any;w.joinStages=[];
    w.joinObserver=new MutationObserver(()=>{
      w.joinStages.push({wall:Date.now(),monotonic:performance.now(),status:document.querySelector('#status')?.textContent?.slice(0,160)});
      if(w.joinStages.length>20)w.joinStages.shift();
    });
    w.joinObserver.observe(document.querySelector('#status'),{childList:true,subtree:true,characterData:true});
  });
  const grant=(response:import('@playwright/test').Response)=>{if(response.url().endsWith('/join-token'))grantAt=Date.now()-start;};
  page.on('response',grant);
  try{
    await page.locator('#join').click();
    await expect(page.locator('#status')).toHaveText('joined');joined=true;
  }finally{
    page.off('response',grant);
    const stages=await page.evaluate(()=>{const w=window as any;w.joinObserver.disconnect();return w.joinStages;}).catch(()=>[]);
    if(!joined)console.error('JOIN_TIMING',JSON.stringify({room,subject,grantMs:grantAt,totalMs:Date.now()-start,stages,observations:await joinObservations(page)}));
    else if(Date.now()-start>750)console.log('JOIN_SLOW',JSON.stringify({room,subject,grantMs:grantAt,totalMs:Date.now()-start,stages,observations:await joinNetworkObservations(page)}));
  }
}
async function flowing(page: Page) {
  const sample=()=>page.evaluate(async()=> (window as any).finch.inboundStats());
  await expect.poll(async()=> (await sample()).filter((s:any)=>s.bytesReceived>0 && (s.kind!=="video" || s.framesDecoded>0)).length).toBe(2);
  const before=await sample();
  await expect.poll(async()=> {
    const after=await sample();
    return before.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId && v.bytesReceived>s.bytesReceived && (v.kind!=="video" || v.framesDecoded>s.framesDecoded) && (typeof s.totalAudioEnergy!=="number" || v.totalAudioEnergy>s.totalAudioEnergy)));
  }).toBe(true);
}
for(let iteration=0;iteration<Number(process.env.READINESS_LOOP??1);iteration++)test.describe(process.env.READINESS_LOOP?'readiness iteration '+iteration:'',()=>{
test('failed readiness rolls back and retries before announcing flowing media',async({browser})=>{
  const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
  const a=await context.newPage(), b=await context.newPage();
  let rejected=false;
  await b.routeWebSocket('**/signal',socket=>{
    const server=socket.connectToServer(); const resumes=new Set<number>();
    socket.onMessage(raw=>{const m=JSON.parse(String(raw));if(m.method==='resume')resumes.add(m.id);server.send(raw);});
    server.onMessage(raw=>{
      const m=JSON.parse(String(raw));
      if(resumes.has(m.id)&&!rejected){rejected=true;socket.send(JSON.stringify({id:m.id,error:{code:'temporary_failure',message:'Injected lost readiness acknowledgement'}}));}
      else socket.send(raw);
    });
  });
  try{
    const room='readiness-'+crypto.randomUUID();await join(a,room,'a');await join(b,room,'b');
    await a.locator('#mic').click();await a.locator('#camera').click();
    await expect.poll(()=>rejected).toBe(true);
    await flowing(b);await expect(b.locator('#status')).toHaveText('joined');
  }finally{await context.close();}
});

test('permanent readiness failure reports exhaustion and leaves zero server Consumers',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});const a=await context.newPage(),b=await context.newPage();
 let failures=0;
 await b.routeWebSocket('**/signal',socket=>{
  const server=socket.connectToServer();const resumes=new Set<number>();
  socket.onMessage(raw=>{const m=JSON.parse(String(raw));if(m.method==='resume')resumes.add(m.id);server.send(raw);});
  server.onMessage(raw=>{const m=JSON.parse(String(raw));if(resumes.has(m.id)){failures++;socket.send(JSON.stringify({id:m.id,error:{code:'temporary_failure',message:'Permanent injected readiness failure'}}));}else socket.send(raw);});
 });
 try{
  const room='permanent-'+crypto.randomUUID();await join(a,room,'a');await join(b,room,'b');await a.locator('#mic').click();
  await expect.poll(()=>failures).toBe(3);await expect(b.locator('#status')).toContainText('Permanent injected');
  await expect.poll(()=>b.evaluate(async()=> (await (window as any).finch.mediaInventory()).consumers.length)).toBe(0);
  expect(await b.evaluate(async()=> (await (window as any).finch.inboundStats()).length)).toBe(0);
 }finally{await context.close();}
});

for(const method of ['consume','resume']) test(`lost ${method} reply is cleaned up before retry and real media flows`,async({browser})=>{
 // A 10s unanswered-request wait is the production default; this test only
 // needs to observe the timeout rollback, so 2.5s keeps the same retry path
 // without blocking the suite for the full default window.
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});const a=await context.newPage(),b=await context.newPage();let dropped=false;
 await b.routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();const resumes=new Set<number>();socket.onMessage(raw=>{const m=JSON.parse(String(raw));if(m.method===method)resumes.add(m.id);server.send(raw);});server.onMessage(raw=>{const m=JSON.parse(String(raw));if(resumes.has(m.id)&&!dropped){dropped=true;return;}socket.send(raw);});});
 try{
  const room='lost-readiness-'+crypto.randomUUID();await join(a,room,'a');await join(b,room,'b',2500);await a.locator('#mic').click();await a.locator('#camera').click();
  await expect.poll(()=>dropped).toBe(true);
  await expect.poll(()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()).filter((s:any)=>s.bytesReceived>0).length),{timeout:20000}).toBe(2);
  await flowing(b);
  const inventory=await b.evaluate(async()=> (window as any).finch.mediaInventory());expect(inventory.consumers).toHaveLength(2);expect(inventory.consumers.every((c:any)=>!c.paused)).toBe(true);
  await expect(b.locator('#status')).toHaveText('joined');
 }finally{await context.close();}
});

test('native receiver setup rejection rolls back server allocation before retry',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});await observeJoins(context);const a=await context.newPage(),b=await context.newPage();
 try{
  const room='local-readiness-'+crypto.randomUUID();await join(a,room,'a');await join(b,room,'b');
  await b.evaluate(()=>{const original=RTCPeerConnection.prototype.setRemoteDescription;let first=true;(window as any).rejected=false;RTCPeerConnection.prototype.setRemoteDescription=async function(description){if(first){first=false;(window as any).rejected=true;throw new Error('Injected native setup failure');}return original.call(this,description);};});
  await a.locator('#mic').click();await a.locator('#camera').click();await expect.poll(()=>b.evaluate(()=>(window as any).rejected)).toBe(true);
  await flowing(b);expect((await b.evaluate(async()=> (window as any).finch.mediaInventory())).consumers).toHaveLength(2);await expect(b.locator('#status')).toHaveText('joined');
 }finally{await context.close();}
});
});
