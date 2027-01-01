import {createSocket} from 'node:dgram';
import {networkInterfaces} from 'node:os';
import type {Page} from '@playwright/test';

export async function groupNetwork(page:Page,address=Object.values(networkInterfaces()).flat().find(row=>row?.family==='IPv4'&&!row.internal)?.address??'127.0.0.1'){
 const bridges:{close:()=>void; clientPort:()=>number|undefined}[]=[];
 const state={drop:false,dropEvery:0,delayMs:0,droppedUp:0,droppedDown:0,forwardedUp:0,forwardedDown:0};
 await page.routeWebSocket('**/signal',socket=>{
  const server=socket.connectToServer();let closed=false;
  socket.onClose(()=>{closed=true;void server.close();});
  const rewriteTransport=async(target:any)=>{
   if(!target?.iceCandidates)return;
   const candidate=target.iceCandidates.find((c:any)=>c.protocol==='udp');
   if(!candidate)return;
   const front=createSocket('udp4'),back=createSocket('udp4');
   await new Promise<void>(r=>front.bind(0,address,r));await new Promise<void>(r=>back.bind(0,'127.0.0.1',r));
   let client:{port:number;address:string}|undefined;
   let active=true,up=0,down=0;
   const forward=(send:()=>void)=>{
    if(state.delayMs)setTimeout(()=>{if(active)send();},state.delayMs);
    else send();
   };
   front.on('message',(packet,remote)=>{
    client=remote;up++;
    if(state.drop||(state.dropEvery>0&&up%state.dropEvery===0)){state.droppedUp++;return;}
    forward(()=>{state.forwardedUp++;back.send(packet,candidate.port,'127.0.0.1');});
   });
   back.on('message',packet=>{
    const dest=client;if(!dest)return;
    down++;
    if(state.drop||(state.dropEvery>0&&down%state.dropEvery===0)){state.droppedDown++;return;}
    forward(()=>{state.forwardedDown++;front.send(packet,dest.port,dest.address);});
   });
   bridges.push({clientPort:()=>client?.port,close(){active=false;front.close();back.close();}});
   target.iceCandidates=[{...candidate,address,ip:address,port:(front.address() as {port:number}).port}];
  };
  server.onMessage(async raw=>{
   const message=JSON.parse(String(raw));
   await rewriteTransport(message.result);
   if(message.result?.transports&&typeof message.result.transports==='object'){
    for(const transport of Object.values(message.result.transports))await rewriteTransport(transport);
   }
   if(!closed)socket.send(JSON.stringify(message));
  });
 });
 return {state,clientPorts:()=>bridges.flatMap(bridge=>{const port=bridge.clientPort();return port!==undefined?[port]:[];}),close(){for(const bridge of bridges)bridge.close();}};
}

export async function observeGroupTiming(context:import('@playwright/test').BrowserContext){
 await context.addInitScript(()=>{const w=window as any,Socket=WebSocket;w.groupTrace=[];w.WebSocket=class extends Socket{pending=new Map();constructor(url:string,protocols?:string|string[]){super(url,protocols);this.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.event==='receiverPolicy')w.groupTrace.push({at:Date.now(),event:m.event,...m.data});const method=this.pending.get(m.id);if(method){this.pending.delete(m.id);w.groupTrace.push({at:Date.now(),method,reply:true,id:m.id,consumerId:m.result?.id,producerId:m.result?.producerId,error:m.error?.code});}});}override send(data:any){try{const m=JSON.parse(data);if(['consume','resume','requestKeyFrame','produce','connectTransport','createTransport','mediaEvidence'].includes(m.method)){this.pending.set(m.id,m.method);w.groupTrace.push({at:Date.now(),method:m.method,id:m.id,producerId:m.data?.producerId,consumerId:m.data?.consumerId});}}catch{}super.send(data);}};for(const method of ['setRemoteDescription','createAnswer','setLocalDescription'] as const){const native=RTCPeerConnection.prototype[method] as Function;(RTCPeerConnection.prototype as any)[method]=async function(...args:any[]){const at=Date.now();try{return await native.apply(this,args);}finally{w.groupTrace.push({at,method,ms:Date.now()-at,peer:w.groupPeers?.indexOf(this),transceivers:this.getTransceivers().length});}};}const Native=RTCPeerConnection;w.groupPeers=[];w.RTCPeerConnection=class extends Native{constructor(...args:ConstructorParameters<typeof RTCPeerConnection>){super(...args);w.groupPeers.push(this);}};});
}
export async function speakerEnergy(page:Page,producerId:string):Promise<number>{
 return page.evaluate(async id=>{
  const w=window as any,element=document.getElementById(id) as HTMLMediaElement|null;
  const track=w.finch.getSnapshot?.().remoteTracks.find((t:any)=>t.id===id)?.track??(element?.srcObject as MediaStream|null)?.getAudioTracks()[0];
  if(!track?.enabled)return 0;
  const receiver=w.groupPeers.flatMap((pc:RTCPeerConnection)=>pc.getReceivers()).find((r:RTCRtpReceiver)=>r.track===track);
  if(!receiver)return 0;
  const report=await receiver.getStats(),rows=[...report.values()].filter((r:any)=>r.type==='inbound-rtp');w.groupSpeakerProbe??=[];w.groupSpeakerProbe.push({at:Date.now(),producerId:id,trackId:track.id,rows:rows.map((r:any)=>({kind:r.kind??r.mediaType,trackId:r.trackIdentifier,energy:r.totalAudioEnergy,bytes:r.bytesReceived}))});if(w.groupSpeakerProbe.length>20)w.groupSpeakerProbe.shift();const audio=rows.filter((r:any)=>(r.kind??r.mediaType)==='audio');return (audio.find((r:any)=>r.trackIdentifier===track.id)??(audio.length===1?audio[0]:undefined))?.totalAudioEnergy??0;
 },producerId);
}

