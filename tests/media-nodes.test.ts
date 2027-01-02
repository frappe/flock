import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url,{env:{FLOCK_MEDIA_NODES:'1',FLOCK_EXECUTION_LEASE_SECONDS:'6',FLOCK_EXECUTION_LEASE_SKEW_SECONDS:'1'}});
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {WebSocket,WebSocketServer} from 'ws';
import {AuthorizationError,Call,type JoinGrant} from '../packages/core/src/engine.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

type Interruptible={prepareMedia:(...args:unknown[])=>Promise<void>;change:(state:string)=>void;socket:WebSocket;generation:number;resumingSignal:boolean;resumeKey:string};
type Grant=JoinGrant&{signaling_url:string};
const nodes=[{id:'test-node-a',port:7821,rtc:50111},{id:'test-node-b',port:7822,rtc:50112}] as const;
const urlOf=(node:typeof nodes[number])=>`ws://127.0.0.1:${node.port}/signal`;

async function setStatus(node:string,status:string){
 await promisify(execFile)(resolve('.dev/control-bench/env/bin/python'),['-c',
  "import sys,frappe;from flock_control.authority import nodes;frappe.init(site='control.localhost',sites_path='.');frappe.connect();nodes.set_status(*sys.argv[1:]);frappe.db.commit();frappe.destroy()",
  node,status],{cwd:resolve('.dev/control-bench/sites')});
}

async function startNode(node:typeof nodes[number]){
 const child=spawn(process.execPath,['--import','tsx',resolve('packages/server/src/index.ts'),'--fixture-ports'],{
  env:{...process.env,FLOCK_MEDIA_NODES:'1',FLOCK_NODE_ID:node.id,FLOCK_SIGNALING_URL:urlOf(node),SERVER_PORT:String(node.port),RTC_PORT:String(node.rtc),FLOCK_TEST_NATIVE_LEASE_MS:'6000'},
  stdio:['ignore','pipe','pipe']});
 await new Promise<void>((ready,reject)=>{
  let log='';
  const read=(chunk:Buffer)=>{log+=chunk;if(log.includes('media_node_status'))ready();};
  child.stdout.on('data',read);child.stderr.on('data',read);
  child.once('exit',()=>reject(Error(log)));
 });
 return child;
}

async function kill(child:ChildProcess,signal:NodeJS.Signals){
 if(child.exitCode!==null||child.signalCode!==null)return;
 const exited=once(child,'exit');
 child.kill(signal);
 await exited;
}

