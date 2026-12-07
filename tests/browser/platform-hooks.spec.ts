import {test,expect} from '@playwright/test';
test('preview owns capture before joining and publishes the exact tracks',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 try {
  const a=await context.newPage(),b=await context.newPage(),room='preview-'+Date.now();
  for(const [page,subject] of [[a,'a'],[b,'b']] as const){await page.goto('http://127.0.0.1:7881');await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);}
  await a.bringToFront();
  const ids=await a.evaluate(async()=>{const w=window as any,c=w.finch;w.previewTracks=[await c.preview('camera'),await c.preview('mic')];return w.previewTracks.map((t:MediaStreamTrack)=>t.id);});
  expect(await a.evaluate(async()=> (await (window as any).finch.devices()).filter((d:MediaDeviceInfo)=>d.kind!=='audiooutput').every((d:MediaDeviceInfo)=>!!d.label))).toBe(true);
  for(const page of [a,b]){await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');}
  expect(await a.evaluate(async()=>{const c=(window as any).finch;return [await c.publishCamera(),await c.publishMic()].map(t=>t.id);})).toEqual(ids);
  await expect.poll(()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length)).toBe(2);
  await a.locator('#leave').click();
  await expect(a.locator('#status')).toHaveText('closed');
  expect(await a.evaluate(()=> (window as any).previewTracks.every((t:MediaStreamTrack)=>t.readyState==='ended'))).toBe(true);
  expect(await a.evaluate(async()=>{const c=(window as any).finch,t=await c.preview('camera');await c.releasePreview();return t.readyState;})).toBe('ended');
 }finally{await context.close();}
});

test('processor output is decoded remotely and detach restores the live raw camera',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 try{
  const a=await context.newPage(),b=await context.newPage(),room='processor-'+Date.now();
  let disconnect=()=>{},grants=0;
  await a.route('**/join-token',route=>{grants++;return route.continue();});
  await a.routeWebSocket('**/signal',socket=>{const server=socket.connectToServer();disconnect=()=>{void server.close({code:4008,reason:'Owned processor recovery test'});void socket.close({code:4008,reason:'Owned processor recovery test'});};});
  for(const [page,subject] of [[a,'a'],[b,'b']] as const){await page.goto('http://127.0.0.1:7881?recovery=1');await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);}
  await a.bringToFront();
  await a.evaluate(async()=>{const w=window as any,c=w.finch;w.raw=await c.preview('camera');await c.setProcessor('camera',async(raw:MediaStreamTrack)=>{
   w.raw=raw;w.processorCalls=(w.processorCalls??0)+1;const video=document.createElement('video');video.muted=true;video.srcObject=new MediaStream([raw]);await video.play();
   const canvas=document.createElement('canvas');canvas.width=320;canvas.height=240;const ctx=canvas.getContext('2d')!;
   const draw=()=>{ctx.filter='grayscale(1)';ctx.drawImage(video,0,0,320,240);};draw();const timer=setInterval(draw,33),track=canvas.captureStream(30).getVideoTracks()[0];w.processed=track;
   return {track,dispose(){clearInterval(timer);video.pause();video.srcObject=null;}};
  });});
  for(const page of [a,b]){await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');}
  expect(await a.evaluate(async()=> (await (window as any).finch.publishCamera()).id===(window as any).processed.id)).toBe(true);
  await expect.poll(()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()).some((s:any)=>s.kind==='video'&&s.framesDecoded>10))).toBe(true);
  const pixels=await b.evaluate(()=>{const video=[...document.querySelectorAll('video')].find(v=>!v.muted && v.videoWidth)!;const canvas=document.createElement('canvas');canvas.width=video.videoWidth;canvas.height=video.videoHeight;const ctx=canvas.getContext('2d')!;ctx.drawImage(video,0,0);const data=ctx.getImageData(0,0,canvas.width,canvas.height).data;let max=0,bright=0;for(let i=0;i<data.length;i+=4){max=Math.max(max,Math.abs(data[i]-data[i+1]),Math.abs(data[i+1]-data[i+2]));bright=Math.max(bright,data[i]);}return {max,bright};});
  expect(pixels.max).toBeLessThan(12);expect(pixels.bright).toBeGreaterThan(40);
  expect(await a.evaluate(async()=>{const w=window as any,c=w.finch;const old=w.raw;await c.replaceInput('camera','');await c.restartIce();return {calls:w.processorCalls,old:old.readyState,processed:c.localTracks().camera.id===w.processed.id};})).toEqual({calls:2,old:'ended',processed:true});
  await expect.poll(()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()).some((s:any)=>s.kind==='video'&&s.framesDecoded>10))).toBe(true);
  expect(await a.evaluate(async()=>{const w=window as any,c=w.finch;await c.unpublish('camera');await c.publishCamera();return w.processorCalls;})).toBe(3);
  disconnect();await expect.poll(()=>grants).toBeGreaterThan(1);
  await expect.poll(()=>a.evaluate(()=>{const w=window as any,c=w.finch;return c.state==='joined' && c.localTracks().camera?.id===w.processed.id && w.raw.readyState==='live';})).toBe(true);
  await expect.poll(()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()).some((s:any)=>s.kind==='video'&&s.framesDecoded>10))).toBe(true);
  expect(await a.evaluate(async()=>{const w=window as any,c=w.finch;await c.setProcessor('camera',undefined);return c.localTracks().camera.id===w.raw.id && w.raw.readyState==='live'&&w.processed.readyState==='ended';})).toBe(true);
  expect(await a.evaluate(async()=>{const w=window as any,c=w.finch;let code='';c.onProcessorError=(e:any)=>code=e.code;await c.setProcessor('camera',()=>{throw Error('failed');});return {code,raw:c.localTracks().camera.id===w.raw.id};})).toEqual({code:'processor_failed',raw:true});
 }finally{await context.close();}
});


