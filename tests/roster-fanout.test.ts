import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
// Packed SDK surface: large-room roster arrives as a count summary, not a
// per-member flood; the client resyncs through the paged snapshot/cursor.
import {Call} from '../examples/two-person/node_modules/@finch/core/dist/index.js';

type Rec={event:string;bytes:number;data:any};
async function joinRaw(port:number,secret:string,room:string,subject:string,box:Rec[]){
  const grant=await(await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject})})).json();
  const ws=new WebSocket(`ws://127.0.0.1:${port}/signal`);
  await new Promise(r=>ws.once('open',r));
  ws.on('message',raw=>{const s=raw.toString();try{const m=JSON.parse(s);if(m.event)box.push({event:m.event,bytes:Buffer.byteLength(s),data:m.data});}catch{}});
  const reply=await new Promise<any>(r=>{ws.on('message',raw=>{const m=JSON.parse(String(raw));if(m.id===1)r(m);});ws.send(JSON.stringify({id:1,method:'join',data:{...grant,protocol:1}}));});
  assert.ok(reply.result,'join admitted: '+JSON.stringify(reply.error));
  return {ws,grant,joined:reply.result};
}
function rpc(ws:WebSocket,id:number,method:string,data:any={}){
  return new Promise<any>((resolve,reject)=>{
    const t=setTimeout(()=>reject(Error(method+' timeout')),5000);
    const on=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===id){clearTimeout(t);ws.off('message',on);m.error?reject(Error(m.error.code)):resolve(m.result);}};
    ws.on('message',on);ws.send(JSON.stringify({id,method,data}));
  });
}
async function until(test:()=>boolean,timeoutMs=2000){
  const end=Date.now()+timeoutMs;
  while(Date.now()<end){if(test())return true;await new Promise(r=>setTimeout(r,25));}
  return test();
}

test('large rooms coalesce roster fan-out into count summaries with cursor recovery',async()=>{
  const port=7893;
  const app=await start({port,rtcPort:18238,testParticipantLimit:64,rosterCoalesceMs:50});
  const sockets:WebSocket[]=[];const boxes:Rec[][]=[];
  const secret=fixture.alpha.secret,room='fanout-'+randomUUID();
  const cpuBefore=process.cpuUsage();
  try{
    const N=40;
    for(let i=0;i<N;i++){const box:Rec[]=[];boxes.push(box);const {ws}=await joinRaw(port,secret,room,'m-'+i,box);sockets.push(ws);}
    // Large-room summaries arrive on the configured 50 ms coalescing window.
    const summaryLast=()=>summaries().map(s=>s.at(-1)).find(s=>s);
    const summaries=()=>boxes.map(b=>b.filter(e=>e.event==='rosterSummary'));
    assert.ok(await until(()=>summaryLast()?.data.count===N),'final summary carries the full member count');
    const cpuAfter=process.cpuUsage(cpuBefore);
    const deltas=boxes.map(b=>b.filter(e=>e.event==='rosterDelta'));
    const totalDeltas=deltas.reduce((a,b)=>a+b.length,0);
    const totalSummaries=summaries().reduce((a,b)=>a+b.length,0);
    const rosterBytes=boxes.flat().filter(e=>e.event==='rosterDelta'||e.event==='rosterSummary').reduce((a,b)=>a+b.bytes,0);
    console.log('ROSTER_FANOUT',JSON.stringify({members:N,totalDeltas,totalSummaries,rosterBytes,
      socket0Deltas:deltas[0].length,socket0Summaries:summaries()[0].length,
      gatewayCpuMs:Math.round((cpuAfter.user+cpuAfter.system)/1000)}));
    // Storm-shaped bound: 40 sequential joins fanned out one-by-one would
    // deliver 780 deltas; coalesced summaries must stay far below that and
    // no single socket may see the full per-member flood.
    assert.ok(summaries().some(s=>s.length>0),'large room members receive roster summaries');
    assert.ok(totalDeltas<=400,'coalesced delta total '+totalDeltas);
    assert.ok(deltas[0].length<=26,'first socket deltas '+deltas[0].length);
    const last=summaryLast();
    assert.equal(last?.data.count,N,'summary carries the member count');
    assert.ok(typeof last?.data.cursor==='number');
    // Cursor recovery: a full snapshot plus deltas from zero rebuilds the
    // same member set, and leaves remove without ghosts.
    const probe=sockets[0];
    let items:any[]=[],next:string|null=null,cursor=0;
    do{const page=await rpc(probe,1000+Math.floor(Math.random()*1000), 'rosterSnapshot',next?{next}:{limit:16});items.push(...page.items);next=page.next;cursor=page.cursor;}while(next);
    assert.equal(items.length,N);
    let rebuilt=new Map<string,any>(),c=0;
    for(;;){const page=await rpc(probe,2000,'rosterDeltas',{cursor:c,limit:64});for(const d of page.items){if(d.removed)rebuilt.delete(d.removed);else rebuilt.set(d.participant.connection,d.participant);}c=page.cursor;if(!page.more)break;}
    assert.equal(rebuilt.size,N);
    assert.deepEqual(new Set(items.map(p=>p.connection)),new Set(rebuilt.keys()));
    for(const k of [1,2,3]){sockets[k].close();}
    let items2:any[]=[];const leavesBy=Date.now()+2000;
    do{
      items2=[];let nx:string|null=null;
      do{const page=await rpc(probe,3000,'rosterSnapshot',nx?{next:nx}:{limit:16});items2.push(...page.items);nx=page.next;}while(nx);
      if(items2.length===N-3)break;
      await new Promise(r=>setTimeout(r,25));
    }while(Date.now()<leavesBy);
    assert.equal(items2.length,N-3,'leaves converge without ghosts');
    assert.ok(!items2.some(p=>['m-1','m-2','m-3'].includes(p.subject)));
  }finally{for(const s of sockets)try{s.terminate();}catch{}await app.close();}
});

