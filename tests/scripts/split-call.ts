import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium,type Page} from '@playwright/test';
import {build} from 'esbuild';

const [api,credential,hostRules='']=process.argv.slice(2);
assert.ok(api&&credential,'Usage: split-call.ts <api url> <credential file> [chromium host rules]');
const {secret}=JSON.parse(readFileSync(credential,'utf8'));
const room='split-'+Date.now();
const spoken='The morning train leaves at seven.';
const speech=readFileSync('tests/fixtures/captions/english.wav').toString('base64');
type GrantRequest={room:string;subject:string;role:string;display_name:string;actions:string[]};
const post=(path:string,body:GrantRequest|{capture:string}|{room:string;session:string;operation_id:string})=>fetch(api+path,{method:'POST',
 headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(body)});
async function eventually<T>(what:string,seconds:number,check:()=>Promise<T|undefined>):Promise<T>{
 for(const end=Date.now()+seconds*1000;Date.now()<end;await delay(500)){
  const value=await check();
  if(value){console.log('ok: '+what);return value;}
 }
 throw Error('Timed out: '+what);
}

const bundle=await build({entryPoints:['packages/core/src/call/index.ts'],bundle:true,write:false,format:'iife',globalName:'Finch'});
const browser=await chromium.launch({args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
 '--autoplay-policy=no-user-gesture-required','--ignore-certificate-errors','--host-resolver-rules='+hostRules]});
async function grantFor(subject:string,role:string){
 const response=await post('/v1/grants',{room,subject,role,display_name:subject,
  actions:['publish_audio','publish_video','publish_screen','subscribe','use_captions',...(role==='host'?['capture_video','capture_transcription']:[])]});
 const grant=await response.json();
 assert.ok(response.ok&&grant.signaling_url,'No grant naming a Media Node: '+JSON.stringify(grant));
 return grant;
}
async function join(subject:string,role:string,relay:'auto'|'udp'){
 let session='';
 const context=await browser.newContext({permissions:['camera','microphone']});
 await context.route('http://localhost/',route=>route.fulfill({contentType:'text/html',body:'<!doctype html>'}));
 const page=await context.newPage();
 await page.goto('http://localhost/');
 await page.addScriptTag({content:bundle.outputFiles[0].text});
 await page.exposeFunction('requestGrant',async()=>{
  const grant=await grantFor(subject,role);
  session=String(grant.session);
  return grant;
 });
 await page.evaluate(async({relay,speech})=>{
  const w=window as any;
  w.connections=[];
  w.RTCPeerConnection=class extends RTCPeerConnection{constructor(config?:RTCConfiguration){super(config);w.connections.push(this);}};
  const audio=new AudioContext();
  await audio.resume();
  const source=audio.createBufferSource(),output=audio.createMediaStreamDestination();
  source.buffer=await audio.decodeAudioData(Uint8Array.from(atob(speech),c=>c.charCodeAt(0)).buffer);
  source.loop=true;source.connect(output);source.start();
  const capture=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia=async constraints=>constraints?.video?capture(constraints):output.stream;
  const call=w.call=new w.Finch.Call({relay});
  await call.join({getGrant:w.requestGrant});
  await call.camera.enable();
  await call.mic.enable();
 },{relay,speech});
 console.log(`ok: ${subject} joined and published (relay ${relay})`);
 return {page,session};
}
const receives=(page:Page,who:string)=>eventually(who+' receives audio and video',30,()=>page.evaluate(async()=>{
 const rows=await (window as any).call.diagnostics.inboundStats();
 return ['mic','camera'].every(source=>rows.some((row:any)=>row.source===source&&row.packetsReceived>20));
}));

const routes=(page:Page,who:string,relay:boolean)=>eventually(who+(relay?' uses Tern':' does not use Tern'),30,()=>page.evaluate(async relay=>{
 const used:string[]=[];
 for(const connection of (window as any).connections as RTCPeerConnection[]){
  const stats=await connection.getStats();
  for(const row of stats.values()){
   const pair=row.type==='transport'&&stats.get(row.selectedCandidatePairId);
   if(pair)used.push(stats.get(pair.localCandidateId).candidateType);
  }
 }
 return used.length>1&&used.every(type=>(type==='relay')===relay);
},relay));

async function record(page:Page,viewer:Page,how:string,stop:()=>Promise<void>){
 await page.evaluate(()=>(window as any).call.recording.start({video:true,transcription:true}));
 const recording=(target:Page)=>target.evaluate(()=>(window as any).call.snapshot.recording);
 const {id:capture}=await eventually('both participants see the recording',10,async()=>{
  const [own,other]=[await recording(page),await recording(viewer)];
  return own?.active&&other?.active&&own.id===other.id?own:undefined;
 });
 assert.deepEqual([(await recording(viewer)).video,(await recording(viewer)).transcription],['recording','recording']);
 await delay(12000);
 await stop();
 const transcript=await eventually('the transcript is ready after '+how,90,async()=>{
  const response=await post('/v1/transcription/artifact',{capture});
  return response.ok?response.text():undefined;
 });
 assert.ok(transcript.includes(spoken),'Unexpected transcript: '+transcript.slice(0,500));
 const video=await eventually('the recording is ready after '+how,90,async()=>{
  const response=await post('/v1/recording/artifact',{capture});
  if(!response.ok)return undefined;
  assert.equal(response.headers.get('x-flock-recording-state'),'complete');
  return Buffer.from(await response.arrayBuffer());
 });
 assert.equal(video.subarray(4,8).toString(),'ftyp');
 console.log(`Recording is complete: ${video.length} bytes`);
}

try{
 const {page:direct,session}=await join('ada','host','auto');
 const {page:relayed}=await join('bilal','member','udp');
 await receives(direct,'the direct participant');
 await receives(relayed,'the relayed participant');
 await routes(direct,'the direct participant',false);
 await routes(relayed,'the relayed participant',true);
 await direct.evaluate(()=>(window as any).call.captions.enable());
 await eventually('captions arrive for both speakers',60,()=>direct.evaluate(text=>
  new Set((window as any).call.snapshot.captions.lines.filter((line:any)=>line.isFinal&&line.text===text).map((line:any)=>line.userId)).size===2,spoken));
 await record(direct,relayed,'the host stops it',async()=>{
  await direct.evaluate(()=>(window as any).call.recording.stop());
  await eventually('both participants see the recording stop',10,async()=>{
   const active=await Promise.all([direct,relayed].map(page=>page.evaluate(()=>(window as any).call.snapshot.recording?.active)));
   return active.every(value=>value===false)||undefined;
  });
 });
 await record(direct,relayed,'the session ends',async()=>{
  const response=await post('/v1/sessions/end',{room,session,operation_id:'end-'+room});
  assert.ok(response.ok,'The session did not end: '+await response.text());
 });
 for(const page of [direct,relayed])
  assert.equal(await page.evaluate(()=>(window as any).call.snapshot.endReason),'session_ended');
 console.log('Split call passed');
}finally{await browser.close();}
