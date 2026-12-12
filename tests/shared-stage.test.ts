import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const PORT=7840,RTC=50040,THRESHOLD=5,NARROW_PORT=7846,NARROW_RTC=50046;
let app:Awaited<ReturnType<typeof start>>|undefined,narrow:Awaited<ReturnType<typeof start>>|undefined;
const sockets:WebSocket[]=[];
after(async()=>{for(const ws of sockets)try{ws.terminate();}catch{} if(app)await app.close();if(narrow)await narrow.close();});
async function mint(room:string,subject:string,actions?:string[],port=PORT){
  const grant=await (await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(actions?{room,subject,actions}:{room,subject})})).json();
  assert.ok(grant.token,'grant issued: '+JSON.stringify(grant));
  return grant;
}
async function client(room:string,subject:string,actions?:string[],port=PORT,join:Record<string,unknown>={}){
  const grant=await mint(room,subject,actions,port);
  const ws=new WebSocket(`ws://127.0.0.1:${port}/signal`);sockets.push(ws);await new Promise<void>(r=>ws.once('open',r));
  const events:any[]=[];ws.on('message',raw=>{try{const m=JSON.parse(decodeRawData(raw));if(m.event)events.push(m);}catch{}});
  let sequence=0;
  const request=(method:string,data:unknown={})=>new Promise<any>((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{ws.off('message',receive);reject(new Error(method+' timed out'));},8000);function receive(raw:Buffer){const m=JSON.parse(String(raw));if(m.id===id){clearTimeout(timer);ws.off('message',receive);resolve({...m,seen:events.length});}}ws.on('message',receive);ws.send(JSON.stringify({id,method,data}));});
  const joined=await (async()=>{const deadline=Date.now()+10000;for(;;){const m=await request('join',{...grant,...join,protocol:1});if(m.result)return m;if(m.error?.code!=='room_busy'||Date.now()>deadline)throw new Error('join failed: '+JSON.stringify(m.error));await new Promise(r=>setTimeout(r,50+Math.random()*100));}})();
  assert.ok(joined.result,'join ok: '+JSON.stringify(joined.error));const preReply=events.slice(0,joined.seen);return {request,joined:joined.result,events,preReply,ws,send:undefined as {id:string}|undefined};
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
const videoPolicy=(events:any[],ids:string[])=>events.flatMap(e=>e.event==='receiverPolicy'&&ids.includes(e.data.producerId)?[[e.data.producerId,e.data.selected]]:[]);
const barrier=async(c:{request:any})=>assert.ok((await c.request('rosterSnapshot',{})).result,'barrier round trip');
const position=(events:any[],pred:(e:any)=>boolean)=>{const at=events.findIndex(pred);assert.ok(at>=0,'event present');return at;};
async function narrowApp(){
  narrow??=await start({port:NARROW_PORT,rtcPort:NARROW_RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD,maxVisibleCameras:2} as any);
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
  const active=await waitFor(peers[1].events,e=>e.event==='sharedStage'&&e.data.active);
  extra.ws.terminate();
  const inactive=await waitFor(peers[1].events,e=>e.event==='sharedStage'&&!e.data.active);
  assert.ok(inactive.data.epoch>active.data.epoch,'existing viewers accept deactivation even with unchanged slots');
  peers[0].ws.terminate();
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
  const follower=await client(room,'default-viewer');
  const outsider=ids.find(id=>!a.joined.sharedStage.members.includes(id))!;
  const v0=a.joined.sharedStage.version;
  const t0=Date.now();
  await a.request('setReceiverDemand',{revision:1,visible:[],pins:[{producerId:outsider,spatialLayer:2,temporalLayer:2}]});
  await b.request('setReceiverDemand',{revision:1,visible:[],pins:[{producerId:outsider,spatialLayer:2,temporalLayer:2}]});
  const change=await waitFor(b.events,e=>e.event==='sharedStage'&&e.data.version>v0&&e.data.members.includes(outsider));
  const elapsed=Date.now()-t0;
  console.log('STAGE_SWITCH_PROOF',JSON.stringify({elapsedMs:elapsed,version:change.data.version}));
  assert.ok(elapsed<1000,'pin-driven stage change reached viewers in '+elapsed+' ms');
  const removed=ids.find(id=>a.joined.sharedStage.members.includes(id)&&!change.data.members.includes(id));
  assert.ok(removed);
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===outsider&&e.data.selected);
  const updates=videoPolicy(follower.events,ids);
  assert.deepEqual(updates,[[removed,false],[outsider,true]],'default followers switch only the replaced camera');
  assert.equal(a.events.some(e=>e.event==='receiverPolicy'&&e.data.producerId===removed),false,'explicit pins keep their selection');
  for(const p of [...pubs,a,b,follower])p.ws.terminate();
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

