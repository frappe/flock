import {enginePage,turnUdpUrl} from './stack-urls';
import {randomUUID} from 'node:crypto';
import {test,expect} from '@playwright/test';
import {freePort,freeRtcBase} from './free-ports';
import {useTurnEnv} from './turn-env';

test.describe.configure({mode:'parallel'});

for(const [codec,query] of [['negotiated',''],['VP8','?videoCodec=vp8']] as const)test(`a camera nobody watches stops uploading and a pin restores full demand through the packed SDK with ${codec} video`,async({browser})=>{
 test.skip(codec==='VP8'&&browser.browserType().name()!=='chromium','other browsers already negotiate their simulcast codec');
 const restoreTurn=useTurnEnv(turnUdpUrl);
 const {start}=await import('../../packages/server/dist/index.js');const {readFileSync}=await import('node:fs');
 const port=await freePort();
 let app:Awaited<ReturnType<typeof start>>;
 try{app=await start({port,rtcPort:await freeRtcBase(1),testParticipantLimit:3});}catch(error){restoreTurn();throw error;}
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const captureBrowser=browser.browserType().name()==='chromium'?await browser.browserType().launch({headless:true,args:['--use-fake-device-for-media-stream=fps=30','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows']}):browser;
 const context=await captureBrowser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 await context.addInitScript(()=>{const Native=window.RTCPeerConnection;(window as any).testConnections=[];window.RTCPeerConnection=class extends Native{constructor(...args:ConstructorParameters<typeof RTCPeerConnection>){super(...args);(window as any).testConnections.push(this);}};});
 const a=await context.newPage(),b=await context.newPage(),c=await context.newPage();
 try{
  const room='video-demand-'+randomUUID();
  for(const [p,subject] of [[a,'a'],[b,'b'],[c,'thumbnail']] as const){
   await p.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
   await p.route('**/join-token',async r=>{const response=await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:r.request().postData()});await r.fulfill({status:response.status,contentType:'application/json',body:await response.text()});});
   await p.goto(enginePage+query);await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
  }
  await c.evaluate(async()=>(window as any).finch.setReceiverDemand(1,{visible:[]}));
  await a.locator('#camera').click();
  const sample=()=>b.evaluate(async()=>(window as any).finch.inboundStats());
  await expect.poll(async()=>(await sample()).some((s:any)=>s.framesDecoded>0)).toBe(true);
  const id=(await sample())[0].producerId;
  expect(await b.evaluate((id)=>(window as any).finch.getPublications().some((p:any)=>p.id===id&&p.kind==='video'&&p.source==='camera'),id)).toBe(true);
  const retainedLayer=await b.evaluate(async(id)=>{
    const visible=[{producerId:id,spatialLayer:0,temporalLayer:2}];
    const pending=(window as any).finch.setReceiverDemand(1,{visible});
    visible[0].spatialLayer=2;await pending;
    await (window as any).finch.setPins([]);
    return (await (window as any).finch.mediaInventory()).consumers.find((c:any)=>c.producerId===id).preferredLayers.spatialLayer;
  },id);
  expect(retainedLayer).toBe(0);

  const decoded=(page=b)=>page.evaluate(async()=>{const stats=await (window as any).finch.inboundStats();return [...document.querySelectorAll('video')].flatMap(v=>v.muted?[]:[{id:v.id,width:v.videoWidth,height:v.videoHeight,frames:stats.find((s:any)=>s.producerId===v.id)?.framesDecoded,at:performance.now()}]);});
  await expect.poll(async()=>(await decoded()).some((s:any)=>s.height===180)).toBe(true);
  console.log('THUMBNAIL_DECODE',JSON.stringify(await decoded()));
  const encodings=()=>a.evaluate(()=>(window as any).testConnections.flatMap((p:RTCPeerConnection)=>p.getSenders()).filter((s:RTCRtpSender)=>s.track?.kind==='video').flatMap((s:RTCRtpSender)=>s.getParameters().encodings).map((e:RTCRtpEncodingParameters&{scalabilityMode?:string})=>({active:e.active,scale:e.scaleResolutionDownBy,rid:e.rid,maxBitrate:e.maxBitrate,maxFramerate:e.maxFramerate,scalabilityMode:e.scalabilityMode})));
  const initialEncodings=await encodings(),isSvc=initialEncodings.length===1;
  if(codec==='VP8'){
    expect(initialEncodings.map((e:RTCRtpEncodingParameters)=>e.maxFramerate)).toEqual([15,30,30]);
    expect(await a.evaluate(async()=>{const mimes=new Set<string>();for(const pc of (window as any).testConnections as RTCPeerConnection[]){const report:any=await pc.getStats();for(const row of report.values())if(row.type==='outbound-rtp'&&row.kind==='video')mimes.add(report.get(row.codecId)?.mimeType);}return [...mimes];})).toEqual(['video/VP8']);
  }
  if(isSvc)expect(initialEncodings[0]?.scalabilityMode).toBe('L3T3_KEY');else expect(initialEncodings).toHaveLength(3);
  const began=Date.now();await b.evaluate(async()=>(window as any).finch.setReceiverDemand(3,{visible:[]}));
  await expect.poll(async()=>(await b.evaluate(async()=>(window as any).finch.mediaInventory())).consumers.length).toBe(0);
  expect(await b.evaluate((id)=>(window as any).finch.getPublications().some((p:any)=>p.id===id),id)).toBe(true);
  await expect.poll(async()=>(await encodings()).every((e:any)=>!e.active),{timeout:5000}).toBe(true);
  const downshiftObservedMs=Date.now()-began;
  const sourceStats=()=>a.evaluate(async()=>{
    const senders=(window as any).testConnections.flatMap((p:RTCPeerConnection)=>p.getSenders()).filter((s:RTCRtpSender)=>s.track?.kind==='video');
    return (await Promise.all(senders.map(async(s:RTCRtpSender)=>{const report=await s.getStats();return [...report.values()].flatMap((r:any)=>r.type==='outbound-rtp'&&(r.kind??r.mediaType)==='video'&&!/rtx$/i.test(report.get(r.codecId)?.mimeType??'')?[{rid:r.rid,ssrc:r.ssrc,bytes:r.bytesSent,frames:r.framesEncoded,at:r.timestamp,width:r.frameWidth,height:r.frameHeight,fps:r.framesPerSecond,qualityLimitationReason:r.qualityLimitationReason,targetBitrate:r.targetBitrate}]:[]);} ))).flat();
  });
  const cameraFrames=()=>a.evaluate(async()=>{
    for(const pc of (window as any).testConnections as RTCPeerConnection[])for(const row of (await pc.getStats() as any).values())if(row.type==='media-source'&&row.kind==='video')return {frames:row.frames as number,at:row.timestamp as number};
    throw new Error('Camera source stats missing');
  });
  const whileCameraRuns=async<T>(minimumFps:number,measure:()=>Promise<T>)=>{
    for(let attempt=0;attempt<4;attempt++){
      const before=await cameraFrames(),result=await measure(),after=await cameraFrames(),fps=(after.frames-before.frames)*1000/(after.at-before.at);
      if(fps>=minimumFps)return result;
      console.log('CAMERA_SLOW',JSON.stringify({attempt,fps,minimumFps}));
    }
    throw new Error(`The camera never held ${minimumFps} fps`);
  };
  await a.waitForTimeout(300);
  const uploadBefore=await sourceStats();await a.waitForTimeout(1200);const uploadAfter=await sourceStats();
  expect(uploadBefore.length).toBeGreaterThan(0);expect(uploadBefore.some((r:any)=>r.bytes>0)).toBe(true);
  for(const before of uploadBefore)expect(uploadAfter.find((r:any)=>r.ssrc===before.ssrc)?.bytes).toBe(before.bytes);
  console.log('UNWATCHED_UPLOAD',JSON.stringify({before:uploadBefore,after:uploadAfter}));
  const renegotiate=async()=>{
    const layers=(await encodings()).map((e:any)=>e.active);
    await a.evaluate(async()=>{
      const call=(window as any).finch;await call.publishMic();
      const send=call.transports.send;await send.restartIce({iceParameters:await call.request('restartIce',{transportId:send.id})});
      await call.unpublish('mic');
    });
    await a.waitForTimeout(500);
    expect((await encodings()).map((e:any)=>e.active)).toEqual(layers);
  };
  await renegotiate();
  await a.waitForTimeout(4500);
  const hiddenReport=JSON.parse(await a.evaluate(async()=>(window as any).finch.exportDiagnostics()));
  expect(hiddenReport.recovery.filter((r:any)=>r.action==='replace_track')).toHaveLength(0);
  console.log('LAYER_DOWNSHIFT_MS',downshiftObservedMs,JSON.stringify(await encodings()));
  const shownAt=Date.now();await c.evaluate(async(id)=>(window as any).finch.setReceiverDemand(2,{visible:[{producerId:id,spatialLayer:0,temporalLayer:2}]}),id);
  await expect.poll(async()=>(await decoded(c)).some((s:any)=>s.height===180&&s.frames>0)).toBe(true);
  console.log('SHOWN_AGAIN_MS',Date.now()-shownAt);
  await renegotiate();
  const renegotiated=(await decoded(c))[0].frames;
  await expect.poll(async()=>(await decoded(c))[0].frames).toBeGreaterThan(renegotiated);
  const thumbnailBefore=(await decoded(c))[0];
  const pinAt=Date.now();await b.evaluate(async(id)=>(window as any).finch.setPins([{producerId:id,spatialLayer:2,temporalLayer:2}]),id);
  await expect.poll(async()=>isSvc?(await encodings())[0]?.scalabilityMode==='L3T3_KEY':(await encodings()).filter((e:any)=>e.active).length===3).toBe(true);
  await expect.poll(async()=>(await sample()).some((s:any)=>s.producerId===id&&s.framesDecoded>0)).toBe(true);
  console.log('PIN_DECODE_BEFORE',JSON.stringify(await decoded()));
  await expect.poll(async()=>(await decoded()).some((s:any)=>s.height===720),{timeout:Math.max(1,5000-(Date.now()-pinAt))}).toBe(true);
  const first720Ms=Date.now()-pinAt;
  await expect.poll(async()=>{const before=(await decoded()).find((s:any)=>s.height===720);if(!before)return false;await b.waitForTimeout(1000);const after=(await decoded()).find((s:any)=>s.id===before.id);const fps=after?(after.frames-before.frames)*1000/(after.at-before.at):0;console.log('PIN_CADENCE',JSON.stringify({fps,before,after,source:await sourceStats()}));return after?.height===720&&fps>24;},{timeout:Math.max(1,8000-(Date.now()-pinAt)),intervals:[100]}).toBe(true);
  const fullAt=Date.now();expect(fullAt-pinAt).toBeLessThan(8000);
  const {beforeDecode,afterDecode}=await whileCameraRuns(27,async()=>{const beforeDecode=(await decoded()).find((s:any)=>s.height===720)!;expect(beforeDecode).toBeTruthy();await b.waitForTimeout(2000);const afterDecode=(await decoded()).find((s:any)=>s.id===beforeDecode.id)!;expect(afterDecode?.height).toBe(720);return {beforeDecode,afterDecode};});
  const fps=(afterDecode.frames-beforeDecode.frames)*1000/(afterDecode.at-beforeDecode.at);console.log('PIN_PROBE',JSON.stringify({fps,before:beforeDecode,after:afterDecode,source:await sourceStats(),inventory:await b.evaluate(async()=>(window as any).finch.mediaInventory())}));expect(afterDecode.height).toBe(720);expect(fps).toBeGreaterThan(24);
  console.log('PIN_DECODE',JSON.stringify({first720Ms,pinToFullMs:fullAt-pinAt,fps,before:beforeDecode,after:afterDecode}));
  const thumbnailAfter=(await decoded(c))[0];expect(thumbnailAfter.height).toBe(180);expect(thumbnailAfter.width).toBe(320);expect(thumbnailAfter.frames).toBeGreaterThan(thumbnailBefore.frames);
  console.log('THUMBNAIL_DURING_PIN',JSON.stringify({before:thumbnailBefore,after:thumbnailAfter,fps:(thumbnailAfter.frames-thumbnailBefore.frames)*1000/(thumbnailAfter.at-thumbnailBefore.at),inventory:await c.evaluate(async()=>(window as any).finch.mediaInventory())}));
  console.log('PIN_LAYERS' ,JSON.stringify(await b.evaluate(async()=>(window as any).finch.mediaInventory())));
  await a.evaluate(async()=>(window as any).finch.setMuted('camera',true));
  await expect.poll(async()=>(await encodings()).some((e:any)=>e.active)).toBe(false);
  await a.evaluate(async()=>(window as any).finch.setMuted('camera',false));
  await expect.poll(async()=>(await encodings()).some((e:any)=>e.active)).toBe(true);
  const unmuted=(await sample()).find((s:any)=>s.producerId===id)?.framesDecoded??0;
  await expect.poll(async()=>(await sample()).find((s:any)=>s.producerId===id)?.framesDecoded??0).toBeGreaterThan(unmuted);
  await a.evaluate(async()=>(window as any).finch.unpublish('camera'));
  await expect.poll(()=>b.evaluate((id)=>(window as any).finch.getPublications().some((p:any)=>p.id===id),id)).toBe(false);
 }catch(error){try{console.error('PIN_FAILURE',JSON.stringify(await b.evaluate(async()=>({stats:await(window as any).finch.inboundStats(),inventory:await(window as any).finch.mediaInventory()}))));}catch{}throw error;}finally{try{await context.close();await app.close();}finally{try{if(captureBrowser!==browser)await captureBrowser.close();}finally{restoreTurn();}}}
});
