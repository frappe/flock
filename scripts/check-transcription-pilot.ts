import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {chromium,firefox,expect,type Browser,type Page} from '@playwright/test';

const root=resolve('.dev/suite-pilot');
const {url,accounts:original}=JSON.parse(readFileSync(root+'/private/accounts.json','utf8'));
const accounts=Object.entries({...original,...JSON.parse(readFileSync(root+'/private/group-accounts.json','utf8'))});
const fixture=resolve('tests/fixtures/captions/english.wav');
const clip=resolve(process.env.TRANSCRIPTION_SPEECH_CLIP??fixture);
const artifact=resolve('.dev/evidence/transcription-artifacts');
const label=process.env.TRANSCRIPTION_LABEL??'stand-in';
const real=label!=='stand-in';
const latency=process.env.TRANSCRIPTION_CAPTION_LATENCY;
const key=readFileSync(root+'/data/processing-workers/transcription','utf8').trim();
const pages:Page[]=[];
const workerId=randomUUID().replaceAll('-','');
const standIn=['The first speaker started the meeting.','The second speaker answered.'];
const selected=process.env.PILOT_BROWSER==='firefox'?firefox:chromium;
const browser=await selected.launch({headless:true});
let standInFailed=false;
async function control(action:string,body:Record<string,unknown>={}){
 const response=await fetch('http://127.0.0.1:18084/internal/v1/transcription-'+action,{
  method:'POST',headers:{authorization:'Bearer '+key,'x-flock-protocol':'1','content-type':'application/json'},
  body:JSON.stringify({...body,pool:'transcription',worker:workerId}),signal:AbortSignal.timeout(5000),
 });
 if(!response.ok)throw Error('Stand-in control rejected '+action);
 return response.json();
}
async function join(browser:Browser,index:number){
 const context=await browser.newContext();
 if(index<2)await context.addInitScript(({wave})=>{
  const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia=async constraints=>{
   if(!constraints?.audio||constraints.video)return original(constraints);
   const audio=new AudioContext();
   const input=Uint8Array.from(atob(wave),c=>c.charCodeAt(0));
   const buffer=await audio.decodeAudioData(input.buffer);
   const output=audio.createMediaStreamDestination();
   const source=audio.createBufferSource();
   source.buffer=buffer;
   source.connect(output);
   await audio.resume();
   source.start(audio.currentTime+0.7);
   return output.stream;
  };
 },{wave:readFileSync(real?clip:fixture).toString('base64')});
 const page=await context.newPage();pages.push(page);
 const [user,password]=accounts[index];
 await page.goto(url);
 await page.locator('#login_email').fill(user);
 await page.locator('#login_password').fill(String(password));
 await page.getByRole('button',{name:'Continue',exact:true}).click();
 await page.getByRole('button',{name:'Join',exact:true}).click({timeout:20000});
 await expect(page.getByRole('button',{name:'Enable microphone',exact:true})).toBeEnabled({timeout:20000});
 return page;
}
function readJob(after:number){
 return JSON.parse(execFileSync('.dev/control-bench/env/bin/python',['scripts/inspect-pilot-transcription.py',String(after)],{
  encoding:'utf8',env:{...process.env,PYTHONPATH:[root+'/source',resolve('.dev/suite-adapter/python-deps'),resolve('.dev/control-bench/apps/frappe')].join(':')},
 }));
}
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const notice='This meeting is being transcribed';
const words=(value:string)=>value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}]+)*/gu)??[];
function distance(reference:string[],actual:string[]){
 let previous=Array.from({length:actual.length+1},(_,i)=>i);
 for(const [i,word] of reference.entries()){
  const next=[i+1];
  for(const [j,value] of actual.entries())next.push(Math.min(next[j]+1,previous[j+1]+1,previous[j]+Number(word!==value)));
  previous=next;
 }
 return previous[actual.length];
}