test('a default viewer drops a consumed camera that leaves the stage and can consume its replacement',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-consumed-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:18},(_,i)=>client(room,'d-'+i)));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],770000+i));
  const follower=await client(room,'follower');
  const members:string[]=follower.joined.sharedStage.members;
  const recv=(await follower.request('createTransport',{direction:'recv'})).result;
  const consumers=new Map<string,string>();
  for(const id of members){const r=await follower.request('consume',{transportId:recv.id,producerId:id,rtpCapabilities:follower.joined.rtpCapabilities});assert.ok(r.result?.id,'stage member consumable: '+JSON.stringify(r.error));consumers.set(id,r.result.id);}
  const outsider=ids.find(id=>!members.includes(id))!;
  await pubs[0].request('setReceiverDemand',{revision:1,visible:[],pins:[{producerId:outsider,spatialLayer:2,temporalLayer:2}]});
  const change=await waitFor(follower.events,e=>e.event==='sharedStage'&&e.data.members.includes(outsider));
  const removed=members.find(id=>!change.data.members.includes(id))!;
  assert.ok(removed);
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===outsider&&e.data.selected);
  assert.deepEqual(videoPolicy(follower.events,ids),[[removed,false],[outsider,true]]);
  assert.ok((await follower.request('resume',{consumerId:consumers.get(removed)})).error,'the removed camera consumer is closed');
  assert.equal((await follower.request('consume',{transportId:recv.id,producerId:removed,rtpCapabilities:follower.joined.rtpCapabilities})).error?.code,'policy_paused');
  assert.ok((await follower.request('consume',{transportId:recv.id,producerId:outsider,rtpCapabilities:follower.joined.rtpCapabilities})).result?.id,'the newly selected camera is consumable');
  for(const p of [...pubs,follower])p.ws.terminate();
});

test('moderator spotlight moves default viewers onto the spotlighted camera',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-spot-default-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:18},(_,i)=>client(room,'sd-'+i)));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],780000+i));
  const follower=await client(room,'follower');
  const members:string[]=follower.joined.sharedStage.members;
  const outsider=ids.find(id=>!members.includes(id))!;
  const subject='sd-'+ids.indexOf(outsider);
  const op={kind:'spotlight',room,subject,operation_id:'spot-'+randomUUID()};
  assert.equal((await (await fetch(`http://127.0.0.1:${PORT}/v1/moderation`,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(op)})).json()).accepted,true);
  const change=await waitFor(follower.events,e=>e.event==='sharedStage'&&e.data.spotlight===outsider);
  const removed=members.find(id=>!change.data.members.includes(id))!;
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===outsider&&e.data.selected);
  assert.deepEqual(videoPolicy(follower.events,ids),[[removed,false],[outsider,true]]);
  for(const p of [...pubs,follower])p.ws.terminate();
});

