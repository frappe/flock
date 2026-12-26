import {demoOrigin} from './stack-urls';
import {test,expect,type Browser,type Page} from '@playwright/test';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn,type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,symlinkSync,rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {networkInterfaces,tmpdir} from 'node:os';
import {start} from '../../packages/server/src/index.js';
import {openStore} from '../../packages/server/src/store.js';
import {captionStandIn} from '../fixtures/caption-server.js';
import type {CaptionEvent,CaptionsState} from '../../packages/core/src/index.js';
import {freePort,freeRtcBase} from './free-ports';

test.describe.configure({mode:'parallel'});

const wav=readFileSync('tests/fixtures/captions/english.wav').toString('base64');
const tick=()=>new Promise(r=>setTimeout(r,100));

async function fixture(browser:Browser,mode='live',draftMs=''){
 const standIn=await captionStandIn();
 const directory=mkdtempSync(resolve(tmpdir(),'caption-fixture-'));
 const env={...process.env};
 const pool='captions-'+randomUUID();
 const key=resolve(directory,'key');
 const workerKeys=resolve('.dev/data/processing-workers');
 const workerKey=resolve(workerKeys,pool);
 mkdirSync(workerKeys,{recursive:true,mode:0o700});
 writeFileSync(workerKey,randomBytes(32).toString('hex'),{mode:0o600,flag:'wx'});
 let worker:ChildProcess|undefined;
 async function startWorker(){
  const child=worker=spawn(process.execPath,['packages/live-speech/dist/index.js'],{
   env:{...process.env,STT_URL:standIn.url,STT_API_KEY_FILE:key,
    FLOCK_PROCESSING_KEY_FILE:workerKey,
    FLOCK_CAPTION_MODE:mode,FLOCK_CAPTION_DRAFT_MS:draftMs,FLOCK_STT_RETRY_MS:'400'},
   stdio:['ignore','pipe','inherit'],
  });
  const stdout=child.stdout!;
  await new Promise<void>((resolve,reject)=>{
   const closed=()=>finish(Error('Live speech fixture exited before startup'));
   const timer=setTimeout(()=>finish(Error('Live speech fixture did not become ready')),5000);
   let output='';
   function read(chunk:Buffer){
    output=(output+String(chunk)).slice(-256);
    if(output.includes('Live speech worker ready'))finish();
   }
   function finish(error?:Error){
    clearTimeout(timer);
    child.off('exit',closed);
    stdout.off('data',read);
    stdout.resume();
    if(error){reject(error);return;}
    resolve();
   }
   child.once('exit',closed);
   stdout.on('data',read);
  });
 }
 async function stopWorker(signal:NodeJS.Signals){
  const child=worker;
  worker=undefined;
  if(!child||child.exitCode!==null||child.signalCode!==null)return;
  const exited=once(child,'exit');
  child.kill(signal);
  await exited;
 }
 const contexts:Awaited<ReturnType<Browser['newContext']>>[]=[];
 const pages:Page[]=[];
 let app:Awaited<ReturnType<typeof start>>|undefined;
 const close=async()=>{
  try{
   for(const page of pages)await page.evaluate(()=>(window as any).finch.leave()).catch(()=>{});
   await Promise.all(contexts.map(context=>context.close()));
   await app?.close();
   await stopWorker('SIGTERM');
  }finally{
   await standIn.close();
   for(const field of ['FLOCK_PROCESSING_POOL','FLOCK_DATA_DIR','RTC_LISTEN_IP','RTC_ANNOUNCED_IP']){
    if(env[field]===undefined)delete process.env[field];else process.env[field]=env[field];
   }
   rmSync(directory,{recursive:true,force:true});
   rmSync(workerKey,{force:true});
  }
 };
 try{
  process.env.FLOCK_PROCESSING_POOL=pool;
  process.env.FLOCK_DATA_DIR=directory;
  writeFileSync(key,'local-caption-fixture',{mode:0o600});
  symlinkSync(resolve('.dev/data/fleet-secret'),resolve(directory,'fleet-secret'));
  if(browser.browserType().name()==='firefox'&&!env.TURN_SECRET_FILE&&!env.RTC_LISTEN_IP&&!env.RTC_ANNOUNCED_IP){
   const address=Object.values(networkInterfaces()).flat().find(row=>row?.family==='IPv4'&&!row.internal)?.address;
   if(address){
    process.env.RTC_LISTEN_IP=address;
    process.env.RTC_ANNOUNCED_IP=address;
   }
  }
  const port=await freePort();
  app=await start({port,rtcPort:await freeRtcBase(1)});
  await startWorker();
  const base='http://127.0.0.1:'+port;
  const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
  const project=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).id;
  const room='caption-'+randomUUID();
  let session:string;
  async function post(path:string,body:unknown){
   const response=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+secret},body:JSON.stringify(body)});
   expect(response.ok).toBe(true);
   return response.json();
  }
  async function join(subject:string,role:string,actions:string[]=['publish_audio','subscribe','use_captions']){
   const grantRequest=role==='host'?{room,subject,role,actions,display_name:subject+' Example',caption_title:'Caption workshop',meeting_type:'open'}:{room,subject,role,actions,display_name:subject+' Example',caption_title:'Caption workshop'};
   const grant=await post('/v1/grants',grantRequest);
   session=grant.session;
   const context=await browser.newContext();contexts.push(context);
   const page=await context.newPage();pages.push(page);
   await page.goto(demoOrigin);
   await page.evaluate(async grant=>{
    const w=window as any;const call=w.finch;
    w.captionEvents=[];
    call.onCaption=(event:CaptionEvent)=>w.captionEvents.push(event);
    await call.connect(grant.signal);await call.join(grant);
   },{...grant,signal:base.replace('http:','ws:')+'/signal'});
   return page;
  }
  const usage=()=>openStore().call<{caption_audio_samples:string;watermarks:{leg_type:string}[]}>('usage-evidence',{project,session});
  return {standIn,room,post,join,usage,close,startWorker,stopWorker,store:app.store};
 }catch(error){await close();throw error;}
}

