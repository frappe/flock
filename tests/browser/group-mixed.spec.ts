import {demoOrigin,turnUdpUrl} from './stack-urls';
import {test,expect,type Page} from '@playwright/test';
import {spawn,execFileSync,type ChildProcess} from 'node:child_process';
import {readFileSync,mkdtempSync,mkdirSync,symlinkSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {observeReceiveEpochs,sampleInbound} from './progress';
import {groupNetwork,observeGroupTiming,speakerEnergy,cameraPixels} from './group-network';
import {writeTone} from '../../tests/fixtures/suite-adapter/decoded-media';

for(const nativePublisherCount of [0,14])test(`25 participants decode media with ${nativePublisherCount?4:3} browsers, ${nativePublisherCount} native publishers and ${nativePublisherCount?7:22} native receivers`,async({browser})=>{
 test.setTimeout(300000);
 const realBrowserCount=nativePublisherCount?4:3,receiverCount=25-realBrowserCount-nativePublisherCount;let network:Awaited<ReturnType<typeof groupNetwork>>|undefined;
 test.skip(!existsSync('.dev/scale-batch-2/receivers')||!existsSync('.dev/scale-batch-6/inputs.json'),'Native qualification needs .dev/scale-batch-2/receivers and .dev/scale-batch-6/inputs.json');
 const root=mkdtempSync(resolve('.dev/mixed-media-test-')),data=root+'/data',captures=root+'/captures';mkdirSync(data);mkdirSync(captures);
 for(const name of ['fleet-secret','turn-secret','credentials.json','backend-alpha.json'])symlinkSync(resolve('.dev/data',name),data+'/'+name);
 const printed=new Set<ChildProcess>();
 const childStarted=new Map<ChildProcess,number>();
 const children:ChildProcess[]=[],outputs=new Map<ChildProcess,string>(),exits=new Map<ChildProcess,Promise<any>>();
 function child(program:string,args:string[],env=process.env){
  console.log('GROUP_CHILD_COMMAND',JSON.stringify({program,args}));
  const c=spawn(program,args,{env,stdio:['pipe','pipe','pipe']});children.push(c);childStarted.set(c,Date.now());outputs.set(c,'');
  c.stdout!.on('data',s=>outputs.set(c,outputs.get(c)+s));c.stderr!.on('data',s=>outputs.set(c,outputs.get(c)+s));
  exits.set(c,once(c,'close'));return c;
 }
 const host=child('node_modules/.bin/tsx',['tests/load/group-host.ts'],{...process.env,FLOCK_DATA_DIR:data,TURN_SECRET_FILE:resolve('.dev/data/turn-secret'),TURN_URLS:turnUdpUrl});
 const contexts=[];const pages:Page[]=[];const room='ordinary-'+randomUUID();const joins:number[]=[];
 try{
  await expect.poll(()=>outputs.get(host),{timeout:15000}).toContain('GROUP_HOST_READY');
  const hostPid=JSON.parse(outputs.get(host)!.split('GROUP_HOST_READY ')[1].split('\n')[0]).pid;
  const cpu=()=>[String(hostPid),...readFileSync(`/proc/${hostPid}/task/${hostPid}/children`,'utf8').trim().split(/\s+/)].flatMap(pid=>{if(!pid)return [];const f=readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ');return [{pid,ticks:Number(f[11])+Number(f[12])}];});
  const cpuBefore=cpu(),cpuAt=Date.now();
  const tone=root+'/tone.wav';writeTone(tone);
  const sourceBrowser=await browser.browserType().launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--use-file-for-fake-audio-capture='+tone]});
  try{
   for(let i=0;i<realBrowserCount;i++){
    const context=await sourceBrowser.newContext({viewport:{width:1600,height:1400}});contexts.push(context);await observeReceiveEpochs(context);await observeGroupTiming(context);
    const p=await context.newPage();pages.push(p);if(nativePublisherCount&&i===3)network=await groupNetwork(p);
    await p.route('**/config',r=>r.fulfill({json:{signaling:'ws://127.0.0.1:7898/signal'}}));
    await p.route('**/join-token',async r=>{const response=await fetch('http://127.0.0.1:7898/grant',{method:'POST',body:r.request().postData()});const grant=await response.json();await r.fulfill({status:response.status,json:{...grant,initialReceiverDemand:{revision:1,visible:[],pins:[]}}});});
    await p.addInitScript(()=>{
     const native=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
     navigator.mediaDevices.getUserMedia=c=>native(c?.video?{video:{width:640,height:360,frameRate:15}}:c);
     navigator.mediaDevices.getDisplayMedia=async()=>{const c=document.createElement('canvas');c.width=640;c.height=360;const x=c.getContext('2d')!;let frame=0;const timer=setInterval(()=>{x.fillStyle=frame++%2?'#f06':'#06f';x.fillRect(0,0,640,360);x.fillStyle='#fff';x.fillRect(frame%500,100,100,100);},100);const stream=c.captureStream(10);stream.getVideoTracks()[0].addEventListener('ended',()=>clearInterval(timer));return stream;};
    });
    await p.goto(demoOrigin);await p.locator('#room').fill(room);await p.locator('#subject').fill('browser-'+i);
    await p.evaluate(()=>{const w=window as any,join=w.finch.join.bind(w.finch);w.finch.join=async(...args:any[])=>{w.groupJoinedAt=undefined;await join(...args);w.groupJoinedAt=Date.now();};});
    const at=Date.now();await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined',{timeout:3000});await expect.poll(()=>p.evaluate(()=>(window as any).groupJoinedAt),{timeout:3000}).toBeTruthy();joins.push((await p.evaluate(()=>(window as any).groupJoinedAt))-at);expect(joins.at(-1)).toBeLessThan(3000);
    if(!nativePublisherCount)await p.locator('#mic').click();if(i<3)await p.locator('#camera').click();
    if(i<3)await expect.poll(()=>p.evaluate(()=>{const t=(window as any).finch.localTracks();return !!t.camera;}),{timeout:5000}).toBe(true);
   }
   let publishers:ChildProcess|undefined;
   if(nativePublisherCount){
    const input=JSON.parse(readFileSync('.dev/scale-batch-6/inputs.json','utf8'));
    publishers=child('.dev/scale-batch-6/publishers',['-url','http://127.0.0.1:7898','-room',room,'-n',String(nativePublisherCount),'-screen-publishers','1','-q',input.q,'-h',input.h,'-f',input.f,'-screen',input.screen,'-audio',input.audio,'-hold','180s']);
    await expect.poll(()=>outputs.get(publishers!),{timeout:30000}).toContain('"publishersReady":'+nativePublisherCount);
   }else{
    await pages[0].locator('#screen').click();
    await expect.poll(()=>pages[0].evaluate(()=>!!(window as any).finch.localTracks().screen)).toBe(true);
   }
   for(const [i,p] of pages.entries())await expect.poll(()=>p.evaluate(()=>(window as any).finch.getPublications().filter((p:any)=>p.source==='camera').length),{timeout:10000}).toBe((i<3?2:3)+nativePublisherCount);
   for(const p of pages)await p.evaluate(async()=>{const c=(window as any).finch;const camera=c.getPublications().filter((p:any)=>p.source==='camera').slice(0,16);await c.setReceiverDemand(2,{visible:camera.map((p:any)=>({producerId:p.id,spatialLayer:0,temporalLayer:0}))});});
   const receivers=[];
   for(let i=0;i<receiverCount;i++){
    const directory=captures+'/'+i;mkdirSync(directory);
    receivers.push(child('.dev/scale-batch-2/receivers',['-url','http://127.0.0.1:7898','-room',room,'-subject-prefix','group-'+i,'-n','1','-burst','1','-warmup','3s','-hold',nativePublisherCount?'42s':'20s','-camera-layer','0','-capture-dir',directory]));
    await new Promise(r=>setTimeout(r,100));
   }
   await expect.poll(async()=>{const h=await(await fetch('http://127.0.0.1:7899/health')).json();return h.workers.reduce((n:number,w:any)=>n+w.participants,0);},{timeout:10000}).toBe(25);
   const steadyBefore=cpu(),steadyAt=Date.now();await pages[0].waitForTimeout(2000);const steadyCpu=cpu().map(r=>({pid:r.pid,percent:(r.ticks-(steadyBefore.find(b=>b.pid===r.pid)?.ticks??r.ticks))*1000/(Date.now()-steadyAt)}));
   const browserRows=[];
   for(const [receiver,p] of pages.entries()){
    const expectedVideo=nativePublisherCount?17:receiver===0?2:3;
    await expect.poll(async()=>(await sampleInbound(p)).filter((s:any)=>s.kind==='video'&&s.framesDecoded>0).length).toBe(expectedVideo);
    const before=await sampleInbound(p);await p.waitForTimeout(1000);const after=await sampleInbound(p);
    const audio=after.filter((s:any)=>s.kind==='audio'&&before.some((b:any)=>b.producerId===s.producerId&&s.totalAudioEnergy>b.totalAudioEnergy));
    const video=after.filter((s:any)=>s.kind==='video'&&before.some((b:any)=>b.producerId===s.producerId&&s.framesDecoded>b.framesDecoded));
    expect(audio).toHaveLength(nativePublisherCount?3:2);expect(video).toHaveLength(expectedVideo);const pixels=await cameraPixels(p,expectedVideo);for(const row of pixels){expect(row.width).toBeGreaterThan(0);expect(row.uniqueFrames).toBeGreaterThan(1);expect(row.paused).toBe(false);}browserRows.push({receiver,before,after,pixels});
   }
   let faults:any;
   const publisherSnapshot=()=>outputs.get(publishers!)!.split('\n').flatMap(line=>{try{return [JSON.parse(line)]}catch{return []}}).findLast(e=>e.nativePublisherStats)?.nativePublisherStats??[];
   let promotedId:string|undefined,retiredId:string|undefined,switchAt=0;
   if(nativePublisherCount){
    const target=pages[3],observer=pages[0],unaffectedBefore=await sampleInbound(observer),rejoinAt=Date.now();
    await target.locator('#leave').click();await target.locator('#join').click();await expect(target.locator('#status')).toHaveText('joined',{timeout:3000});
    await target.evaluate(async()=>{const c=(window as any).finch;await c.setReceiverDemand(2,{visible:c.getPublications().filter((p:any)=>p.source==='camera').slice(0,16).map((p:any)=>({producerId:p.id,spatialLayer:0,temporalLayer:0}))});});
    await expect.poll(async()=>(await sampleInbound(target)).filter((s:any)=>s.kind==='video'&&s.framesDecoded>0).length,{timeout:Math.max(1,10000-(Date.now()-rejoinAt))}).toBe(17);
    const rejoinMs=Date.now()-rejoinAt,dropAt=Date.now();network!.state.drop=true;await target.waitForTimeout(3000);network!.state.drop=false;
    expect(network!.state.droppedUp).toBeGreaterThan(0);expect(network!.state.droppedDown).toBeGreaterThan(0);
    await expect.poll(async()=>{const before=await sampleInbound(target);await target.waitForTimeout(1000);const after=await sampleInbound(target);return after.filter((a:any)=>before.some((b:any)=>a.producerId===b.producerId&&a.receiveEpoch===b.receiveEpoch&&(a.kind==='video'?a.framesDecoded>b.framesDecoded:a.totalAudioEnergy>b.totalAudioEnergy))).length;},{timeout:Math.max(1,10000-(Date.now()-dropAt)),intervals:[100]}).toBe(20);
    const recoveryMs=Date.now()-dropAt;expect(recoveryMs).toBeLessThan(10000);
    const unaffectedAfter=await sampleInbound(observer);for(const before of unaffectedBefore){const after=unaffectedAfter.find((a:any)=>a.producerId===before.producerId);expect(after.consumerId).toBe(before.consumerId);if(before.kind==='video')expect(after.framesDecoded).toBeGreaterThan(before.framesDecoded);else expect(after.totalAudioEnergy).toBeGreaterThan(before.totalAudioEnergy);}
    const sources=publisherSnapshot();retiredId=sources.find((s:any)=>s.source==='mic'&&s.publisher===0).id;promotedId=sources.find((s:any)=>s.source==='mic'&&s.publisher===3).id;
    switchAt=Date.now();publishers!.stdin!.write(JSON.stringify({Speaker:0,Active:false})+'\n'+JSON.stringify({Speaker:3,Active:true})+'\n');
    const switches=await Promise.all(pages.map(async(p,receiver)=>{await expect.poll(async()=>(await speakerEnergy(p,promotedId!))>0,{timeout:3000,intervals:[25]}).toBe(true);return {receiver,ms:Date.now()-switchAt};}));
    faults={rejoinMs,recoveryMs,switches,switchAt,promotedId,retiredId,traces:await Promise.all(pages.map(p=>p.evaluate(()=>(window as any).groupTrace))),network:network!.state};console.log('GROUP_MIXED_FAULT',JSON.stringify(faults));
   }
   const publisherEvents=publishers?outputs.get(publishers)!.split('\n').flatMap(line=>{try{return [JSON.parse(line)]}catch{return []}}):[];
   const nativeSources=publisherEvents.findLast(e=>e.nativePublisherStats)?.nativePublisherStats??[];
   const expectedAudio=nativePublisherCount?nativeSources.filter((p:any)=>p.source==='mic'&&(faults?[1,2,3]:[0,1,2]).includes(p.publisher)).map((p:any)=>p.id):[...new Set((await Promise.all(pages.map(p=>p.evaluate(()=>(window as any).finch.getPublications().filter((p:any)=>p.source==='mic').map((p:any)=>p.id))))).flat())];
   expect(expectedAudio).toHaveLength(3);
   const publisherAdmissions:number[]=[];let publisherAt=publishers?childStarted.get(publishers)!:0;
   for(const event of publisherEvents.filter(e=>e.publisherAdmitted!==undefined)){publisherAdmissions.push(event.at-publisherAt);publisherAt=event.at;}
   for(const ms of publisherAdmissions)expect(ms).toBeLessThan(3000);
   const nativeRows=[];
   const codes=await Promise.all(receivers.map(c=>exits.get(c)!));
   for(const [i,c] of receivers.entries()){
    printed.add(c);console.log('GROUP_NATIVE_RAW',i,outputs.get(c));expect(codes[i][0]).toBe(0);
    const decoded=JSON.parse(execFileSync('.dev/control-bench/env/bin/python',['scripts/verify-group-captures.py','--directory',captures+'/'+i,'--expected-audio',nativePublisherCount?'4':'3','--expected-video',String(nativePublisherCount?17:4),...(retiredId?['--retired-audio',retiredId]:[])],{encoding:'utf8'}));
    const events=outputs.get(c)!.split('\n').flatMap(line=>{try{return [JSON.parse(line)]}catch{return []}});
    const admission=events.find(e=>e.timings)?.timings;expect(admission.admittedMs).toBeLessThan(3000);
    expect(decoded.audio.flatMap((a:any)=>a.retired?[]:[a.file.slice(6,-7)]).sort((a:any,b:any)=>String(a).localeCompare(String(b)))).toEqual([...expectedAudio].sort((a,b)=>String(a).localeCompare(String(b))));
    const demanded=events.find(e=>e.requestedDemand).requestedDemand;
    expect(decoded.video.map((v:any)=>v.file.slice(6,-7)).sort((a:any,b:any)=>String(a).localeCompare(String(b)))).toEqual([...demanded.visible,...demanded.pins].map((v:any)=>v.producerId).sort((a:any,b:any)=>String(a).localeCompare(String(b))));
    const media=events.filter(e=>e.kind&&e.holdBytes!==undefined),video=media.find(e=>e.holdFps>0),seconds=video.holdFrames/video.holdFps;
    if(promotedId){const first=media.find(e=>e.producer===promotedId);expect(first.firstAt).toBeGreaterThanOrEqual(switchAt);expect(first.firstAt-switchAt).toBeLessThan(1000);console.log('GROUP_NATIVE_SWITCH',JSON.stringify({receiver:i,ms:first.firstAt-switchAt}));}
    nativeRows.push({receiver:i,admission,switchMs:promotedId?media.find(e=>e.producer===promotedId).firstAt-switchAt:undefined,bitrate:media.reduce((n:number,m:any)=>n+m.holdBytes*8/seconds,0),decoded});
    console.log('GROUP_NATIVE_DECODED',JSON.stringify(nativeRows.at(-1)));
   }
   if(faults){for(const row of faults.switches)expect(row.ms,`browser ${row.receiver} speaker switch`).toBeLessThan(1000);for(const trace of faults.traces)expect(trace.filter((e:any)=>e.at>=switchAt&&e.event==='receiverPolicy'&&e.producerId===retiredId&&e.selected)).toHaveLength(0);}
   console.log('GROUP_MIXED_RESULT',JSON.stringify({participants:25,realBrowsers:realBrowserCount,nativeReceivers:receiverCount,nativePublishers:nativePublisherCount,steadyCpu,faults,publisherAdmissions,nativeRows,joins,browserRows,cpu:cpu().map(r=>({pid:r.pid,percent:(r.ticks-(cpuBefore.find(b=>b.pid===r.pid)?.ticks??r.ticks))*1000/(Date.now()-cpuAt)}))}));
  }finally{await sourceBrowser.close();network?.close();}
 }finally{
  for(const c of [...children].reverse())if(c.exitCode===null&&c.signalCode===null){c.kill('SIGTERM');const timer=setTimeout(()=>c.kill('SIGKILL'),10000);await exits.get(c);clearTimeout(timer);}
  for(const c of children)console.log('GROUP_CHILD_EXIT',JSON.stringify(printed.has(c)?{code:c.exitCode,signal:c.signalCode}:{code:c.exitCode,signal:c.signalCode,output:outputs.get(c)}));
 }
});
