import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {finalize,missingTail,wrapRendererBundle} from '../workers/recording/media.js';

const execute=promisify(execFile);

test('recording finalize scales 1080p audio-less sources to valid 720p H.264 + AAC MP4',async t=>{
 const ffmpeg=resolve(process.env.FFMPEG_PATH??'.dev/captions/bin/ffmpeg');
 const ffprobe=resolve(process.env.FFPROBE_PATH??'.dev/captions/bin/ffprobe');
 if(!existsSync(ffmpeg)||!existsSync(ffprobe)){
  t.skip('Local ffmpeg/ffprobe binaries unavailable');
  return;
 }
 const dir=await mkdtemp(join(process.cwd(),'.dev/rec-finalize-'));
 try{
  const source=join(dir,'source.webm');
  const target=join(dir,'output.mp4');
  await execute(ffmpeg,['-hide_banner','-v','error','-y',
   '-f','lavfi','-i','color=c=blue:s=1920x1080:r=24:d=1',
   '-c:v','libvpx','-deadline','realtime','-cpu-used','8','-b:v','400k',source],{timeout:20000});
  const duration=await finalize(source,target,{ffmpeg,ffprobe},5*1024*1024);
  assert.ok(duration>=900&&duration<=1200,`unexpected duration ${duration}`);
  const {stdout}=await execute(ffprobe,['-v','error','-show_streams','-of','json',target],{timeout:10000});
  const streams=JSON.parse(stdout).streams as {codec_name:string;width?:number;height?:number;r_frame_rate?:string}[];
  const video=streams.find(s=>s.codec_name==='h264');
  const audio=streams.find(s=>s.codec_name==='aac');
  assert.ok(video);
  assert.equal(video.width,1280);
  assert.equal(video.height,720);
  assert.equal(video.r_frame_rate,'30/1');
  assert.ok(audio);

  const smallSource=join(dir,'small.webm');
  const smallTarget=join(dir,'small.mp4');
  await execute(ffmpeg,['-hide_banner','-v','error','-y',
   '-f','lavfi','-i','color=c=green:s=640x360:r=24:d=1',
   '-c:v','libvpx','-deadline','realtime','-cpu-used','8','-b:v','250k',smallSource],{timeout:20000});
  const smallDur=await finalize(smallSource,smallTarget,{ffmpeg,ffprobe},5*1024*1024);
  assert.ok(smallDur>=900&&smallDur<=1200);
  const {stdout:smallOut}=await execute(ffprobe,['-v','error','-show_streams','-of','json',smallTarget],{timeout:10000});
  const smallVideo=(JSON.parse(smallOut).streams as {codec_name:string;width?:number;height?:number}[]).find(s=>s.codec_name==='h264');
  assert.equal(smallVideo?.width,640);
  assert.equal(smallVideo?.height,360);

  const tunedTarget=join(dir,'tuned.mp4');
  const tunedDur=await finalize(smallSource,tunedTarget,{ffmpeg,ffprobe},5*1024*1024,undefined,{threads:1,preset:'superfast'});
  assert.ok(tunedDur>=900&&tunedDur<=1200);
  const {stdout:tunedOut}=await execute(ffprobe,['-v','error','-show_streams','-of','json',tunedTarget],{timeout:10000});
  const tunedStreams=JSON.parse(tunedOut).streams as {codec_name:string;width?:number;height?:number;r_frame_rate?:string}[];
  const tunedVideo=tunedStreams.find(s=>s.codec_name==='h264');
  const tunedAudio=tunedStreams.find(s=>s.codec_name==='aac');
  assert.ok(tunedVideo);
  assert.equal(tunedVideo.width,640);
  assert.equal(tunedVideo.height,360);
  assert.equal(tunedVideo.r_frame_rate,'30/1');
  assert.ok(tunedAudio);
 }finally{
  await rm(dir,{recursive:true,force:true});
 }
});

