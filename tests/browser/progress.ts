/** Retry only the recovery condition. An unaffected-path assertion must fail the
 * test immediately, never be swallowed by a polling assertion's retry loop. */
export async function progressUntil(
  timeout: number,
  window: () => Promise<void>,
  recovered: () => Promise<boolean>,
) {
  const deadline = Date.now() + timeout;
  do {
    await window();
    if (await recovered()) return;
  } while (Date.now() < deadline);
  throw new Error(`Media did not recover or give up within ${timeout}ms`);
}

import {expect, type BrowserContext} from '@playwright/test';

/** Native receive stats can disappear/reset between an offer and its answer.
 * An epoch ends at the completed answer, rather than halfway through negotiation. */
export async function observeReceiveEpochs(context:BrowserContext) {
  await context.addInitScript(()=>{
    const w=window as any;
    w.receiveNegotiations=new Set<RTCPeerConnection>();
    w.progressPeer=crypto.randomUUID();w.nativeProgressReports=new Map();w.nativeOutboundReports=new Map();w.nativePeerIds=new WeakMap();w.nativeReceiverPeers=new WeakMap();
    const peerId=(pc:RTCPeerConnection)=>{if(!w.nativePeerIds.has(pc))w.nativePeerIds.set(pc,crypto.randomUUID());return w.nativePeerIds.get(pc);};
    const remember=(report:RTCStatsReport,pc?:RTCPeerConnection,receiver?:RTCRtpReceiver)=>{
      for(const row of report.values()){
       if(row.type==='outbound-rtp'&&(row.kind??row.mediaType)==='video'){
        const history=w.nativeOutboundReports.get(row.id)??[];
        history.push({timestamp:row.timestamp,ssrc:row.ssrc,rid:row.rid,framesEncoded:row.framesEncoded,framesSent:row.framesSent,
         keyFramesEncoded:row.keyFramesEncoded,packetsSent:row.packetsSent,bytesSent:row.bytesSent,pliCount:row.pliCount,
         firCount:row.firCount,nackCount:row.nackCount,totalEncodeTime:row.totalEncodeTime,qualityLimitationReason:row.qualityLimitationReason});
        w.nativeOutboundReports.set(row.id,history.slice(-8));
        if(w.nativeOutboundReports.size>64)w.nativeOutboundReports.delete(w.nativeOutboundReports.keys().next().value);
       }
       if(row.type==='inbound-rtp'){
        const history=w.nativeProgressReports.get(row.id)??[];
        history.push({timestamp:row.timestamp,receiveEpoch:w.receiveEpoch??0,negotiating:[...w.receiveNegotiations].some((p:any)=>p.signalingState!=='closed'),peerId:pc?peerId(pc):undefined,trackId:receiver?.track.id,codec:report.get(row.codecId)?.mimeType,mid:row.mid,bytesReceived:row.bytesReceived,packetsReceived:row.packetsReceived,ssrc:row.ssrc,
          framesDecoded:row.framesDecoded,framesReceived:row.framesReceived,framesDropped:row.framesDropped,pliCount:row.pliCount,firCount:row.firCount,nackCount:row.nackCount,totalDecodeTime:row.totalDecodeTime,
          keyFramesDecoded:row.keyFramesDecoded,frameWidth:row.frameWidth,frameHeight:row.frameHeight});
        w.nativeProgressReports.set(row.id,history.slice(-8));
        if(w.nativeProgressReports.size>64)w.nativeProgressReports.delete(w.nativeProgressReports.keys().next().value);
      }
      }
      return report;
    };
    const stats=RTCPeerConnection.prototype.getStats;
    RTCPeerConnection.prototype.getStats=async function(...args){return remember(await stats.apply(this,args),this);};
    // Chromium's mediasoup handler reads the receiver directly; Firefox reads
    // the PeerConnection. Capture both public native interfaces.
    const receiverStats=RTCRtpReceiver.prototype.getStats;
    RTCRtpReceiver.prototype.getStats=async function(){return remember(await receiverStats.call(this),w.nativeReceiverPeers.get(this),this);};
    const remote=RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription=async function(...args){
      if(args[0]?.type==='offer')w.receiveNegotiations.add(this);
      await remote.apply(this,args);
      for(const receiver of this.getReceivers())w.nativeReceiverPeers.set(receiver,this);
    };
    const local=RTCPeerConnection.prototype.setLocalDescription;
    RTCPeerConnection.prototype.setLocalDescription=async function(...args){
      await local.apply(this,args);
      if(this.localDescription?.type==='answer'){
        w.receiveEpoch=(w.receiveEpoch??0)+1;
        w.receiveAnsweredAt=Date.now();
        w.receiveNegotiations.delete(this);
      }
    };
  });
}

