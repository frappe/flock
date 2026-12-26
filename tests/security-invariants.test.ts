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
import type {Grant} from '../packages/server/src/auth.js';
import {ReceiverDemand} from '../packages/server/src/demand.js';
import {RoomData} from '../packages/server/src/room-data.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
import {Call,RoomDataClient} from '../packages/core/src/index.js';
import {applyCaptionEvent,CAPTIONS_OFF} from '../packages/core/src/captions.js';
import {defaultStrings as reactDefaultStrings} from '../packages/react/src/ui.js';
import {defaultStrings as vueDefaultStrings} from '../packages/vue/src/ui.js';
import {captionConfig} from '../packages/live-speech/src/config.js';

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

test('wave 3 gateway hardening: proxy health/metrics, mediaEvidence, rate limits, roomData quota, demand pins, TURN parser',async()=>{
  const directHealth=await (await fetch(base+'/health')).json();
  assert.ok(Array.isArray(directHealth.workers));
  const proxiedHealth=await (await fetch(base+'/health',{headers:{'x-forwarded-for':'203.0.113.9'}})).json();
  assert.equal(proxiedHealth.workers,undefined);
  assert.equal(proxiedHealth.metering,undefined);
  assert.equal(proxiedHealth.protocol,1);
  assert.equal((await fetch(base+'/metrics',{headers:{'x-forwarded-for':'203.0.113.9'}})).status,403);
  assert.equal((await fetch(base+'/metrics')).status,200);

  const demand=new ReceiverDemand(16);
  const dupPins=Array.from({length:49},()=>({producerId:'p1',spatialLayer:2,temporalLayer:2}));
  assert.equal(demand.replace(1,[],dupPins),true);
  assert.equal(demand.pins().length,1);

  const rd=new RoomData();
  const exp=Math.floor(Date.now()/1000)+300;
  const hostGrant:Grant={v:1,iss:'flock-local',aud:'flock-participant',project:'p',room:'r',subject:'host',endpoint:'host',actions:['read_data','send_data','manage_data'],role:'host',session:'s',incarnation:1,connection:'c1',jti:'j1',exp};
  const memberGrant:Grant={...hostGrant,subject:'m1',endpoint:'m1',actions:['read_data','send_data'],role:'member',connection:'c2',jti:'j2'};
  rd.configure(hostGrant,'pub',{mode:'state',write:'all',history:200,maxLength:8192});
  rd.configure(hostGrant,'host_only',{mode:'state',write:'host',history:200,maxLength:8192});
  rd.configure(hostGrant,'log',{mode:'append',write:'all',history:200,maxLength:8192});
  let hitLimit=false;
  for(let i=0;i<20;i++){
    try{rd.write(memberGrant,{channel:'pub',key:'k'+i,value:'x'.repeat(7000)});}
    catch(e){if(e instanceof Error&&'code' in e&&e.code==='data_limit'){hitLimit=true;break;}throw e;}
  }
  assert.equal(hitLimit,true);
  assert.equal(rd.write(hostGrant,{channel:'host_only',key:'h1',value:'important'}).key,'h1');
  rd.configure(hostGrant,'self_ch',{mode:'state',write:'self',history:200,maxLength:8192});
  assert.throws(()=>rd.write(memberGrant,JSON.parse('{"channel":"pub","key":"k0","value":"x","remove":"yes"}')),{code:'invalid_data'});
  assert.equal(rd.requiresHostWrite(memberGrant,JSON.parse('{"channel":"self_ch","key":"other","value":null,"remove":1}')),true);

  const room='w3-'+randomUUID();
  const hostGrantRes=(await post('/v1/grants',fixture.alpha.secret,{room,subject:'host',role:'host',actions:['publish_audio','subscribe','read_data','send_data','manage_data','capture_video']})).body;
  const guestGrantRes=(await post('/v1/grants',fixture.alpha.secret,{room,subject:'guest',role:'guest',actions:['subscribe']})).body;
  const hostWs=await socket(),guestWs=await socket();
  const hostJoin=(await hostWs.rpc('join',{...hostGrantRes,protocol:1,signalingContinuity:1})).result;
  assert.ok(hostJoin.signalingResumeKey);
  assert.ok((await guestWs.rpc('join',{...guestGrantRes,protocol:1})).result);
  for(let i=0;i<6;i++){
    const badWs=new WebSocket(base.replace('http:','ws:')+'/signal',{headers:{'x-forwarded-for':'198.51.100.77'}});
    sockets.push(badWs);
    await new Promise<void>(r=>badWs.once('open',r));
    const reply=await new Promise<any>(done=>{badWs.once('message',raw=>done(JSON.parse(decodeRawData(raw))));badWs.send(JSON.stringify({id:1,method:'resumeSignal',data:{key:'bogus-'+i,cursor:0}}));});
    assert.equal(reply.error?.code,'resume_unavailable');
    badWs.terminate();
  }
  const validResumeWs=new WebSocket(base.replace('http:','ws:')+'/signal',{headers:{'x-forwarded-for':'198.51.100.77'}});
  sockets.push(validResumeWs);
  await new Promise<void>(r=>validResumeWs.once('open',r));
  const validReply=await new Promise<any>(done=>{validResumeWs.once('message',raw=>done(JSON.parse(decodeRawData(raw))));validResumeWs.send(JSON.stringify({id:1,method:'resumeSignal',data:{key:hostJoin.signalingResumeKey,cursor:0}}));});
  assert.equal(validReply.result?.connection,hostJoin.connection);
  const evidence=(await guestWs.rpc('mediaEvidence',{})).result;
  assert.equal(evidence.workers,undefined);
  assert.equal(evidence.udp,undefined);
  let rateLimited=false;
  for(let i=0;i<10;i++){
    const reply=await guestWs.rpc('mediaEvidence',{});
    if(reply.error?.code==='rate_limited'){rateLimited=true;break;}
  }
  assert.equal(rateLimited,true);

  const badRecorder=new WebSocket(base.replace('http:','ws:')+'/signal',{headers:{'x-flock-recorder-run':'../bad','x-flock-recorder-attempt':'x','x-flock-recorder-credential':'y'}});
  sockets.push(badRecorder);
  const badCode=await new Promise<number>(done=>badRecorder.once('close',code=>done(code)));
  assert.equal(badCode,4003);

  const parserOut=await promisify(execFile)(python,['-c',
    `import importlib.util, pathlib
spec = importlib.util.spec_from_file_location('sup', pathlib.Path('scripts/turn-session-supervisor.py').resolve())
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
good = (b'\\r\\n    1) id=000000000000000001, user <1700000000:a>:\\r\\n'
        b'      realm: r\\r\\n      origin: http://evil\\r\\ninjected line\\r\\n'
        b'      started 1 secs ago\\r\\n      expiring in 60 secs\\r\\n'
        b'  Total sessions: 1\\r\\n\\r\\n> ')
assert mod.parse_listing(good) == {b'000000000000000001': 1700000000}
bad = (b'\\r\\n    1) id=000000000000000001, user <1700000000:a>:\\r\\n'
       b'      origin: http://evil\\r\\n      started 1 secs ago\\r\\n'
       b'    2) id=000000000000000002, user <9999999999:b>:\\r\\n'
       b'      started 1 secs ago\\r\\n  Total sessions: 1\\r\\n\\r\\n> ')
try:
    mod.parse_listing(bad); raise SystemExit(1)
except mod.Unavailable:
    pass
print('OK')`],{cwd:resolve('.')});
  assert.equal(parserOut.stdout.trim(),'OK');
});

