import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium,expect,type Browser,type Page} from '@playwright/test';

const root=resolve('.dev/suite-pilot');
const {url,accounts:original}=JSON.parse(readFileSync(root+'/private/accounts.json','utf8'));
const accounts=Object.entries({...original,...JSON.parse(readFileSync(root+'/private/group-accounts.json','utf8'))});
const output=resolve(process.env.RECORDING_OUTPUT??'.dev/recording-pilot-proof');
mkdirSync(output,{recursive:true});
const speech=readFileSync('tests/fixtures/captions/english.wav').toString('base64');
const pages:Page[]=[],browsers:Browser[]=[];
async function join(i:number){
 const browser=await chromium.launch({args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required']});
 browsers.push(browser);
 const page=await (await browser.newContext()).newPage();
 pages.push(page);
 await page.addInitScript(({speech})=>{
  Object.assign(globalThis,{__name:(fn:unknown)=>fn});
  const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia=async options=>{
   if(!options?.audio||options.video)return original(options);
   const audio=new AudioContext();
   const samples=await audio.decodeAudioData(Uint8Array.from(atob(speech),c=>c.charCodeAt(0)).buffer);
   const dest=audio.createMediaStreamDestination();
   const play=audio.createBufferSource();
   play.buffer=samples;
   play.loop=true;
   play.connect(dest);
   await audio.resume();
   play.start();
   return dest.stream;
  };
  navigator.mediaDevices.getDisplayMedia=async()=>{
   const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
   const context=canvas.getContext('2d')!;
   let frame=0;
   const paint=()=>{
    context.fillStyle=frame++%2?'#fb0':'#f90';context.fillRect(0,0,640,360);
    context.font='42px system-ui';context.fillStyle='#202035';context.fillText('Shared Stage fixture',65,170);
   };
   paint();
   const timer=setInterval(paint,100);
   const stream=canvas.captureStream(15);
   stream.getVideoTracks()[0].addEventListener('ended',()=>clearInterval(timer),{once:true});
   return stream;
  };
 },{speech});
 const [user,password]=accounts[i];
 await page.goto(url);
 await page.locator('#login_email').fill(user);
 await page.locator('#login_password').fill(String(password));
 await page.getByRole('button',{name:'Continue',exact:true}).click();
 await page.getByRole('button',{name:'Join',exact:true}).click({timeout:20000});
 await page.getByRole('button',{name:'Enable camera',exact:true}).click({timeout:20000});
 await expect(page.getByRole('button',{name:'Disable camera',exact:true})).toBeEnabled();
 return page;
}
function delivery(after:number){
 return JSON.parse(execFileSync('.dev/control-bench/env/bin/python',['scripts/inspect-pilot-recording.py',String(after)],
  {encoding:'utf8',env:{...process.env,PYTHONPATH:[root+'/source',resolve('.dev/suite-adapter/python-deps'),resolve('.dev/control-bench/apps/frappe')].join(':')}}));
}
const content=(id:string)=>new URL('/api/method/suite.drive.api.files.get_file_content?entity_name='+id,url).href;
try{
 const host=await join(0), speaker=await join(1), late=await join(2);
 const open=host.getByRole('button',{name:'Record or transcribe',exact:true});
 await expect(speaker.getByRole('button',{name:'Record or transcribe',exact:true})).toHaveCount(0);
 await open.click();
 const video=host.getByRole('checkbox',{name:'Record video'}), transcription=host.getByRole('checkbox',{name:'Transcribe speech'});
 await expect(video).toBeChecked();
 await expect(transcription).not.toBeChecked();
 await video.uncheck();
 await expect(host.getByRole('button',{name:'Start capture'})).toBeDisabled();
 await video.check();
 await transcription.check();
 const after=Date.now()-1000;
 await host.getByRole('button',{name:'Start capture'}).click();
 for(const page of pages)await expect(page.getByText('This meeting is being recorded and transcribed',{exact:true})).toBeVisible();
 const start=performance.now();
 await speaker.getByRole('button',{name:'Enable microphone',exact:true}).click();
 await delay(8000);
 await late.getByRole('button',{name:'Share screen',exact:true}).click();
 await expect(late.getByRole('button',{name:'Stop sharing',exact:true})).toBeVisible();
 await delay(Math.max(0,30_000-(performance.now()-start)));
 await host.getByRole('status').filter({hasText:/^Recording and transcription \d/}).click();
 await expect(open).toBeVisible();
 const duration=(performance.now()-start)/1000;
 let result:any;
 await expect.poll(()=>{result=delivery(after);return Boolean(result?.video&&result?.transcript);},{timeout:180_000}).toBe(true);
 assert.equal(result.outcome,'complete');
 assert.equal(result.both_in_owner_folder,true);
 assert.equal(result.queued_video,1);
 assert.equal(result.queued_transcript,1);
 const videoResponse=await host.request.get(content(result.video));
 const transcriptResponse=await host.request.get(content(result.transcript));
 assert.ok(videoResponse.ok()&&transcriptResponse.ok());
 assert.equal((await speaker.request.get(content(result.video))).ok(),false);
 assert.equal((await speaker.request.get(content(result.transcript))).ok(),false);
 const path=output+'/Recording.mp4';
 writeFileSync(path,await videoResponse.body());
 const transcriptText=await transcriptResponse.text();
 assert.match(transcriptText,/train|station|jacket|water/i);
 writeFileSync(output+'/Original-Transcript.txt',transcriptText);
 const drive=await host.context().newPage();
 await drive.goto(new URL('/drive/d/'+result.folder,url).href);
 for(const file of ['Recording.mp4','Original Transcript.txt'])await expect(drive.getByText(file.slice(0,file.lastIndexOf('.')),{exact:true}).first()).toBeVisible({timeout:20000});
 await drive.screenshot({path:output+'/drive-folder.png'});
 const probe=JSON.parse(execFileSync('.dev/captions/bin/ffprobe',['-v','error','-show_entries',
  'stream=codec_name,width,height,r_frame_rate:format=duration,size','-of','json',path],{encoding:'utf8'}));
 assert.equal(probe.streams[0].codec_name,'h264');
 assert.equal(probe.streams[1].codec_name,'aac');
 assert.ok(Math.abs(Number(probe.format.duration)-duration)<2,'pilot MP4 duration outside tolerance');
 const decoded=execFileSync('.dev/captions/bin/ffmpeg',['-v','error','-ss','4','-i',path,'-vn','-t','4',
  '-f','s16le','-ac','1','-ar','8000','-']);
 let peak=0;for(let i=0;i<decoded.length;i+=2)peak=Math.max(peak,Math.abs(decoded.readInt16LE(i)));
 assert.ok(peak>1000,'decoded pilot speech is silent');
 const sharedPixel=execFileSync('.dev/captions/bin/ffmpeg',['-v','error','-ss','20','-i',path,'-frames:v','1',
  '-vf','crop=32:32:400:200,scale=1:1','-f','rawvideo','-pix_fmt','rgb24','-']);
 assert.ok(sharedPixel[0]>200&&sharedPixel[2]<50,'decoded pilot screen does not match the fixture');
 console.log(JSON.stringify({participants:3,probe,both_in_owner_folder:true,attendee_denied:true,queued_emails:2,decoded_audio_peak:peak,screen_rgb:[...sharedPixel]}));
}finally{
 for(const page of pages)await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:1500}).catch(()=>{});
 await Promise.all(browsers.map(browser=>browser.close()));
}
