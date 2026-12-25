import assert from 'node:assert/strict';
import test from 'node:test';
import {TranscriptionCapture} from '../packages/server/src/transcription/capture.js';

test('capture control refuses participants and encryption and preserves committed audio on stop',async()=>{
 const actions:string[]=[];
 let write:((pcm:Buffer)=>void)|undefined;
 const capture=new TranscriptionCapture({
  call:async (action,body)=>{
   actions.push(action);
   if(action==='append'){assert.equal(body.speaker_name,'Ada');await new Promise(resolve=>setTimeout(resolve,300));}
   if(action==='stop')assert.ok(body.since_stop_ms!>=290,'Control must learn how long storing the last audio took');
   return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000};
  },
  changed:()=>{},
  names:()=>['Ada'],
  sources:()=>[{id:'track',speaker:()=>({subject:'subject',displayName:'Ada'}),
   tap:async frame=>{write=frame;return ()=>{};}}],
 });
 await assert.rejects(capture.toggle(true,{role:'member',encrypted:false,title:''}),{code:'action_denied'});
 await assert.rejects(capture.toggle(true,{role:'host',encrypted:true,title:''}),{code:'capture_encrypted'});
 const started=await capture.toggle(true,{role:'cohost',encrypted:false,title:'Meeting'});
 assert.equal(started?.state,'capturing');
 await assert.rejects(capture.toggle(true,{role:'host',encrypted:false,title:''}),{code:'capture_busy'});
 write!(Buffer.alloc(4800,1));
 await capture.toggle(false,{role:'host',encrypted:false,title:''});
 assert.deepEqual(actions,['start','append','stop']);
 assert.equal(capture.state?.state,'stopped');
});

test('a renewal sends only names Control has not stored',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 const sent:(string[]|undefined)[]=[];
 let names=['Ada','Bo'],fail=false;
 const capture=new TranscriptionCapture({
  call:async(action,body)=>{
   if(action==='touch'){sent.push(body.names);if(fail)throw Error('lost');}
   return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000};
  },
  changed:()=>{},names:()=>names,sources:()=>[],
 });
 const renew=async()=>{t.mock.timers.tick(1000);await new Promise(resolve=>setImmediate(resolve));};
 await capture.toggle(true,{role:'host',encrypted:false,title:''});
 await renew();
 names=['Ada','Bo','Cy'];fail=true;
 await renew();
 fail=false;
 await renew();
 await renew();
 await capture.stop('host_stop');
 assert.deepEqual(sent,[undefined,['Cy'],['Cy'],undefined]);
});

test('a stopping capture keeps its lease until the last audio is stored',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 const actions:string[]=[],stopping:string[]=[];
 let write:((pcm:Buffer)=>void)|undefined,store:(()=>void)|undefined;
 const capture=new TranscriptionCapture({
  call:async(action,body)=>{
   actions.push(action);
   if(body.since_stop_ms!==undefined)stopping.push(action);
   if(action==='append')await new Promise<void>(resolve=>{store=resolve;});
   return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000};
  },
  changed:()=>{},names:()=>[],
  sources:()=>[{id:'track',speaker:()=>({subject:'subject',displayName:'Ada'}),tap:async frame=>{write=frame;return ()=>{};}}],
 });
 await capture.toggle(true,{role:'host',encrypted:false,title:''});
 write!(Buffer.alloc(4800,1));
 const stopped=capture.stop('host_stop');
 await new Promise(resolve=>setImmediate(resolve));
 t.mock.timers.tick(1000);
 await new Promise(resolve=>setImmediate(resolve));
 t.mock.timers.tick(1000);
 store!();
 await stopped;
 t.mock.timers.tick(5000);
 assert.deepEqual(actions,['start','append','touch','touch','stop']);
 assert.deepEqual(stopping,actions.slice(1));
});

test('a renewal told to stop stores the last audio before the stop',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 const actions:string[]=[];
 let write:((pcm:Buffer)=>void)|undefined;
 const capture=new TranscriptionCapture({
  call:async(action,body)=>{
   actions.push(action);
   const ended=action==='touch'||action==='stop';
   return {capture:String(body.run),state:ended?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000,...(ended&&{reason:'session_ended'})};
  },
  changed:()=>{},names:()=>[],
  sources:()=>[{id:'track',speaker:()=>({subject:'subject',displayName:'Ada'}),tap:async frame=>{write=frame;return ()=>{};}}],
 });
 await capture.toggle(true,{role:'host',encrypted:false,title:''});
 write!(Buffer.alloc(4800,1));
 t.mock.timers.tick(1000);
 await new Promise(resolve=>setImmediate(resolve));
 await capture.stop('host_stop');
 assert.deepEqual(actions,['start','touch','append','stop']);
});