async function captionDelay(host:Page){
 const panel=host.getByRole('region',{name:'Live captions'});
 await host.getByRole('button',{name:'Turn on captions',exact:true}).click();
 const started=Date.now();
 await host.getByRole('button',{name:'Enable microphone',exact:true}).click();
 await expect(panel.locator('[data-final="true"]').first()).toBeVisible({timeout:30000});
 const milliseconds=Date.now()-started;
 await host.getByRole('button',{name:'Mute microphone',exact:true}).click();
 console.log(JSON.stringify({caption_start_to_first_final_ms:milliseconds,scenario:latency}));
}
try{
 const host=await join(browser,0);
 if(latency==='baseline'){
  await captionDelay(host);
 }else{
 const speaker=real?host:await join(browser,1);
 if(!real)await expect(speaker.getByRole('button',{name:'Start transcription'})).toHaveCount(0);
 const after=Date.now()-1000;
 await host.getByRole('button',{name:'Start transcription'}).click();
 await expect(host.getByText(notice,{exact:true})).toBeVisible();
 if(!real)await expect(speaker.getByText(notice,{exact:true})).toBeVisible();
 const late=real?undefined:await join(browser,2);
 if(late)await expect(late.getByText(notice,{exact:true})).toBeVisible();
 await host.getByRole('button',{name:'Enable microphone',exact:true}).click();
 await wait(real?9500:6500);
 await host.getByRole('button',{name:'Mute microphone',exact:true}).click();
 if(latency==='concurrent'){
  for(let replay=0;replay<3;replay++){
   await host.getByRole('button',{name:'Enable microphone',exact:true}).click();
   await wait(8500);
   await host.getByRole('button',{name:'Mute microphone',exact:true}).click();
  }
 }
 if(!real){
  await speaker.getByRole('button',{name:'Enable microphone',exact:true}).click();
  await wait(6500);
  await speaker.getByRole('button',{name:'Mute microphone',exact:true}).click();
 }
 await host.getByText(/^Transcription \d/).click();
 await expect(host.getByText(notice,{exact:true})).toHaveCount(0);
 if(latency==='concurrent')await captionDelay(host);
 if(!real){
  const job=await control('claim');
  expect(job?.work.sources.length).toBeGreaterThanOrEqual(2);
  const {run,attempt,credential}=job;
  const fence={run,attempt,credential};
  const speakers=new Map<string,string>();
  for(const source of job.work.sources){
   const retrieved=await control('source/'+source.source_id,fence);
   expect(Buffer.from(retrieved.pcm,'hex').length).toBe(source.size);
   if(!speakers.has(source.speaker_id))speakers.set(source.speaker_id,standIn[speakers.size]);
   await control('checkpoint',{...fence,source:source.source_id,text:speakers.get(source.speaker_id),transcribed:true});
  }
  expect(speakers.size).toBe(2);
  expect((await control('finish',fence)).state).toBe('complete');
 }
 let delivery:{artifact:string;status:string;owner_email_queued:boolean}|undefined;
 await expect.poll(()=>{delivery=readJob(after);return delivery?.status;},{timeout:60000}).toMatch(/^(Ready|Partial)$/);
 expect(delivery!.owner_email_queued).toBe(true);
 const download='/api/method/suite.drive.api.files.get_file_content?entity_name='+delivery!.artifact;
 const content=await host.request.get(new URL(download,url).href);
 expect(content.ok()).toBe(true);
 const text=await content.text();
 if(!real){
  const first=text.split('\n').find(line=>line.includes(standIn[0]));
  const second=text.split('\n').find(line=>line.includes(standIn[1]));
  expect(first).toBeTruthy();expect(second).toBeTruthy();
  expect(text.indexOf(standIn[0])).toBeLessThan(text.indexOf(standIn[1]));
  expect(first!.split('] ')[1].split(':')[0]).not.toBe(second!.split('] ')[1].split(':')[0]);
  expect((await speaker.request.get(new URL(download,url).href)).ok()).toBe(false);
 }else{
  writeFileSync(artifact+'/Original Transcript-'+label+'.txt',text);
  const drive=await host.context().newPage();
  await drive.goto(new URL('/drive/f/'+delivery!.artifact,url).href);
  await expect(drive.getByText('Original Transcript.txt',{exact:true}).first()).toBeVisible({timeout:15000});
  await drive.screenshot({path:artifact+'/drive-'+label+'.png'});
  if(label==='english'){
   const reference='The morning train leaves the station at seven. Please bring a warm jacket and a bottle of water.';
   const spoken=text.split('\n').filter(line=>/^\[[\d:]+ - [\d:]+\] [^[]/.test(line)).map(line=>line.split('] ')[1].split(': ').slice(1).join(': ')).join(' ');
   const expected=words(reference),errors=distance(expected,words(spoken));
   console.log(JSON.stringify({word_errors:errors,reference_words:expected.length,wer:errors/expected.length}));
  }
 }
 console.log(JSON.stringify({browser:selected.name(),label,participants:pages.length,status:delivery!.status,owner_email_queued:true,drive_download:true}));
 }
}catch(error){
 standInFailed=true;
 console.error(error instanceof Error?error.message:'Transcription proof failed');
}finally{
 for(const page of pages)await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:1500}).catch(()=>{});
 await browser.close();
}
if(standInFailed)process.exitCode=1;
