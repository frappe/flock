import type {BrowserContext,Page} from '@playwright/test';

export async function observeSignalingTiming(context:BrowserContext){
 await context.addInitScript(()=>{
  const w=window as any;w.signalingTiming=[];w.nativeFirstSeen=new Map();
  const log=(row:any)=>{w.signalingTiming.push({at:Date.now(),...row});if(w.signalingTiming.length>160)w.signalingTiming.shift();};
  const Native=window.WebSocket;
  window.WebSocket=class extends Native{
   methods=new Map<number,string>();
   constructor(url:string|URL,protocols?:string|string[]){
    super(url,protocols);
    this.addEventListener('message',event=>{
     try{const m=JSON.parse(String(event.data));log(m.event?{event:m.event,id:m.data?.id??m.data?.producerId}:{event:'reply',id:m.id,method:this.methods.get(m.id),resourceId:m.result?.id,producerId:m.result?.producerId,error:m.error?.code});}catch{}
    });
   }
   send(data:string|ArrayBufferLike|Blob|ArrayBufferView){
    if(typeof data==='string')try{const m=JSON.parse(data);if(m.method){this.methods.set(m.id,m.method);log({event:'send',id:m.id,method:m.method,producerId:m.data?.producerId});}}catch{}
    return super.send(data);
   }
  };
  const stats=RTCRtpReceiver.prototype.getStats;
  RTCRtpReceiver.prototype.getStats=async function(){
   const report=await stats.call(this);
   for(const row of report.values())if(row.type==='inbound-rtp'){
    const saved=w.nativeFirstSeen.get(row.id)??{statsId:row.id,trackId:this.track.id,ssrc:row.ssrc,kind:row.kind};
    if(row.bytesReceived>0&&!saved.rtpAt)saved.rtpAt=Date.now();
    if(row.framesDecoded>0&&!saved.decodedAt)saved.decodedAt=Date.now();
    w.nativeFirstSeen.set(row.id,saved);
   }
   return report;
  };
 });
}
export function signalingTiming(page:Page){return page.evaluate(async()=>({timeline:(window as any).signalingTiming,native:[...(window as any).nativeFirstSeen.values()],samples:await (window as any).finch.inboundStats()}));}
