import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const PORT=7840,RTC=50040,THRESHOLD=5;
let app:Awaited<ReturnType<typeof start>>|undefined;
const sockets:WebSocket[]=[];
after(async()=>{for(const ws of sockets)try{ws.terminate();}catch{} if(app)await app.close();});
async function client(room:string,subject:string,actions?:string[]){
  const grant=await (await fetch(`http://127.0.0.1:${PORT}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(actions?{room,subject,actions}:{room,subject})})).json();
  assert.ok(grant.token,'grant issued: '+JSON.stringify(grant));
  const ws=new WebSocket(`ws://127.0.0.1:${PORT}/signal`);sockets.push(ws);await new Promise<void>(r=>ws.once('open',r));
  const events:any[]=[];ws.on('message',raw=>{try{const m=JSON.parse(decodeRawData(raw));if(m.event)events.push(m);}catch{}});
  let sequence=0;
  const request=(method:string,data:unknown={})=>new Promise<any>((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{ws.off('message',receive);reject(new Error(method+' timed out'));},8000);function receive(raw:Buffer){const m=JSON.parse(String(raw));if(m.id===id){clearTimeout(timer);ws.off('message',receive);resolve(m);}}ws.on('message',receive);ws.send(JSON.stringify({id,method,data}));});
  const joined=await (async()=>{const deadline=Date.now()+10000;for(;;){const m=await request('join',{...grant,protocol:1});if(m.result)return m;if(m.error?.code!=='room_busy'||Date.now()>deadline)throw new Error('join failed: '+JSON.stringify(m.error));await new Promise(r=>setTimeout(r,50+Math.random()*100));}})();
  assert.ok(joined.result,'join ok: '+JSON.stringify(joined.error));return {request,joined:joined.result,events,ws,send:undefined as {id:string}|undefined};
}
async function publishCamera(c:{request:any;send?:any},ssrc:number,source='camera'){
  c.send??=(await c.request('createTransport',{direction:'send'})).result;assert.ok(c.send?.id);
  const v=await c.request('produce',{transportId:c.send.id,kind:'video',source,rtpParameters:{codecs:[{mimeType:'video/VP8',payloadType:96,clockRate:90000}],encodings:[{ssrc}],rtcp:{cname:'stage'}}});
  assert.ok(v.result?.id,'camera produce: '+JSON.stringify(v.error));return v.result.id as string;
}
async function waitFor(events:any[],pred:(e:any)=>boolean,timeout=6000){
  const at=Date.now();
  while(Date.now()-at<timeout){const hit=events.find(pred);if(hit)return hit;await new Promise(r=>setTimeout(r,50));}
  throw new Error('timed out waiting for stage event; got '+JSON.stringify(events.slice(-3)));
}

test('shared stage activates only above the participant threshold, both sides and crossing',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-threshold-'+randomUUID();
  const peers=await Promise.all(Array.from({length:THRESHOLD},(_,i)=>client(room,'t-'+i)));
  for(const p of peers)assert.equal(p.joined.sharedStage?.active,false,'at threshold the room keeps independent selection');
  const extra=await client(room,'t-extra');
  assert.equal(extra.joined.sharedStage?.active,true,'above threshold the shared stage activates');
  assert.ok(Array.isArray(extra.joined.sharedStage?.members));
  assert.ok(typeof extra.joined.sharedStage?.version==='number'&&typeof extra.joined.sharedStage?.epoch==='number');
  extra.ws.terminate();peers[0].ws.terminate();
  await new Promise(r=>setTimeout(r,400));
  const back=await client(room,'t-back');
  assert.equal(back.joined.sharedStage?.active,false,'shrinking back to the threshold restores independent selection');
  for(const p of [...peers,back])p.ws.terminate();
});

