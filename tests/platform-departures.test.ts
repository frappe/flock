import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';

test('lost gateway expiry delivers exactly one durable departure',async()=>{
 const receiver=createServer(async(req,res)=>{let body='';for await(const c of req)body+=c;events.push(JSON.parse(body));res.end('ok');});
 const events:any[]=[];await new Promise<void>(r=>receiver.listen(0,'127.0.0.1',r));
 const app=await start({port:0,rtcPort:50156});
 const base=`http://127.0.0.1:${(app.server.address() as any).port}`;
 const post=async(path:string,b:any)=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(b)});assert.equal(r.status,200,await r.clone().text());return r.json();};
 const child=spawn(process.execPath,['--input-type=module','-e',`import {start} from './packages/server/dist/index.js';const app=await start({port:0,rtcPort:50157});console.log('FAULT_PORT '+app.server.address().port);`],{env:process.env,stdio:['ignore','pipe','inherit']});
 const exited=once(child,'exit');let socket:WebSocket|undefined;
 try{
  await post('/v1/webhooks',{url:`http://127.0.0.1:${(receiver.address() as any).port}`,secret:randomUUID()+randomUUID()});
  const port=await new Promise<number>((resolve,reject)=>{let out='';const t=setTimeout(()=>reject(Error('gateway startup timeout')),10000);child.stdout.on('data',c=>{out+=c;const m=out.match(/FAULT_PORT (\d+)/);if(m){clearTimeout(t);resolve(Number(m[1]));}});});
  const room='lost-'+randomUUID(),grant=await post('/v1/grants',{room,subject:'lost',ttl:2});
  socket=new WebSocket(`ws://127.0.0.1:${port}/signal`);await once(socket,'open');
  const joined=new Promise<any>(r=>socket!.on('message',raw=>{const m=JSON.parse(String(raw));if(m.id===1)r(m);}));socket.send(JSON.stringify({id:1,method:'join',data:grant}));const reply=await joined;assert.ok(reply.result,JSON.stringify(reply));
  child.kill('SIGKILL');await exited;
  // A crashed gateway may hold the preceding event's documented 30-second
  // delivery lease. Allow that lease plus grant expiry and delivery margin.
  const killedAt=Date.now(),deliveryBoundMs=30000+2000+5000;
  while(Date.now()-killedAt<deliveryBoundMs&&!events.some(e=>e.type==='participant_left'))await new Promise(r=>setTimeout(r,50));
  assert.equal(events.filter(e=>e.type==='participant_left').length,1);
  // One delivery tick is enough to prove the departure is not redelivered.
  await new Promise(r=>setTimeout(r,250));assert.equal(events.filter(e=>e.type==='participant_left').length,1);
  console.log('GATEWAY_EXPIRY_PROOF',JSON.stringify({deliveryBoundMs,observedMs:Date.now()-killedAt,departures:1}));
 }finally{socket?.terminate();if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}await post('/v1/webhooks',{url:null});await app.close();receiver.closeAllConnections();await new Promise<void>(r=>receiver.close(()=>r()));}
});

test('all departure paths preserve current attendance role and deduplicate competing stops',async()=>{
 const events:any[]=[],sockets:WebSocket[]=[];
 const receiver=createServer(async(req,res)=>{let body='';for await(const c of req)body+=c;events.push(JSON.parse(body));res.end('ok');});
 await new Promise<void>(r=>receiver.listen(0,'127.0.0.1',r));
 const app=await start({port:0,rtcPort:50159});const base=`http://127.0.0.1:${(app.server.address() as any).port}`;
 const post=async(path:string,b:any)=>{const r=await fetch(base+path,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(b)});assert.equal(r.status,200,await r.clone().text());return r.json();};
 async function socket(){const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);await once(ws,'open');let id=0;return {ws,rpc:(method:string,data:any={})=>new Promise<any>((resolve,reject)=>{const key=++id,t=setTimeout(()=>reject(Error(method+' timeout')),5000);const on=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===key){clearTimeout(t);ws.off('message',on);m.error?reject(Error(JSON.stringify(m.error))):resolve(m.result);}};ws.on('message',on);ws.send(JSON.stringify({id:key,method,data}));})};}
 try{
  await post('/v1/webhooks',{url:`http://127.0.0.1:${(receiver.address() as any).port}`,secret:randomUUID()+randomUUID()});
  for(const path of ['promote','demote','remove_participant','ban_subject','end_room','end_session','race','lobby_leave','lobby_expiry','lobby_reentry']){
   const room=path+'-'+randomUUID(),host=await socket(),member=await socket();
   const hg=await post('/v1/grants',{room,subject:'host',role:'host',meeting_type:path.startsWith('lobby_')?'restricted':'open'});
   await host.rpc('join',hg);
   const mg=await post('/v1/grants',{room,subject:'member',role:'member',...(path==='lobby_expiry'?{ttl:2}:{})});
   if(path.startsWith('lobby_')){
    assert.equal((await member.rpc('enterLobby',mg)).status,'waiting');
    if(path==='lobby_leave'||path==='lobby_reentry')member.ws.close();
    if(path==='lobby_reentry'){
     for(let i=0;i<120&&!events.some(e=>e.room===room&&e.type==='lobby_left');i++)await new Promise(r=>setTimeout(r,50));
     const again=await socket();assert.equal((await again.rpc('enterLobby',mg)).status,'waiting');again.ws.close();
    }
   }else{
    await member.rpc('join',mg);
    if(path==='promote'||path==='demote'){
     await host.rpc('setRole',{subject:'member',role:'cohost',operation_id:randomUUID()});
     if(path==='demote')await host.rpc('setRole',{subject:'member',role:'member',operation_id:randomUUID()});
     await member.rpc('leave');
    }else if(path==='end_session'||path==='race'){
     const end=()=>post('/v1/sessions/end',{room,session:hg.session,operation_id:randomUUID()});
     if(path==='race')await Promise.all([member.rpc('leave'),end()]);else await end();
    }else await post('/v1/moderation',{room,session:hg.session,subject:'member',kind:path,operation_id:randomUUID()});
   }
   const kind=path.startsWith('lobby_')?'lobby_left':'participant_left';
   for(let i=0;i<120&&events.filter(e=>e.room===room&&e.subject==='member'&&e.type===kind).length<(path==='lobby_reentry'?2:1);i++)await new Promise(r=>setTimeout(r,50));
   const departures=events.filter(e=>e.room===room&&e.subject==='member'&&e.type===kind);
   assert.equal(departures.length,path==='lobby_reentry'?2:1,path);
   assert.equal(departures[0].role,path==='promote'?'cohost':'member',path);
   console.log('DEPARTURE_PROOF',JSON.stringify({path,type:kind,role:departures[0].role,count:departures.length}));
   host.ws.close();
  }
  await new Promise(r=>setTimeout(r,250));
  const departures=events.filter(e=>e.subject==='member'&&['participant_left','lobby_left'].includes(e.type));
  assert.equal(departures.length,11);assert.equal(new Set(departures.map(e=>e.id)).size,11);
 }finally{for(const s of sockets)s.terminate();await post('/v1/webhooks',{url:null});await app.close();receiver.closeAllConnections();await new Promise<void>(r=>receiver.close(()=>r()));}
});
