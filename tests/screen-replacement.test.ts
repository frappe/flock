import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {AuthorizationError,Call} from '../packages/core/src/engine.js';

type Internals={bindSignalMessages:(socket:unknown)=>void;subscriptions:Promise<void>;transports:{receive():unknown};replaceMediaTransport(slot:string,generation:number):Promise<void>;successions:Map<string,unknown>;consumers:Map<string,unknown>;health:{adapters:{closeConsumer(id:string,consumer:unknown):Promise<unknown>}};repairHealthReceiver(action:string,producer:{id:string},consumer:unknown,generation:number):Promise<unknown>;generation:number};
type Socket={readyState:number;close():void;onmessage?:(event:{data:string})=>void};
type Signal={id:string;kind?:string;source?:string;connection?:string;expected?:boolean;replaces?:string};
const internals=(call:never):Internals=>call;
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

async function viewer(t:TestContext){
 const call=new Call(),inner=internals(call as never),log:string[]=[],requests:string[]=[],decoded=new Set<string>(),closed:string[]=[],hold=new Set<string>();
 let release=()=>{};
 const released=new Promise<void>(resolve=>{release=resolve;});
 Reflect.set(call,'state','joined');
 Reflect.set(call,'actions',new Set(['subscribe']));
 const recv={id:'recv',closed:false,async consume({id,producerId}:{id:string;producerId:string}){
  return {id,producerId,kind:'video',closed:false,track:{},observer:new EventEmitter(),close(){closed.push(producerId);this.observer.emit('close');},
   getStats:async()=>new Map([['in',{type:'inbound-rtp',framesDecoded:decoded.has(producerId)?1:0}]])};
 }};
 t.mock.method(inner.transports as never,'receive' as never,(()=>recv) as never);
 t.mock.method(inner.transports as never,'canRoute' as never,(()=>true) as never);
 t.mock.getter(inner.transports as never,'rtpCapabilities' as never,(()=>({})) as never);
 t.mock.method(call as never,'request' as never,(async(method:string,data:{producerId:string;consumerId:string})=>{
  requests.push(method+':'+(data.producerId??data.consumerId));
  if(method==='consume'&&hold.has(data.producerId))await released;
  return method==='consume'?{id:'c-'+data.producerId,producerId:data.producerId,kind:'video',rtpParameters:{}}:{};
 }) as never);
 call.onTrack=(_track,id)=>log.push('track '+id);
 call.onTrackClosed=id=>log.push('closed '+id);
 call.onPublications=rows=>log.push('list '+rows.map(row=>row.id).join());
 const socket:Socket={readyState:1,close(){}};
 Reflect.set(call,'socket',socket);
 inner.bindSignalMessages.call(call,socket);
 const signal=(event:string,data:Signal)=>socket.onmessage?.({data:JSON.stringify({event,data})});
 const share=(id:string,replaces?:string)=>signal('producer',{id,kind:'video',source:'screen',connection:'ada',expected:true,replaces});
 share('av1');
 await inner.subscriptions;
 await wait(5);
 assert.deepEqual(log.splice(0),['list av1','track av1']);
 return {call,inner,log,requests,decoded,closed,signal,share,hold,release};
}

test('a replaced screen share stays until its successor has a picture, then changes in one step',async t=>{
 const f=await viewer(t);
 f.share('vp9','av1');
 await wait(80);
 assert.deepEqual(f.call.getPublications().map(row=>row.id),['av1']);
 assert.equal(f.log.some(entry=>!entry.endsWith('list av1')),false);
 f.log.length=0;
 f.decoded.add('vp9');
 await wait(80);
 assert.deepEqual(f.log,['track vp9','list vp9','closed av1']);
 assert.deepEqual(f.closed,[]);
 await wait(550);
 assert.deepEqual(f.closed,['av1']);
 assert.equal(f.requests.at(-1),'closeConsumer:c-av1');
});

