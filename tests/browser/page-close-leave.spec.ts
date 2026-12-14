import {test,expect} from '@playwright/test';
test('closing a joined tab leaves the room without waiting for the recovery grace',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 try{
  const a=await context.newPage(),b=await context.newPage(),room='page-close-'+Date.now();
  for(const [page,subject] of [[a,'a'],[b,'b']] as const){await page.goto('http://127.0.0.1:7881?recovery=1');await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);}
  for(const page of [a,b]){await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');}
  const members=()=>b.evaluate(()=> (window as any).finch.rosterMembers.size);
  await expect.poll(members).toBe(2);
  await a.evaluate(()=>{(window as any).finch.leave=async()=>{};});
  await a.close({runBeforeUnload:true});
  await expect.poll(members,{timeout:10_000}).toBe(1);
 }finally{await context.close();}
});