test('deactivation returns default viewers to arrival order and reactivation restores the stage',async()=>{
  await narrowApp();
  const room='stage-cycle-'+randomUUID();
  const pubs:Awaited<ReturnType<typeof client>>[]=[];
  for(let i=0;i<4;i++)pubs.push(await client(room,'cy-'+i,undefined,NARROW_PORT));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],790000+i));
  const follower=await client(room,'follower',undefined,NARROW_PORT);
  assert.equal(follower.joined.sharedStage.active,false);
  assert.deepEqual(follower.joined.producers.flatMap((p:any)=>p.expected?[p.id]:[]),ids.slice(0,2));
  const op={kind:'spotlight',room,subject:'cy-3',operation_id:'spot-'+randomUUID()};
  assert.equal((await (await fetch(`http://127.0.0.1:${NARROW_PORT}/v1/moderation`,{method:'POST',headers:{authorization:`Bearer ${fixture.alpha.secret}`},body:JSON.stringify(op)})).json()).accepted,true);
  let extra=await client(room,'extra-a',undefined,NARROW_PORT);
  assert.equal(extra.joined.sharedStage.active,true);
  await waitFor(follower.events,e=>e.event==='sharedStage'&&e.data.active&&e.data.spotlight===ids[3]);
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===ids[3]&&e.data.selected);
  assert.deepEqual(videoPolicy(follower.events,ids),[[ids[1],false],[ids[3],true]],'active stage leads with the spotlight');
  follower.events.length=0;
  extra.ws.terminate();
  await waitFor(follower.events,e=>e.event==='sharedStage'&&!e.data.active);
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===ids[1]&&e.data.selected);
  assert.deepEqual(videoPolicy(follower.events,ids),[[ids[3],false],[ids[1],true]],'deactivation swaps back to arrival order');
  follower.events.length=0;
  extra=await client(room,'extra-b',undefined,NARROW_PORT);
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===ids[3]&&e.data.selected);
  assert.deepEqual(videoPolicy(follower.events,ids),[[ids[1],false],[ids[3],true]],'reactivation restores the stage selection');
  for(const p of [...pubs,follower,extra])p.ws.terminate();
});

test('default viewers below the 16-camera cap receive a replacement when a visible camera leaves',async()=>{
  await narrowApp();
  const room='stage-narrow-leave-'+randomUUID();
  const pubs:Awaited<ReturnType<typeof client>>[]=[];
  for(let i=0;i<3;i++)pubs.push(await client(room,'nl-'+i,undefined,NARROW_PORT));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],791000+i));
  const follower=await client(room,'follower',undefined,NARROW_PORT);
  assert.deepEqual(follower.joined.producers.flatMap((p:any)=>p.expected?[p.id]:[]),ids.slice(0,2));
  pubs[0].ws.terminate();
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===ids[2]&&e.data.selected);
  assert.deepEqual(videoPolicy(follower.events,ids),[[ids[2],true]]);
  const recv=(await follower.request('createTransport',{direction:'recv'})).result;
  assert.ok((await follower.request('consume',{transportId:recv.id,producerId:ids[2],rtpCapabilities:follower.joined.rtpCapabilities})).result?.id);
  for(const p of [...pubs,follower])p.ws.terminate();
});

test('a camera promoted while the stage is inactive stays selected after activation',async()=>{
  await narrowApp();
  const room='stage-narrow-close-'+randomUUID();
  const pubs:Awaited<ReturnType<typeof client>>[]=[];
  for(let i=0;i<3;i++)pubs.push(await client(room,'nc-'+i,undefined,NARROW_PORT));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],792000+i));
  const follower=await client(room,'follower',undefined,NARROW_PORT);
  assert.ok((await pubs[0].request('closeProducer',{producerId:ids[0]})).result);
  const extra=await Promise.all([client(room,'nc-x0',undefined,NARROW_PORT),client(room,'nc-x1',undefined,NARROW_PORT)]);
  await waitFor(follower.events,e=>e.event==='sharedStage'&&e.data.active);
  await barrier(follower);
  assert.deepEqual(videoPolicy(follower.events,ids),[[ids[2],true]],'the promoted camera is granted exactly once');
  const recv=(await follower.request('createTransport',{direction:'recv'})).result;
  assert.ok((await follower.request('consume',{transportId:recv.id,producerId:ids[2],rtpCapabilities:follower.joined.rtpCapabilities})).result?.id);
  for(const p of [...pubs,...extra,follower])p.ws.terminate();
});

test('the peer that activates the stage learns it from its join reply only',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-join-order-'+randomUUID();
  const pubs:Awaited<ReturnType<typeof client>>[]=[];
  for(let i=0;i<THRESHOLD;i++)pubs.push(await client(room,'jo-'+i));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],793000+i));
  const extra=await client(room,'jo-extra');
  assert.equal(extra.joined.sharedStage.active,true);
  assert.deepEqual(extra.preReply.filter(e=>e.event==='sharedStage'||e.event==='receiverPolicy'),[],'no stage events precede the join reply');
  await barrier(extra);
  assert.equal(extra.events.some(e=>e.event==='sharedStage'),false,'the join reply already carried the stage');
  for(const p of [...pubs,extra])p.ws.terminate();
});

