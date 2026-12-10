import {nodeControl,closeHttp} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const python=resolve('.dev/control-bench/env/bin/python'),cwd=resolve('.dev/control-bench/sites');

async function post(base:string,path:string,secret:string,body:unknown){
  const response=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json()};
}

async function socket(base:string,sockets:WebSocket[]){
  const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);
  await new Promise<void>(ready=>ws.once('open',ready));
  let next=0;const pending=new Map<number,(message:any)=>void>();
  ws.on('message',raw=>{const message=JSON.parse(decodeRawData(raw));pending.get(message.id)?.(message);pending.delete(message.id);});
  ws.on('close',()=>{for(const settle of pending.values())settle({error:{code:'socket_closed'}});pending.clear();});
  return {ws,rpc:(method:string,data:any={})=>new Promise<any>((resolve,reject)=>{
    const id=++next,timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' timed out'));},5000);
    pending.set(id,message=>{clearTimeout(timer);resolve(message);});
    ws.send(JSON.stringify({id,method,data}));
  })};
}

test('one project credential cannot read, mint, join or mutate another project',async(t)=>{
  const app=await start({port:0,rtcPort:50711,workerCount:1});
  const base='http://127.0.0.1:'+(app.server.address() as {port:number}).port,sockets:WebSocket[]=[];
  t.after(async()=>{for(const ws of sockets)ws.terminate();await app.close();});
  const room='isolation-'+randomUUID(),{alpha,beta}=fixture;
  const ensured=await post(base,'/v1/sessions/ensure',alpha.secret,{room,operation_id:room+'-ensure'});
  assert.equal(ensured.status,200);
  const issued=await post(base,'/v1/grants',alpha.secret,{room,subject:'alice'});
  assert.equal(issued.status,200);
  const refusals:[string,string,unknown,number,string][]=[
    ['/v1/grants',beta.secret,{room,subject:'alice',project:alpha.id},403,'scope_mismatch'],
    ['/v1/moderation',beta.secret,{kind:'ban_subject',room,subject:'alice',operation_id:randomUUID()},404,'not_found'],
    ['/v1/rooms/policy',beta.secret,{room,session:ensured.body.session},404,'not_found'],
    ['/v1/rooms/manage',beta.secret,{room,session:ensured.body.session,actor:'alice',action:'snapshot',operation_id:randomUUID()},404,'not_found'],
    ['/v1/sessions/end',beta.secret,{room,session:ensured.body.session,operation_id:randomUUID()},404,'not_found'],
    ['/v1/sessions/get',beta.secret,{room},404,'not_found'],
    ['/v1/grants',issued.body.token,{room,subject:'eve'},403,'invalid_credentials'],
  ];
  for(const [path,secret,body,status,code] of refusals){
    const refused=await post(base,path,secret,body);
    assert.deepEqual([refused.status,refused.body.code],[status,code],path);
  }
  const read=async(secret:string,project:string)=>{
    const response=await fetch(`${base}/v1/projects/${project}/rooms/${room}`,{headers:{authorization:'Bearer '+secret}});
    return {status:response.status,body:await response.json()};
  };
  assert.equal((await read(alpha.secret,alpha.id)).status,200);
  assert.deepEqual([(await read(beta.secret,alpha.id)).status,(await read(beta.secret,alpha.id)).body.code],[403,'scope_mismatch']);
  const receipt=await fetch(base+'/v1/operations/'+room+'-ensure',{headers:{authorization:'Bearer '+beta.secret}});
  assert.equal(receipt.status,404);
  const foreign=await socket(base,sockets);
  assert.equal((await foreign.rpc('join',{token:issued.body.token,project:beta.id,room,protocol:1})).error.code,'scope_mismatch');
  assert.equal((await post(base,'/v1/sessions/get',alpha.secret,{room})).body.status,'active');
  const owner=await socket(base,sockets);
  assert.ok((await owner.rpc('join',{...issued.body,protocol:1})).result);
});

