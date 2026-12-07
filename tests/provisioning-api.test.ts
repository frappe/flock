import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {start} from '../packages/server/src/index.js';

const python=resolve('.dev/control-bench/env/bin/python'),cwd=resolve('.dev/control-bench/sites');
test('Suite Cloud provisions a site project over the gateway and the site uses it',{timeout:60000},async()=>{
 const provisioner='flpv_'+randomBytes(32).toString('hex');
 writeFileSync(resolve(fixture.directory,'provisioners.json'),JSON.stringify({'suite-cloud':createHash('sha256').update(provisioner).digest('hex')}),{mode:0o600});
 const sites=[randomUUID(),randomUUID()];
 let app:Awaited<ReturnType<typeof start>>|undefined;
 try{
  app=await start({port:0,rtcPort:50144,workerCount:1});
  const base=`http://127.0.0.1:${(app.server.address() as any).port}`;
  const post=async(path:string,token:string,body:any)=>{
   const r=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)});
   return {status:r.status,cache:r.headers.get('cache-control'),body:await r.json()};
  };
  const credentials=[];
  for(const site_uuid of sites){
   const created=await post('/v1/provisioning/bootstrap',provisioner,{site_uuid,environment:'production',operation_id:'initial',identity_confirmed:true});
   assert.equal(created.status,200);assert.equal(created.cache,'no-store');
   assert.equal(created.body.credential.id,created.body.project);
   credentials.push(created.body.credential);
   const replay=await post('/v1/provisioning/bootstrap',provisioner,{site_uuid,environment:'production',operation_id:'initial',identity_confirmed:true});
   assert.equal(replay.body.output_state,'not_replayed');assert.equal(replay.body.credential,undefined);
  }
  for(const [i,credential] of credentials.entries()){
   const session=await post('/v1/sessions/ensure',credential.secret,{room:'room',operation_id:'ensure'});
   assert.equal(session.status,200);
   const refused=await post('/v1/provisioning/describe',credential.secret,{site_uuid:sites[1-i],environment:'production'});
   assert.deepEqual([refused.status,refused.body.code],[403,'invalid_provisioner_credentials']);
   const foreign=await post('/v1/grants',credential.secret,{project:credentials[1-i].id,room:'room',subject:'alice',session:session.body.session});
   assert.equal(foreign.status,403);
  }
  const ping=await post('/v1/provisioning/ping',provisioner,{});
  assert.deepEqual([ping.status,ping.body],[200,{provisioner:'suite-cloud'}]);
  assert.equal((await post('/v1/provisioning/suspend',provisioner,{site_uuid:sites[1],environment:'production'})).status,200);
  const suspended=await post('/v1/sessions/ensure',credentials[1].secret,{room:'room',operation_id:'suspended'});
  assert.deepEqual([suspended.status,suspended.body.code],[403,'project_suspended']);
  assert.equal((await post('/v1/provisioning/resume',provisioner,{site_uuid:sites[1],environment:'production'})).status,200);
  assert.equal((await post('/v1/sessions/ensure',credentials[1].secret,{room:'room',operation_id:'resumed'})).status,200);
  const described=await post('/v1/provisioning/describe',provisioner,{site_uuid:sites[0],environment:'production'});
  const rotated=await post('/v1/provisioning/rotate',provisioner,{site_uuid:sites[0],environment:'production',operation_id:'rotate-1',identity_confirmed:true,expected_credential:described.body.credential_hash});
  assert.equal(rotated.status,200);
  assert.equal((await post('/v1/sessions/ensure',credentials[0].secret,{room:'room',operation_id:'old'})).status,403);
  assert.equal((await post('/v1/sessions/ensure',rotated.body.credential.secret,{room:'room',operation_id:'new'})).status,200);
  assert.equal((await post('/v1/provisioning/revoke',provisioner,{site_uuid:sites[0],environment:'production'})).status,200);
  assert.equal((await post('/v1/sessions/ensure',rotated.body.credential.secret,{room:'room',operation_id:'revoked'})).status,403);
 }finally{
  await app?.close();
  await promisify(execFile)(python,['-c',`import frappe,json,sys
frappe.init(site='control.localhost',sites_path='.');frappe.connect()
from flock_control.tests.provisioning_fixtures import cleanup
cleanup(json.loads(sys.argv[1]))
frappe.db.commit();frappe.destroy()`,JSON.stringify(sites)],{cwd});
 }
});