const toggle=(page:Page,enabled:boolean)=>page.evaluate(enabled=>(window as any).finch.toggleCaptions(enabled),enabled);
const state=(page:Page):Promise<CaptionsState>=>page.evaluate(()=>(window as any).finch.captions);
const events=(page:Page):Promise<CaptionEvent[]>=>page.evaluate(()=>(window as any).captionEvents);
const packets=(page:Page)=>page.evaluate(async()=>{
 const rows=await (window as any).finch.inboundStats();
 return rows.filter((row:any)=>row.kind==='audio').reduce((n:number,row:any)=>n+Number(row.packetsReceived??0),0);
});
async function publish(page:Page){
 await page.evaluate(async encoded=>{
  const context=new AudioContext();
  await context.resume();
  const decoded=await context.decodeAudioData(Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0)).buffer);
  const clip=context.createBuffer(decoded.numberOfChannels,Math.min(decoded.length,Math.round(context.sampleRate*3.5)),context.sampleRate);
  for(let channel=0;channel<decoded.numberOfChannels;channel++)clip.copyToChannel(decoded.getChannelData(channel).subarray(0,clip.length),channel);
  const output=context.createMediaStreamDestination();
  const w=window as any;
  let source:AudioBufferSourceNode|undefined;
  w.playSpeech=()=>{source=context.createBufferSource();source.buffer=clip;source.connect(output);source.start();};
  w.stopSpeech=()=>source?.stop();
  navigator.mediaDevices.getUserMedia=async()=>output.stream;
  await w.finch.publish('mic');
 },wav);
}
const play=(page:Page)=>page.evaluate(()=>(window as any).playSpeech());

