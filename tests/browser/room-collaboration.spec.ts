import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
test('three participants: room data chat, pin, restriction, reaction, hand, poll and late snapshot',async({browser})=>{
 const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')),room='collab-'+crypto.randomUUID(),contexts=[] as any[],pages=[] as any[];
 async function join(subject:string,role:string){
  const actions=role==='host'?['read_data','send_data','manage_data']:['read_data','send_data'];
  const grantRequest=role==='host'?{room,subject,role,actions,meeting_type:'open'}:{room,subject,role,actions};
  const response=await fetch('http://127.0.0.1:7880/v1/grants',{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify(grantRequest)});expect(response.ok).toBe(true);const grant=await response.json();
  const context=await browser.newContext();contexts.push(context);const page=await context.newPage();pages.push(page);await page.goto('http://127.0.0.1:7881');await page.evaluate(async(g:any)=>{const c=(window as any).finch;await c.connect('ws://127.0.0.1:7880/signal');await c.join(g);},grant);return page;
 }
 const configure=(p:any,channel:string,policy:any)=>p.evaluate(({channel,policy}:any)=>(window as any).finch.roomData.configure(channel,policy),{channel,policy});
 const write=(p:any,b:any)=>p.evaluate((b:any)=>(window as any).finch.roomData.write(b),b);
 const state=(p:any)=>p.evaluate(()=>(window as any).finch.roomData.state);
 try{
  const host=await join('host','host'),member=await join('member','member');
  for(const [channel,policy]of Object.entries({chat:{mode:'append',write:'all'},pin:{mode:'state',write:'host',history:1},hands:{mode:'state',write:'self'},reactions:{mode:'append',write:'all'},poll:{mode:'state',write:'host'},votes:{mode:'state',write:'self',once:true,values:[0,1]}}))await configure(host,channel,policy);
  const message=await write(member,{channel:'chat',value:'Hello room',clientId:'draft-1'});expect(message.subject).toBe('member');
  await write(host,{channel:'pin',key:'current',value:message.value});await write(member,{channel:'hands',value:true});await write(member,{channel:'reactions',value:'👍'});await write(host,{channel:'poll',key:'current',value:{question:'Pick?',options:['A','B']}});await write(member,{channel:'votes',value:0});
  const late=await join('late','member');
  for(const page of pages)await expect.poll(async()=>{const s=await state(page);return s.channels.find((c:any)=>c.channel==='chat')?.entries[0]?.value}).toBe('Hello room');
  const snapshot=await state(late);for(const channel of ['pin','hands','reactions','poll','votes'])expect(snapshot.channels.find((c:any)=>c.channel===channel).entries).toHaveLength(1);
  await configure(host,'chat',{mode:'append',write:'host'});
  expect(await member.evaluate(async()=>{try{await (window as any).finch.roomData.write({channel:'chat',value:'denied'});return 'accepted'}catch(e:any){return e.code}})).toBe('action_denied');
  await write(host,{channel:'hands',key:'member',value:null,remove:true});
  await configure(host,'votes',{mode:'state',write:'self',closed:true});
  expect(await late.evaluate(async()=>{try{await (window as any).finch.roomData.write({channel:'votes',value:1});return 'accepted'}catch(e:any){return e.code}})).toBe('action_denied');
  for(const page of pages)await expect.poll(async()=>{const s=await state(page);return s.channels.find((c:any)=>c.channel==='hands').entries.length}).toBe(0);
 }finally{for(const p of pages)await p.evaluate(()=>(window as any).finch.leave()).catch(()=>{});for(const c of contexts)await c.close();}
});

for (const method of ['roomDataSnapshot', 'roomDataReplay']) {
  test(`missing ${method} reply respects the join budget`, async ({page, request}) => {
    const {secret} = JSON.parse(readFileSync('.dev/data/backend-alpha.json', 'utf8'));
    const response = await request.post('http://127.0.0.1:7880/v1/grants', {
      headers: {authorization: 'Bearer ' + secret},
      data: {room: 'late-data-' + crypto.randomUUID(), subject: 'reader', actions: ['read_data']},
    });
    expect(response.ok()).toBe(true);
    let dropped = false, joinSent = 0;
    await page.routeWebSocket('**/signal', socket => {
      const server = socket.connectToServer();
      let pending: number | undefined;
      socket.onMessage(raw => {
        const message = JSON.parse(String(raw));
        if (message.method === 'join' && !joinSent) joinSent = performance.now();
        if (message.method === method) pending = message.id;
        server.send(raw);
      });
      server.onMessage(raw => {
        if (pending !== undefined && JSON.parse(String(raw)).id === pending) dropped = true;
        else socket.send(raw);
      });
    });
    await page.goto('http://127.0.0.1:7881');
    const result = await page.evaluate(async grant => {
      const call = (window as any).finch;
      await call.connect('ws://127.0.0.1:7880/signal');
      const code = await call.join(grant).then(() => 'joined', (error: {code: string}) => error.code);
      return {code, state: call.state};
    }, await response.json());
    const elapsed = performance.now() - joinSent;
    expect(joinSent).toBeGreaterThan(0);
    expect(dropped).toBe(true);
    expect(result.code).toBe('join_budget_exceeded');
    expect(result.state).toBe('closed');
    expect(elapsed).toBeLessThan(3500);
  });
}
