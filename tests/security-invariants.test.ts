import {nodeControl,closeHttp} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {after,before,test} from 'node:test';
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
let app:Awaited<ReturnType<typeof start>>,base:string;
const sockets:WebSocket[]=[];

before(async()=>{
  app=await start({port:0,rtcPort:50711,workerCount:1});
  base='http://127.0.0.1:'+(app.server.address() as {port:number}).port;
});
after(async()=>{for(const ws of sockets)ws.terminate();await app.close();});

async function post(path:string,secret:string,body:unknown){
  const res=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify(body)});
  return {status:res.status,body:await res.json()};
}

async function socket(){
  const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);
  await new Promise<void>(ready=>ws.once('open',ready));
  let next=0;const pending=new Map<number,(msg:any)=>void>();
  ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));pending.get(m.id)?.(m);pending.delete(m.id);});
  ws.on('close',()=>{for(const settle of pending.values())settle({error:{code:'socket_closed'}});pending.clear();});
  return {rpc:(method:string,data:any={})=>new Promise<any>((res,rej)=>{
    const id=++next,t=setTimeout(()=>{pending.delete(id);rej(Error(method+' timed out'));},5000);
    pending.set(id,m=>{clearTimeout(t);res(m);});
    ws.send(JSON.stringify({id,method,data}));
  })};
}

test('one project credential cannot read, mint, join or mutate another project',async()=>{
  const room='isolation-'+randomUUID(),{alpha,beta}=fixture;
  const ensured=await post('/v1/sessions/ensure',alpha.secret,{room,operation_id:room+'-ensure'});
  const issued=await post('/v1/grants',alpha.secret,{room,subject:'alice'});
  assert.deepEqual([ensured.status,issued.status],[200,200]);
  for(const [path,secret,body,status,code] of [
    ['/v1/grants',beta.secret,{room,subject:'alice',project:alpha.id},403,'scope_mismatch'],
    ['/v1/moderation',beta.secret,{kind:'ban_subject',room,subject:'alice',operation_id:randomUUID()},404,'not_found'],
    ['/v1/rooms/policy',beta.secret,{room,session:ensured.body.session},404,'not_found'],
    ['/v1/rooms/manage',beta.secret,{room,session:ensured.body.session,actor:'alice',action:'snapshot',operation_id:randomUUID()},404,'not_found'],
    ['/v1/sessions/end',beta.secret,{room,session:ensured.body.session,operation_id:randomUUID()},404,'not_found'],
    ['/v1/sessions/get',beta.secret,{room},404,'not_found'],
    ['/v1/grants',issued.body.token,{room,subject:'eve'},403,'invalid_credentials'],
  ] as [string,string,unknown,number,string][]){
    const r=await post(path,secret,body);
    assert.deepEqual([r.status,r.body.code],[status,code],path);
  }
  const read=(secret:string)=>fetch(`${base}/v1/projects/${alpha.id}/rooms/${room}`,{headers:{authorization:'Bearer '+secret}});
  assert.equal((await read(alpha.secret)).status,200);
  const badRead=await read(beta.secret);
  assert.deepEqual([badRead.status,(await badRead.json()).code],[403,'scope_mismatch']);
  assert.equal((await fetch(base+'/v1/operations/'+room+'-ensure',{headers:{authorization:'Bearer '+beta.secret}})).status,404);
  assert.equal((await (await socket()).rpc('join',{token:issued.body.token,project:beta.id,room,protocol:1})).error.code,'scope_mismatch');
  assert.ok((await (await socket()).rpc('join',{...issued.body,protocol:1})).result);
});

test('webhook events never cross project boundaries',async(t)=>{
  const sinks:[string,string][][]=[[],[]];
  const servers=await Promise.all(sinks.map(async sink=>{
    const s=createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{const e=JSON.parse(b);sink.push([e.project,e.type]);res.end('{}');});});
    await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));
    return s;
  }));
  t.after(()=>Promise.all(servers.map(closeHttp)));
  const room='hooks-'+randomUUID();
  for(const [i,acct] of [fixture.alpha,fixture.beta].entries()){
    const url='http://127.0.0.1:'+(servers[i].address() as {port:number}).port+'/hook';
    assert.equal((await post('/v1/webhooks',acct.secret,{url,secret:'s'.repeat(40)})).status,200);
    assert.equal((await post('/v1/sessions/ensure',acct.secret,{room,operation_id:room+'-ensure'})).status,200);
  }
  const deadline=Date.now()+10000;
  while((!sinks[0].length||!sinks[1].length)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
  assert.ok(sinks[0].length&&sinks[1].length);
  assert.ok(sinks[0].every(([p])=>p===fixture.alpha.id)&&sinks[1].every(([p])=>p===fixture.beta.id));
});

test('a consumed grant is refused on a second socket, lobby entry and renewal',async()=>{
  const room='replay-'+randomUUID(),mint=async()=>(await post('/v1/grants',fixture.alpha.secret,{room,subject:'alice'})).body;
  const first=await socket(),second=await socket(),issued=await mint();
  assert.ok((await first.rpc('join',{...issued,protocol:1})).result);
  assert.equal((await second.rpc('join',{...issued,protocol:1})).error.code,'grant_replayed');
  assert.equal((await second.rpc('enterLobby',{token:issued.token,project:issued.project,room})).error.code,'grant_replayed');
  const renewal=await mint();
  assert.ok((await first.rpc('renew',renewal)).result);
  assert.equal((await first.rpc('renew',renewal)).error.code,'grant_replayed');
  assert.equal((await second.rpc('join',{...renewal,protocol:1})).error.code,'grant_replayed');
});

