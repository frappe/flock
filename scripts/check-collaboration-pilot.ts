import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {chromium,expect,type Page} from '@playwright/test';
import {writeTone} from '../tests/fixtures/suite-adapter/decoded-media.js';
execFileSync('python3',['scripts/check-suite-pilot-assets.py'],{stdio:'inherit'});
const root=resolve('.dev/suite-pilot');
const extra=JSON.parse(readFileSync(root+'/private/group-accounts.json','utf8'));
const state=JSON.parse(readFileSync(root+'/private/accounts.json','utf8'));
const tone=root+'/private/check-tone.wav';writeTone(tone);
const browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+tone]});
const pages:Page[]=[];const accounts=Object.entries({...state.accounts,...extra}).slice(0,3);
try{
 async function join(user:string,password:unknown){
  const context=await browser.newContext({permissions:['microphone','camera']});
  if(process.env.PILOT_CHECK_ICE==='relay')await context.addInitScript(()=>{
   const Native=window.RTCPeerConnection,peers:RTCPeerConnection[]=[];Object.assign(window,{__pilotPeers:peers});
   window.RTCPeerConnection=class extends Native {
    constructor(config?:RTCConfiguration){super({...config,iceTransportPolicy:'relay'});peers.push(this);}
    setConfiguration(config:RTCConfiguration){super.setConfiguration({...config,iceTransportPolicy:'relay'});}
   };
  });
  const page=await context.newPage();pages.push(page);
  await page.goto(state.url);
  await page.locator('#login_email').fill(user);
  await page.locator('#login_password').fill(String(password));
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByRole('button',{name:'Join',exact:true})).toBeVisible({timeout:20000});
  await page.getByRole('button',{name:'Join',exact:true}).click();

 }

 await join(...accounts[0]);await join(...accounts[1]);
 for(const page of pages)await page.getByRole('button',{name:/^Chat/}).click();
 await pages[0].getByLabel('Message',{exact:true}).fill('Room collaboration pilot');await pages[0].getByRole('button',{name:'Send',exact:true}).click();
 await expect(pages[1].getByRole('complementary',{name:'Chat',exact:true})).toContainText('Room collaboration pilot');
 await pages[0].getByRole('button',{name:'Pin',exact:true}).click();
 await pages[0].getByRole('button',{name:'Hosts only chat',exact:true}).click();
 await pages[1].getByRole('button',{name:'Raise hand',exact:true}).click();
 await pages[0].getByLabel('Poll question',{exact:true}).fill('Choose a direction?');
 await pages[0].getByLabel('Poll options (one per line)',{exact:true}).fill('First\nSecond');
 await pages[0].getByRole('button',{name:'Create poll',exact:true}).click();
 await pages[1].getByRole('button',{name:'First (0)',exact:true}).click();
 await join(...accounts[2]);
 for(const page of pages){await expect(page.getByRole('complementary',{name:'Pinned message'})).toContainText('Room collaboration pilot');await expect(page.getByRole('list',{name:'Raised hands'}).locator('li')).toHaveCount(1);await expect(page.getByRole('button',{name:'First (1)',exact:true})).toBeVisible();}
 await pages[2].getByRole('button',{name:/^Chat/}).click();await expect(pages[2].getByRole('complementary',{name:'Chat',exact:true})).toContainText('Room collaboration pilot');
 await pages[1].getByRole('button',{name:'React 👍',exact:true}).click();
 for(const [index,page] of pages.entries()){await expect(page.getByLabel('Reaction',{exact:true})).toContainText('👍');await page.screenshot({path:`.dev/evidence/room-collaboration-artifacts/pilot-${index+1}.png`,fullPage:true});}
 await pages[0].getByRole('button',{name:'Lower hand',exact:true}).click();await pages[0].getByRole('button',{name:'Close poll',exact:true}).click();
 for(const page of pages){await expect(page.getByText('Poll closed',{exact:true})).toBeVisible();await expect(page.getByRole('list',{name:'Raised hands'}).locator('li')).toHaveCount(0);}
 console.log('ROOM_COLLABORATION_PILOT_PASS participants=3');
}finally{
 for(const page of pages){if(!page.isClosed())await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:1000}).catch(()=>{});}
 await browser.close();
}
