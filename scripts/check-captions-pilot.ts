import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {chromium,expect} from '@playwright/test';

const root=resolve('.dev/suite-pilot');
const {url}=JSON.parse(readFileSync(root+'/private/accounts.json','utf8'));
const accounts=Object.entries(JSON.parse(readFileSync(root+'/private/group-accounts.json','utf8')));
const artifact=resolve(process.env.CAPTION_ARTIFACT_DIR??'.dev/evidence/live-captions-artifacts');
const clip=resolve(process.env.CAPTION_REAL_CLIP??'tests/fixtures/captions/english.wav');
const reference=process.env.CAPTION_REFERENCE??'The morning train leaves the station at seven. Please bring a warm jacket and a bottle of water.';
const args=['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'];
const viewer=await chromium.launch({args});
const speaker=await chromium.launch({args:[...args,'--use-file-for-fake-audio-capture='+clip+'%noloop']});
const pages:Awaited<ReturnType<typeof viewer.newPage>>[]=[];
const words=(text:string)=>text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}]+)*/gu)??[];
function distance(a:string[],b:string[]){
 let prev=b.map((_,index)=>index+1);prev.unshift(0);
 for(const [i,x] of a.entries()){
  const next=[i+1];
  for(const [j,y] of b.entries())next.push(Math.min(next[j]+1,prev[j+1]+1,prev[j]+Number(x!==y)));
  prev=next;
 }
 return prev[b.length];
}

try{
 async function join(browser:typeof viewer,index:number){
  const page=await browser.newPage({permissions:['microphone','camera']});pages.push(page);
  const [user,password]=accounts[index];
  await page.goto(url);
  await page.locator('#login_email').fill(user);
  await page.locator('#login_password').fill(String(password));
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await page.getByRole('button',{name:'Join',exact:true}).click({timeout:20000});
  await expect(page.getByRole('button',{name:'Enable microphone',exact:true})).toBeEnabled({timeout:20000});
  return page;
 }
 const listener=await join(viewer,0),talker=await join(speaker,1);
 await listener.getByRole('button',{name:'Turn on captions'}).click();
 await talker.getByRole('button',{name:'Turn on captions'}).click();
 await talker.getByRole('button',{name:'Enable microphone',exact:true}).click();
 const panel=listener.getByRole('region',{name:'Live captions'});
 await expect(panel.locator('[data-final="true"]').first()).toBeVisible({timeout:30000});
 await expect.poll(async()=>words((await panel.locator('[data-final="true"] .caption-text').allTextContents()).join(' ')).length,{timeout:8000}).toBeGreaterThanOrEqual(Math.floor(words(reference).length*.8)).catch(()=>{});
 const finals=panel.locator('[data-final="true"]');
 const text=(await finals.locator('.caption-text').allTextContents()).map(s=>s.trim()).join(' ');
 const expected=words(reference),actual=words(text),errors=distance(expected,actual);
 const label=process.env.CAPTION_REAL_LABEL??'english';
 const talkerPanel=talker.getByRole('region',{name:'Live captions'});
 await expect(talkerPanel.locator('[data-final="true"]').first()).toBeVisible();
 const display=await finals.first().locator('strong').innerText();
 await expect(talkerPanel.locator('[data-final="true"]').first().locator('strong')).toHaveText(display);
 await panel.screenshot({path:artifact+'/pilot-'+label+'-listener.png'});
 await talkerPanel.screenshot({path:artifact+'/pilot-'+label+'-speaker.png'});
 console.log(JSON.stringify({reference,recognized:text,wordErrors:errors,referenceWords:expected.length,wer:errors/expected.length,clip:label}));
}finally{
 for(const page of pages)await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:1000}).catch(()=>{});
 await Promise.all([viewer.close(),speaker.close()]);
}
