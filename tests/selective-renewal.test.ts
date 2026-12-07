import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';

test('publisher renewal does not wait for an unrelated source Worker',{timeout:15000},async()=>{
 const app=await start({port:0,rtcPort:50149,workerCount:3,roomWorkerParticipantLimit:1,testParticipantLimit:6});
 const base=`http://127.0.0.1:${(app.server.address() as any).port}`,room='selective-renew-'+crypto.randomUUID();
 const sockets:WebSocket[]=[];let stopped:number|undefined,restore:NodeJS.Timeout|undefined;
 const mint=async(subject:string,actions:string[])=>await(await fetch(base+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify({room,subject,actions})})).json();
 async function client(subject:string,actions:string[],intent?:unknown){
  const grant=await mint(subject,actions),ws=new WebSocket(base.replace('http:','ws:')+'/signal');sockets.push(ws);await new Promise(r=>ws.once('open',r));let sequence=0;
  const request=(method:string,data:any={})=>new Promise<any>((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>reject(Error(method+' timeout')),6000);const receive=(raw:any)=>{const m=JSON.parse(String(raw));if(m.id===id){clearTimeout(timer);ws.off('message',receive);if(m.error)reject(Error(JSON.stringify(m.error)));else resolve(m.result)}};ws.on('message',receive);ws.send(JSON.stringify({id,method,data}));});
  const joinData=intent?{...grant,protocol:1,receiverDemandProtocol:1,initialReceiverDemand:intent}:{...grant,protocol:1,receiverDemandProtocol:1};
  const joined=await request('join',joinData);return {request,joined,subject,actions};
 }
 try{
  const sources=[];
  for(let i=0;i<2;i++){
   const p=await client('source-'+i,['publish_video','publish_screen']);const t=await p.request('createTransport',{direction:'send'});
   const v=await p.request('produce',{transportId:t.id,kind:'video',source:'camera',rtpParameters:{codecs:[{mimeType:'video/VP8',payloadType:96,clockRate:90000}],encodings:[{ssrc:565100+i}],rtcp:{cname:'selective-'+i}}});sources.push({...p,producer:v.id});
  }
  const receiver=await client('listener',['subscribe'],{revision:1,visible:sources.map(p=>({producerId:p.producer,spatialLayer:0,temporalLayer:0})),pins:[]});
  const t=await receiver.request('createTransport',{direction:'recv'});
  for(const p of sources){const c=await receiver.request('consume',{transportId:t.id,producerId:p.producer,rtpCapabilities:receiver.joined.rtpCapabilities});await receiver.request('resume',{consumerId:c.id});}
  const healthy=sources[0],unrelated=sources[1];
  await healthy.request('renew',await mint(healthy.subject,healthy.actions));
  const health=await(await fetch(base+'/health')).json();
  const pid=health.workers[Number(unrelated.joined.execution.shard)].pid;
  assert.notEqual(healthy.joined.execution.shard,unrelated.joined.execution.shard);assert.notEqual(receiver.joined.execution.shard,unrelated.joined.execution.shard);
  assert.equal(Number(readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ')[1]),process.pid);
  const fresh=await mint(healthy.subject,healthy.actions);process.kill(pid,'SIGSTOP');stopped=pid;
  restore=setTimeout(()=>{if(stopped){process.kill(stopped,'SIGCONT');stopped=undefined}},1500);
  const began=performance.now();await healthy.request('renew',fresh);const elapsedMs=performance.now()-began;
  console.log('SELECTIVE_RENEWAL_PROOF',JSON.stringify({elapsedMs,unrelatedStoppedPid:pid}));
  assert.ok(elapsedMs<900,'Healthy publisher renewal waited for an unrelated source Worker');
 }finally{clearTimeout(restore);if(stopped)process.kill(stopped,'SIGCONT');for(const ws of sockets)ws.terminate();await app.close();}
});