test('webhook events never cross project boundaries',async(t)=>{
  const app=await start({port:0,rtcPort:50712,workerCount:1});
  const base='http://127.0.0.1:'+(app.server.address() as {port:number}).port;
  const sinks:[string,string][][]=[[],[]];
  const servers=await Promise.all(sinks.map(async sink=>{
    const server=createServer((incoming,response)=>{
      let body='';incoming.on('data',chunk=>body+=chunk);
      incoming.on('end',()=>{const event=JSON.parse(body);sink.push([event.project,event.type]);response.end('{}');});
    });
    await new Promise<void>(ready=>server.listen(0,'127.0.0.1',ready));
    return server;
  }));
  t.after(async()=>{await app.close();for(const server of servers)await closeHttp(server);});
  const room='hooks-'+randomUUID();
  for(const [index,account] of [fixture.alpha,fixture.beta].entries()){
    const url='http://127.0.0.1:'+(servers[index].address() as {port:number}).port+'/hook';
    assert.equal((await post(base,'/v1/webhooks',account.secret,{url,secret:'s'.repeat(40)})).status,200);
    assert.equal((await post(base,'/v1/sessions/ensure',account.secret,{room,operation_id:room+'-ensure'})).status,200);
  }
  const deadline=Date.now()+10000;
  while((!sinks[0].length||!sinks[1].length)&&Date.now()<deadline)await new Promise(ready=>setTimeout(ready,50));
  assert.ok(sinks[0].length&&sinks[1].length,'both projects must deliver their own events');
  assert.ok(sinks[0].every(([project])=>project===fixture.alpha.id));
  assert.ok(sinks[1].every(([project])=>project===fixture.beta.id));
});

test('a consumed grant is refused on a second socket, lobby entry and renewal',async(t)=>{
  const app=await start({port:0,rtcPort:50713,workerCount:1});
  const base='http://127.0.0.1:'+(app.server.address() as {port:number}).port,sockets:WebSocket[]=[];
  t.after(async()=>{for(const ws of sockets)ws.terminate();await app.close();});
  const room='replay-'+randomUUID();
  const mint=async()=>(await post(base,'/v1/grants',fixture.alpha.secret,{room,subject:'alice'})).body;
  const first=await socket(base,sockets),issued=await mint();
  assert.ok((await first.rpc('join',{...issued,protocol:1})).result);
  const second=await socket(base,sockets);
  assert.equal((await second.rpc('join',{...issued,protocol:1})).error.code,'grant_replayed');
  assert.equal((await second.rpc('enterLobby',{token:issued.token,project:issued.project,room})).error.code,'grant_replayed');
  const renewal=await mint();
  assert.ok((await first.rpc('renew',renewal)).result);
  assert.equal((await first.rpc('renew',renewal)).error.code,'grant_replayed');
  assert.equal((await second.rpc('join',{...renewal,protocol:1})).error.code,'grant_replayed');
  assert.equal((await second.rpc('enterLobby',{token:renewal.token,project:renewal.project,room})).error.code,'grant_replayed');
});

test('a guest grant cannot use host-only signaling, moderation or capture',async(t)=>{
  const app=await start({port:0,rtcPort:50714,workerCount:1});
  const base='http://127.0.0.1:'+(app.server.address() as {port:number}).port,sockets:WebSocket[]=[];
  t.after(async()=>{for(const ws of sockets)ws.terminate();await app.close();});
  const room='guest-'+randomUUID();
  const mint=async(subject:string,extra:unknown={})=>(await post(base,'/v1/grants',fixture.alpha.secret,{room,subject,...(extra as object)})).body;
  const host=await socket(base,sockets),hostJoined=(await host.rpc('join',{...(await mint('host',{role:'host'})),protocol:1})).result;
  assert.ok(hostJoined);
  const guest=await socket(base,sockets),guestGrant=await mint('guest',{role:'guest'});
  const guestJoined=(await guest.rpc('join',{...guestGrant,protocol:1})).result;
  assert.ok(guestJoined);
  for(const actions of [['subscribe','moderate_hands'],['subscribe','manage_data']]){
    const refused=await post(base,'/v1/grants',fixture.alpha.secret,{room,subject:'guest',role:'guest',actions});
    assert.deepEqual([refused.status,refused.body.code],[403,'action_denied'],actions.join());
  }
  const capture=await socket(base,sockets);
  const captureGrant=await mint('capture-guest',{role:'guest',actions:['subscribe','capture_video','capture_transcription']});
  assert.deepEqual((await capture.rpc('join',{...captureGrant,protocol:1})).result.actions,['subscribe']);
  const denied:[string,unknown][]=[
    ['moderateParticipant',{subject:'host',kind:'ban_subject',operation_id:randomUUID()}],
    ['lobbySnapshot',{}],
    ['decideLobby',{decision:'admit',entries:[],operation_id:randomUUID()}],
    ['setRole',{subject:'host',role:'cohost',operation_id:randomUUID()}],
    ['toggleCapture',{enabled:true,outputs:{video:true,transcription:true}}],
    ['toggleTranscription',{enabled:true}],
    ['createPoll',{question:'Forged',options:['A','B']}],
    ['closePoll',{poll:'missing'}],
    ['pinChat',{message:null}],
    ['roomDataConfigure',{channel:'chat',policy:{mode:'append',write:'all'}}],
    ['setHand',{raised:false,connection:hostJoined.connection}],
  ];
  for(const [method,data] of denied){
    const reply=await guest.rpc(method,data);
    assert.equal(reply.error?.code,'action_denied',method);
  }
  assert.ok((await host.rpc('lobbySnapshot')).result);
  assert.ok((await host.rpc('createPoll',{question:'Real',options:['A','B']})).result);
  const managed=await post(base,'/v1/rooms/manage',fixture.alpha.secret,{room,session:hostJoined.session,actor:'guest',action:'snapshot',operation_id:randomUUID()});
  assert.deepEqual([managed.status,managed.body.code],[403,'action_denied']);
});