test('wave 4 sdk, ui, room-data, captions and stt config hardening',async()=>{
  let state=applyCaptionEvent(CAPTIONS_OFF,{type:'subscription',enabled:true});
  const protoEvt=JSON.parse('{"type":"status","producerId":"__proto__","status":"ready"}');
  assert.equal(applyCaptionEvent(state,protoEvt),state);
  const badStatus=JSON.parse('{"type":"status","producerId":"p1","status":"bogus"}');
  assert.equal(applyCaptionEvent(state,badStatus),state);
  state=applyCaptionEvent(state,{type:'status',producerId:'p1',status:'ready'});
  assert.equal(state.sources.p1,'ready');

  assert.equal(reactDefaultStrings.notice('toString','fallback'),'fallback');
  assert.equal(reactDefaultStrings.notice('constructor','fallback'),'fallback');
  assert.equal(vueDefaultStrings.notice('toString','fallback'),'fallback');
  assert.equal(vueDefaultStrings.notice('removed','fallback'),'You were removed from the room.');

  const rdClient=new RoomDataClient(async method=>{
    if(method==='roomDataSnapshot')return {
      sequence:0,
      channels:[{
        channel:'snap',
        policy:{mode:'append',write:'all',history:0},
        entries:[
          {sequence:0,id:'s1',time:1,subject:'a',connection:'c1',channel:'snap',value:1},
          {sequence:0,id:'s2',time:2,subject:'a',connection:'c1',channel:'snap',value:2},
        ],
      }],
    };
    return {
      more:false,
      deltas:[
        {sequence:1,policy:{channel:'c',value:{mode:'append',write:'all',history:0}}},
        {sequence:2,entry:{sequence:2,id:'e1',time:1,subject:'a',connection:'c1',channel:'c',value:1}},
        {sequence:3,entry:{sequence:3,id:'e2',time:2,subject:'a',connection:'c1',channel:'c',value:2}},
      ],
    };
  });
  await rdClient.sync();
  assert.equal(rdClient.state.channels[0]?.entries.length,1);
  assert.equal(rdClient.state.channels[0]?.entries[0]?.id,'s2');
  assert.equal(rdClient.state.channels[1]?.entries.length,1);
  assert.equal(rdClient.state.channels[1]?.entries[0]?.id,'e2');

  const call=new Call();
  await assert.rejects(()=>call.connect('ws://public.example.com/signal'),{code:'insecure_url'});
  await assert.rejects(()=>call.connect('wss://user:pass@public.example.com/signal'),{code:'invalid_url'});
  await assert.rejects(()=>call.connect('http://127.0.0.1:7880/signal'),{code:'invalid_url'});

  const keyFile=resolve(fixture.directory,'stt-key');
  writeFileSync(keyFile,'test-stt-key',{mode:0o600});
  assert.throws(()=>captionConfig({STT_URL:'http://stt.example.com/v1',STT_API_KEY_FILE:keyFile}),/Invalid STT_URL/);
  assert.equal(captionConfig({STT_URL:'http://127.0.0.1:9000/v1',STT_API_KEY_FILE:keyFile})?.url,'http://127.0.0.1:9000/v1');
  assert.equal(captionConfig({STT_URL:'https://stt.example.com/v1',STT_API_KEY_FILE:keyFile})?.url,'https://stt.example.com/v1');
  await assert.rejects(()=>promisify(execFile)(python,[resolve('scripts/quarantine-checkpoint.py'),'--checkpoint','/dev/null','--reason','test','--operator-credential-file','/dev/null','--control','file:///etc/passwd']),/https:\/\/ or http:\/\//);
  await assert.rejects(()=>promisify(execFile)(python,[resolve('scripts/quarantine-checkpoint.py'),'--checkpoint','/dev/null','--reason','test','--operator-credential-file','/dev/null','--control','http://control.example.com']),/non-loopback/);
  const bootOut=await promisify(execFile)(python,['-c',
    `import errno, os, stat, sys, tempfile, pathlib
sys.path.insert(0, str(pathlib.Path(${JSON.stringify(resolve('workers/transcription'))})))
from gateway import _is_private_host
assert _is_private_host('127.0.0.1') and _is_private_host('10.0.0.5') and _is_private_host('fc00::1')
assert not _is_private_host('0.0.0.0') and not _is_private_host('::') and not _is_private_host('169.254.169.254') and not _is_private_host('192.0.2.1')
from flock_control.bootstrap import _write_private, _read_private, _ensure_private_file
with tempfile.TemporaryDirectory() as d:
    p = pathlib.Path(d) / 'secret'
    _write_private(p, 'top-secret')
    assert stat.S_IMODE(p.stat().st_mode) == 0o600
    assert _read_private(p) == 'top-secret'
    link = pathlib.Path(d) / 'link'
    link.symlink_to(p)
    for fn in (lambda: _write_private(link, 'x'), lambda: _read_private(link), lambda: _ensure_private_file(link, lambda: 'x')):
        try:
            fn()
            raise SystemExit(1)
        except OSError as exc:
            assert exc.errno == errno.ELOOP
print('OK')`],{cwd});
  assert.equal(bootOut.stdout.trim(),'OK');
});
