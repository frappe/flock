import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
test('packed SDK reports typed moderation and authority expiry reasons',async({browser})=>{
 const server=`http://127.0.0.1:${process.env.SERVER_PORT ?? 7880}`;
 const demo=`http://127.0.0.1:${process.env.ENGINE_PAGE_PORT ?? 7894}`;
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const post=async(path:string,b:any)=>(await fetch(server+path,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify(b)})).json();
 const context=await browser.newContext();
 try {
  for(const [kind,reason] of [['remove_participant','removed'],['ban_subject','banned'],['end_room','room_ended'],['expiry','authority_expired']]) {
   const room='sdk-'+randomUUID(); const page=await context.newPage(); await page.goto(demo);
   const grant=await post('/v1/grants',kind==='expiry'?{room,subject:'alice',ttl:3}:{room,subject:'alice'});
   await page.evaluate(async({grant,server})=>{
    const call=(window as any).finch;
    call.onError=(e:any)=>{(window as any).closure={name:e.name,code:e.code};};
    await call.connect(server.replace('http:','ws:')+'/signal');await call.join(grant);
   },{grant,server});
   if(kind!=='expiry')await post('/v1/moderation',{room,subject:'alice',kind,operation_id:randomUUID()});
   await expect.poll(()=>page.evaluate(()=>(window as any).closure)).toEqual({name:'AuthorizationError',code:reason});
   await expect.poll(()=>page.evaluate(()=>(window as any).finch.state)).toBe('closed');
   await page.close();
  }
 } finally {await context.close();}
});