test('a share that closes before its successor has a picture stays on screen until then',async t=>{
 const f=await viewer(t);
 f.share('vp9','av1');
 f.signal('producerClosed',{id:'av1'});
 await wait(60);
 assert.equal(f.log.includes('closed av1'),false);
 f.decoded.add('vp9');
 await wait(80);
 assert.deepEqual(f.log.slice(-3),['track vp9','list vp9','closed av1']);
});

test('a share is removed at once when it and its successor both end',async t=>{
 const f=await viewer(t);
 f.share('vp9','av1');
 await wait(20);
 f.signal('producerClosed',{id:'av1'});
 f.signal('producerClosed',{id:'vp9'});
 assert.deepEqual(f.call.getPublications(),[]);
 assert.equal(f.inner.successions.size,0);
 assert.ok(f.log.includes('closed av1'));
 await wait(60);
 assert.equal(f.log.includes('track vp9'),false);
});

test('a viewer that never received the first share takes the successor directly',async t=>{
 const f=await viewer(t);
 f.inner.consumers.delete('av1');
 f.share('vp9','av1');
 await wait(20);
 assert.deepEqual(f.call.getPublications().map(row=>row.id),['vp9']);
 assert.ok(f.log.includes('track vp9'));
});

test('the health check leaves a replaced share alone until its successor has a picture',async t=>{
 const f=await viewer(t),{adapters:health}=f.inner.health;
 f.share('vp9','av1');
 f.signal('producerClosed',{id:'av1'});
 await health.closeConsumer('av1',f.inner.consumers.get('av1'));
 await f.inner.repairHealthReceiver.call(f.call,'recreate_consumer',{id:'av1'},f.inner.consumers.get('av1'),f.inner.generation);
 assert.deepEqual(f.closed,[]);
 assert.equal(f.log.includes('closed av1'),false);
 f.decoded.add('vp9');
 await wait(80);
 assert.deepEqual(f.log.slice(-3),['track vp9','list vp9','closed av1']);
});

for(const [name,received] of [['never arrives',false],['has no picture',true]] as const){
 test(`a replaced share keeps its last picture while its successor ${name}`,async t=>{
  const f=await viewer(t);
  if(!received)f.hold.add('vp9');
  f.share('vp9','av1');
  f.signal('producerClosed',{id:'av1'});
  await wait(5_400);
  assert.deepEqual(f.call.getPublications().map(row=>row.id),['av1']);
  assert.equal(f.log.some(entry=>entry==='closed av1'||entry.startsWith('track')),false);
  f.release();
  f.decoded.add('vp9');
  await wait(400);
  assert.deepEqual(f.log.slice(-3),['track vp9','list vp9','closed av1']);
 });
}

test('a replaced share keeps its last picture when the receive transport is replaced',async t=>{
 const f=await viewer(t),retired={closed:false,close(){this.closed=true;}};
 t.mock.method(f.inner.transports as never,'replace' as never,(async(_slot:string,_generation:number,retire:(old:unknown)=>boolean)=>{assert.equal(retire(retired),true);return f.inner.transports.receive();}) as never);
 t.mock.method(f.call as never,'readHealthEvidence' as never,(async()=>({connection:'me',producers:[{id:'vp9',connection:'ada',kind:'video',stats:[]}],consumers:[]})) as never);
 f.share('vp9','av1');
 f.signal('producerClosed',{id:'av1'});
 await wait(20);
 await f.inner.replaceMediaTransport.call(f.call,'recv',f.inner.generation);
 assert.equal(f.log.includes('closed av1'),false);
 assert.deepEqual([f.closed.includes('av1'),retired.closed],[false,false]);
 f.decoded.add('vp9');
 await wait(80);
 assert.deepEqual(f.log.slice(-3),['track vp9','list vp9','closed av1']);
 await wait(550);
 assert.deepEqual([f.closed.includes('av1'),retired.closed],[true,true]);
});

