import {test} from 'node:test';
import assert from 'node:assert/strict';
import {RoomData} from '../packages/server/src/room-data.js';
import type {Grant} from '../packages/server/src/auth.js';
const grant=(subject:string,role:Grant['role']='member'):Grant=>({v:1,iss:'flock-local',aud:'flock-participant',project:'p',room:'r',session:'s',incarnation:1,connection:subject,endpoint:subject,subject,role,role_policy:true,jti:subject,exp:Date.now()/1000+300,actions:['read_data','send_data','manage_data']});
const host=grant('host','host'),member=grant('member');
test('authorized room data stamps and sequences history, restriction takes effect immediately',()=>{
 const data=new RoomData();
 data.configure(host,'chat',{mode:'append',write:'all',history:200,maxLength:2000});
 const sent=data.write(member,{channel:'chat',value:'hello',clientId:'local-1'});
 assert.equal(sent.sequence,2);assert.equal(sent.subject,'member');assert.equal(sent.clientId,'local-1');assert.ok(sent.id);assert.ok(sent.time<=Date.now());
 assert.throws(()=>data.configure(member,'chat',{mode:'append',write:'host'}),/Host/);
 data.configure(host,'chat',{mode:'append',write:'host',history:200,maxLength:2000});
 assert.throws(()=>data.write(member,{channel:'chat',value:'denied'}),/denied/);
 assert.equal(data.write(host,{channel:'chat',value:'allowed'}).sequence,4);
});
test('self state permits raising oneself and only a current host lowering others',()=>{
 const d=new RoomData();d.configure(host,'hands',{mode:'state',write:'self'});
 d.write(member,{channel:'hands',value:true});
 assert.throws(()=>d.write(grant('other'),{channel:'hands',key:'member',value:null,remove:true}),/Only hosts/);
 d.write(host,{channel:'hands',key:'member',value:null,remove:true});
 assert.equal(d.snapshot(member).channels[0].entries.length,0);
 const demoted={...host,role:'member' as const};d.write(member,{channel:'hands',value:true});
 assert.throws(()=>d.write(demoted,{channel:'hands',key:'member',value:null,remove:true}),/Only hosts/);
 assert.throws(()=>d.write({...member,actions:[]},{channel:'hands',value:true}),/denied/);
});
test('write-once ballots validate options, reject guests and close immediately for everyone',()=>{
 const d=new RoomData();d.configure(host,'ballots',{mode:'state',write:'self',once:true,values:[0,1]});
 assert.throws(()=>d.write(member,{channel:'ballots',value:2}),/not allowed/);
 assert.throws(()=>d.write(grant('guest','guest'),{channel:'ballots',value:0}),/denied/);
 d.write(member,{channel:'ballots',value:0});
 assert.throws(()=>d.write(member,{channel:'ballots',value:1}),/already written/);
 assert.throws(()=>d.configure(member,'ballots',{mode:'state',write:'self',closed:true}),/Host/);
 d.configure(host,'ballots',{mode:'state',write:'self',closed:true});
 assert.throws(()=>d.write(grant('late'),{channel:'ballots',value:0}),/denied/);
});
test('snapshot followed by replay has neither loss nor duplicates and targets stay private',()=>{
 const d=new RoomData();d.configure(host,'chat',{mode:'append',write:'all'});
 d.write(member,{channel:'chat',value:'before'});const snapshot=d.snapshot(member);
 d.write(host,{channel:'chat',value:'private',target:'other'});d.write(host,{channel:'chat',value:'after'});
 const replay=d.replay(member,snapshot.sequence);
 assert.deepEqual(replay.deltas.map(e=>e.sequence),[3,4]);assert.equal(replay.deltas[0].entry,undefined);
 assert.equal(replay.deltas[1].entry?.value,'after');assert.deepEqual(d.replay(member,replay.sequence).deltas,[]);
 assert.equal(d.snapshot(member).channels[0].entries.length,2);
 assert.throws(()=>d.replay(member,-1),/snapshot/);
});
test('size, rate, schema, history and stale cursor bounds fail closed',()=>{
 const d=new RoomData();d.configure(host,'chat',{mode:'append',write:'all',maxLength:2000,history:2});
 assert.throws(()=>d.write(member,{channel:'chat',value:'x'.repeat(2001)}),/bounds/);
 assert.throws(()=>d.write(member,{channel:'chat',value:'ok',subject:'forged'} as any),/Unknown/);
 for(let i=0;i<30;i++)d.write(member,{channel:'chat',value:String(i)});
 assert.throws(()=>d.write(member,{channel:'chat',value:'flood'}),/Maximum/);
 assert.deepEqual(d.snapshot(host).channels[0].entries.map(e=>e.value),['28','29']);
 for(let i=0;i<20;i++)for(let n=0;n<30;n++)d.write(grant('writer'+i),{channel:'chat',value:String(n)});
 assert.throws(()=>d.replay(host,0),/snapshot/);
});

