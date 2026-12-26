import {demoOrigin,gatewayOrigin} from './stack-urls';
import {test,expect} from '@playwright/test';
import {progressUntil,observeReceiveEpochs,expectMediaProgress,sampleInbound} from './progress';
import {advancedFrom} from './progress-wait';
import {readFileSync} from 'node:fs';

test.describe.configure({mode:'parallel'});

for(const mode of ['renewal','expiry'])test(`video sender ${mode}: bounded repair and exact unaffected progression`,async({browser})=>{
 test.setTimeout(90000);
 const context=await browser.newContext({permissions:browser.browserType().name()==='firefox'?[]:['camera','microphone']});
 await observeReceiveEpochs(context);
 const a=await context.newPage(),b=await context.newPage();
 try{
  await a.addInitScript(({mode,firefox})=>{
   const w=window as any;w.senders=[];w.blockVideo=mode==='never';
   const owners=new WeakMap<RTCRtpSender,RTCPeerConnection>();w.senderOwners=owners;const impaired=new Set<RTCPeerConnection>();
   const replace=RTCRtpSender.prototype.replaceTrack;
   RTCRtpSender.prototype.replaceTrack=async function(track){if(w.holdRepair&&track===null){await replace.call(this,null);w.repairHeld=true;await new Promise<void>(r=>w.releaseRepair=r);w.holdRepair=false;return;}if(mode==='never'&&track)w.blockVideo=false;const owner=owners.get(this);return replace.call(this,w.blockVideo&&track?.kind==='video'&&(mode==='permanent'||(owner!==undefined&&impaired.has(owner)))?null:track);};
   const local:(description?:RTCLocalSessionDescriptionInit)=>Promise<void>=RTCPeerConnection.prototype.setLocalDescription;
   RTCPeerConnection.prototype.setLocalDescription=async function(this:RTCPeerConnection,description?:RTCLocalSessionDescriptionInit){await local.call(this,description);
    for(const pc of impaired)if(pc.connectionState==='closed')impaired.delete(pc);
    if(this.getSenders().some(s=>s.track?.kind==='video')&&!w.hasFault&&impaired.size===0)impaired.add(this);if(w.blockVideo&&(mode==='permanent'||impaired.has(this)))for(const sender of this.getSenders())if(sender.track?.kind==='video')if(firefox){const params=sender.getParameters();params.encodings.forEach(e=>e.active=false);await sender.setParameters(params);}else await replace.call(sender,null);} as typeof RTCPeerConnection.prototype.setLocalDescription;
   const add=RTCPeerConnection.prototype.addTransceiver;
   RTCPeerConnection.prototype.addTransceiver=function(...args){const result=add.apply(this,args);w.senders.push(result.sender);owners.set(result.sender,this);return result;};
   const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
   navigator.mediaDevices.getUserMedia=async options=>{
    if(!options?.video)return original(options);
    const canvas=document.createElement('canvas');canvas.width=160;canvas.height=120;const c=canvas.getContext('2d')!;let n=0;w.staticVideo=false;
    setInterval(()=>{if(!w.staticVideo){n=(n+7)%256;c.fillStyle=`rgb(${n},${255-n},0)`;c.fillRect(0,0,160,120);}},80);
    return canvas.captureStream(20);
   };
  },{mode,firefox:browser.browserType().name()==='firefox'});
  if(mode==='expiry'){
    const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;let issued=false;
    await a.route('**/join-token',async route=>{
      if(issued){await route.fulfill({status:503,json:{message:'Fixture authority unavailable'}});return;}issued=true;
      const response=await fetch(gatewayOrigin+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({...route.request().postDataJSON(),ttl:14})});
      await route.fulfill({status:response.status,contentType:'application/json',body:await response.text()});
    });
  }
  const room='sender-health-'+crypto.randomUUID();
  for(const [p,subject] of [[a,'a'],[b,'b']] as const){await p.goto(demoOrigin+(p===a?'?recovery=1':''));await p.locator('#room').fill(room);await p.locator('#subject').fill(subject);await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');await p.locator('#mic').click();await p.locator('#camera').click();}
  const sample=sampleInbound;
  if(mode!=='never')await expect.poll(async()=> (await sample(b)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  await expect.poll(async()=> (await sample(a)).filter((s:any)=>s.bytesReceived>0&&(s.kind!=='video'||s.framesDecoded>0)).length).toBe(2);
  const before=await sample(b),_reverse=await sample(a);const inventory=await a.evaluate(async()=> (window as any).finch.mediaInventory());const affected={...before.find((s:any)=>s.kind==='video'),producerId:inventory.producers.find((s:any)=>s.kind==='video').id};
  if(mode!=="never")await a.evaluate(async()=>{(window as any).staticVideo=true;});
  await a.evaluate(async({mode,firefox})=>{const w=window as any;const sender=w.senders.find((s:RTCRtpSender)=>s.track?.kind==='video'&&w.senderOwners.get(s)?.connectionState!=='closed');if(!sender){if(mode==='never')return;throw Error('No native video sender');}w.hasFault=true;if(firefox||mode==='encoder'){const params=sender.getParameters();params.encodings.forEach((e:RTCRtpEncodingParameters)=>e.active=false);await sender.setParameters(params);}else await sender.replaceTrack(null);if(mode==='transport'||mode==='permanent')w.blockVideo=true;},{mode,firefox:browser.browserType().name()==='firefox'});
  const advances=(old:any[],next:any[])=>old.every((r:any)=>{const v=next.find((v:any)=>v.producerId===r.producerId);return !!v&&v.bytesReceived>r.bytesReceived&&(r.kind!=='video'||v.framesDecoded>r.framesDecoded);});
  const unaffected=async()=>{
    const x=await sample(a),y=await sample(b);
    const oldB=y.filter((s:any)=>s.kind!=='video');
    const nextA=await advancedFrom(x,()=>sample(a),advances,{label:'sender progress'});
    const nextB=await advancedFrom(oldB,()=>sample(b),advances,{label:'receiver progress'});
    for(const [page,old,next] of [[a,x,nextA],[b,oldB,nextB]] as const){
      expect(old).toHaveLength(page===a?2:1);
      for(const r of old){const v=next.find((v:any)=>v.producerId===r.producerId);expect(v).toBeTruthy();expectMediaProgress(r,v);}
    }
  };
  if(mode!=="never")for(let i=0;i<3;i++)await unaffected();
  if(mode!=="never")expect(await a.evaluate(()=>(window as any).finch.mediaHealth().some((p:any)=>p.attempts>0))).toBe(false);
  await a.evaluate(async()=>{(window as any).holdRepair=true;(window as any).staticVideo=false;});
  await progressUntil(15000,unaffected,async()=> !!await a.evaluate(()=>(window as any).repairHeld));
  if(mode==='expiry'){
    const own=await b.evaluate(async()=> (window as any).finch.mediaInventory());
    await expect(a.locator('#status')).toContainText('authority_expired',{timeout:16000});
    await a.evaluate(()=>{(window as any).releaseRepair();});
    await expect.poll(async()=> (await b.evaluate(async()=> (window as any).finch.mediaInventory())).consumers.length,{timeout:8000}).toBe(0);
    const [audio,video]=['audio','video'].map(kind=>own.producers.find((p:any)=>p.kind===kind).id);
    const sent=async(id:string)=>JSON.parse(await b.evaluate(async()=> (window as any).finch.exportDiagnostics())).media.find((r:any)=>r.producerId===id).delta;
    for(let i=0;i<3;i++)expect((await sent(audio)).bytesSent).toBeGreaterThan(0);
    await expect.poll(async()=> (await sent(video)).framesEncoded,{timeout:10000}).toBe(0);
    expect((await sent(audio)).bytesSent).toBeGreaterThan(0);
    expect(new Set((await b.evaluate(async()=> (window as any).finch.mediaInventory())).producers.map((p:any)=>p.id))).toEqual(new Set([audio,video]));
    expect(await a.evaluate(()=>(window as any).finch.state)).toBe('closed');return;
  }
  const start=Date.now();await a.evaluate(async()=>{await (window as any).finch.renew();});
  const heldVideo = (await sample(b)).find((row:any) => row.producerId === affected.producerId);
  expect(heldVideo).toBeTruthy();
  await a.evaluate(()=>{(window as any).releaseRepair();});
  await progressUntil(10000, unaffected, async () => {
    const video = (await sample(b)).find((row:any) => row.producerId === affected.producerId);
    return !!video && video.consumerId === heldVideo.consumerId &&
      video.bytesReceived > heldVideo.bytesReceived && video.framesDecoded > heldVideo.framesDecoded;
  });
  for(let i=0;i<3;i++){
    const x=await sample(a),y=await sample(b);
    const advances=(old:any[],next:any[])=>old.every((r:any)=>{const v=next.find((v:any)=>v.producerId===r.producerId);return !!v&&v.bytesReceived>r.bytesReceived&&(r.kind!=='video'||v.framesDecoded>r.framesDecoded);});
    const nextA=await advancedFrom(x,()=>sample(a),advances,{label:'sender progress'});
    const nextB=await advancedFrom(y,()=>sample(b),advances,{label:'receiver progress'});
    for(const [old,next] of [[x,nextA],[y,nextB]] as const){expect(old).toHaveLength(2);for(const r of old){const v=next.find((v:any)=>v.producerId===r.producerId);expectMediaProgress(r,v);}}
  }
  console.log('renewal during held source repair, restored ms',Date.now()-start);
 }catch(error){console.log('FAULT ERROR',String(error));
  await b.evaluate(async()=>(window as any).finch.mediaInventory()).then(inventory=>console.log('RECEIVER_INVENTORY_ON_FAILURE',JSON.stringify(inventory)),failure=>console.log('RECEIVER_INVENTORY_UNAVAILABLE',String(failure)));
  await a.evaluate(async()=> (window as any).finch.exportDiagnostics()).then(report=>console.log(report),failure=>console.log('SENDER_DIAGNOSTICS_UNAVAILABLE',String(failure)));
  throw error;}finally{await context.close();}
});
