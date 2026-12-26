import {nodeControl} from './fixtures/node-control.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {startApiGateway} from '../packages/server/src/api-gateway.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

type Fields=Partial<{subject:string;role:string;meeting_type:string;approved:boolean;session:string;actor:string;action:string;
 operation_id:string;decision:string;entries:unknown[];token:string;project:string;room:string;signaling_url:string}>;
const fixture=await nodeControl(import.meta.url,{env:{FLOCK_MEDIA_NODES:'1'}});
const baseOf=(app:{server:{address():unknown}})=>`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

async function announce(grant:Fields){
 await promisify(execFile)(resolve('.dev/control-bench/env/bin/python'),['-c',
  "import sys,uuid,frappe;from flock_control.authority import lobby;from flock_control.authority.operations import execute_fast;frappe.init(site='control.localhost',sites_path='.');frappe.connect();op=uuid.uuid4().hex;claims=dict(zip(('project','room','session'),sys.argv[1:]));execute_fast(claims['project'],op,dict(kind='lobby_decision',payload=op),lambda:lobby.notify(claims,'lobby_changed',op) or {});frappe.db.commit();frappe.destroy()",
  grant.project??'',grant.room??'',grant.session??''],{cwd:resolve('.dev/control-bench/sites')});
}

async function registerNode(node:string):Promise<string>{
 const {stdout}=await promisify(execFile)(resolve('.dev/control-bench/env/bin/python'),['-c',
  "import sys,frappe;from flock_control.authority.node_access import issue_secret;frappe.init(site='control.localhost',sites_path='.');frappe.connect();print(issue_secret(sys.argv[1])['secret']);frappe.db.commit();frappe.destroy()",node],
  {cwd:resolve('.dev/control-bench/sites')});
 return stdout.trim();
}

async function beaconToken():Promise<string>{
 const {stdout}=await promisify(execFile)(resolve('.dev/control-bench/env/bin/python'),['-c',
  "import frappe;from flock_control.beacon import issue_token;frappe.init(site='control.localhost',sites_path='.');frappe.connect();print(issue_token()['token']);frappe.db.commit();frappe.destroy()"],
  {cwd:resolve('.dev/control-bench/sites')});
 return stdout.trim();
}

test('an API gateway manages a call that runs on a media gateway',async()=>{
 const api=await startApiGateway({port:7823});
 const node={id:'split-'+randomUUID().slice(0,8),signalingUrl:'ws://127.0.0.1:7824/signal'};
 const secretFile=resolve(fixture.directory,'node-secret');
 const media=await registerNode(node.id).then(secret=>{
  writeFileSync(secretFile,secret,{mode:0o600});
  process.env.FLOCK_NODE_SECRET_FILE=secretFile;
  return start({port:7824,rtcPort:50113,mode:'media',node});
 }).catch(async error=>{await api.close();throw error;})
  .finally(()=>{delete process.env.FLOCK_NODE_SECRET_FILE;});
 const room='split-'+randomUUID(),sockets:WebSocket[]=[];
 const post=(base:string,path:string,body:Fields)=>fetch(base+path,{method:'POST',
  headers:{authorization:'Bearer '+fixture.alpha.secret},body:JSON.stringify({room,...body})});
 const issue=async(subject:string,extra:Fields={})=>(await post(baseOf(api),'/v1/grants',{subject,...extra})).json();
 async function socket(){
  const ws=new WebSocket(baseOf(media).replace('http:','ws:')+'/signal'),events:any[]=[];
  sockets.push(ws);
  await new Promise(open=>ws.once('open',open));
  let id=0;
  const replies=new Map<number,(reply:any)=>void>();
  ws.on('message',raw=>{const message=JSON.parse(decodeRawData(raw));if(message.event)events.push(message);else replies.get(message.id)?.(message);});
  return {ws,events,
   rpc:(method:string,data:Fields={})=>new Promise<any>(reply=>{replies.set(++id,reply);ws.send(JSON.stringify({id,method,data}));}),
   async event(name:string){
    for(let left=100;left;left--){
     const found=events.find(message=>message.event===name);
     if(found)return found;
     await new Promise(wait=>setTimeout(wait,50));
    }
    throw Error(name+' did not arrive');
   }};
 }
 try{
  const [fromApi,fromMedia]=await Promise.all([api,media].map(app=>fetch(baseOf(app)+'/v1/rtp-capabilities')));
  assert.equal(fromApi.status,200);
  assert.deepEqual(await fromApi.json(),await fromMedia.json());
  assert.equal((await post(baseOf(media),'/v1/grants',{subject:'host'})).status,404);
  const beacon=await beaconToken(),machines=(headers:Record<string,string>)=>fetch(baseOf(api)+'/v1/beacon/resources',{headers});
  assert.equal((await fetch(baseOf(media)+'/v1/beacon/resources',{headers:{authorization:'token '+beacon}})).status,404);
  for(const authorization of ['Bearer '+fixture.alpha.secret,'token '+fixture.alpha.secret])assert.equal((await machines({authorization})).status,403);
  for(const authorization of ['token '+beacon,'Bearer '+beacon])
   assert.equal((await fetch(baseOf(api)+'/v1/grants',{method:'POST',headers:{authorization},body:JSON.stringify({room,subject:'host'})})).status,403);
  const listed=await machines({authorization:'token '+beacon});
  assert.equal(listed.status,200);
  assert.equal(listed.headers.get('cache-control'),'no-store');
  const {resources}=await listed.json();
  assert.equal(resources[0].resource_id,'flock:control');
  assert.equal(resources.find((row:{title:string})=>row.title===node.id).status,'Active');
  assert.equal((await machines({authorization:'token '+beacon,'if-none-match':listed.headers.get('etag')??''})).status,304);
  assert.equal((await machines({authorization:'token wrong','if-none-match':listed.headers.get('etag')??''})).status,403);
  const answers=await fetch(baseOf(api)+'/v1/health');
  assert.equal(answers.status,200);
  assert.equal(answers.headers.get('cache-control'),'no-store');
  assert.deepEqual(await answers.json(),{status:'ok'});
  assert.equal((await fetch(baseOf(media)+'/v1/health')).status,404);
  const refused=new WebSocket(baseOf(api).replace('http:','ws:')+'/signal');
  await assert.rejects(new Promise((open,reject)=>{refused.once('open',open);refused.once('error',reject);}));

  const host=await socket(),hostGrant=await issue('host',{role:'host',meeting_type:'restricted'});
  assert.equal(hostGrant.signaling_url,node.signalingUrl);
  assert.ok((await host.rpc('join',hostGrant)).result);
  const member=await socket();
  assert.ok((await member.rpc('join',await issue('member',{approved:true}))).result);
  const manage=(action:string,extra:Fields={})=>post(baseOf(api),'/v1/rooms/manage',
   {session:hostGrant.session,actor:'host',action,operation_id:randomUUID(),...extra});

  const promotion={subject:'member',role:'cohost',operation_id:randomUUID()};
  for(let attempt=0;attempt<2;attempt++)assert.equal((await manage('role',promotion)).status,200);
  assert.deepEqual((await member.event('roleChanged')).data,{role:'cohost'});
  assert.ok((await member.rpc('lobbySnapshot')).result);

  const guest=await socket(),guestGrant=await issue('guest',{role:'guest'});
  assert.equal((await guest.rpc('enterLobby',guestGrant)).result.status,'waiting');
  const {waiting}=await(await manage('snapshot')).json();
  assert.equal(waiting.length,1);
  assert.equal((await manage('decide',{decision:'admit',entries:waiting})).status,200);
  await guest.event('lobbyWake');
  assert.ok((await guest.rpc('join',guestGrant)).result);

  const summary=await fetch(`${baseOf(api)}/v1/projects/${fixture.alpha.id}/rooms/${room}`,{headers:{authorization:'Bearer '+fixture.alpha.secret}});
  assert.equal((await summary.json()).participants,3);
  assert.equal(member.events.filter(message=>message.event==='roleChanged').length,1);

  const late=await socket();
  assert.equal((await late.rpc('enterLobby',await issue('late',{role:'guest'}))).result.status,'waiting');
  for(const participant of [host,member,guest])participant.ws.close(4008,'leave');
  const health=async()=>(await fetch(baseOf(media)+'/metrics')).text();
  for(let left=60;left&&!/^flock_rooms_active 0$/m.test(await health());left--)await new Promise(wait=>setTimeout(wait,50));
  assert.match(await health(),/^flock_rooms_active 0$/m);
  await announce(hostGrant);
  await late.event('lobbyWake');
 }finally{
  for(const ws of sockets)ws.terminate();
  await media.close();
  await api.close();
 }
});