test('SDK reconciles snapshot, notices during replay and repeated notices without duplication',async()=>{
 const {RoomDataClient}=await import('../packages/core/src/room-data.js');
 const server=new RoomData();server.configure(host,'chat',{mode:'append',write:'all'});
 let duringReplay=true;
 const client=new RoomDataClient(async(method,b:any)=>{
  if(method==='roomDataSnapshot'){const snapshot=server.snapshot(member);server.write(host,{channel:'chat',value:'raced snapshot'});return snapshot;}
  if(method==='roomDataReplay'){if(duringReplay){duringReplay=false;server.write(host,{channel:'chat',value:'during replay'});}return server.replay(member,b.sequence);}
  throw Error(method);
 });
 await Promise.all([client.sync(),client.sync()]);await client.sync();
 assert.deepEqual(client.state.channels[0].entries.map(e=>e.value),['raced snapshot','during replay']);
 assert.equal(client.state.sequence,3);
});
test('retrying an append with the same client ID does not duplicate delivery',()=>{
 const d=new RoomData();d.configure(host,'chat',{mode:'append',write:'all'});
 const first=d.write(member,{channel:'chat',value:'hello',clientId:'retry'});
 const retried=d.write(member,{channel:'chat',value:'hello',clientId:'retry'});
 assert.equal(retried.id,first.id);assert.equal(d.snapshot(member).sequence,2);
 assert.equal(d.snapshot(member).channels[0].entries.length,1);
 assert.throws(()=>d.write(member,{channel:'chat',value:'changed',clientId:'retry'}),/reused/);
});
test('presence-owned self state disappears on departure while ballots remain',()=>{
 const d=new RoomData();d.configure(host,'hands',{mode:'state',write:'self',presence:true});d.configure(host,'votes',{mode:'state',write:'self',once:true});
 d.write(member,{channel:'hands',value:true});d.write(member,{channel:'votes',value:0});
 d.depart(member);assert.equal(d.snapshot(host).channels[0].entries.length,0);assert.equal(d.snapshot(host).channels[1].entries.length,1);
});
test('a repeated state write or removal changes the room once, and a reconnected writer takes over its entry',()=>{
 const d=new RoomData();d.configure(host,'ready',{mode:'state',write:'self'});
 const first=d.write(member,{channel:'ready',value:true});
 assert.deepEqual(d.write(member,{channel:'ready',value:true}),first);
 const moved=d.write({...member,connection:'member-2'},{channel:'ready',value:true});
 assert.equal(moved.connection,'member-2');
 assert.equal(moved.sequence,first.sequence+1);
 assert.equal(d.snapshot(host).channels[0].entries[0].connection,'member-2');
 const removal={channel:'ready',value:null,remove:true};
 assert.deepEqual(d.write(member,removal),d.write(member,removal));
 assert.equal(d.revision,moved.sequence+1);
});