test('caption subscribers receive attributed partials and finals and one processing leg per speaker',async({browser})=>{
 const f=await fixture(browser);
 try{
  const a=await f.join('Ada','host'),b=await f.join('Bilal','member'),c=await f.join('Casey','member');
  await publish(a);await publish(b);
  await toggle(a,true);await toggle(b,true);
  await expect.poll(async()=>Object.values((await state(a)).sources),{intervals:[50]}).toEqual(['ready','ready']);
  expect(f.standIn.audio).toEqual({samples:0,commits:0,connections:0});
  const before=await packets(c);
  await Promise.all([play(a),play(b)]);
  await expect.poll(()=>packets(c)).toBeGreaterThan(before);
  for(const page of [a,b]){
   await expect.poll(async()=>[...new Set((await state(page)).items.filter(e=>e.final).map(e=>e.subject))].sort(),{timeout:20000,intervals:[50]}).toEqual(['Ada','Bilal']);
   for(const subject of ['Ada','Bilal']){
    const texts=(await events(page)).flatMap(e=>e.type==='text'&&e.caption.subject===subject?[e.caption]:[]);
    const partial=texts.find(row=>!row.final)!;
    expect(partial).toMatchObject({text:'The morning train',displayName:subject+' Example'});
    expect(texts.some(row=>row.id===partial.id&&row.final&&row.text==='The morning train leaves at seven.')).toBe(true);
    expect((await state(page)).items.some(row=>row.id===partial.id&&!row.final)).toBe(false);
   }
  }
  expect(f.standIn.hints).toEqual(expect.arrayContaining([
   expect.objectContaining({title:'Caption workshop',names:['Ada Example','Bilal Example','Casey Example'],vocabulary_version:'frappe-v1'}),
   expect.objectContaining({title:'Caption workshop',names:['Bilal Example','Ada Example','Casey Example'],vocabulary_version:'frappe-v1'}),
  ]));
  expect(await events(c)).toEqual([]);
  await toggle(a,false);expect(f.standIn.active()).toBe(2);await toggle(b,false);
  await expect.poll(()=>f.standIn.active(),{intervals:[50]}).toBe(0);
  await expect.poll(async()=>Number((await f.usage()).caption_audio_samples),{timeout:15000,intervals:[50]}).toBe(f.standIn.audio.samples);
  expect(f.standIn.audio.samples).toBeGreaterThan(0);
  expect((await f.usage()).watermarks.filter(r=>r.leg_type==='caption')).toHaveLength(2);
 }finally{await f.close();}
});

test('phrase captions without drafts arrive as finals without a realtime session',async({browser})=>{
 const f=await fixture(browser,'phrases','0');
 try{
  const a=await f.join('Ada','host'),b=await f.join('Bilal','member');
  await publish(b);
  await toggle(a,true);
  await expect.poll(async()=>Object.values((await state(a)).sources),{intervals:[50]}).toEqual(['ready']);
  await play(b);
  await expect.poll(async()=>(await state(a)).items.length,{timeout:20000,intervals:[50]}).toBeGreaterThan(0);
  const texts=(await events(a)).flatMap(e=>e.type==='text'?[e.caption]:[]);
  expect(texts[0]).toMatchObject({subject:'Bilal',final:true,text:'The morning train leaves at seven.'});
  expect(texts.every(row=>row.final)).toBe(true);
  expect(f.standIn.audio.connections).toBe(0);
  await toggle(a,false);
  await expect.poll(async()=>Number((await f.usage()).caption_audio_samples),{timeout:15000,intervals:[50]})
   .toBe(Math.round(f.standIn.uploads.reduce((sum,{seconds})=>sum+seconds*24000,0)));
 }finally{await f.close();}
});

