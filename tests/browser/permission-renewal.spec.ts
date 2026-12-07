import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
test('reduced renewal permissions stop denied video while allowed audio resumes',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});const pages=[await context.newPage(),await context.newPage()];const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 try{
  const room='reduced-'+Date.now();
  for(const [i,p] of pages.entries()){
   let issued=0;await p.route('**/join-token',async route=>{const data=route.request().postDataJSON();issued++;const ttl=i===0&&issued===1?12:300;const grantRequest=i===0&&issued>1?{...data,ttl,actions:['publish_audio','subscribe']}:{...data,ttl};const response=await fetch('http://127.0.0.1:7880/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify(grantRequest)});await route.fulfill({status:response.status,contentType:'application/json',body:await response.text()});});
   await p.goto('http://127.0.0.1:7881?recovery=1');await p.locator('#room').fill(room);await p.locator('#subject').fill('p'+i);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();
  }
  await expect.poll(()=>pages[0].evaluate(async()=> (await (window as any).finch.mediaInventory()).producers.map((p:any)=>p.kind)),{timeout:15000}).toEqual(['audio']);
  for(const [i,p] of pages.entries()){
   const sample=()=>p.evaluate(async()=> (window as any).finch.inboundStats());await expect.poll(async()=> (await sample()).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(i===0?2:1);const before=await sample();await expect.poll(async()=>{const after=await sample();return before.every((s:any)=>after.some((v:any)=>v.producerId===s.producerId&&v.bytesReceived>s.bytesReceived&&(s.kind!=='video'||v.framesDecoded>s.framesDecoded)));}).toBe(true);
  }
 }finally{await context.close();}
});