test('a guest grant cannot use host-only signaling, moderation or capture',async()=>{
  const room='guest-'+randomUUID();
  const mint=async(subject:string,role:string,actions?:string[])=>(await post('/v1/grants',fixture.alpha.secret,actions?{room,subject,role,actions}:{room,subject,role})).body;
  const host=await socket(),guest=await socket();
  const hostJoined=(await host.rpc('join',{...(await mint('host','host')),protocol:1})).result;
  assert.ok((await guest.rpc('join',{...(await mint('guest','guest')),protocol:1})).result);
  for(const actions of [['subscribe','moderate_hands'],['subscribe','manage_data']]){
    const r=await post('/v1/grants',fixture.alpha.secret,{room,subject:'guest',role:'guest',actions});
    assert.deepEqual([r.status,r.body.code],[403,'action_denied']);
  }
  const cap=(await (await socket()).rpc('join',{...(await mint('cap','guest',['subscribe','capture_video','capture_transcription'])),protocol:1})).result;
  assert.deepEqual(cap.actions,['subscribe']);
  for(const [method,data] of [
    ['moderateParticipant',{subject:'host',kind:'ban_subject',operation_id:randomUUID()}],
    ['lobbySnapshot',{}],['decideLobby',{decision:'admit',entries:[],operation_id:randomUUID()}],
    ['setRole',{subject:'host',role:'cohost',operation_id:randomUUID()}],
    ['toggleCapture',{enabled:true,outputs:{video:true,transcription:true}}],['toggleTranscription',{enabled:true}],
    ['createPoll',{question:'Forged',options:['A','B']}],['closePoll',{poll:'missing'}],['pinChat',{message:null}],
    ['roomDataConfigure',{channel:'chat',policy:{mode:'append',write:'all'}}],
    ['setHand',{raised:false,connection:hostJoined.connection}],
  ] as [string,unknown][]){
    assert.equal((await guest.rpc(method,data)).error?.code,'action_denied',method);
  }
  assert.ok((await host.rpc('lobbySnapshot')).result);
  assert.equal((await post('/v1/rooms/manage',fixture.alpha.secret,{room,session:hostJoined.session,actor:'guest',action:'snapshot',operation_id:randomUUID()})).body.code,'action_denied');
});

test('a rotated credential fails at once on every route while the new one works',async(t)=>{
  const provisioner='flpv_'+randomBytes(32).toString('hex'),site={site_uuid:randomUUID(),environment:'production'};
  writeFileSync(resolve(fixture.directory,'provisioners.json'),JSON.stringify({'suite-cloud':createHash('sha256').update(provisioner).digest('hex')}),{mode:0o600});
  t.after(()=>promisify(execFile)(python,['-c',`import frappe,json,sys;frappe.init(site='control.localhost',sites_path='.');frappe.connect();from flock_control.tests.provisioning_fixtures import cleanup;cleanup(json.loads(sys.argv[1]));frappe.db.commit();frappe.destroy()`,JSON.stringify([site.site_uuid])],{cwd}));
  const created=await post('/v1/provisioning/bootstrap',provisioner,{...site,operation_id:'init',identity_confirmed:true});
  const old=created.body.credential.secret,room='rotate-'+randomUUID();
  const ensured=await post('/v1/sessions/ensure',old,{room,operation_id:room+'-ensure'});
  const issued=(await post('/v1/grants',old,{room,subject:'alice'})).body;
  const hash=(await post('/v1/provisioning/describe',provisioner,site)).body.credential_hash;
  const fresh=(await post('/v1/provisioning/rotate',provisioner,{...site,operation_id:'rot',identity_confirmed:true,expected_credential:hash})).body.credential.secret;
  assert.notEqual(fresh,old);
  for(const [path,body] of [
    ['/v1/sessions/ensure',{room,operation_id:room+'-ensure'}],['/v1/sessions/get',{room}],
    ['/v1/grants',{room,subject:'alice'}],['/v1/moderation',{kind:'spotlight',room,subject:null,operation_id:'spot'}],
    ['/v1/webhooks',{url:'https://rotated.invalid/hook',secret:'s'.repeat(40)}],
    ['/v1/rooms/policy',{room,session:ensured.body.session}],
  ] as [string,unknown][]){
    const r=await post(path,old,body);
    assert.deepEqual([r.status,r.body.code],[403,'invalid_credentials'],path);
    assert.equal((await post(path,fresh,body)).status,200,path);
  }
  assert.ok((await (await socket()).rpc('join',{...issued,protocol:1})).result);
  assert.equal((await post('/v1/provisioning/revoke',provisioner,site)).status,200);
  assert.equal((await post('/v1/sessions/get',fresh,{room})).body.code,'invalid_credentials');
  assert.equal((await post('/v1/sessions/ensure',fixture.beta.secret,{room:'other-'+randomUUID(),operation_id:randomUUID()})).status,200);
});
