import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import test from 'node:test';
import {AuthError} from '../packages/server/src/auth.js';
import {TranscriptionCapture} from '../packages/server/src/transcription/capture.js';
import {oggOpus,opusMs,silence} from '../packages/server/src/transcription/opus.js';
import {rtpTimeline} from '../packages/server/src/transcription/rtp-timeline.js';

type Write=(opus:Buffer,at:number)=>void;
const PACKET=Buffer.concat([Buffer.from([0x78]),Buffer.alloc(60,1)]);
const PACKET_MS=20;
const speak=(write:Write,ms=PACKET_MS,at=performance.now())=>{
 for(let sent=0;sent<ms;sent+=PACKET_MS)write(PACKET,at+sent);
};
const oggPackets=(ogg:Buffer)=>{
 const packets:Buffer[]=[];
 let parts:Buffer[]=[];
 for(let at=0;at<ogg.length;){
  const lacing=ogg.subarray(at+27,at+27+ogg[at+26]);
  at+=27+lacing.length;
  for(const size of lacing){
   parts.push(ogg.subarray(at,at+size));
   at+=size;
   if(size<255){packets.push(Buffer.concat(parts));parts=[];}
  }
 }
 return packets.slice(2);
};

test('capture control refuses participants and encryption and preserves committed audio on stop',async()=>{
 const actions:string[]=[];
 let write:Write|undefined;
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
 speak(write!);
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
 let write:Write|undefined,store:(()=>void)|undefined;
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
 speak(write!);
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
 let write:Write|undefined;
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
 speak(write!);
 t.mock.timers.tick(1000);
 await new Promise(resolve=>setImmediate(resolve));
 await capture.stop('host_stop');
 assert.deepEqual(actions,['start','touch','append','stop']);
});