export async function cameraPixels(page:Page,expected:number){
 await page.bringToFront();
 const deadline=Date.now()+10000;
 for(;;){
  const rows=await page.evaluate(async()=>{
   const sdk=(window as any).finch;
   const remote=sdk.getSnapshot?sdk.getSnapshot().remoteTracks.filter((t:any)=>t.track.kind==='video'):[...document.querySelectorAll<HTMLVideoElement>('#remote video')].flatMap(v=>v.id&&(v.srcObject as MediaStream|null)?.getVideoTracks().length?[{id:v.id,track:(v.srcObject as MediaStream).getVideoTracks()[0]}]:[]);
   return Promise.all(remote.map(async(t:any)=>{
    const element=[...document.querySelectorAll('video')].find(v=>(v.srcObject as MediaStream|null)?.getVideoTracks()[0]===t.track);
    if(!element)return {producerId:t.id,stable:false};
    const canvas=document.createElement('canvas');canvas.width=80;canvas.height=60;const x=canvas.getContext('2d')!;const hashes=[];
    for(let i=0;i<10;i++){await new Promise(r=>setTimeout(r,250));x.drawImage(element,0,0,80,60);const data=x.getImageData(0,0,80,60).data;let hash=2166136261;for(let j=0;j<data.length;j++)hash=Math.imul(hash^data[j],16777619);hashes.push(hash>>>0);}
    return {producerId:t.id,stable:element.isConnected&&(element.srcObject as MediaStream|null)?.getVideoTracks()[0]===t.track,width:element.videoWidth,height:element.videoHeight,paused:element.paused,uniqueFrames:new Set(hashes).size};
   }));
  });
  if(rows.length===expected&&rows.every((r:any)=>r.stable))return rows;
  console.log('GROUP_PIXEL_EPOCH_RESET',JSON.stringify(rows));
  if(Date.now()>deadline)throw Error('Group camera attachments did not settle');
 }
}

export async function armSpeakerWaveform(page:Page,producerId:string){
 await page.evaluate(async id=>{
  const w=window as any;w.groupSpeakerCancel?.();
  const existing=w.finch.getSnapshot().remoteTracks.find((t:any)=>t.track.kind==='audio')?.track;
  let context=new AudioContext({sampleRate:48000});
  if(existing){try{context.createMediaStreamSource(new MediaStream([existing])).disconnect();}catch{await context.close();context=new AudioContext({sampleRate:44100});context.createMediaStreamSource(new MediaStream([existing])).disconnect();}}
  await context.resume();
  w.groupSpeakerHeard=new Promise(resolve=>{
   let source:MediaStreamAudioSourceNode|undefined,processor:ScriptProcessorNode|undefined,current:MediaStreamTrack|undefined,unsubscribe=()=>{},finished=false;
   const clear=()=>{source?.disconnect();processor?.disconnect();source=undefined;processor=undefined;};
   const done=(at:number|null)=>{if(finished)return;finished=true;clearTimeout(timer);clear();unsubscribe();void context.close();resolve(at);};
   const timer=setTimeout(()=>done(null),3000);w.groupSpeakerCancel=()=>done(null);
   const attach=()=>{const track=w.finch.getSnapshot().remoteTracks.find((t:any)=>t.id===id)?.track;if(track===current)return;current=track;clear();if(!track)return;
    source=context.createMediaStreamSource(new MediaStream([track]));processor=context.createScriptProcessor(512,1,1);source.connect(processor);processor.connect(context.destination);
    processor.onaudioprocess=event=>{event.outputBuffer.getChannelData(0).fill(0);const samples=event.inputBuffer.getChannelData(0),rms=Math.sqrt(samples.reduce((n:number,v:number)=>n+v*v,0)/samples.length);if(rms>.3)done(Date.now());};
   };
   const safeAttach=()=>{try{attach();}catch(error){w.groupWaveError=String(error);done(null);}};unsubscribe=w.finch.subscribe(safeAttach);safeAttach();
  });
 },producerId);
}
export async function speakerWaveformTime(page:Page):Promise<number|null>{return page.evaluate(()=>(window as any).groupSpeakerHeard);}