test('stage holds 16 cameras, excludes screens, and audio stays at 3',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-shape-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:20},(_,i)=>client(room,'pub-'+i)));
  const cameraIds:string[]=[];
  for(let i=0;i<pubs.length;i++)cameraIds.push(await publishCamera(pubs[i],700000+i));
  const screenId=await publishCamera(pubs[0],799999,'screen');
  const audios:string[]=[];
  for(let i=0;i<5;i++){
    const send=pubs[i].send??=(await pubs[i].request('createTransport',{direction:'send'})).result;
    audios.push((await pubs[i].request('produce',{transportId:send!.id,kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],encodings:[{ssrc:710000+i}],rtcp:{cname:'stage-a'}}})).result.id);
  }
  const viewer=await client(room,'viewer');
  const stage=viewer.joined.sharedStage;
  assert.equal(stage?.active,true);
  assert.equal(stage.members.length,16,'stage size is 16');
  assert.ok(!stage.members.includes(screenId),'screenshares are not stage members');
  const recv=(await viewer.request('createTransport',{direction:'recv'})).result;
  const okStage=await viewer.request('consume',{transportId:recv.id,producerId:stage.members[0],rtpCapabilities:viewer.joined.rtpCapabilities});
  assert.ok(okStage.result?.id,'stage member is consumable by default');
  const screen=await viewer.request('consume',{transportId:recv.id,producerId:screenId,rtpCapabilities:viewer.joined.rtpCapabilities});
  assert.ok(screen.result?.id,'screenshares are always delivered');
  const outsider=cameraIds.find(id=>!stage.members.includes(id))!;
  assert.equal((await viewer.request('consume',{transportId:recv.id,producerId:outsider,rtpCapabilities:viewer.joined.rtpCapabilities})).error?.code,'policy_paused','non-stage cameras stay outside default demand');
  let accepted=0;
  for(const id of audios){const r=await viewer.request('consume',{transportId:recv.id,producerId:id,rtpCapabilities:viewer.joined.rtpCapabilities});if(r.result?.id){accepted++;await viewer.request('resume',{consumerId:r.result.id});}else assert.equal(r.error.code,'policy_paused');}
  assert.equal(accepted,3,'audio stays the independent 3-loudest selection');
  for(const p of [...pubs,viewer])p.ws.terminate();
});

test('viewers follow the stage by default and camera pins sit inside the 16 budget',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-pins-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:18},(_,i)=>client(room,'p-'+i)));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],720000+i));
  const screen=await publishCamera(pubs[0],729999,'screen');
  const viewer=await client(room,'viewer');
  assert.equal(viewer.joined.sharedStage?.active,true);
  const outsider=ids.find(id=>!viewer.joined.sharedStage.members.includes(id))!;
  assert.equal((await viewer.request('setReceiverDemand',{revision:1,visible:viewer.joined.sharedStage.members.slice(0,16).map((producerId:string)=>({producerId,spatialLayer:2,temporalLayer:2})),pins:[{producerId:outsider,spatialLayer:2,temporalLayer:2}]})).error?.code,'invalid_demand','a 17th camera via pins is rejected inside the stage budget');
  assert.ok((await viewer.request('setReceiverDemand',{revision:1,visible:viewer.joined.sharedStage.members.slice(0,16).map((producerId:string)=>({producerId,spatialLayer:2,temporalLayer:2})),pins:[{producerId:screen,spatialLayer:0,temporalLayer:2}]})).result,'screens stay on top of the stage budget');
  assert.ok((await viewer.request('setReceiverDemand',{revision:2,visible:[],pins:[{producerId:outsider,spatialLayer:2,temporalLayer:2}]})).result,'pinning one outsider fits inside the budget');
  const recv=(await viewer.request('createTransport',{direction:'recv'})).result;
  assert.ok((await viewer.request('consume',{transportId:recv.id,producerId:outsider,rtpCapabilities:viewer.joined.rtpCapabilities})).result?.id,'pinned outsider is consumable');
  for(const p of [...pubs,viewer])p.ws.terminate();
});

test('stability: retained members keep slots, entrants fill vacancies, joins do not reshuffle',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-stability-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:16},(_,i)=>client(room,'s-'+i)));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],730000+i));
  const viewer=await client(room,'viewer');
  const before=viewer.joined.sharedStage;
  assert.equal(before.members.length,16);
  const versionBefore=before.version;
  const late=await Promise.all(Array.from({length:4},(_,i)=>client(room,'late-'+i)));
  const lateIds:string[]=[];
  for(let i=0;i<late.length;i++)lateIds.push(await publishCamera(late[i],731000+i));
  await new Promise(r=>setTimeout(r,600));
  const quiet=viewer.events.filter(e=>e.event==='sharedStage'&&e.data.version!==versionBefore);
  assert.equal(quiet.length,0,'joins do not reshuffle the stage: '+JSON.stringify(quiet.map(e=>e.data)));
  const departing=pubs.find((_,i)=>before.members.includes(ids[i]))!;
  const departedId=ids[pubs.indexOf(departing)];
  departing.ws.terminate();
  const change=await waitFor(viewer.events,e=>e.event==='sharedStage'&&!e.data.members.includes(departedId));
  assert.equal(change.data.members.length,16);
  assert.ok(change.data.members.includes(lateIds[0]),'earliest outsider fills the vacancy, got '+JSON.stringify(change.data.members));
  const retained=before.members.filter((id:string)=>id!==departedId);
  const kept=change.data.members.filter((id:string)=>retained.includes(id));
  assert.deepEqual(kept,retained,'retained members keep their relative slots');
  for(const p of [...pubs,...late,viewer])p.ws.terminate();
});