test('preview device replacement remembers app choices, falls back from missing devices and cancels late capture',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 try{const page=await context.newPage();await page.goto('http://127.0.0.1:7881');
  expect(await page.evaluate(async()=>{
   const Base=(window as any).finch.constructor;const saved=new Map([['camera','missing-device']]);
   const call=new Base({deviceStorage:{get:(s:string)=>saved.get(s),set:(s:string,id:string)=>{saved.set(s,id);}}});
   const first=await call.preview('camera'),device=first.getSettings().deviceId;
   const second=await call.preview('camera',device);const remembered=saved.get('camera')===device;
   call.releasePreview();
   const third=await call.preview('camera');await call.leave();
   const media=navigator.mediaDevices,original=media.getUserMedia.bind(media);let release!:()=>void,started!:()=>void;const capturing=new Promise<void>(r=>started=r),barrier=new Promise<void>(r=>release=r);let late:MediaStreamTrack[]=[];
   media.getUserMedia=async options=>{const stream=await original(options);late=stream.getTracks();started();await barrier;return stream;};
   try{const result=call.preview('mic').then(()=>false,()=>true);await capturing;call.releasePreview();release();return remembered && first.readyState==='ended' && second.readyState==='ended' && third.readyState==='ended' && await result && late.every(t=>t.readyState==='ended');}
   finally{media.getUserMedia=original;await call.leave();}
  })).toBe(true);
 }finally{await context.close();}
});