test('a rotated credential fails at once on every route while the new one works',async(t)=>{
  const provisioner='flpv_'+randomBytes(32).toString('hex');
  writeFileSync(resolve(fixture.directory,'provisioners.json'),JSON.stringify({'suite-cloud':createHash('sha256').update(provisioner).digest('hex')}),{mode:0o600});
  const site={site_uuid:randomUUID(),environment:'production'};
  const app=await start({port:0,rtcPort:50715,workerCount:1});
  const base='http://127.0.0.1:'+(app.server.address() as {port:number}).port,sockets:WebSocket[]=[];
  t.after(async()=>{
    for(const ws of sockets)ws.terminate();
    await app.close();
    await promisify(execFile)(python,['-c',`import frappe,json,sys
frappe.init(site='control.localhost',sites_path='.');frappe.connect()
from flock_control.tests.provisioning_fixtures import cleanup
cleanup(json.loads(sys.argv[1]))
frappe.db.commit();frappe.destroy()`,JSON.stringify([site.site_uuid])],{cwd});
  });
  const created=await post(base,'/v1/provisioning/bootstrap',provisioner,{...site,operation_id:'initial',identity_confirmed:true});
  assert.equal(created.status,200);
  const old=created.body.credential.secret,room='rotate-'+randomUUID();
  const ensured=await post(base,'/v1/sessions/ensure',old,{room,operation_id:room+'-ensure'});
  assert.equal(ensured.status,200);
  const issued=(await post(base,'/v1/grants',old,{room,subject:'alice'})).body;
  const described=await post(base,'/v1/provisioning/describe',provisioner,site);
  const rotated=await post(base,'/v1/provisioning/rotate',provisioner,{...site,operation_id:'rotate-1',identity_confirmed:true,expected_credential:described.body.credential_hash});
  assert.equal(rotated.status,200);
  const fresh=rotated.body.credential.secret;
  assert.notEqual(fresh,old);
  const routes:[string,unknown][]=[
    ['/v1/sessions/ensure',{room,operation_id:room+'-ensure'}],
    ['/v1/sessions/get',{room}],
    ['/v1/grants',{room,subject:'alice'}],
    ['/v1/moderation',{kind:'spotlight',room,subject:null,operation_id:'spot'}],
    ['/v1/webhooks',{url:'https://rotated.invalid/hook',secret:'s'.repeat(40)}],
    ['/v1/rooms/policy',{room,session:ensured.body.session}],
  ];
  for(const [path,body] of routes){
    const refused=await post(base,path,old,body);
    assert.deepEqual([refused.status,refused.body.code],[403,'invalid_credentials'],path);
    assert.equal((await post(base,path,fresh,body)).status,200,path);
  }
  const read=async(secret:string)=>(await fetch(`${base}/v1/projects/${created.body.project}/rooms/${room}`,{headers:{authorization:'Bearer '+secret}})).status;
  assert.deepEqual([await read(old),await read(fresh)],[403,200]);
  const participant=await socket(base,sockets);
  assert.ok((await participant.rpc('join',{...issued,protocol:1})).result,'rotation must not invalidate issued participant grants');
  assert.equal((await post(base,'/v1/provisioning/revoke',provisioner,site)).status,200);
  assert.deepEqual([(await post(base,'/v1/sessions/get',fresh,{room})).status,(await post(base,'/v1/sessions/get',fresh,{room})).body.code],[403,'invalid_credentials']);
  assert.equal((await post(base,'/v1/sessions/ensure',fixture.beta.secret,{room:'other-'+randomUUID(),operation_id:randomUUID()})).status,200);
});
