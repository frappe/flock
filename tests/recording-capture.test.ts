import assert from 'node:assert/strict';
import test from 'node:test';
import {TranscriptionCapture} from '../packages/server/src/transcription/capture.js';

test('one host start fixes the selected outputs and attaches audio sources only for transcription', async()=>{
 const events:string[]=[];
 const capture=new TranscriptionCapture({
  call:async(action,body)=>{
   events.push(action);
   return {capture:String(body.run),state:action==='stop'?'stopped':'capturing',started_ms:Date.now(),max_ms:14_400_000};
  },
  changed:()=>{},
  names:()=>[],
  sources:()=>{events.push('sources');return [];},
 });
 const host={role:'host',title:'Review',recording:{connection:'host',generation:'owner',recording_url:'ws://localhost/signal'}};
 const video={video:true,transcription:false};
 const both={video:true,transcription:true};
 const transcription={video:false,transcription:true};

 await assert.rejects(capture.toggle(true,host,{video:false,transcription:false}),{code:'invalid_capture_request'});
 await assert.rejects(capture.toggle(true,{...host,role:'member'},video),{code:'action_denied'});
 await assert.rejects(capture.toggle(true,{...host,encrypted:true},video),{code:'capture_encrypted'});
 const first=await capture.toggle(true,host,video);
 assert.deepEqual(first?.outputs,video);
 assert.deepEqual(await capture.toggle(true,host,video),first);
 await assert.rejects(capture.toggle(true,{...host,recording:{...host.recording,connection:'other'}},video),{code:'capture_busy'});
 await assert.rejects(capture.toggle(true,host,both),{code:'capture_busy'});
 await capture.toggle(false,host);
 assert.deepEqual(events,['start','stop']);

 assert.deepEqual((await capture.toggle(true,host,both))?.outputs,both);
 await capture.stop('last_leave');
 assert.deepEqual(events,['start','stop','start','sources','stop']);
 assert.deepEqual((await capture.toggle(true,host,transcription))?.outputs,transcription);
 await capture.stop('host_stop');
 assert.deepEqual(events.slice(-3),['start','sources','stop']);
});
