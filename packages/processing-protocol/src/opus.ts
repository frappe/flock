const MAX_PACKET_SAMPLES=5760;
const MAX_FRAME_BYTES=1275;

export function rtpPayload(rtp:Buffer):Buffer|undefined{
 if(rtp.length<12||rtp[0]>>6!==2)return undefined;
 let start=12+4*(rtp[0]&15),end=rtp.length;
 if(rtp[0]&16){
  if(start+4>end)return undefined;
  start+=4+4*rtp.readUInt16BE(start+2);
 }
 if(rtp[0]&32)end-=rtp[end-1];
 return start<end?rtp.subarray(start,end):undefined;
}

function frameSamples(toc:number){
 const config=toc>>3;
 if(config<12)return [480,960,1920,2880][config&3];
 return config<16?[480,960][config&1]:[120,240,480,960][config&3];
}

function frameSize(packet:Buffer,at:number):[size:number,next:number]{
 const first=packet[at]??Infinity;
 return first<252?[first,at+1]:[first+4*(packet[at+1]??Infinity),at+2];
}

export function opusSamples(packet:Buffer):number{
 if(!packet.length)return 0;
 const code=packet[0]&3,frame=frameSamples(packet[0]);
 let body=packet.length-1;
 if(code===0)return body<=MAX_FRAME_BYTES?frame:0;
 if(code===1)return body%2===0&&body/2<=MAX_FRAME_BYTES?2*frame:0;
 if(code===2){
  const [size,next]=frameSize(packet,1),rest=packet.length-next-size;
  return rest>=0&&rest<=MAX_FRAME_BYTES?2*frame:0;
 }
 if(packet.length<2)return 0;
 const count=packet[1]&63;
 if(!count||count*frame>MAX_PACKET_SAMPLES)return 0;
 let at=2;
 body-=1;
 if(packet[1]&64)for(let more=255;more===255;){
  more=packet[at++]??Infinity;
  body-=1+(more===255?254:more);
 }
 if(!(packet[1]&128))return body>=0&&body%count===0&&body/count<=MAX_FRAME_BYTES?count*frame:0;
 for(let i=1;i<count;i++){
  const [size,next]=frameSize(packet,at);
  body-=size+next-at;
  at=next;
 }
 return body>=0&&body<=MAX_FRAME_BYTES?count*frame:0;
}
