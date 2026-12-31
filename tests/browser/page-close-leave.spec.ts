import {randomUUID} from 'node:crypto';
import {test,expect,type Browser,type Page} from '@playwright/test';
import {demoOrigin} from './stack-urls.js';

test.describe.configure({mode:'parallel'});

const exits={
 closing:(page:Page)=>page.close({runBeforeUnload:true}),
 reloading:(page:Page)=>page.reload(),
 'navigating away from':(page:Page)=>page.goto('about:blank'),
 'slowly navigating away from':async(page:Page)=>{
  await page.route('**/slow',async route=>{await new Promise(resolve=>setTimeout(resolve,7_000));await route.fulfill({contentType:'text/html',body:'Elsewhere'});});
  await page.goto(demoOrigin+'/slow');
 },
};
async function joinedPair(browser:Browser){
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 const a=await context.newPage(),b=await context.newPage(),room='page-close-'+randomUUID();
 for(const [page,subject] of [[a,'a'],[b,'b']] as const){await page.goto(demoOrigin+'?recovery=1');await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);}
 for(const page of [a,b]){await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');}
 const members=()=>b.evaluate(()=>[...(window as any).finch.rosterMembers.keys()]);
 await expect.poll(members).toHaveLength(2);
 return {context,a,members};
}
for(const [name,exit] of Object.entries(exits))test(`${name} a joined tab leaves the room without waiting for the recovery grace`,async({browser})=>{
 const {context,a,members}=await joinedPair(browser);
 try{
  await a.evaluate(()=>{(window as any).finch.leave=async()=>{};});
  await exit(a);
  await expect.poll(members,{timeout:10_000}).toHaveLength(1);
 }finally{await context.close();}
});
test('downloading a file from a joined tab keeps the participant',async({browser})=>{
 const {context,a,members}=await joinedPair(browser);
 try{
  const before=await members();
  await a.route('**/notes.txt',route=>route.fulfill({headers:{'content-disposition':'attachment; filename=notes.txt'},body:'notes'}));
  const download=a.waitForEvent('download');
  await a.evaluate(()=>{location.href='/notes.txt';});
  await download;
  await a.waitForTimeout(7_000);
  expect(await members()).toEqual(before);
  await expect(a.locator('#status')).toHaveText('joined');
 }finally{await context.close();}
});
