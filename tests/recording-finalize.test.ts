import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import test from 'node:test';
import {finalize,missingTail} from '../workers/recording/media.js';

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

test('a recording is not missing the seconds its renderer took to start',()=>{
 assert.deepEqual(missingTail(1_000_000,1_001_800,1_039_005,36_900),{start_ms:38_700,end_ms:39_005});
 assert.deepEqual(missingTail(1_000_000,1_001_800,1_060_000,36_900),{start_ms:38_700,end_ms:60_000});
});
