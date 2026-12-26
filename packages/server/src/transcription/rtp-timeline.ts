import {rtpPayload} from '@flock/processing-protocol';

const MAX_DRIFT_MS=1000;
const LONG_GAP_MS=2000;

export function rtpTimeline(packet:(opus:Buffer,at:number)=>void,gap:(start:number,end:number)=>void){
 let last:{sequence:number;timestamp:number;arrival:number}|undefined;
 let origin={at:0,timestamp:0};
 return (rtp:Buffer,arrival=performance.now())=>{
  const sequence=rtp.readUInt16BE(2),timestamp=rtp.readUInt32BE(4);
  if(last){
   const step=(sequence-last.sequence+65536)%65536;
   if(step===0||step>=32768)return;
   if(step>1){
    const elapsed=((timestamp-last.timestamp)>>>0)/48;
    gap(last.arrival,elapsed<=LONG_GAP_MS?last.arrival+elapsed:arrival);
   }
  }else origin={at:arrival,timestamp};
  last={sequence,timestamp,arrival};
  let at=origin.at+((timestamp-origin.timestamp)|0)/48;
  if(Math.abs(at-arrival)>MAX_DRIFT_MS){origin={at:arrival,timestamp};at=arrival;}
  const opus=rtpPayload(rtp);
  if(opus)packet(opus,at);
 };
}
