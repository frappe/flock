import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync,rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const python=resolve('.dev/control-bench/env/bin/python'),cwd=resolve('.dev/control-bench/sites');
const execute=promisify(execFile);
test('operator-generated site credentials isolate public sessions, grants and gateway admission',{timeout:90000},async()=>{
 const identities=[randomUUID(),randomUUID()];
 const outputs=identities.map(id=>resolve(fixture.directory,id));
 const credentials:{id:string;secret:string}[]=[];
 const sockets:WebSocket[]=[];
 let app:Awaited<ReturnType<typeof start>>|undefined;
 try{
  for(let i=0;i<2;i++){
   const {stdout,stderr}=await execute(python,['-m','flock_control.provisioning','bootstrap','--site-uuid',identities[i],
    '--environment',i===0?'fixture-production':'fixture-staging','--operation-id','initial',
    '--output-dir',outputs[i],'--identity-confirmed'],{cwd});
   const receipt=JSON.parse(stdout);
   assert.equal(receipt.output_state,'created');
   const credential=JSON.parse(readFileSync(receipt.output_file,'utf8'));
   assert.equal(stdout.includes(credential.secret),false);
   assert.equal(stderr.includes(credential.secret),false);
   credentials.push(credential);
  }
  assert.notEqual(credentials[0].id,credentials[1].id);
  app=await start({port:0,rtcPort:50142,workerCount:2});
  const base=`http://127.0.0.1:${(app.server.address() as any).port}`;
  const post=async(i:number,path:string,body:any)=>{
   const r=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+credentials[i].secret},body:JSON.stringify(body)});
   return {status:r.status,body:await r.json()};
  };
  const sessions=[];
  for(let i=0;i<2;i++){
   const selected=await post(i,'/v1/sessions/ensure',{room:'same-room',operation_id:'ensure'});
   assert.equal(selected.status,200);sessions.push(selected.body);
  }
  assert.notEqual(sessions[0].session,sessions[1].session);
  for(let i=0;i<2;i++){
   const denied=await post(i,'/v1/grants',{project:credentials[1-i].id,room:'same-room',subject:'alice',session:sessions[1-i].session});
   assert.equal(denied.status,403);
   const grant=await post(i,'/v1/grants',{room:'same-room',subject:'alice',session:sessions[i].session,incarnation:1});
   assert.equal(grant.status,200);
   const join=async(data:any)=>{
    const ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);
    await new Promise<void>(r=>ws.once('open',r));
    const result=new Promise<any>(r=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)r(m);}));
    ws.send(JSON.stringify({id:1,method:'join',data:{...data,protocol:1}}));return result;
   };
   const bad=await join({...grant.body,project:credentials[1-i].id});
   assert.ok(bad.error);
   const good=await join(grant.body);
   assert.equal(good.result?.session,sessions[i].session);
  }
 }finally{
  for(const socket of sockets)socket.terminate();
  await app?.close();
  await execute(python,['-c',`import frappe,json,sys
frappe.init(site='control.localhost',sites_path='.');frappe.connect()
from flock_control.tests.provisioning_fixtures import cleanup
cleanup(json.loads(sys.argv[1]), projects=json.loads(sys.argv[2]))
frappe.db.commit();frappe.destroy()`,JSON.stringify(identities),JSON.stringify(fixture.projects.map(p=>p.id))],{cwd});
  for(const directory of outputs)rmSync(directory,{recursive:true,force:true});
 }
});