test('a stop reports final audio that could not be stored',async()=>{
 for(const video of [false,true])for(const reachable of video?[true,false]:[true]){
  const calls:string[]=[],states:string[]=[];
  let write:Write|undefined;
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
  speak(write!);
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

async function captured(opus:boolean,feed:(write:Write,started:number)=>void,append?:()=>void){
 const sources:Record<string,unknown>[]=[],gaps:Record<string,unknown>[]=[],published:Record<string,unknown>[]=[];
 let write:Write|undefined;
 const capture=new TranscriptionCapture({
  call:async(action,body)=>{
   if(action==='append'){append?.();sources.push(body);}
   if(action==='gap')gaps.push(body);
   return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000,
    ...(action==='start'&&opus&&{audio:'opus'})};
  },
  changed:state=>published.push(state),names:()=>['Ada'],
  sources:()=>[{id:'track',speaker:()=>({subject:'subject',displayName:'Ada'}),tap:async packet=>{write=packet;return ()=>{};}}],
 });
 await capture.toggle(true,{role:'host',encrypted:false,title:'Meeting'});
 feed(write!,performance.now());
 await capture.stop('host_stop');
 assert.ok(published.every(state=>!('audio' in state)),'the codec offer stays between gateway and control');
 return {sources,gaps,state:capture.state};
}

test('a source is the received Opus where control decodes it, and PCM elsewhere',async()=>{
 const [opus]=(await captured(true,write=>speak(write,100))).sources;
 assert.equal(opus.samples,2400);
 assert.equal(opus.pcm,undefined);
 assert.deepEqual(oggPackets(Buffer.from(String(opus.opus),'hex')),Array.from({length:5},()=>PACKET));
 const [pcm]=(await captured(false,write=>speak(write,100))).sources;
 assert.equal(String(pcm.pcm).length,2*4800);
 assert.equal(pcm.opus,undefined);
});

test('sources keep the time things were said, across short and long silences',async()=>{
 const silent=Buffer.from([0xf8,0xff,0xfe]);
 const {sources}=await captured(true,(write,at)=>{
  speak(write,1000,at);
  write(silent,at+1000);
  write(silent,at+1400);
  speak(write,1000,at+1800);
  for(let ms=2800;ms<600_000;ms+=400)write(silent,at+ms);
  speak(write,1000,at+600_000);
 });
 assert.equal(sources.length,2);
 const [first,second]=sources;
 assert.equal(first.samples,2800*24);
 assert.equal(oggPackets(Buffer.from(String(first.opus),'hex')).filter(packet=>packet.length===1).length,40);
 assert.equal(second.samples,1000*24);
 const apart=Number(second.start_ms)-Number(first.start_ms);
 assert.ok(Math.abs(apart-600_000)<=1,`${apart} ms apart`);
});

test('silence is never sent, and long speech is cut every ten seconds',async()=>{
 assert.deepEqual((await captured(true,(write,at)=>{for(let ms=0;ms<60_000;ms+=400)write(PACKET.subarray(0,1),at+ms);})).sources,[]);
 const {sources}=await captured(true,(write,at)=>speak(write,20_000,at));
 assert.deepEqual(sources.map(source=>source.samples),[240_000,240_000]);
 assert.equal(Number(sources[1].start_ms)-Number(sources[0].start_ms),10_000);
});

test('audio control cannot read becomes a gap without ending the capture',async()=>{
 let refused=false;
 const {sources,gaps,state}=await captured(true,(write,at)=>speak(write,20_000,at),()=>{
  if(!refused){refused=true;throw new AuthError('invalid_capture_request','unreadable');}
 });
 assert.equal(sources.length,1);
 assert.equal(gaps.length,1);
 assert.equal(Number(gaps[0].end_ms)-Number(gaps[0].start_ms),10_000);
 assert.equal(state?.state,'stopped');
});

test('the RTP timeline follows media time, reports lost packets and drops late ones',()=>{
 const heard:number[]=[],gaps:[number,number][]=[];
 const read=rtpTimeline((_,at)=>heard.push(at),(start,end)=>gaps.push([start,end]));
 const packet=(sequence:number,ms:number)=>{
  const header=Buffer.alloc(12);
  header[0]=0x80;
  header.writeUInt16BE(sequence&65535,2);
  header.writeUInt32BE((4294960000+ms*48)%4294967296,4);
  return Buffer.concat([header,PACKET]);
 };
 read(packet(65534,0),1000);
 read(packet(65535,20),1090);
 read(packet(65534,0),1095);
 read(packet(2,80),1100);
 read(packet(3,480),1480);
 read(packet(4,500),9000);
 assert.deepEqual(heard,[1000,1020,1080,1480,9000]);
 assert.deepEqual(gaps,[[1090,1150]]);
});

test('audio that arrives late or overlaps never runs ahead of the call',async()=>{
 const spokenMs=async(arrives:(media:number)=>number,opus=PACKET)=>{
  const {sources}=await captured(true,(write,began)=>{
   const read=rtpTimeline(write,()=>{});
   for(let sequence=0;sequence<400;sequence++){
    const header=Buffer.alloc(12),media=sequence*20;
    header[0]=0x80;
    header.writeUInt16BE(sequence,2);
    header.writeUInt32BE(media*48,4);
    read(Buffer.concat([header,opus]),began+arrives(media));
   }
  });
  return sources.reduce((total,source)=>total+Number(source.samples)/24,0);
 };
 const stalledUntil=(end:number)=>(media:number)=>media<1000?media:Math.max(media,end);
 assert.equal(await spokenMs(stalledUntil(4000)),8000);
 assert.ok(await spokenMs(stalledUntil(7000))<=9100);
 const sixtyMs=Buffer.concat([Buffer.from([0x18]),Buffer.alloc(60,1)]);
 assert.ok(await spokenMs(media=>media,sixtyMs)<=9100);
});

test('Ogg Opus made from received packets decodes to the stated length',async t=>{
 const local='.dev/captions/bin/ffmpeg',path=process.env.FFMPEG_PATH??(existsSync(local)?local:'ffmpeg');
 if(spawnSync(path,['-version'],{stdio:'ignore'}).status!==0){t.skip('no ffmpeg');return;}
 for(const [frame,bitrate,application,channels] of [['40','32k','voip','1'],['20','16k','voip','1'],['60','24k','voip','1'],['20','96k','audio','2'],['10','510k','audio','2']]){
  const encoded=spawnSync(path,['-v','error','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=3','-ac',channels,'-c:a','libopus',
   '-b:a',bitrate,'-application',application,'-frame_duration',frame,'-f','ogg','pipe:1'],{maxBuffer:1024**2}).stdout;
  const packets=oggPackets(encoded);
  const spoken=[...packets.slice(0,20),...silence(packets[19],1000),...packets.slice(20)];
  const ms=spoken.reduce((total,packet)=>total+opusMs(packet),0);
  const ogg=oggOpus(spoken);
  const decoded:{stdout:Buffer;stderr:Buffer}=spawnSync(path,['-v','error','-f','ogg','-i','pipe:0','-f','s16le','-ar','24000','-ac','1','pipe:1'],{input:ogg,maxBuffer:1024**2});
  assert.equal(decoded.stderr.toString(),'');
  assert.ok(Math.abs(decoded.stdout.length/48-ms)<=20,`${decoded.stdout.length/48} ms decoded of ${ms}`);
 }
});

test('transcription capture caps active audio taps at 16 and records a gap for omitted speakers',async()=>{
 const gaps:Record<string,unknown>[]=[];
 let active=0,peak=0;
 const tracks=Array.from({length:20},(_,i)=>({
  id:`t-${i}`,
  speaker:()=>({subject:`u-${i}`,displayName:`User ${i}`}),
  tap:async()=>{active++;peak=Math.max(peak,active);return()=>{active--;};},
 }));
 const capture=new TranscriptionCapture({
  call:async(action,body)=>{
   if(action==='gap')gaps.push(body);
   return {capture:'cap-cap',state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000};
  },
  changed:()=>{},names:()=>[],
  sources:()=>tracks,
 });
 await capture.toggle(true,{role:'host',encrypted:false,title:'Large'});
 assert.equal(peak,16);
 assert.equal(active,16);
 capture.reconcile();
 capture.reconcile();
 assert.equal(gaps.length,0);
 await capture.stop('host_stop');
 assert.equal(active,0);
 assert.equal(gaps.length,1);
});
