import {test, expect, type Page} from '@playwright/test';
const demo='http://127.0.0.1:7894';
async function join(page: Page, room: string, subject: string) {
  await page.goto(demo);
  await page.locator('#room').fill(room);
  await page.locator('#subject').fill(subject);
  await page.locator('#join').click();
  await expect(page.locator('#status')).toHaveText('joined');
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
test('replacement during subscription cannot resurrect closed media; both directions flow',async({browser})=>{
  const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
  const a=await context.newPage(), b=await context.newPage();
  let release:()=>void=()=>{};
  let held=false;
  await b.routeWebSocket('**/signal',socket=>{
    const server=socket.connectToServer();
    const consumes=new Set<number>();
    socket.onMessage(raw=>{const m=JSON.parse(String(raw)); if(m.method==='consume') consumes.add(m.id); server.send(raw);});
    server.onMessage(raw=>{
      const m=JSON.parse(String(raw));
      if(consumes.has(m.id) && !held) {held=true; release=()=>socket.send(raw);}
      else socket.send(raw);
    });
  });
  try {
    const room='lifecycle-'+Date.now();
    await join(a,room,'a'); await join(b,room,'b');
    await a.locator('#mic').click();
    await expect.poll(()=>held).toBe(true);
    await a.locator('#leave').click();
    await a.locator('#join').click();
    await expect(a.locator('#status')).toHaveText('joined');
    await a.locator('#mic').click(); await a.locator('#camera').click();
    release();
    await b.locator('#mic').click(); await b.locator('#camera').click();
    await flowing(a); await flowing(b);
    await expect(b.locator('#status')).toHaveText('joined');
    await expect.poll(()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()).length)).toBe(2);
  } finally {await context.close();}
});

test('join waits for the previous leave reply before starting a new call',async({browser})=>{
  const context=await browser.newContext();
  const page=await context.newPage();
  let leaveId:number|undefined,held=false,release=()=>{};
  await page.routeWebSocket('**/signal',socket=>{
    const server=socket.connectToServer();
    socket.onMessage(raw=>{const m=JSON.parse(String(raw));if(m.method==='leave')leaveId=m.id;server.send(raw);});
    server.onMessage(raw=>{
      const m=JSON.parse(String(raw));
      if(leaveId!==undefined&&m.id===leaveId){held=true;release=()=>{leaveId=undefined;release=()=>{};socket.send(raw);};}
      else socket.send(raw);
    });
  });
  try{
    await join(page,'leave-rejoin-'+Date.now(),'a');
    await page.locator('#leave').click();
    await expect.poll(()=>held).toBe(true);
    await expect(page.locator('#join')).toBeDisabled({timeout:1000});
    await expect(page.locator('#leave')).toBeDisabled({timeout:1000});
    release();
    await expect(page.locator('#status')).toHaveText('closed');
    await expect(page.locator('#join')).toBeEnabled();
    await page.locator('#join').click();
    await expect(page.locator('#status')).toHaveText('joined');
    await page.evaluate(()=>(window as any).finch.mediaInventory());
  }finally{release();await context.close();}
});