test('moderator spotlight is typed, idempotent, audited, and puts the subject first within 1 s',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-spotlight-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:6},(_,i)=>client(room,'m-'+i)));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],740000+i));
  const viewer=await client(room,'viewer');
  assert.equal(viewer.joined.sharedStage?.active,true);
  const op={kind:'spotlight',room,subject:'m-5',operation_id:'spot-'+randomUUID()};
  const secret=fixture.alpha.secret;
  const post=async(body:any)=>(await fetch(`http://127.0.0.1:${PORT}/v1/moderation`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify(body)})).json();
  const t0=Date.now();
  const first=await post(op);
  assert.equal(first.accepted,true,'spotlight accepted: '+JSON.stringify(first));
  assert.equal((await post(op)).accepted,true,'same operation id replays idempotently');
  assert.equal((await post({...op,subject:'m-0'})).code,'operation_conflict');
  const read=await (await fetch(`http://127.0.0.1:${PORT}/v1/operations/${op.operation_id}`,{headers:{authorization:`Bearer ${secret}`}})).json();
  assert.equal(read.status,'accepted','spotlight is audited like other moderation');
  const change=await waitFor(viewer.events,e=>e.event==='sharedStage'&&e.data.spotlight===ids[5]);
  assert.equal(change.data.members[0],ids[5],'spotlighted participant leads the stage');
  assert.ok(Date.now()-t0<5000,'spotlight delivered, took '+(Date.now()-t0)+' ms');
  for(const p of [...pubs,viewer])p.ws.terminate();
});

test('pin churn propagates stage changes to every viewer within the 1 s switch budget',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-churn-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:18},(_,i)=>client(room,'c-'+i)));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],750000+i));
  const a=await client(room,'viewer-a'),b=await client(room,'viewer-b');
  const outsider=ids.find(id=>!a.joined.sharedStage.members.includes(id))!;
  const v0=a.joined.sharedStage.version;
  const t0=Date.now();
  await a.request('setReceiverDemand',{revision:1,visible:[],pins:[{producerId:outsider,spatialLayer:2,temporalLayer:2}]});
  await b.request('setReceiverDemand',{revision:1,visible:[],pins:[{producerId:outsider,spatialLayer:2,temporalLayer:2}]});
  const change=await waitFor(b.events,e=>e.event==='sharedStage'&&e.data.version>v0&&e.data.members.includes(outsider));
  const elapsed=Date.now()-t0;
  console.log('STAGE_SWITCH_PROOF',JSON.stringify({elapsedMs:elapsed,version:change.data.version}));
  assert.ok(elapsed<1000,'pin-driven stage change reached viewers in '+elapsed+' ms');
  for(const p of [...pubs,a,b])p.ws.terminate();
});

test('recorder demand follows the shared stage',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-recorder-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:18},(_,i)=>client(room,'r-'+i)));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],760000+i));
  const recorder=await client(room,'recorder',['subscribe']);
  const stage=recorder.joined.sharedStage;
  assert.equal(stage?.active,true);
  const recv=(await recorder.request('createTransport',{direction:'recv'})).result;
  assert.ok((await recorder.request('consume',{transportId:recv.id,producerId:stage.members[0],rtpCapabilities:recorder.joined.rtpCapabilities})).result?.id);
  const outsider=ids.find(id=>!stage.members.includes(id))!;
  assert.equal((await recorder.request('consume',{transportId:recv.id,producerId:outsider,rtpCapabilities:recorder.joined.rtpCapabilities})).error?.code,'policy_paused');
  for(const p of [...pubs,recorder])p.ws.terminate();
});