test('recording finalize copies H.264 video instead of encoding it again',async t=>{
 const ffmpeg=resolve(process.env.FFMPEG_PATH??'.dev/captions/bin/ffmpeg');
 const ffprobe=resolve(process.env.FFPROBE_PATH??'.dev/captions/bin/ffprobe');
 if(!existsSync(ffmpeg)||!existsSync(ffprobe)){
  t.skip('Local ffmpeg/ffprobe binaries unavailable');
  return;
 }
 const dir=await mkdtemp(join(process.cwd(),'.dev/rec-copy-'));
 const probe=async(path:string)=>{
  const {stdout}=await execute(ffprobe,['-v','error','-show_streams','-show_data_hash','md5','-show_packets','-of','json',path],{timeout:10000});
  // SAFETY: ffprobe writes this shape for -show_streams -show_packets -of json.
  const {streams,packets}=JSON.parse(stdout) as {streams:{index:number;codec_name:string;codec_type:string;width?:number}[];packets:{stream_index:number;data_hash:string}[]};
  const video=streams.find(s=>s.codec_type==='video');
  return {streams,video,hashes:packets.filter(p=>p.stream_index===video?.index).map(p=>p.data_hash)};
 };
 try{
  const encode=async(name:string,size:string,audio:string[],pixels='yuv420p')=>{
   const source=join(dir,name+'.webm');
   await execute(ffmpeg,['-hide_banner','-v','error','-y','-f','lavfi','-i',`testsrc=s=${size}:r=15:d=2`,...audio,
    '-c:v','libx264','-preset','ultrafast','-pix_fmt',pixels,'-g','30','-bf','0','-f','matroska',source],{timeout:20000});
   return source;
  };
  const tone=['-f','lavfi','-i','sine=r=48000:d=2','-c:a','libopus'];
  for(const [name,audio] of [['sound',tone],['silent',[]]] as const){
   const source=await encode(name,'1280x720',[...audio]);
   const target=join(dir,name+'.mp4');
   const duration=await finalize(source,target,{ffmpeg,ffprobe},5*1024*1024);
   assert.ok(duration>=1900&&duration<=2200,`unexpected duration ${duration}`);
   const [before,after]=await Promise.all([probe(source),probe(target)]);
   assert.equal(before.hashes.length,30);
   assert.deepEqual(after.hashes,before.hashes);
   assert.ok(after.streams.some(s=>s.codec_name==='aac'));
  }

  const full=await encode('full','1280x720',[],'yuvj420p');
  await finalize(full,join(dir,'full.mp4'),{ffmpeg,ffprobe},5*1024*1024);
  assert.deepEqual((await probe(join(dir,'full.mp4'))).hashes,(await probe(full)).hashes);

  const large=await encode('large','1920x1080',[]);
  await finalize(large,join(dir,'large.mp4'),{ffmpeg,ffprobe},5*1024*1024);
  assert.equal((await probe(join(dir,'large.mp4'))).video?.width,1280);
 }finally{
  await rm(dir,{recursive:true,force:true});
 }
});

test('a recording is not missing the seconds its renderer took to start',()=>{
 assert.deepEqual(missingTail(1_000_000,1_001_800,1_039_005,36_900),{start_ms:38_700,end_ms:39_005});
 assert.deepEqual(missingTail(1_000_000,1_001_800,1_060_000,36_900),{start_ms:38_700,end_ms:60_000});
});

test('wrapRendererBundle evaluates without window TDZ, binds capabilities, and preserves built-in statics',()=>{
 const calls:unknown[]=[];
 const sandbox={
  isArr:false,
  __req:(t:unknown,m:unknown,d:unknown)=>calls.push(['req',t,m,d]),
  __seg:(t:unknown,s:unknown)=>calls.push(['seg',t,s]),
 };
 const wrapped=wrapRendererBundle(
  'window.isArr=window.Array.isArray([]);window.recorderRequest("consume",{a:1});window.recorderSegment("abc");window.flockCapture={start:()=>"ok"};',
  'tok-1','__req','__seg','__cap',
 );
 runInNewContext(wrapped,sandbox);
 assert.equal(sandbox.isArr,true);
 assert.equal('__req' in sandbox,false);
 assert.equal('__seg' in sandbox,false);
 assert.equal(JSON.stringify(calls),JSON.stringify([['req','tok-1','consume',{a:1}],['seg','tok-1','abc']]));
 const capDesc=Object.getOwnPropertyDescriptor(sandbox,'__cap');
 assert.equal(capDesc?.writable,false);
 assert.equal(capDesc?.configurable,false);
 assert.equal(capDesc?.value.start(),'ok');
});