test('small rooms keep immediate per-member roster deltas',async()=>{
  const port=7898;
  const app=await start({port,rtcPort:18239,testParticipantLimit:8});
  const sockets:WebSocket[]=[];const boxes:Rec[][]=[];
  const secret=fixture.alpha.secret,room='small-'+randomUUID();
  try{
    for(let i=0;i<5;i++){const box:Rec[]=[];boxes.push(box);const {ws}=await joinRaw(port,secret,room,'s-'+i,box);sockets.push(ws);}
    assert.ok(await until(()=>boxes.flat().filter(e=>e.event==='rosterDelta').length===15),'every per-member delta is delivered');
    const totalDeltas=boxes.flat().filter(e=>e.event==='rosterDelta').length;
    const totalSummaries=boxes.flat().filter(e=>e.event==='rosterSummary').length;
    console.log('ROSTER_SMALL',JSON.stringify({totalDeltas,totalSummaries}));
    assert.equal(totalSummaries,0,'small rooms never summarize');
    assert.equal(totalDeltas,15,'one delta per change per existing member plus self');
    const cursors=boxes[0].filter(e=>e.event==='rosterDelta').map(e=>e.data.cursor);
    assert.deepEqual(cursors,[1,2,3,4,5]);
  }finally{for(const s of sockets)try{s.terminate();}catch{}await app.close();}
});

test('packed SDK converges roster through large-room summaries',async()=>{
  const port=7899;
  const app=await start({port,rtcPort:18240,testParticipantLimit:64});
  const sockets:WebSocket[]=[];const calls:Call[]=[];
  const secret=fixture.alpha.secret,room='sdkfan-'+randomUUID();
  const close=async()=>{for(const c of calls)try{await c.leave();}catch{}for(const s of sockets)try{s.terminate();}catch{}await app.close();};
  try{
    const grant0=await(await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject:'sdk-0',actions:[]})})).json();
    const call=new Call({rosterQuiescenceMs:100}) as any;calls.push(call);
    const seen:string[][]=[];
    call.onParticipants=(p:any[])=>seen.push(p.map(x=>x.subject ?? x.connection));
    await call.connect(`ws://127.0.0.1:${port}/signal`);
    await call.join(grant0);
    for(let i=1;i<40;i++){const box:Rec[]=[];const {ws}=await joinRaw(port,secret,room,'sdk-'+i,box);sockets.push(ws);}
    assert.ok(await until(()=>(call.rosterCount??0)>=40&&(seen.at(-1)?.length??0)>=40,3000),'SDK converges through summaries');
    console.log('ROSTER_SDK',JSON.stringify({rosterCount:call.rosterCount,snapshots:seen.length,lastSize:seen.at(-1)?.length}));
    assert.ok((call.rosterCount??0)>=40,'SDK tracks the summary count, got '+call.rosterCount);
    assert.ok((seen.at(-1)?.length??0)>=40,'SDK resyncs the full member set through summaries');
  }finally{await close();}
});