test('two Media Nodes share rooms, drain and take over from each other',{timeout:120000},async t=>{
 const children=new Map<string,ChildProcess>();
 const sockets:WebSocket[]=[];
 t.after(async()=>{
  for(const ws of sockets)ws.terminate();
  await Promise.all([...children.values()].map(child=>kill(child,'SIGTERM')));
 });
 for(const node of nodes){
  children.set(urlOf(node),await startNode(node));
  await setStatus(node.id,'Active');
 }
 let backend:number=nodes[0].port;
 const grant=async(room:string,actions?:string[]):Promise<Grant>=>{
  const response=await fetch(`http://127.0.0.1:${backend}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},
   body:JSON.stringify({room,subject:'u-'+randomUUID().slice(0,8),actions})});
  const body=await response.json();
  assert.equal(response.status,200,JSON.stringify(body));
  return body;
 };
 const join=async(granted:Grant)=>{
  const ws=new WebSocket(granted.signaling_url);
  sockets.push(ws);
  await once(ws,'open');
  const reply=new Promise<{result?:{session:string;memberCount:number};closed?:string}>(done=>{
   ws.once('close',(_,reason)=>done({closed:String(reason)}));
   ws.on('message',raw=>{
    const message=JSON.parse(decodeRawData(raw));
    if(message.id===1)done(message);
   });
  });
  ws.send(JSON.stringify({id:1,method:'join',data:{...granted,protocol:1}}));
  return {ws,reply:await reply};
 };

 const room='nodes-'+randomUUID();
 const grants=await Promise.all(Array.from({length:4},()=>grant(room)));
 const url=grants[0].signaling_url;
 assert.deepEqual(new Set(grants.map(g=>g.signaling_url)),new Set([url]));
 const owner=nodes.find(node=>urlOf(node)===url)!;
 const other=nodes.find(node=>node!==owner)!;
 const first=await join(grants[0]);
 const second=await join(grants[1]);
 assert.equal(second.reply.result?.memberCount,2,JSON.stringify(second.reply));
 const misplaced=await join({...grants[2],signaling_url:urlOf(other)});
 assert.equal(misplaced.reply.closed,'replacement_unavailable');

 const native=globalThis.WebSocket;
 globalThis.WebSocket=WebSocket as never;
 t.after(()=>{globalThis.WebSocket=native;});
 const call=new Call({recovery:{freshGrant:()=>grant(room,[])}});
 await call.connect(urlOf(other));
 await call.join(await grant(room,[]));
 assert.equal(call.state,'joined');
 await call.leave();

 const dropped=new Call({recovery:{freshGrant:()=>grant(room,[])}});
 const internals:Interruptible=dropped as never;
 internals.prepareMedia=async()=>{
  Reflect.deleteProperty(internals,'prepareMedia');
  const generation=internals.generation;
  internals.change('joined');
  internals.socket.close(4008,'rebuild');
  while(internals.generation===generation)await new Promise(done=>setTimeout(done,5));
 };
 await dropped.connect(url);
 await dropped.join(await grant(room,[]));
 assert.equal(dropped.state,'joined');
 await dropped.leave();

 for(const end of ['resumed','recovered','left'] as const){
  const side=room+'-'+end;
  let fresh=0;
  const interrupted=new Call({recovery:{freshGrant:()=>{fresh++;return grant(side,[]);}}});
  const inside:Interruptible=interrupted as never;
  const prepare=inside.prepareMedia;
  let resuming=false;
  inside.prepareMedia=async(...args)=>{
   Reflect.deleteProperty(inside,'prepareMedia');
   await prepare.apply(inside,args);
   if(end==='recovered')inside.resumeKey='unknown';
   const closed=once(inside.socket,'close');
   inside.socket.terminate();
   await closed;
   resuming=inside.resumingSignal;
   if(end==='left')setTimeout(()=>{void interrupted.leave();},50);
  };
  const issued=await grant(side,[]);
  await interrupted.connect(issued.signaling_url);
  const joining=interrupted.join(issued);
  if(end==='left')await assert.rejects(joining,{code:'obsolete_activation'});
  else{
   await joining;
   assert.equal(interrupted.state,'joined');
   assert.equal(inside.resumingSignal,false);
  }
  assert.equal(resuming,true);
  assert.equal(fresh,end==='recovered'?1:0);
  await interrupted.leave();
 }

 const left=new Call({recovery:{freshGrant:()=>grant(room,[])}});
 let leaving:Promise<unknown>|undefined;
 left.onStateChange=state=>{if(state==='joined')leaving=left.leave();};
 await left.connect(urlOf(other));
 await assert.rejects(left.join(await grant(room,[])),{code:'obsolete_activation'});
 await leaving;

 const quick=new Call({recovery:{freshGrant:()=>grant(room,[])}});
 quick.onRecoveryChange=state=>{if(state==='recovering')leaving=quick.leave();};
 await quick.connect(urlOf(other));
 await assert.rejects(quick.join(await grant(room,[])),{code:'obsolete_activation'});
 await leaving;

 const denied=new Call({recovery:{freshGrant:async()=>{throw new AuthorizationError('action_denied','No access');}}});
 await denied.connect(urlOf(other));
 await assert.rejects(denied.join(await grant(room,[])),{code:'action_denied'});

 const demand={revision:3,visible:[{producerId:'camera',spatialLayer:1,temporalLayer:2}],pins:[]};
 const requests:JoinGrant[]=[];
 const refusing=new WebSocketServer({port:0,host:'127.0.0.1'});
 t.after(()=>{refusing.close();});
 await once(refusing,'listening');
 refusing.on('connection',socket=>socket.on('message',raw=>{requests.push(JSON.parse(decodeRawData(raw)).data);socket.close(4003,'grant_expired');}));
 const address=refusing.address();
 assert.ok(address&&typeof address==='object');
 const signaling_url=`ws://127.0.0.1:${address.port}/signal`;
 const expired=new Call({recovery:{freshGrant:async()=>({...await grant(room,[]),signaling_url})}});
 await expired.connect(urlOf(other));
 await assert.rejects(expired.join({...await grant(room,['subscribe']),initialReceiverDemand:demand}),{code:'authority_expired'});
 assert.deepEqual(requests.map(request=>'initialReceiverDemand' in request&&request.initialReceiverDemand),[demand]);

 await setStatus(owner.id,'Draining');
 for(let i=0;i<5;i++)assert.equal((await grant(room+'-new-'+i)).signaling_url,urlOf(other));
 const late=await join(await grant(room));
 assert.equal(late.reply.result?.memberCount,3,JSON.stringify(late.reply));
 assert.equal(first.ws.readyState,WebSocket.OPEN);

 await setStatus(owner.id,'Active');
 backend=other.port;
 await kill(children.get(url)!,'SIGKILL');
 let moved=await grant(room);
 for(const until=Date.now()+40000;moved.signaling_url===url&&Date.now()<until;moved=await grant(room))
  await new Promise(done=>setTimeout(done,500));
 assert.equal(moved.signaling_url,urlOf(other));
 const again=await join(moved);
 const peer=await join(await grant(room));
 assert.equal(again.reply.result?.session,first.reply.result?.session);
 assert.equal(peer.reply.result?.memberCount,2,JSON.stringify(peer.reply));
});