test('microphone processor gain reaches the receiver and runtime errors restore raw capture',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 try{
  const a=await context.newPage(),b=await context.newPage(),room='mic-processor-'+Date.now();
  for(const [page,subject] of [[a,'a'],[b,'b']] as const){await page.goto('http://127.0.0.1:7881');await page.locator('#room').fill(room);await page.locator('#subject').fill(subject);}
  await a.bringToFront();
  await a.evaluate(async()=>{
   const w=window as any,c=w.finch;w.raw=await c.preview('mic');
   c.onProcessorError=(event:any)=>{w.processorError=event.code;};
   await c.setProcessor('mic',async(raw:MediaStreamTrack,context:any)=>{
    const audio=new AudioContext(),input=audio.createMediaStreamSource(new MediaStream([raw])),gain=audio.createGain(),tone=audio.createOscillator(),destination=audio.createMediaStreamDestination();
    gain.gain.value=.02;tone.frequency.value=440;input.connect(gain);tone.connect(gain);gain.connect(destination);tone.start();await audio.resume();
    w.gain=gain;w.failProcessor=context.onError;w.output=destination.stream.getAudioTracks()[0];
    return {track:w.output,dispose(){w.disposed=true;tone.stop();input.disconnect();gain.disconnect();void audio.close();}};
   });
  });
  for(const page of [a,b]){await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');}
  expect(await a.evaluate(async()=>{const w=window as any;return (await w.finch.publishMic()).id===w.output.id;})).toBe(true);
  const energy=()=>b.evaluate(async()=> (await (window as any).finch.inboundStats()).find((s:any)=>s.kind==='audio')?.totalAudioEnergy??0);
  await expect.poll(energy).toBeGreaterThan(0);
  const lowStart=await energy();await b.waitForTimeout(600);const low=(await energy())-lowStart;
  await a.evaluate(()=>{(window as any).gain.gain.value=.6;});await b.waitForTimeout(300);
  const highStart=await energy();await b.waitForTimeout(600);const high=(await energy())-highStart;
  expect(high).toBeGreaterThan(low*30);console.log('MIC_PROCESSOR_LEVELS',JSON.stringify({low,high}));
  await a.evaluate(()=>{(window as any).failProcessor(new Error('App graph failure'));});
  await expect.poll(()=>a.evaluate(()=>{const w=window as any;return w.processorError==='processor_failed'&&w.disposed&&w.raw.readyState==='live'&&w.output.readyState==='ended'&&w.finch.localTracks().mic.id===w.raw.id;})).toBe(true);
 }finally{await context.close();}
});

test('failed publication keeps the preview graph live for an exact-track retry',async({browser})=>{
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 try{
  const page=await context.newPage();let rejected=false;
  await page.routeWebSocket('**/signal',socket=>{
   const server=socket.connectToServer();
   socket.onMessage(raw=>{const message=JSON.parse(String(raw));if(message.method==='produce'&&!rejected){rejected=true;socket.send(JSON.stringify({id:message.id,error:{code:'test_publication_rejected',message:'Owned publication failure'}}));}else server.send(raw);});
   server.onMessage(raw=>socket.send(raw));
  });
  await page.goto('http://127.0.0.1:7881');await page.locator('#room').fill('preview-retry-'+Date.now());
  await page.evaluate(async()=>{const w=window as any,c=w.finch;w.raw=await c.preview('camera');w.disposed=0;await c.setProcessor('camera',(raw:MediaStreamTrack)=>{w.output=raw.clone();return {track:w.output,dispose(){w.disposed++;}};});});
  await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');
  expect(await page.evaluate(async()=>{const w=window as any;try{await w.finch.publishCamera();return 'accepted';}catch(e:any){return e.code;}})).toBe('test_publication_rejected');
  expect(await page.evaluate(()=>{const w=window as any;return w.raw.readyState==='live'&&w.output.readyState==='live'&&w.disposed===0;})).toBe(true);
  expect(await page.evaluate(async()=>{const w=window as any;return (await w.finch.publishCamera()).id===w.output.id;})).toBe(true);
  await page.evaluate(async()=>{await (window as any).finch.leave();});
  expect(await page.evaluate(()=>{const w=window as any;return w.raw.readyState==='ended'&&w.output.readyState==='ended'&&w.disposed===1;})).toBe(true);
 }finally{await context.close();}
});