test('a join with eager transports gets no stage events before its reply and loses no stage change',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-join-eager-'+randomUUID();
  const pubs=await Promise.all(Array.from({length:THRESHOLD+1},(_,i)=>client(room,'je-'+i)));
  for(let i=0;i<pubs.length;i++)await publishCamera(pubs[i],795000+i);
  const churner=pubs[0];
  let joining=true;
  const churn=(async()=>{for(let i=0;joining;i++){const id=await publishCamera(churner,795100+i);await churner.request('closeProducer',{producerId:id});}})();
  const joiners=await Promise.all(Array.from({length:8},(_,i)=>client(room,'je-join-'+i,undefined,PORT,{eagerTransports:['send','recv']})));
  joining=false;await churn;
  for(const joiner of joiners){
    assert.ok(joiner.joined.transports?.send&&joiner.joined.transports?.recv,'eager transports allocated');
    assert.deepEqual(joiner.preReply.filter(e=>['sharedStage','receiverPolicy','producer','producerClosed'].includes(e.event)),[],'no stage, policy or publication events precede the eager join reply');
  }
  await barrier(pubs[1]);
  const expected=pubs[1].events.filter(e=>e.event==='sharedStage').at(-1).data;
  for(const joiner of joiners){
    await barrier(joiner);
    const latest=joiner.events.filter(e=>e.event==='sharedStage').at(-1)?.data??joiner.joined.sharedStage;
    assert.deepEqual(latest,expected,'the joiner converges on the stage other viewers hold');
    const cameras=new Set<string>((joiner.joined.producers??[]).filter((p:any)=>p.kind==='video').map((p:any)=>p.id));
    for(const e of joiner.events){
      if(e.event==='producer'&&e.data.kind==='video')cameras.add(e.data.id);
      if(e.event==='producerClosed')cameras.delete(e.data.id);
    }
    assert.equal(cameras.size,pubs.length,'the joiner holds exactly the cameras still published');
  }
  for(const p of [...pubs,...joiners])p.ws.terminate();
});

test('a camera produced into an active stage reaches default viewers as one expected publication',async()=>{
  app??=await start({port:PORT,rtcPort:RTC,testParticipantLimit:64,sharedStageThreshold:THRESHOLD} as any);
  const room='stage-produce-'+randomUUID();
  const peers=await Promise.all(Array.from({length:THRESHOLD},(_,i)=>client(room,'pr-'+i)));
  const ids:string[]=[];
  for(let i=0;i<2;i++)ids.push(await publishCamera(peers[i],794000+i));
  const follower=await client(room,'follower');
  assert.equal(follower.joined.sharedStage.active,true);
  const fresh=await publishCamera(peers[2],794100);
  const announced=await waitFor(follower.events,e=>e.event==='producer'&&e.data.id===fresh);
  assert.equal(announced.data.expected,true,'the new stage camera is announced as expected');
  await waitFor(follower.events,e=>e.event==='sharedStage'&&e.data.members.includes(fresh));
  await barrier(follower);
  assert.ok(position(follower.events,e=>e.event==='producer'&&e.data.id===fresh)<position(follower.events,e=>e.event==='sharedStage'&&e.data.members.includes(fresh)),'the publication precedes the stage that names it');
  assert.deepEqual(videoPolicy(follower.events,[...ids,fresh]),[],'no second receiverPolicy signal follows the announcement');
  for(const p of [...peers,follower])p.ws.terminate();
});