for(const [name,received] of [['has not arrived',false],['has no picture yet',true]] as const){
 test(`a second codec change while the first ${name} still changes in one step`,async t=>{
  const f=await viewer(t);
  if(!received)f.hold.add('vp9');
  f.share('vp9','av1');
  await wait(20);
  f.signal('producerClosed',{id:'av1'});
  f.share('vp8','vp9');
  f.signal('producerClosed',{id:'vp9'});
  await wait(60);
  assert.deepEqual(f.call.getPublications().map(row=>row.id),['av1']);
  assert.equal(f.log.some(entry=>entry==='closed av1'||entry.startsWith('track')),false);
  f.release();
  f.decoded.add('vp8');
  await wait(80);
  assert.deepEqual(f.log.filter(entry=>entry.startsWith('track')),['track vp8']);
  assert.deepEqual(f.log.slice(-3),['track vp8','list vp8','closed av1']);
  assert.equal(f.inner.successions.size,0);
 });
}

type Share={id:string;closed:boolean;track:{readyState:string;stop():void};close():void};
type PresenterInternals={applyRoomCodecs(codecs:string[],generation:number,reconcile:boolean):void;generation:number;publications:Map<string,Share>;desired:Set<string>;transports:object;screenSwitchFailures:number;sourceTails:Map<string,Promise<void>>;pendingProducerCloses:Set<string>;reconcileInventory():Promise<void>;retained:Map<string,unknown>;senderDemand:Map<string,{revision:number;layer:number}>;applySenderDemand(id:string):Promise<void>};
async function presenter(t:TestContext,failures:unknown[]){
 const call=new Call(),inner:PresenterInternals=call as never,requests:string[]=[],replaced:unknown[]=[];
 const handlers:(()=>void)[]=[],gate={wait:Promise.resolve()},link={lost:false};
 let made=0;
 const track={kind:'video',readyState:'live',stop(){track.readyState='ended';},dispatchEvent(){}};
 const share=(id:string,mimeType:string)=>({id,kind:'video',closed:false,track,appData:{},rtpParameters:{codecs:[{mimeType}],encodings:[{}]},on(_event:string,handler:()=>void){handlers.push(handler);},close(){this.closed=true;}});
 const send={id:'send',closed:false,async produce({appData}:{appData:{replaces?:string}}){
  replaced.push(appData.replaces);
  requests.push('produce');
  await gate.wait;
  const failure=failures.shift();
  if(failure)throw failure;
  return share('vp9-'+(++made),'video/VP9');
 }};
 const streams=Object.getOwnPropertyDescriptor(globalThis,'MediaStream');
 Object.defineProperty(globalThis,'MediaStream',{configurable:true,value:class{constructor(private readonly tracks:unknown[]){}getTracks(){return this.tracks;}}});
 t.after(async()=>{await call.leave();if(streams)Object.defineProperty(globalThis,'MediaStream',streams);else Reflect.deleteProperty(globalThis,'MediaStream');});
 Reflect.set(call,'state','joined');
 Reflect.set(call,'producerReplacement',true);
 t.mock.getter(inner.transports as never,'send' as never,(()=>send) as never);
 const orphans:(string|{id:string;source:string})[]=[];
 const answer=(method:string,data?:{producerId?:string})=>{
  requests.push(method+':'+data?.producerId);
  const closed=method==='closeProducer'?orphans.findIndex(row=>(typeof row==='string'?row:row.id)===data?.producerId):-1;
  if(closed>=0)orphans.splice(closed,1);
  return {};
 };
 t.mock.method(call as never,'request' as never,(async(method:string,data?:{producerId:string})=>{if(link.lost&&method==='closeProducer')throw new Error('connection_closed');return answer(method,data);}) as never);
 t.mock.method(call as never,'sendSignalRequest' as never,(async(method:string,data?:{producerId?:string})=>{
  if(method==='mediaInventory')return {producers:orphans.map(row=>typeof row==='string'?{id:row}:row),consumers:[],transports:[]};
  return answer(method,data);
 }) as never);
 const errors:unknown[]=[];
 call.onError=error=>errors.push(error);
 inner.desired.add('screen');
 const original=share('av1','video/AV1');
 inner.publications.set('screen',original as never);
 const change=()=>inner.applyRoomCodecs(['video/VP9','video/VP8'],inner.generation,true);
 return {call,inner,track,original,requests,replaced,errors,change,handlers,gate,link,orphans};
}

