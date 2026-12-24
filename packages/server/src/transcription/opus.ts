import {opusSamples} from '@flock/processing-protocol';

const SAMPLES_PER_MS=48;
const SERIAL=1;
const MAX_PAGE_SEGMENTS=255;
const CRC=Uint32Array.from({length:256},(_,byte)=>{
 let value=byte<<24;
 for(let bit=0;bit<8;bit++)value=value<0?(value<<1)^0x04c11db7:value<<1;
 return value>>>0;
});

function page(sequence:number,granule:number,flags:number,packets:readonly Buffer[]):Buffer{
 const lacing:number[]=[];
 for(const {length} of packets){
  for(let left=length;left>=255;left-=255)lacing.push(255);
  lacing.push(length%255);
 }
 const header=Buffer.alloc(27+lacing.length);
 header.write('OggS');
 header[5]=flags;
 header.writeBigUInt64LE(BigInt(granule),6);
 header.writeUInt32LE(SERIAL,14);
 header.writeUInt32LE(sequence,18);
 header[26]=lacing.length;
 header.set(lacing,27);
 const data=Buffer.concat([header,...packets]);
 let crc=0;
 for(const byte of data)crc=((crc<<8)^CRC[(crc>>>24)^byte])>>>0;
 data.writeUInt32LE(crc,22);
 return data;
}

export function oggOpus(packets:readonly Buffer[]):Buffer{
 const head=Buffer.alloc(19);
 head.write('OpusHead');
 head[8]=1;
 head[9]=packets.some(packet=>packet[0]&4)?2:1;
 head.writeUInt32LE(48000,12);
 const tags=Buffer.alloc(21);
 tags.write('OpusTags');
 tags.writeUInt32LE(5,8);
 tags.write('flock',12);
 const pages=[page(0,0,2,[head]),page(1,0,0,[tags])];
 let batch:Buffer[]=[],segments=0,granule=0;
 for(const [index,packet] of packets.entries()){
  const size=Math.floor(packet.length/255)+1;
  if(segments+size>MAX_PAGE_SEGMENTS){pages.push(page(pages.length,granule,0,batch));batch=[];segments=0;}
  batch.push(packet);
  segments+=size;
  granule+=opusSamples(packet);
  if(index===packets.length-1)pages.push(page(pages.length,granule,4,batch));
 }
 return Buffer.concat(pages);
}

export const opusMs=(packet:Buffer)=>opusSamples(packet)/SAMPLES_PER_MS;
export const isSilence=(packet:Buffer)=>packet.length<=2;

export function silence(like:Buffer,ms:number):Buffer[]{
 const packet=Buffer.from([like[0]&252]);
 return Array.from({length:Math.max(0,Math.floor(ms/opusMs(packet)))},()=>packet);
}