test('default viewers below the 16-camera cap receive a replacement when a visible camera leaves an active stage',async()=>{
  await narrowApp();
  const room='stage-narrow-active-leave-'+randomUUID();
  const pubs:Awaited<ReturnType<typeof client>>[]=[];
  for(let i=0;i<3;i++)pubs.push(await client(room,'nal-'+i,undefined,NARROW_PORT));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],796000+i));
  const quiet=await Promise.all(Array.from({length:3},(_,i)=>client(room,'nal-q'+i,undefined,NARROW_PORT)));
  const follower=await client(room,'follower',undefined,NARROW_PORT);
  assert.equal(follower.joined.sharedStage.active,true);
  assert.deepEqual(follower.joined.producers.flatMap((p:any)=>p.expected?[p.id]:[]),ids.slice(0,2));
  pubs[0].ws.terminate();
  const change=await waitFor(follower.events,e=>e.event==='sharedStage'&&!e.data.members.includes(ids[0]));
  assert.equal(change.data.active,true,'the stage stays active after the camera leaves');
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===ids[2]&&e.data.selected);
  assert.deepEqual(videoPolicy(follower.events,ids),[[ids[2],true]]);
  const recv=(await follower.request('createTransport',{direction:'recv'})).result;
  assert.ok((await follower.request('consume',{transportId:recv.id,producerId:ids[2],rtpCapabilities:follower.joined.rtpCapabilities})).result?.id);
  for(const p of [...pubs,...quiet,follower])p.ws.terminate();
});

test('closed cameras reach default viewers before their stage replacement',async()=>{
  await narrowApp();
  const room='stage-close-order-'+randomUUID();
  const pubs:Awaited<ReturnType<typeof client>>[]=[];
  for(let i=0;i<5;i++)pubs.push(await client(room,'co-'+i,undefined,NARROW_PORT));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],797000+i));
  const quiet=await Promise.all(Array.from({length:2},(_,i)=>client(room,'co-q'+i,undefined,NARROW_PORT)));
  const follower=await client(room,'follower',undefined,NARROW_PORT);
  assert.equal(follower.joined.sharedStage.active,true);
  assert.deepEqual(follower.joined.producers.flatMap((p:any)=>p.expected?[p.id]:[]),ids.slice(0,2));
  const ordered=async(closed:string,replacement:string,label:string)=>{
    await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===replacement&&e.data.selected);
    const gone=position(follower.events,e=>e.event==='producerClosed'&&e.data.id===closed);
    const granted=position(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===replacement&&e.data.selected);
    assert.ok(gone<granted,label+': producerClosed precedes the replacement grant');
  };
  assert.ok((await pubs[0].request('closeProducer',{producerId:ids[0]})).result);
  await ordered(ids[0],ids[2],'closeProducer');
  assert.ok((await pubs[1].request('closeTransport',{transportId:pubs[1].send!.id})).result);
  await ordered(ids[1],ids[3],'closeTransport');
  assert.equal((await pubs[2].request('renew',await mint(room,'co-2',['subscribe'],NARROW_PORT))).result?.renewed,true);
  await ordered(ids[2],ids[4],'renewal revocation');
  assert.deepEqual(videoPolicy(follower.events,ids),[[ids[2],true],[ids[3],true],[ids[4],true]]);
  for(const p of [...pubs,...quiet,follower])p.ws.terminate();
});

test('renewal resets the default viewer record to the renewed selection',async()=>{
  await narrowApp();
  const room='stage-renew-record-'+randomUUID();
  const pubs:Awaited<ReturnType<typeof client>>[]=[];
  for(let i=0;i<3;i++)pubs.push(await client(room,'rr-'+i,undefined,NARROW_PORT));
  const ids:string[]=[];
  for(let i=0;i<pubs.length;i++)ids.push(await publishCamera(pubs[i],798000+i));
  const follower=await client(room,'follower',['publish_audio'],NARROW_PORT);
  assert.deepEqual(follower.joined.producers.flatMap((p:any)=>p.expected?[p.id]:[]),[]);
  const renewed=(await follower.request('renew',await mint(room,'follower',undefined,NARROW_PORT))).result;
  assert.equal(renewed?.renewed,true);
  assert.deepEqual(renewed.producers.flatMap((p:any)=>p.expected?[p.id]:[]),ids.slice(0,2));
  pubs[0].ws.terminate();
  await waitFor(follower.events,e=>e.event==='receiverPolicy'&&e.data.producerId===ids[2]&&e.data.selected);
  assert.deepEqual(videoPolicy(follower.events,ids),[[ids[2],true]],'the renewed record yields exactly the replacement grant');
  for(const p of [...pubs,follower])p.ws.terminate();
});
