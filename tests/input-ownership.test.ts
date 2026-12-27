import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import assert from 'node:assert/strict';
import {AuthorizationError,Call,FinchError} from '../packages/core/src/index.js';
import {Producer} from '../node_modules/mediasoup-client/lib/Producer.js';
import {AwaitQueue} from 'awaitqueue';
class Track extends EventTarget {
 kind='audio';readyState='live';enabled=true;stops=0;
 stop(){this.stops++;this.readyState='ended';}
}
const make=(track:any,id='p')=>new Producer({id,localId:'0',track,rtpParameters:{} as any,stopTracks:false,disableTrackOnPause:false,zeroRtpOnPause:false});
async function scriptSend(c:any,id:string,action='publish_audio'){
 const send=Object.assign(new EventEmitter(),{
  id:'send',direction:'send',observer:new EventEmitter(),
  produce:async({track}:any)=>make(track,id),
  close(){this.observer.emit('close');},
 });
 c.createMediaDevice=async()=>({load:async()=>{},createSendTransport:()=>send});
 await c.transports.prepare({rtpCapabilities:{}},new Set([action]),{iceServers:[]},c.generation);
}

for(const motion of [false,true])test(`screen publishing favors display detail and caps capture at 1920x1200, motion ${motion}`,async(t)=>{
 const track=Object.assign(new Track(),{kind:'video',contentHint:''});
 let constraints:DisplayMediaStreamOptions|undefined;
 const navigator=Object.getOwnPropertyDescriptor(globalThis,'navigator')!;
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{
  getDisplayMedia:async(options:DisplayMediaStreamOptions)=>{
   constraints=options;
   return {getTracks:()=>[track]};
  },
 }}});
 const call=new Call();
 t.mock.method(call as never,'request' as never,(async()=>({})) as never);
 t.after(async()=>{
  Object.defineProperty(globalThis,'navigator',navigator);
  await call.leave();
 });
 call.state='joined';
 await scriptSend(call,'display','publish_screen');
 assert.equal(await call.publishScreen(motion?{motion}:undefined),track);
 assert.equal(track.contentHint,'detail');
 assert.deepEqual(constraints,{video:{
  width:{ideal:1920,max:1920},
  height:{ideal:1200,max:1200},
  frameRate:motion?{ideal:30,max:30}:{ideal:10,max:20},
 }});
});
for(const transfer of ['renewal-retained','renewal-published','repair-retained','repair-published','leave','unpublish'])test(`resolved AwaitQueue replacement respects ${transfer} ownership`,async()=>{
 const old=new Track(),candidate=new Track(),p=make(old),c:any=new Call(),q=new AwaitQueue();
 c.state='joined';c.publications.set('mic',p);c.desired.add('mic');c.request=async()=>({});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[candidate]})}}});
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);
 p.on('@replacetrack',(_t,ok,fail)=>q.push(async()=>{entered();await new Promise<void>(r=>release=r);}).then(ok).catch(fail));
 const pending=c.replaceInput('mic','next').catch((e:Error)=>e);await started;release();
 let found=false;
 for(let i=0;i<10;i++){await Promise.resolve();if(q.size===0&&p.track===old as any){
  found=true;
  if(transfer==='leave')await c.leave();
  else if(transfer==='unpublish')await c.unpublish('mic');
  else {if(transfer.startsWith('renewal'))c.generation++;c.retained.set('mic',old);p.close();c.publications.clear();if(transfer.endsWith('published')){c.retained.delete('mic');c.publications.set('mic',make(old,'new'));}}
  q.stop();break;
 }}
 assert.ok(found,'exercise installed AwaitQueue completion window');assert.match((await pending).message,/superseded/);
 assert.equal(candidate.readyState,'ended');assert.equal(candidate.stops,1);
 if(transfer==='leave'||transfer==='unpublish'){assert.equal(old.readyState,'ended');assert.equal(old.stops,1);}
 else {assert.equal(old.readyState,'live');assert.equal(c.retained.get('mic')??c.publications.get('mic').track,old);await c.unpublish('mic');assert.equal(old.stops,1);}
});
test('rollback failure retires broken Producer and retains old live capture after newer acquisition fails',async()=>{
 const old=new Track(),candidate=new Track(),p=make(old),c:any=new Call();
 c.state='joined';c.publications.set('mic',p);c.desired.add('mic');c.request=async()=>({});
 let captures=0;
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>{if(++captures>1)throw Error('new acquisition failed');return {getTracks:()=>[candidate]};}}}});
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);let n=0;
 p.on('@replacetrack',(_t,ok,fail)=>{if(++n===1){release=ok;entered();}else fail(Error('rollback native failure'));});
 const errors:Error[]=[];c.onError=(e:Error)=>errors.push(e);
 const first=c.replaceInput('mic','first').catch((e:Error)=>e);await started;
 await assert.rejects(c.replaceInput('mic','newer'),/new acquisition failed/);
 release();assert.match((await first).message,/rollback/);
 assert.equal(p.closed,true);assert.equal(c.publications.size,0);assert.deepEqual(c.localTracks(),{});
 assert.equal(old.readyState,'live');assert.equal(c.retained.get('mic'),old);
 assert.equal(candidate.readyState,'ended');assert.equal(candidate.stops,1);
 assert.equal(errors.length,1);assert.match(errors[0].message,/rollback/);
 const original=globalThis.MediaStream;globalThis.MediaStream=class {constructor(public tracks:any[]){}getTracks(){return this.tracks;}} as any;
 try {
  await scriptSend(c,'reconciled');
  assert.equal(await c.publishMic(),old);assert.equal(c.publications.get('mic').track,old);assert.equal(old.readyState,'live');assert.equal(c.retained.size,0);
  await c.unpublish('mic');assert.equal(old.stops,1);assert.equal(c.retained.size,0);
 }finally{await c.leave();globalThis.MediaStream=original;}
});
for(const [name,resumable,closeError,ends,queued] of [
 ['a timed-out close on a resumable call is queued',true,()=>new FinchError('request_timeout','closeProducer timed out'),false,true],
 ['an already retired Producer on a resumable call is forgotten',true,()=>new AuthorizationError('scope_mismatch','Unknown producer'),false,false],
 ['any close failure ends a call that cannot resume',false,()=>new FinchError('request_timeout','closeProducer timed out'),true,false],
] as const)test(`rollback Producer close: ${name}`,async()=>{
 const old=new Track(),candidate=new Track(),p=make(old),c:any=new Call();
 c.state='joined';c.publications.set('mic',p);c.desired.add('mic');
 if(resumable)c.resumeKey='resume-key';
 c.request=async(method:string)=>{if(method==='closeProducer')throw closeError();return {};};
 let captures=0;
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>{if(++captures>1)throw Error('new acquisition failed');return {getTracks:()=>[candidate]};}}}});
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);let n=0;
 p.on('@replacetrack',(_t,ok,fail)=>{if(++n===1){release=ok;entered();}else fail(Error('rollback native failure'));});
 c.onError=()=>{};
 const first=c.replaceInput('mic','first').catch((e:Error)=>e);await started;
 await assert.rejects(c.replaceInput('mic','newer'),/new acquisition failed/);
 release();assert.match((await first).message,/rollback/);
 assert.equal(c.state!=='joined',ends);
 assert.deepEqual([...c.pendingProducerCloses],queued?[p.id]:[]);
 await c.leave();
});
test('superseded native replacement rolls back to working input when newer acquisition fails',async()=>{
 const old=new Track(),candidate=new Track(),p=make(old),c:any=new Call();c.state='joined';c.publications.set('mic',p);c.request=async()=>({});
 let entered!:()=>void,release!:()=>void,n=0;const started=new Promise<void>(r=>entered=r);
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>{if(++n>1)throw Error('newer denied');return {getTracks:()=>[candidate]};}}}});
 let native=0;p.on('@replacetrack',(_t,ok)=>{if(++native===1){release=ok;entered();}else ok();});
 const first=c.replaceInput('mic','first').catch((e:Error)=>e);await started;await assert.rejects(c.replaceInput('mic','newer'),/newer denied/);release();
 assert.match((await first).message,/superseded/);assert.equal(p.track,old);assert.equal(old.readyState,'live');assert.equal(candidate.stops,1);
 await c.leave();assert.equal(old.stops,1);
});
test('renewal republish keeps retained ownership while waiting for obsolete replacement tail',async()=>{
 const original=globalThis.MediaStream;globalThis.MediaStream=class {constructor(public tracks:any[]){}getTracks(){return this.tracks;}} as any;
 const old=new Track(),candidate=new Track(),p=make(old),c:any=new Call();c.state='joined';c.publications.set('mic',p);c.request=async()=>({});
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[candidate]})}}});
 p.on('@replacetrack',(_t,ok)=>{release=ok;entered();});
 try{
  const first=c.replaceInput('mic','candidate').catch((e:Error)=>e);await started;
  c.generation++;c.retained.set('mic',old);p.close();c.publications.clear();await scriptSend(c,'renewed');
  const next=c.publishMic();assert.equal(c.retained.get('mic'),old);release();assert.match((await first).message,/superseded/);
  assert.equal(await next,old);assert.equal(c.publications.get('mic').track,old);assert.equal(old.readyState,'live');assert.equal(c.retained.size,0);assert.equal(candidate.stops,1);
  await c.leave();assert.equal(old.stops,1);
 }finally{globalThis.MediaStream=original;}
});
for(const owner of ['retained','published'])test(`candidate transferred after Producer completion remains live under ${owner} owner`,async()=>{
 const old=new Track(),candidate=new Track(),p=make(old),c:any=new Call(),q=new AwaitQueue();c.state='joined';c.publications.set('mic',p);c.request=async()=>({});
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[candidate]})}}});
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);
 p.on('@replacetrack',(_t,ok,fail)=>q.push(async()=>{entered();await new Promise<void>(r=>release=r);}).then(ok).catch(fail));
 const first=c.replaceInput('mic','new').catch((e:Error)=>e);await started;release();let found=false;
 for(let i=0;i<20;i++){await Promise.resolve();if(p.track===candidate as any){found=true;c.generation++;p.close();c.publications.clear();if(owner==='retained')c.retained.set('mic',candidate);else c.publications.set('mic',make(candidate,'new'));break;}}
 assert.ok(found);assert.match((await first).message,/superseded/);assert.equal(candidate.readyState,'live');assert.equal(old.stops,1);assert.equal(c.retained.get('mic')??c.publications.get('mic').track,candidate);
 await c.unpublish('mic');assert.equal(candidate.stops,1);
});
for(const cleanup of ['leave','unpublish','retirement-failure'])test(`failed rollback with real AwaitQueue cleans capture on ${cleanup}`,async()=>{
 const old=new Track(),candidate=new Track(),p=make(old),c:any=new Call(),q=new AwaitQueue();
 c.state='joined';c.publications.set('mic',p);c.desired.add('mic');
 c.request=async()=>{if(cleanup==='retirement-failure')throw Error('retirement failed');return {};};
 let captures=0;
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>{
  if(++captures>1)throw Error('newer denied');return {getTracks:()=>[candidate]};
 }}}});
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);let native=0;
 p.on('@replacetrack',(_t,ok,fail)=>q.push(async()=>{
  if(++native===1){entered();await new Promise<void>(r=>release=r);}else throw Error('rollback failed');
 }).then(ok).catch(fail));
 const errors:Error[]=[];c.onError=(e:Error)=>errors.push(e);
 const first=c.replaceInput('mic','first').catch((e:Error)=>e);await started;
 await assert.rejects(c.replaceInput('mic','newer'),/newer denied/);release();
 assert.match((await first).message,/rollback failed/);
 assert.equal(p.closed,true);assert.equal(c.publications.size,0);assert.equal(c.desired.size,0);
 assert.deepEqual(c.localTracks(),{});assert.equal(errors.length,1);
 if(cleanup==='retirement-failure')assert.equal(c.state,'closed');
 else {
  assert.equal(c.retained.get('mic'),old);assert.equal(old.readyState,'live');
  if(cleanup==='leave')await c.leave();else await c.unpublish('mic');
 }
 assert.equal(c.retained.size,0);assert.equal(old.stops,1);assert.equal(candidate.stops,1);
 assert.equal(q.size,0);q.stop();
});
for(const outcome of ['loads late','fails late'])test(`a camera turned off and on while a new video effect ${outcome} keeps working`,async t=>{
 const video=()=>Object.assign(new Track(),{kind:'video'}),cameras:Track[]=[];
 const navigator=Object.getOwnPropertyDescriptor(globalThis,'navigator')!;
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:async()=>{
  const camera=video();
  cameras.push(camera);
  return {getTracks:()=>[camera]};
 }}}});
 const call=new Call(),effects=new Set<string>();
 call.onError=()=>{};
 t.mock.method(call as never,'request' as never,(async()=>({})) as never);
 t.after(async()=>{await call.leave();Object.defineProperty(globalThis,'navigator',navigator);});
 call.state='joined';
 await scriptSend(call,'camera','publish_video');
 const effect=(name:string)=>{effects.add(name);return {track:video() as never,dispose(){effects.delete(name);}};};
 const settle=()=>new Promise(resolve=>setTimeout(resolve,5));
 const outcomeOf=(work:Promise<unknown>)=>Promise.race([work.then(()=>'done',(error:Error)=>error.message),new Promise(resolve=>setTimeout(()=>resolve('never settled'),500))]);
 await call.publishCamera();
 const publications:Map<string,Producer>=call['publications' as never];
 publications.get('camera')!.on('@replacetrack',(_track,done)=>done());
 await call.setProcessor('camera',()=>effect('first'));
 let load=()=>{},loads=0;
 const loaded=new Promise<void>(resolve=>{load=resolve;});
 const changing=outcomeOf(call.setProcessor('camera',async()=>{
  if(++loads>1)return effect('second');
  await loaded;
  if(outcome==='fails late')throw new Error('effect_failed');
  return effect('late');
 }));
 await settle();
 await call.unpublish('camera');
 const again=outcomeOf(call.publishCamera());
 await settle();
 load();
 assert.match(String(await changing),/cancelled/);
 assert.equal(await again,'done');
 assert.deepEqual([...effects],['second']);
 await call.unpublish('camera');
 assert.equal(effects.size,0);
 assert.deepEqual(cameras.map(camera=>camera.readyState),['ended','ended']);
 assert.equal(await outcomeOf(call.publishCamera()),'done');
});