test('a captioned phrase fills the transcript of the audio it came from',async({browser})=>{
 const f=await fixture(browser,'phrases');
 try{
  const calls:{action:string;body:any;state?:string}[]=[],call=f.store.call.bind(f.store);
  f.store.call=async(action:string,body:any)=>{
   const result:any=await call(action,body);
   if(action.startsWith('transcription-'))calls.push({action,body,state:result?.state});
   return result;
  };
  const a=await f.join('Ada','host',['publish_audio','subscribe','use_captions','capture_transcription']),b=await f.join('Bilal','member');
  await publish(b);
  await toggle(a,true);
  await expect.poll(async()=>Object.values((await state(a)).sources),{intervals:[50]}).toEqual(['ready']);
  await a.evaluate(()=>(window as any).finch.toggleTranscription(true));
  await play(b);
  const filled=()=>calls.find(({action})=>action==='transcription-captioned');
  const finals=async()=>(await events(a)).flatMap(e=>e.type==='text'?[e.caption.final]:[]);
  await expect.poll(finals,{timeout:15000,intervals:[50]}).toContain(true);
  expect((await finals())[0]).toBe(false);
  await b.waitForTimeout(2500);
  await play(b);
  await expect.poll(()=>filled()?.body.text,{timeout:20000,intervals:[50]}).toBe('The morning train leaves at seven.');
  const stored=calls.find(({action,body})=>action==='transcription-append'&&body.source===filled()!.body.source)!;
  expect(stored.body.speaker_name).toBe('Bilal Example');
  expect(filled()!.state).toBe('capturing');
  await a.evaluate(()=>(window as any).finch.toggleTranscription(false));
 }finally{await f.close();}
});

for(const mode of ['live','phrases'])test(`words around a mute are captioned without reconnecting in ${mode} mode`,async({browser})=>{
 const f=await fixture(browser,mode);
 try{
  const a=await f.join('Ada','host'),b=await f.join('Bilal','member');
  await publish(b);
  await toggle(a,true);
  await expect.poll(async()=>Object.values((await state(a)).sources),{intervals:[50]}).toEqual(['ready']);
  await play(b);
  await b.waitForTimeout(1500);
  await b.evaluate(()=>(window as any).finch.setMuted('mic',true));
  await expect.poll(async()=>(await state(a)).items.filter(item=>item.final).map(item=>item.text),{timeout:4500,intervals:[50]})
   .toEqual(['The morning train leaves at seven.']);
  await b.waitForTimeout(6000);
  expect(Object.values((await state(a)).sources)).toEqual(['ready']);
  expect((await state(a)).items).toHaveLength(1);
  expect(f.standIn.active()).toBe(0);
  await b.evaluate(()=>(window as any).finch.setMuted('mic',false));
  await play(b);
  await expect.poll(async()=>(await state(a)).items.filter(item=>item.final).map(item=>item.text),{timeout:7000,intervals:[50]})
   .toEqual(['The morning train leaves at seven.','The morning train leaves at seven.']);
  expect((await events(a)).filter(e=>e.type==='status').map(e=>e.status).filter(status=>status!=='connecting')).toEqual(['ready']);
  expect((await events(a)).findLast(e=>e.type==='status')).toMatchObject({status:'ready'});
 }finally{await f.close();}
});