test('a share keeps going when its new codec cannot start, and tries again',async t=>{
 const f=await presenter(t,[new Error('produce_failed')]);
 f.change();
 await wait(50);
 assert.equal(f.inner.publications.get('screen'),f.original);
 assert.deepEqual([f.original.closed,f.track.readyState,f.requests,f.errors.length],[false,'live',['produce'],1]);
 assert.equal(f.call.localTracks().screen,f.track);
 await wait(1_100);
 assert.equal(f.inner.publications.get('screen')?.id,'vp9-1');
 assert.deepEqual(f.replaced,['av1','av1']);
 await wait(2_100);
 assert.deepEqual([f.original.closed,f.track.readyState,f.requests],[true,'live',['produce','produce','closeProducer:av1']]);
});

test('a share that is kept starts sending if somebody began watching during the failed change',async t=>{
 const f=await presenter(t,[new Error('produce_failed')]);
 const encodings=[{active:false}];
 Reflect.set(f.original,'rtpSender',{getParameters:()=>({encodings:encodings.map(row=>({...row}))}),setParameters:async(next:{encodings:{active:boolean}[]})=>{encodings.splice(0,1,...next.encodings);}});
 let open=()=>{};
 f.gate.wait=new Promise<void>(resolve=>{open=resolve;});
 f.change();
 await wait(20);
 f.inner.senderDemand.set('av1',{revision:2,layer:2});
 await f.inner.applySenderDemand('av1');
 assert.deepEqual(encodings,[{active:false}]);
 open();
 await wait(50);
 assert.equal(f.inner.publications.get('screen'),f.original);
 assert.deepEqual(encodings,[{active:true}]);
});

test('a share starts afresh when the gateway no longer has the one being replaced',async t=>{
 const f=await presenter(t,[new AuthorizationError('scope_mismatch','Producer cannot be replaced')]);
 f.change();
 await wait(50);
 assert.equal(f.inner.publications.get('screen')?.id,'vp9-1');
 assert.deepEqual([f.replaced,f.original.closed,f.track.readyState],[['av1',undefined],true,'live']);
});

test('stopping a share while its codec changes stops both streams and the capture',async t=>{
 const f=await presenter(t,[]);
 f.change();
 await wait(20);
 await f.call.unpublish('screen');
 await wait(80);
 assert.equal(f.inner.publications.size,0);
 assert.deepEqual([f.original.closed,f.track.readyState,f.requests.sort()],[true,'ended',['closeProducer:av1','closeProducer:vp9-1','produce']]);
});

test('a share starts afresh when the gateway switched but its answer was lost',async t=>{
 const f=await presenter(t,[new Error('request_timeout'),new AuthorizationError('scope_mismatch','Producer cannot be replaced')]);
 Reflect.set(f.call,'socket',{readyState:1,close(){}});
 f.orphans.push('av1','accepted');
 f.change();
 await wait(1_100);
 assert.equal(f.inner.publications.get('screen')?.id,'vp9-1');
 assert.deepEqual([f.replaced,f.original.closed,f.track.readyState],[['av1','av1',undefined],true,'live']);
 assert.deepEqual(f.requests,['produce','produce','closeProducer:accepted','closeProducer:av1','produce']);
});

test('a capture that ends while its codec changes ends the share',async t=>{
 const f=await presenter(t,[]);
 f.change();
 await wait(20);
 f.track.readyState='ended';
 for(const handler of f.handlers)handler();
 await wait(80);
 assert.equal(f.inner.publications.size,0);
 assert.equal(f.inner.desired.size,0);
 assert.deepEqual([f.original.closed,f.requests.sort()],[true,['closeProducer:av1','closeProducer:vp9-1','produce']]);
});

