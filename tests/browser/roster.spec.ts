import {test,expect} from '@playwright/test';

test('SDK repairs a dropped roster departure without retaining a ghost connection',async({browser})=>{
 const context=await browser.newContext(),a=await context.newPage(),b=await context.newPage();
 const room='roster-sdk-'+Date.now();
 try{
  await a.addInitScript(()=>{
   const Native=WebSocket,w=window as any;
   w.WebSocket=class extends Native {
    override set onmessage(fn:any){super.onmessage=(e:MessageEvent)=>{const m=JSON.parse(e.data);if(w.dropRoster&&m.event==='rosterDelta'){w.dropRoster=false;w.delayedRoster=()=>fn?.call(this,e);return;}fn?.call(this,e);if(m.event==='rosterDelta'&&w.delayedRoster){const replay=w.delayedRoster;delete w.delayedRoster;setTimeout(()=>{replay();w.rosterReplayed=true;},200);}};}
    override get onmessage(){return super.onmessage;}
   };
  });
  for(const [page,subject] of [[a,'a'],[b,'b']] as const){
   await page.goto('http://127.0.0.1:7881');
   if(page===a)await page.evaluate(()=>{(window as any).finch.onParticipants=(ps:any)=>(window as any).roster=ps;});
   await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');
  }
  await expect.poll(()=>a.evaluate(()=>(window as any).roster?.length)).toBe(2);
  const old=await a.evaluate(()=>(window as any).roster.find((p:any)=>p.subject==='b').connection);
  await a.evaluate(()=>(window as any).dropRoster=true);
  await b.evaluate(()=>(window as any).finch.leave());
  await expect.poll(()=>a.evaluate(()=>(window as any).dropRoster)).toBe(false);
  await b.reload();await b.locator('#room').fill(room);await b.locator('#subject').fill('b');await b.locator('#join').click();await expect(b.locator('#status')).toHaveText('joined');
  await expect.poll(()=>a.evaluate(()=>(window as any).roster.map((p:any)=>p.subject).sort())).toEqual(['a','b']);
  await expect.poll(()=>a.evaluate(()=>(window as any).rosterReplayed)).toBe(true);
  await expect.poll(()=>a.evaluate(old=>(window as any).roster.some((p:any)=>p.connection===old),old)).toBe(false);
  const pages=await a.evaluate(async()=>{const pages=[];for await(const page of (window as any).finch.participants())pages.push(page);return pages;});
  expect(pages.flat().map((p:any)=>p.subject).sort((a:any,b:any)=>String(a).localeCompare(String(b)))).toEqual(['a','b']);
 }finally{await context.close();}
});

test('joining skips rosterSnapshot when the join reply includes an inline roster', async ({page}) => {
  let rosterSnapshotSent = false;
  let inlineRosterRequested = false;
  await page.routeWebSocket('**/signal', socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const request = JSON.parse(String(raw));
      if (request.method === 'join' && request.data?.inlineRoster === true) inlineRosterRequested = true;
      if (request.method === 'rosterSnapshot') rosterSnapshotSent = true;
      server.send(raw);
    });
    server.onMessage(raw => {
      const reply = JSON.parse(String(raw));
      if (reply.result?.rosterProtocol === 1 && !reply.result.roster && Array.isArray(reply.result.participants)) {
        reply.result.roster = { items: reply.result.participants, cursor: 1, next: null };
        socket.send(JSON.stringify(reply));
        return;
      }
      socket.send(raw);
    });
  });
  await page.goto('http://127.0.0.1:7881');
  await page.locator('#room').fill('roster-inline-' + Date.now());
  await page.locator('#join').click();
  await expect(page.locator('#status')).toHaveText('joined');
  expect(inlineRosterRequested).toBe(true);
  expect(rosterSnapshotSent).toBe(false);
  await page.locator('#leave').click();
});

test('joining can request the roster before the first media transport reply', async ({page}) => {
  let rosterRequested = false;
  await page.routeWebSocket('**/signal', socket => {
    const server = socket.connectToServer();
    const allocations = new Set<number>();
    const roster = Promise.withResolvers<void>();
    socket.onMessage(raw => {
      const request = JSON.parse(String(raw));
      if (request.method === 'rosterSnapshot') {
        rosterRequested = true;
        roster.resolve();
      }
      if (request.method === 'createTransport') allocations.add(request.id);
      if (request.method === 'join' && request.data) {
        const { eagerTransports: _e, inlineRoster: _i, ...rest } = request.data;
        server.send(JSON.stringify({ ...request, data: rest }));
        return;
      }
      server.send(raw);
    });
    server.onMessage(async raw => {
      const reply = JSON.parse(String(raw));
      if (allocations.delete(reply.id)) await roster.promise;
      socket.send(raw);
    });
  });
  await page.goto('http://127.0.0.1:7881');
  await page.locator('#room').fill('roster-join-' + Date.now());
  await page.locator('#join').click();
  await expect(page.locator('#status')).toHaveText('joined');
  expect(rosterRequested).toBe(true);
  await page.locator('#leave').click();
});