test('capacity and disconnect report status without interrupting media, then processing reconnects',async({browser})=>{
 const f=await fixture(browser);
 try{
  const a=await f.join('Ada','host'),b=await f.join('Bilal','member'),c=await f.join('Casey','member');
  f.standIn.mode('capacity');
  await publish(a);await publish(b);await toggle(a,true);await toggle(b,true);
  await expect.poll(async()=>Object.values((await state(a)).sources),{intervals:[50]}).toEqual(['ready','ready']);
  await Promise.all([play(a),play(b)]);
  await expect.poll(async()=>new Set((await events(a)).flatMap(e=>e.type==='status'&&e.status==='capacity'?[e.producerId]:[])).size,{timeout:10000,intervals:[50]}).toBe(2);
  await expect.poll(()=>packets(c)).toBeGreaterThan(0);
  f.standIn.mode('ready');
  await Promise.all([play(a),play(b)]);
  await expect.poll(()=>f.standIn.active(),{timeout:10000,intervals:[50]}).toBe(2);
  f.standIn.mode('disconnect');
  await expect.poll(async()=>Object.values((await state(b)).sources),{intervals:[50]}).toEqual(['unavailable','unavailable']);
  f.standIn.mode('ready');
  await expect.poll(async()=>Object.values((await state(b)).sources),{timeout:10000,intervals:[50]}).toEqual(['ready','ready']);
  await Promise.all([play(a),play(b)]);
  await expect.poll(async()=>(await state(a)).items.some(item=>!item.final)).toBe(true);
  const oldIds=new Set((await state(a)).items.map(item=>item.id));
  const beforeKill=await packets(c);
  const killed=performance.now();
  await f.stopWorker('SIGKILL');
  await expect.poll(async()=>Object.values((await state(b)).sources),{intervals:[50]}).toEqual(['unavailable','unavailable']);
  const statusMs=Math.round(performance.now()-killed);
  await expect.poll(()=>packets(c)).toBeGreaterThan(beforeKill);
  await Promise.all([a,b].map(page=>page.evaluate(()=>(window as any).stopSpeech())));
  await expect.poll(()=>f.standIn.active(),{intervals:[50]}).toBe(0);
  const samplesBeforeRestart=f.standIn.audio.samples;
  await f.startWorker();
  await expect.poll(async()=>Object.values((await state(b)).sources),{timeout:10000,intervals:[50]}).toEqual(['ready','ready']);
  const readyMs=Math.round(performance.now()-killed);
  expect(f.standIn.audio.samples).toBe(samplesBeforeRestart);
  await play(a);
  await expect.poll(async()=>(await state(b)).items.some(item=>item.final&&!oldIds.has(item.id)),{timeout:20000,intervals:[50]}).toBe(true);
  console.log(JSON.stringify({workerKill:{statusMs,readyMs,finalMs:Math.round(performance.now()-killed)}}));
  expect(await events(c)).toEqual([]);
  await a.evaluate(()=>(window as any).finch.unpublish('mic'));
  await expect.poll(()=>f.standIn.active(),{intervals:[50]}).toBe(0);
 }finally{await f.close();}
});

test('caption access is explicit, demotion clears a subscription and encrypted policy is fixed',async({browser})=>{
 const f=await fixture(browser);
 try{
  const a=await f.join('Ada','host'),b=await f.join('Bilal','cohost'),c=await f.join('Casey','member',['subscribe']);
  await publish(a);await toggle(b,true);
  expect(await c.evaluate(async()=>{
   try{await (window as any).finch.toggleCaptions(true);}catch(error){return (error as {code:string}).code;}
  })).toEqual('action_denied');
  await a.evaluate(()=>(window as any).finch.setRole('Bilal','member'));
  await expect.poll(async()=>(await state(b)).enabled).toBe(false);
  await expect.poll(()=>f.standIn.active(),{intervals:[50]}).toBe(0);
  await toggle(a,true);await toggle(b,true);
  expect((await state(b)).enabled).toBe(true);
  await a.evaluate(()=>(window as any).finch.moderateParticipant('Bilal','remove_participant'));
  expect((await state(b)).enabled).toBe(false);
  const call=f.store.call.bind(f.store);
  f.store.call=(async<T>(method:string,body:unknown,observe?:(timing:{elapsedMs:number;serverTiming:string|null})=>void)=>{
   const result=await call<unknown>(method,body,observe);
   return (method==='admit'&&typeof result==='object'&&result!==null&&'subject'in result&&result.subject==='Encrypted'?{...result,e2ee_required:true}:result) as T;
  }) as typeof f.store.call;
  const grant=await f.post('/v1/grants',{room:f.room+'-encrypted',subject:'Encrypted',actions:['use_captions']});
  const encrypted=await c.evaluate(async grant=>{
   const call=(window as any).finch;
   const url=call.signalingUrl;
   await call.leave();await call.connect(url);await call.join(grant);
   try{await call.toggleCaptions(true);}catch(error){return (error as {code:string}).code;}
  },grant);
  expect(encrypted).toBe('captions_encrypted');
  await tick();
  expect((await events(c)).filter(e=>e.type==='text')).toEqual([]);
 }finally{await f.close();}
});