test('a capture that ends before the new stream is ready does not leave a dead share',async t=>{
 const f=await presenter(t,[]);
 let open=()=>{};
 f.gate.wait=new Promise<void>(resolve=>{open=resolve;});
 f.change();
 await wait(20);
 f.track.readyState='ended';
 open();
 await wait(80);
 assert.equal(f.inner.publications.size,0);
 assert.equal(f.inner.desired.size,0);
 assert.deepEqual(f.requests.sort(),['closeProducer:av1','closeProducer:vp9-1','produce']);
});

test('a stopped share leaves no retry behind, and a new codec change gets all its retries',async t=>{
 const f=await presenter(t,[new Error('produce_failed'),new Error('produce_failed')]);
 f.change();
 await wait(50);
 assert.equal(f.inner.screenSwitchFailures,1);
 f.inner.applyRoomCodecs(['video/VP8'],f.inner.generation,true);
 await wait(50);
 assert.equal(f.inner.screenSwitchFailures,1);
 await f.call.unpublish('screen');
 await wait(1_200);
 assert.deepEqual([f.replaced.length,f.inner.screenSwitchFailures,f.inner.publications.size],[2,0,0]);
});

test('a capture that ends while the new stream is starting ends the old one at once',async t=>{
 const f=await presenter(t,[]);
 f.inner.publications.clear();
 f.inner.retained.set('screen',f.track);
 await f.call.publish('screen');
 let open=()=>{};
 f.gate.wait=new Promise<void>(resolve=>{open=resolve;});
 f.inner.applyRoomCodecs(['video/VP8'],f.inner.generation,true);
 await wait(20);
 f.track.readyState='ended';
 for(const handler of f.handlers)handler();
 await wait(20);
 assert.deepEqual(f.requests,['produce','produce','closeProducer:vp9-1']);
 open();
 await wait(50);
 assert.equal(f.inner.publications.size,0);
 assert.deepEqual(f.requests.slice(3),['closeProducer:vp9-2']);
});

test('a share whose switch was accepted but not answered recovers while the camera is starting',async t=>{
 const f=await presenter(t,[new AuthorizationError('scope_mismatch','Producer cannot be replaced')]);
 Reflect.set(f.call,'socket',{readyState:1,close(){}});
 f.inner.sourceTails.set('camera',new Promise(()=>{}));
 f.orphans.push({id:'av1',source:'screen'},{id:'accepted',source:'screen'},{id:'starting',source:'camera'});
 f.change();
 await wait(50);
 assert.equal(f.inner.publications.get('screen')?.id,'vp9-1');
 assert.deepEqual(f.requests,['produce','closeProducer:accepted','closeProducer:av1','produce']);
});

test('a replaced share whose close was lost is closed at the next inventory check',async t=>{
 const f=await presenter(t,[]);
 Reflect.set(f.call,'socket',{readyState:1,close(){}});
 Reflect.set(f.call,'resumeKey','key');
 f.link.lost=true;
 f.change();
 await wait(20);
 await f.call.unpublish('screen').catch(()=>{});
 await wait(80);
 assert.deepEqual([...f.inner.pendingProducerCloses].sort(),['av1','vp9-1']);
 f.link.lost=false;
 f.orphans.push({id:'av1',source:'screen'});
 await f.inner.reconcileInventory.call(f.call);
 assert.equal(f.requests.at(-1),'closeProducer:av1');
 assert.equal(f.inner.pendingProducerCloses.size,0);
});

test('a leftover share is closed when the next share starts, although the camera is still starting',async t=>{
 const f=await presenter(t,[]);
 Reflect.set(f.call,'socket',{readyState:1,close(){}});
 f.inner.publications.clear();
 f.inner.retained.set('screen',f.track);
 f.inner.sourceTails.set('camera',new Promise(()=>{}));
 f.orphans.push({id:'accepted',source:'screen'},{id:'starting',source:'camera'});
 let open=()=>{};
 f.gate.wait=new Promise<void>(resolve=>{open=resolve;});
 const publishing=f.call.publish('screen');
 await wait(20);
 await f.inner.reconcileInventory.call(f.call);
 assert.deepEqual(f.requests,['produce']);
 open();
 await publishing;
 await wait(20);
 assert.deepEqual(f.requests,['produce','closeProducer:accepted']);
});