test('a stop reports final audio that could not be stored',async()=>{
 for(const video of [false,true])for(const reachable of video?[true,false]:[true]){
  const calls:string[]=[],states:string[]=[];
  let write:((pcm:Buffer)=>void)|undefined;
  const capture=new TranscriptionCapture({
   call:async(action,body)=>{
    calls.push(action+(body.reason?':'+body.reason:''));
    if(action==='append'||action==='audio-interrupted'&&!reachable)throw new Error('unavailable');
    return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000};
   },
   changed:state=>states.push(state.state),names:()=>[],
   sources:()=>[{id:'track',speaker:()=>({subject:'subject',displayName:'Ada'}),tap:async frame=>{write=frame;return ()=>{};}}],
  });
  await capture.toggle(true,{role:'host',encrypted:false,title:''},{video,transcription:true});
  write!(Buffer.alloc(4800,1));
  await capture.stop('host_stop');
  assert.deepEqual(calls,['start','append','append',...(video?['audio-interrupted']:[]),
   video&&reachable?'stop:host_stop':'stop:source_interrupted']);
  assert.deepEqual(states,['capturing','stopped']);
 }
});

test('last leave closes the run and a new host start creates a different capture',async()=>{
 const calls:{action:string;body:Record<string,unknown>}[]=[];
 const states:string[]=[];
 const capture=new TranscriptionCapture({
  call:async (action,body)=>{
   calls.push({action,body});
   return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000};
  },
  changed:state=>states.push(state.state),
  names:()=>[],
  sources:()=>[],
 });
 const host={role:'host',title:'Meeting'};
 const first=await capture.toggle(true,host);
 await capture.stop('last_leave');
 assert.equal(calls[1].body.reason,'last_leave');
 const second=await capture.toggle(true,host);
 assert.notEqual(second?.capture,first?.capture);
 await capture.stop('session_ended');
 assert.deepEqual(states,['capturing','stopped','capturing','stopped']);
});

test('segments go as Opus only where control decodes it, and as raw PCM when encoding fails',async()=>{
 for(const [advertised,encodes,expected] of [[true,true,'opus'],[false,true,'pcm'],[true,false,'pcm']] as const){
  const appends:Record<string,unknown>[]=[];
  const published:Record<string,unknown>[]=[];
  let write:((pcm:Buffer)=>void)|undefined;
  const capture=new TranscriptionCapture({
   call:async (action,body)=>{
    if(action==='append')appends.push(body);
    return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000,
     ...(action==='start'&&advertised&&{audio:'opus'})};
   },
   changed:state=>published.push(state),
   names:()=>['Ada'],
   sources:()=>[{id:'track',speaker:()=>({subject:'subject',displayName:'Ada'}),tap:async frame=>{write=frame;return ()=>{};}}],
   encode:async pcm=>{if(!encodes)throw Error('no encoder');return Buffer.from([pcm.length%256,1,2,3]);},
  });
  await capture.toggle(true,{role:'host',encrypted:false,title:'Meeting'});
  write!(Buffer.alloc(4800,1));
  await capture.toggle(false,{role:'host',encrypted:false,title:''});
  const [segment]=appends;
  if(expected==='opus'){
   assert.equal(segment.opus,Buffer.from([4800%256,1,2,3]).toString('hex'));
   assert.equal(segment.samples,2400);
   assert.equal(segment.pcm,undefined);
  }else{
   assert.equal(segment.pcm,Buffer.alloc(4800,1).toString('hex'));
   assert.equal(segment.opus,undefined);
  }
  assert.ok(published.every(state=>!('audio' in state)),'the codec offer stays between gateway and control');
 }
});

test('the Opus encoder compresses a segment with the local ffmpeg',async t=>{
 const {existsSync}=await import('node:fs');
 const ffmpeg=new URL('../.dev/captions/bin/ffmpeg',import.meta.url).pathname;
 if(!existsSync(ffmpeg)){t.skip('no local ffmpeg');return;}
 const {opusEncoder}=await import('../packages/server/src/transcription/opus.js');
 const pcm=Buffer.alloc(480_000);
 for(let i=0;i<pcm.length/2;i++)pcm.writeInt16LE(Math.round(8000*Math.sin(i/10)),2*i);
 const opus=await opusEncoder(ffmpeg)(pcm);
 assert.equal(opus.subarray(0,4).toString(),'OggS');
 assert.ok(opus.length<pcm.length/8,`${opus.length} bytes is not compressed`);
});

test('openCaptureDecoder forks the built server decoder worker and receives ready',async t=>{
 const {existsSync}=await import('node:fs');
 const {spawnSync}=await import('node:child_process');
 const local=new URL('../.dev/captions/bin/ffmpeg',import.meta.url).pathname;
 const ffmpeg=existsSync(local)?local:'ffmpeg';
 if(ffmpeg==='ffmpeg'&&spawnSync('ffmpeg',['-version'],{stdio:'ignore'}).status!==0){t.skip('no ffmpeg');return;}
 const {openCaptureDecoder}=await import('../packages/server/src/transcription/decoder.js');
 const abort=new AbortController();
 const decoder=await openCaptureDecoder(111,ffmpeg,()=>{},()=>{},abort.signal);
 decoder.close();
});
