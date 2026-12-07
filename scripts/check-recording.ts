import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium,firefox,type Browser,type Page} from '@playwright/test';
import type {Call} from '../packages/core/src/index.js';

declare global {
  interface Window {
    recordingCheck?: Call;
  }
}

const gateway='http://127.0.0.1:7880';
const {secret}=JSON.parse(readFileSync('.dev/data/backend-beta.json','utf8'));
const key=randomBytes(32).toString('hex');
const events:Array<{type:string;capture:string;outcome:string}>=[];
const receiver=createServer(async(req,res)=>{
 const chunks=[];
 for await(const chunk of req)chunks.push(chunk);
 const body=Buffer.concat(chunks);
 const expected=createHmac('sha256',key).update(String(req.headers['x-flock-timestamp'])+'.').update(body).digest();
 const actual=Buffer.from(String(req.headers['x-flock-signature']),'hex');
 if(actual.length!==expected.length||!timingSafeEqual(expected,actual)){res.writeHead(403).end();return;}
 events.push(JSON.parse(body.toString()));
 res.writeHead(200).end();
});
const restart=process.env.RECORDING_RESTART==='1';
const browserName=process.env.RECORDING_BROWSER==='firefox'?'firefox':'chromium';
const output=resolve(process.env.RECORDING_OUTPUT??'.dev/recording-proof');
mkdirSync(output,{recursive:true});
const browsers:Browser[]=[];
const pages:Page[]=[];
const room='recording-'+randomUUID();
const clip=readFileSync('tests/fixtures/captions/english.wav').toString('base64');
const bundle=execFileSync('node_modules/.bin/esbuild',['--bundle','--format=iife'],{
 input:"import {Call} from './packages/core/src/index.ts'; window.recordingCheck=new Call();",
 encoding:'utf8',
});
async function post(path:string,value:unknown){
 const response=await fetch(gateway+path,{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify(value)});
 if(!response.ok){const {code}=await response.json();throw Error(path+' '+response.status+' '+code);}
 return response;
}
async function join(i:number){
 const browser=await (browserName==='chromium'?chromium:firefox).launch({
  args:browserName==='chromium'?['--autoplay-policy=no-user-gesture-required']:[],
  firefoxUserPrefs:{'media.autoplay.default':0,'media.autoplay.block-webaudio':false,'media.peerconnection.ice.loopback':true},
 });
 browsers.push(browser);
 const page=await browser.newPage();
 pages.push(page);
 await page.addInitScript(()=>{Object.assign(globalThis,{__name:(fn:unknown)=>fn});});
 await page.goto('http://127.0.0.1:7881');
 await page.addScriptTag({content:bundle});
 await page.evaluate(({i,clip})=>{
  const canvas=(share:boolean)=>{
   const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
   Object.assign(canvas.style,{position:'fixed',top:'0',left:'0',width:'1px',height:'1px',pointerEvents:'none'});
   document.body.append(canvas);
   const ctx=canvas.getContext('2d')!;
   let n=0;
   const paint=()=>{
    ctx.fillStyle=share?(n%2?'#fc0':'#f80'):['#06f','#2c6','#73e'][i];
    ctx.fillRect(0,0,640,360);
    ctx.fillStyle='#fff';ctx.fillRect(n++%20*32,20,20,320);
   };
   paint();
   setInterval(paint,100);
   return canvas.captureStream(15);
  };
  navigator.mediaDevices.getDisplayMedia=async()=>canvas(true);
  navigator.mediaDevices.getUserMedia=async constraints=>{
   if(constraints?.video)return canvas(false);
   const audio=new AudioContext();
   const wave=Uint8Array.from(atob(clip),c=>c.charCodeAt(0));
   const samples=await audio.decodeAudioData(wave.buffer);
   const destination=audio.createMediaStreamDestination();
   const speech=audio.createBufferSource();speech.buffer=samples;speech.loop=true;speech.connect(destination);
   await audio.resume();speech.start();
   return destination.stream;
  };
 },{i,clip});
 const grant=await (await post('/v1/grants',{room,subject:'fixture-'+i,display_name:'Fixture '+i,
  role:i===0?'host':'member',caption_title:'Recording fixture'})).json();
 await page.evaluate(async({grant,signal})=>{
  const client=window.recordingCheck;
  if(!client)throw Error('Missing recordingCheck client');
  await client.connect(signal);await client.join(grant);await client.publish('camera');
 },{grant,signal:gateway.replace('http','ws')+'/signal'});
 return page;
}
function mediaProof(path:string,duration:number){
 const ffmpeg='.dev/captions/bin/ffmpeg',ffprobe='.dev/captions/bin/ffprobe';
 const probe=JSON.parse(execFileSync(ffprobe,['-v','error','-show_entries',
  'stream=codec_name,width,height,r_frame_rate:format=duration,size','-of','json',path],{encoding:'utf8'}));
 assert.equal(probe.streams[0].codec_name,'h264');
 assert.equal(probe.streams[1].codec_name,'aac');
 assert.equal(probe.streams[0].width,1280);
 assert.equal(probe.streams[0].height,720);
 assert.ok(Math.abs(Number(probe.format.duration)-duration)<2, 'MP4 duration outside tolerance');
 const pixel=(at:string,x:number,y:number)=>execFileSync(ffmpeg,['-v','error','-ss',at,'-i',path,'-frames:v','1',
  '-vf',`crop=32:32:${x}:${y},scale=1:1`,'-f','rawvideo','-pix_fmt','rgb24','-']);
 const before=pixel('3',400,200);
 const after=pixel('20',400,200);
 assert.ok(before[0]<180&&after[0]>200&&after[2]<50,'screen-share region did not change into the decoded fixture');
 const frame=(at:string)=>execFileSync(ffmpeg,['-v','error','-ss',at,'-i',path,'-frames:v','1',
  '-vf','scale=160:90','-f','rawvideo','-pix_fmt','rgb24','-']);
 assert.notDeepEqual(frame('1'),frame('2'),'decoded camera frames are static');
 const audio=execFileSync(ffmpeg,['-v','error','-ss','4','-i',path,'-vn','-t','4',
  '-f','s16le','-ac','1','-ar','8000','-']);
 let peak=0;for(let i=0;i<audio.length;i+=2)peak=Math.max(peak,Math.abs(audio.readInt16LE(i)));
 assert.ok(peak>1000,'decoded speech is silent');
 console.log(JSON.stringify({browserName,participants:3,probe,decoded:{before:[...before],after:[...after],peak}}));
}
try{
 await new Promise<void>(resolve=>receiver.listen(0,'127.0.0.1',resolve));
 const addr=receiver.address();
 assert.ok(addr&&typeof addr==='object');
 const port=addr.port;
 await post('/v1/webhooks',{url:'http://127.0.0.1:'+port,secret:key});
 const [host,member]=[await join(0),await join(1)];
 const late=await join(2);
 const selection={video:true,transcription:true};
 await member.evaluate(async outputs=>{
  const client=window.recordingCheck;
  if(!client)return false;
  try{await client.toggleCapture(true,outputs);return false;}
  catch(error){return error instanceof Error&&'code'in error&&error.code==='action_denied';}
 },selection).then(value=>assert.ok(value,'member could start capture'));
 const capture=await host.evaluate(outputs=>window.recordingCheck?.toggleCapture(true,outputs),selection);
 assert.ok(capture);
 console.log('Capture ready');
 const start=performance.now();
 for(const page of pages){
  const snapshot=await page.evaluate(async()=>{
   const call=window.recordingCheck;
   if(!call)throw Error('Missing recordingCheck client');
   const next=await call.participants().next();
   return {transcription:call.transcription,people:next.done?0:next.value.length};
  });
  assert.equal(snapshot.transcription?.capture,capture.capture);
  assert.equal(snapshot.people,3);
 }
 await member.evaluate(()=>window.recordingCheck?.publish('mic'));
 await delay(8000);
 await late.evaluate(()=>window.recordingCheck?.publish('screen'));
 if(restart){
  await delay(3500);
  execFileSync('systemctl',['--user','kill','--signal=SIGKILL','--kill-whom=all','flock-recording-dev.service']);
  await delay(6500);
 }else await delay(Math.max(0,30_000-(performance.now()-start)));
 await host.evaluate(()=>window.recordingCheck?.toggleCapture(false));
 const recordedSeconds=(performance.now()-start)/1000;
 const event=async(type:string)=>{
  const until=Date.now()+120_000;
  while(Date.now()<until){
   const found=events.find(e=>e.capture===capture.capture&&e.type===type);
   if(found)return found;
   await delay(300);
  }
  throw Error(type+' delivery timed out');
 };
 const video=await event('recording_completed');
 assert.equal(video.outcome,restart?'partial':'complete');
 const scope={capture:capture.capture};
 const artifact=await post('/v1/recording/artifact',scope);
 const path=resolve(output,'recording.mp4');
 writeFileSync(path,Buffer.from(await artifact.arrayBuffer()));
 if(restart){
  const duration=Number(execFileSync('.dev/captions/bin/ffprobe',['-v','error','-show_entries',
   'format=duration','-of','default=noprint_wrappers=1:nokey=1',path],{encoding:'utf8'}));
  assert.ok(duration>=4&&duration<recordedSeconds-2);
  assert.equal(events.filter(e=>e.capture===capture.capture&&e.type==='recording_completed').length,1);
  console.log(JSON.stringify({workerRestart:true,partialDuration:duration,outcome:video.outcome}));
 }else mediaProof(path,recordedSeconds);
 await post('/v1/recording/ack',scope);
 await post('/v1/recording/delete',scope);
 const transcript=await event('transcription_completed');
 assert.notEqual(transcript.outcome,'failed');
 const result=await (await post('/v1/transcription/artifact',scope)).json();
 assert.match(result.text,/Fixture 1/);
 writeFileSync(resolve(output,'Original-Transcript.txt'),result.text);
 await post('/v1/transcription/ack',scope);
 console.log('Signed webhook delivered both outputs. Recording deletion preserved the transcript.');
}finally{
 for(const page of pages)await page.evaluate(()=>window.recordingCheck?.leave()).catch(()=>{});
 await Promise.all(browsers.map(browser=>browser.close()));
 await post('/v1/webhooks',{url:null}).catch(()=>{});
 await new Promise<void>(resolve=>receiver.close(()=>resolve()));
}
