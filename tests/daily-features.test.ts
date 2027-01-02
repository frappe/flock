import {nodeControl} from './fixtures/node-control.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {Call} from '../packages/core/src/index.js';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
const fixture=await nodeControl(import.meta.url);
test('room chat is stamped, ordered, bounded and delivered across Workers',async()=>{
 const app=await start({port:0,rtcPort:50601,workerCount:4,roomWorkerParticipantLimit:1});
 const base='http://127.0.0.1:'+(app.server.address() as any).port,room='daily-'+randomUUID(),sockets:WebSocket[]=[];
 const post=async(path:string,data:any)=> (await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify(data)})).json();
 async function join(subject:string,extra:any={}){
  const grant=await post('/v1/grants',{room,subject,...extra});const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);
  await new Promise(r=>ws.once('open',r));let id=0;const events:any[]=[];ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.event)events.push(m);});
  const rpc=(method:string,data:any={})=>new Promise<any>((resolve,reject)=>{const key=++id,t=setTimeout(()=>reject(Error(method+' timeout')),5000);const on=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===key){clearTimeout(t);ws.off('message',on);resolve(m);}};ws.on('message',on);ws.send(JSON.stringify({id:key,method,data}));});
  const joined=(await rpc('join',grant)).result;assert.ok(joined);return {rpc,joined,events,ws};
 }
 try{
  const a=await join('alice',{actions:['moderate_hands']});let b=await join('bob',{endpoint:'bob-device'});assert.notEqual(a.joined.execution.shard,b.joined.execution.shard);
  const poll=(await a.rpc('createPoll',{question:'Choose?',options:['One','Two']})).result;
  assert.ok(poll,'host creates poll');
  assert.equal((await b.rpc('createPoll',{question:'Forged',options:['A','B']})).error.code,'action_denied');
  assert.ok((await b.rpc('votePoll',{poll:poll.id,option:0})).result);
  assert.ok((await b.rpc('votePoll',{poll:poll.id,option:0})).result);
  assert.equal((await b.rpc('votePoll',{poll:poll.id,option:99})).error.code,'invalid_option');
  assert.deepEqual((await b.rpc('votePoll',{poll:poll.id,option:1})).result.tallies,[0,1]);
  assert.equal((await a.rpc('dailySnapshot')).result.polls[0].tallies[1],1);
  const before=Date.now(),text='<img src=x onerror=alert(1)>';
  const sent=await a.rpc('sendChat',{text});assert.ok(sent.result,JSON.stringify(sent.error));
  assert.ok((await a.rpc('pinChat',{message:sent.result.id})).result);
  assert.equal((await b.rpc('pinChat',{message:sent.result.id})).error.code,'action_denied');
  assert.equal(sent.result.subject,'alice');assert.equal(sent.result.connection,a.joined.connection);assert.ok(sent.result.time>=before);
  await b.rpc('dailySnapshot');assert.equal(b.events.find(e=>e.event==='chat')?.data.text,text);
  assert.equal((await a.rpc('sendChat',{text:'fake',subject:'bob'})).error.code,'invalid_message');
  assert.equal((await a.rpc('sendChat',{text:'x'.repeat(4097)})).error.code,'message_too_large');
  for(let i=0;i<4;i++)assert.ok((await a.rpc('sendChat',{text:String(i)})).result);
  assert.equal((await a.rpc('sendChat',{text:'flood'})).error.code,'rate_limited');
  const c=await join('carol');
  const replay=(await c.rpc('dailySnapshot')).result;assert.equal(replay.pinned.text,text);assert.equal(replay.polls[0].id,poll.id);
  assert.ok((await a.rpc('closePoll',{poll:poll.id})).result);
  assert.equal((await b.rpc('votePoll',{poll:poll.id,option:0})).error.code,'poll_closed');
  assert.equal((await a.rpc('pinChat',{message:null})).result,null);
  const history=(await c.rpc('dailySnapshot')).result.messages;
  assert.deepEqual(history.map((m:any)=>m.text),[text,'0','1','2','3']);
  assert.ok((await a.rpc('setHand',{raised:true})).result);
  assert.ok((await b.rpc('setHand',{raised:true})).result);
  const hands=(await c.rpc('dailySnapshot')).result.hands;
  assert.deepEqual(hands.map((h:any)=>h.subject),['alice','bob']);
  assert.equal((await c.rpc('setHand',{raised:false,connection:a.joined.connection})).error.code,'action_denied');
  const raisedAt=hands[1].time;
  b=await join('bob',{endpoint:'bob-device'});
  const reconnected=(await c.rpc('dailySnapshot')).result.hands;
  assert.equal(reconnected[1].connection,b.joined.connection);assert.equal(reconnected[1].time,raisedAt);
  assert.ok((await a.rpc('setHand',{raised:false,connection:b.joined.connection})).result);
  assert.ok((await b.rpc('setHand',{raised:true})).result);
  assert.ok((await a.rpc('setHand',{raised:false})).result);
  assert.equal((await c.rpc('dailySnapshot')).result.hands.length,1);
  assert.ok((await c.rpc('react',{emoji:'👍'})).result);
  assert.equal((await c.rpc('react',{emoji:'arbitrary'})).error.code,'invalid_reaction');
  await a.rpc('dailySnapshot');assert.equal(a.events.filter(e=>e.event==='reaction').at(-1).data.emoji,'👍');
  assert.ok((await c.rpc('react',{emoji:'🎉'})).result);
  assert.ok((await c.rpc('react',{emoji:'❤️'})).result);
  assert.equal((await c.rpc('react',{emoji:'👍'})).error.code,'rate_limited');
  const packed=new Call();
  try {
   await packed.connect(base.replace('http:','ws:')+'/signal');
   await packed.join(await post('/v1/grants',{room,subject:'packed',actions:[]}));
   assert.equal(packed.daily.messages.length,5);
   assert.equal(packed.daily.hands[0].subject,'bob');
   await packed.sendChat('packed text');
   assert.equal(packed.daily.messages.at(-1)?.text,'packed text');
  } finally {await packed.leave();}
  const closed=new Promise(r=>b.ws.once('close',r));
  await post('/v1/moderation',{kind:'ban_subject',room,subject:'bob',operation_id:randomUUID()});
  await closed;
  const received=b.events.filter(e=>e.event==='chat').length;
  await c.rpc('sendChat',{text:'after removal'});await a.rpc('dailySnapshot');
  assert.equal(b.events.filter(e=>e.event==='chat').length,received);
  await new Promise<void>((resolve,reject)=>b.ws.send(JSON.stringify({id:999,method:'sendChat',data:{text:'removed'}}),error=>error?resolve():reject(Error('Removed socket accepted send'))));
  for(let i=0;i<21;i++){
   const member=await join('history-'+i);
   for(let j=0;j<5;j++)assert.ok((await member.rpc('sendChat',{text:`history-${i}-${j}`})).result);
   const left=new Promise(r=>member.ws.once('close',r));member.ws.close();await left;
  }
  const bounded=(await a.rpc('dailySnapshot')).result.messages;
  assert.equal(bounded.length,100);assert.equal(bounded[0].text,'history-1-0');assert.equal(bounded.at(-1).text,'history-20-4');

 }finally{for(const ws of sockets)ws.terminate();await app.close();}
});