/** Finish a native stats read in one settled receive SDP epoch. This only waits
 * for observability, never retries a progression assertion or substitutes counters.
 * Required publications must also have a native report; SDP can settle before
 * Firefox restores every report. Identity/progression assertions stay outside.
 * The 1500ms read budget matches the SDK's bounded native stats reads. */
const latestWindows=new Map<string,any>();
export async function sampleInbound(page:import('@playwright/test').Page, requiredProducers:string[] = []) {
  const result=await page.evaluate(async(requiredProducers)=>{
    const w=window as any,deadline=Date.now()+1500;
    do {
      const epoch=w.receiveEpoch??0;
      const pending=()=>[...(w.receiveNegotiations??[])].some((pc:any)=>pc.signalingState!=='closed');
      const rows=await w.finch.inboundStats();
      if(!pending() && epoch===(w.receiveEpoch??0)){
        const expectsAudio=rows.some((r:any)=>r.kind==='audio')||(w.finch.getPublications?.().some((p:any)=>p.kind==='audio')??false);
        const warming=expectsAudio && Date.now()-w.receiveAnsweredAt<1500 && !rows.some((r:any)=>r.kind==='audio'&&r.bytesReceived>0);
        if(!warming && requiredProducers.every(id=>rows.some((r:any)=>r.producerId===id))){
          const observation={wall:Date.now(),monotonic:performance.now(),peer:w.progressPeer,
            subject:(document.querySelector('#subject') as HTMLInputElement)?.value};
          return {observation,rows:rows.map((r:any)=>{
            const video=document.getElementById(r.producerId) as HTMLVideoElement|null;
            const quality=video?.getVideoPlaybackQuality?.();
            const playback=r.kind==='video'&&video?{width:video.videoWidth,height:video.videoHeight,time:video.currentTime,frames:quality?.totalVideoFrames,dropped:quality?.droppedVideoFrames}:undefined;
            return {...r,receiveEpoch:epoch,observation:{...observation,playback,
              native:w.nativeProgressReports?.get(r.statsId)?.findLast((n:any)=>n.bytesReceived===r.bytesReceived&&n.packetsReceived===r.packetsReceived)}};
          })};
        }
      }
      await new Promise(r=>setTimeout(r,20));
    } while(Date.now()<deadline);
    throw Error('Native receive stats did not settle within 1500ms');
  },requiredProducers);
  latestWindows.set(result.observation.peer,{...result,rows:result.rows.slice(0,8)});
  if(latestWindows.size>8)latestWindows.delete(latestWindows.keys().next().value!);
  return result.rows;
}

export function expectMediaProgress(before:any, after:any) {
 try {
  expect(after,`exact Producer ${before.producerId}`).toBeTruthy();
  expect(after.producerId).toBe(before.producerId);
  expect(after.consumerId).toBe(before.consumerId);
  if(after.bytesReceived<before.bytesReceived){
    // Positive packets in the new native epoch prove delivery after the
    // SDP change, inside this window. A zero/missing counter cannot pass.
    expect(after.receiveEpoch).toBeGreaterThan(before.receiveEpoch);
    expect(after.bytesReceived).toBeGreaterThan(0);
    expect(after.packetsReceived).toBeGreaterThan(0);
    // Audio energy may still be unavailable/zero while the new jitter buffer
    // warms. RTP progression is asserted here; no audibility claim is made.
    if(before.kind==='video')expect(after.framesDecoded).toBeGreaterThan(0);
  }else{
    expect(after.bytesReceived).toBeGreaterThan(before.bytesReceived);
    if(before.kind==='video')expect(after.framesDecoded).toBeGreaterThan(before.framesDecoded);
  }
 }catch(error){
    // Exactly the two endpoints of the failing exact-media window; never log
    // passing samples or retain an unbounded browser trace.
    console.error('MEDIA_PROGRESS_WINDOW',JSON.stringify({before,after:after??null,...(!after?{afterWindow:latestWindows.get(before.observation?.peer)}:{})}));
    throw error;
  }
}
