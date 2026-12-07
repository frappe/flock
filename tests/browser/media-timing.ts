import type {BrowserContext, Page} from '@playwright/test';

export async function observeMediaTiming(context: BrowserContext) {
 await context.addInitScript(() => {
  type TimingDetail = {kinds?: string[]; kind?: string};
  const w=window as any;w.mediaTiming=[];w.mediaPeers=[];
  const record=(phase:string,at:number,detail:TimingDetail={})=>w.mediaTiming.push({phase,at,ms:performance.now()-at,...detail});
  const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia=async constraints=>{const at=performance.now();try{const stream=await gum(constraints);record('capture',at,{kinds:stream.getTracks().map(t=>t.kind)});return stream;}catch(error){record('capture_failed',at);throw error;}};
  const replace=RTCRtpSender.prototype.replaceTrack;
  RTCRtpSender.prototype.replaceTrack=async function(track){const at=performance.now();try{await replace.call(this,track);record('replaceTrack',at,{kind:track?.kind});}catch(error){record('replaceTrack_failed',at);throw error;}};
  const Native=RTCPeerConnection;
  w.RTCPeerConnection=class extends Native{constructor(...args:ConstructorParameters<typeof RTCPeerConnection>){super(...args);w.mediaPeers.push(this);}};
 });
}
export async function mediaTiming(page:Page) {
 return page.evaluate(async()=>{
  const w=window as any;
  const fields=['id','type','kind','timestamp','ssrc','packetsReceived','packetsSent','bytesReceived','bytesSent','framesDecoded','framesEncoded','framesDropped','keyFramesDecoded','keyFramesEncoded','pliCount','firCount','nackCount','totalDecodeTime','totalEncodeTime','jitter','jitterBufferDelay','totalAudioEnergy','qualityLimitationReason','protocol','candidateType','relayProtocol','url','state','nominated','selected','selectedCandidatePairId','localCandidateId','remoteCandidateId'];
  return {timing:w.mediaTiming,peers:await Promise.all((w.mediaPeers as RTCPeerConnection[]).flatMap(pc=>pc.signalingState==='closed'?[]:[(async()=>({connection:pc.connectionState,signaling:pc.signalingState,transceivers:pc.getTransceivers().map(t=>({mid:t.mid,direction:t.direction,current:t.currentDirection})),rtp:Array.from((await pc.getStats()).values()).flatMap(r=>['inbound-rtp','outbound-rtp','remote-inbound-rtp','candidate-pair','local-candidate','remote-candidate','transport'].includes(r.type)?[Object.fromEntries(fields.flatMap(k=>r[k]!==undefined?[[k,r[k]]]:[]))]:[])}))()]))};
 });
}
