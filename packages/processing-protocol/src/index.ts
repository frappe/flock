import type {LookupAddress} from 'node:dns';
import {lookup} from 'node:dns/promises';
import {isIP,type LookupFunction} from 'node:net';

export {opusSamples,rtpPayload} from './opus.js';
export type CaptionText = {id:string; text:string; final:boolean};
export const captionStatuses = ['connecting','ready','unavailable','capacity','overloaded','expired','closed'] as const;
export type CaptionStatus = typeof captionStatuses[number];
export type SpeechHints = {names:string[]; title:string; vocabulary_version:string};

export type RunView =
 | {run:string; state:'queued'|'retry_wait'|'cancelled'; reason?:'speech_limit'}
 | {run:string; state:'running'; attempt:string; remaining_ms:number};
export type Claim = Extract<RunView,{state:'running'}> & {
 pool:string; credential:string; kind:'live_speech'; url:string;
};

export type TrackMessage =
 | {type:'track'; stream:number; payloadType:number; hints:SpeechHints}
 | {type:'hints'; stream:number; hints:SpeechHints}
 | {type:'close'; stream:number};

export type WorkerEvent =
 | {type:'receive'; stream:number}
 | {type:'status'; stream:number; status:CaptionStatus}
 | {type:'text'; stream:number; text:CaptionText}
 | {type:'samples'; stream:number; total:number};

export const MAX_TRACKS = 32;
export const MAX_PACKET_BYTES = 2048;
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const MAX_QUEUED_BYTES = 96 * 1024;
export const TRACK_PATH = '/processing';

export type ContentShare = {title:string; sharer_name:string; kind:string};

export type RawDataInput = Buffer | ArrayBuffer | Buffer[];

export function rawDataToBuffer(raw: RawDataInput): Buffer {
 if (Buffer.isBuffer(raw)) return raw;
 if (Array.isArray(raw)) return Buffer.concat(raw);
 return Buffer.from(raw);
}

export function decodeRawData(raw: RawDataInput): string {
 return rawDataToBuffer(raw).toString('utf8');
}

const PRIVATE_HOST = /^(127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\]|\[f[cd][0-9a-f]{2}:[0-9a-f:]+\]|localhost)$/;

function parseStrictUrl(value:string, allow:(url:URL)=>boolean, message:string){
 const url = new URL(value);
 if(url.username || url.password || url.search || url.hash || !allow(url))
  throw Error(message);
 return url;
}

export function controlUrl(value:string){
 return parseStrictUrl(
  value,
  url => url.protocol === 'https:' || (url.protocol === 'http:' && PRIVATE_HOST.test(url.hostname)),
  'Control requires TLS outside a private network',
 );
}

export function privateUrl(value:string, tls:string, local:string){
 return parseStrictUrl(
  value,
  url => url.protocol === tls || (url.protocol === local && ['127.0.0.1','[::1]'].includes(url.hostname)),
  'Processing endpoints require TLS outside loopback',
 );
}

function parseIpv4(ip:string):[number,number,number,number]|null{
 const parts=ip.split('.');
 if(parts.length!==4)return null;
 const out=parts.map(p=>(/^(?:0|[1-9]\d{0,2})$/.test(p)?Number(p):256));
 return out.every(n=>n<=255)?[out[0]!,out[1]!,out[2]!,out[3]!]:null;
}

function isBlockedIpv4([a,b,c]:[number,number,number,number],allowPrivate:boolean):boolean{
 if(a===0||(a===169&&b===254)||a>=224)return true;
 return !allowPrivate&&(a===10||a===127||(a===100&&b>=64&&b<=127)||(a===172&&b>=16&&b<=31)
  ||(a===192&&b===168)||(a===192&&b===0&&(c===0||c===2))||(a===198&&(b===18||b===19))
  ||(a===198&&b===51&&c===100)||(a===203&&b===0&&c===113));
}

function parseIpv6(ip:string):number[]|null{
 const halves=ip.split('%')[0]!.toLowerCase().split('::');
 if(halves.length>2)return null;
 const parseSide=(side:string):number[]|null=>{
  if(!side)return [];
  const tokens=side.split(':'),out:number[]=[];
  for(let i=0;i<tokens.length;i++){
   const t=tokens[i]!;
   if(t.includes('.')){
    const v4=i===tokens.length-1?parseIpv4(t):null;
    if(!v4)return null;
    out.push((v4[0]<<8)|v4[1],(v4[2]<<8)|v4[3]);
   }else if(/^[0-9a-f]{1,4}$/.test(t))out.push(Number.parseInt(t,16));
   else return null;
  }
  return out;
 };
 const left=parseSide(halves[0]!),right=halves.length===2?parseSide(halves[1]!):[];
 if(!left||!right)return null;
 const missing=8-left.length-right.length;
 return halves.length===1?(missing===0?left:null):missing>=1?[...left,...Array.from({length:missing},()=>0),...right]:null;
}

function embeddedIpv4(g:number[]):[number,number,number,number]|null{
 const pair=(hi:number,lo:number):[number,number,number,number]=>[hi>>8,hi&0xff,lo>>8,lo&0xff];
 const z01=g[0]===0&&g[1]===0,z25=g[2]===0&&g[3]===0&&g[4]===0&&g[5]===0;
 if(z01&&g[2]===0&&g[3]===0&&((g[4]===0&&g[5]===0xffff)||(g[4]===0xffff&&g[5]===0)))return pair(g[6]!,g[7]!);
 if((z01&&z25&&(g[6]!==0||g[7]!>1))||(g[0]===0x0064&&g[1]===0xff9b&&(z25||g[2]===1)))return pair(g[6]!,g[7]!);
 if(g[0]===0x2002)return pair(g[1]!,g[2]!);
 return g[0]===0x2001&&g[1]===0?pair(g[6]!^0xffff,g[7]!^0xffff):null;
}

export function isBlockedEndpointIp(raw:string,allowPrivate:boolean):boolean{
 const ip=raw.trim().replace(/^\[|\]$/g,'');
 const v4=parseIpv4(ip);
 if(v4)return isBlockedIpv4(v4,allowPrivate);
 const g=parseIpv6(ip);
 if(!g||g.every(v=>v===0)||(g[0]!&0xffc0)===0xfe80||(g[0]!&0xffc0)===0xfec0||(g[0]!&0xff00)===0xff00)return true;
 if(g[0]===0xfd00&&g[1]===0x0ec2&&g[2]===0&&g[3]===0&&g[4]===0&&g[5]===0&&g[6]===0&&g[7]===0x0254)return true;
 const emb=embeddedIpv4(g);
 if(emb&&isBlockedIpv4(emb,allowPrivate))return true;
 return !allowPrivate&&(
  (g.slice(0,7).every(v=>v===0)&&g[7]===1)||(g[0]!&0xfe00)===0xfc00
  ||(g[0]===0x0100&&g[1]===0&&g[2]===0&&g[3]===0)||(g[0]===0x0064&&g[1]===0xff9b&&g[2]===1)
  ||(g[0]===0x2001&&(g[1]===0||g[1]===0x0db8||(g[1]===2&&g[2]===0)||(g[1]!&0xfff0)===0x0010||(g[1]!&0xfff0)===0x0020))
 );
}

export async function resolveSafeEndpointAddresses(url:URL,allowPrivate:boolean,errorMessage='blocked_endpoint'):Promise<LookupAddress[]>{
 const host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');
 const literalFamily=isIP(host);
 if(literalFamily){
  if(isBlockedEndpointIp(host,allowPrivate))throw Error(errorMessage);
  return [{address:host,family:literalFamily}];
 }
 const resolved=await lookup(host,{all:true,verbatim:true});
 if(!resolved.length)throw Error(errorMessage);
 for(const entry of resolved){
  if(isBlockedEndpointIp(entry.address,allowPrivate))throw Error(errorMessage);
 }
 return resolved;
}

export function pinnedEndpointLookup(addresses:readonly LookupAddress[]):LookupFunction{
 return (_h,options,cb)=>options.all
  ?cb(null,addresses.map(e=>({address:e.address,family:e.family})))
  :cb(null,addresses[0]!.address,addresses[0]!.family);
}

export function sanitizeSpeechHints(raw:unknown):SpeechHints{
 const clean=(v:unknown,max:number)=>{
  if(typeof v!=='string')return '';
  let out='';
  for(let i=0;i<v.length&&out.length<max;i++){
   const c=v.charCodeAt(i);
   out+=c<32||c===127?' ':v[i];
  }
  return out.trim();
 };
 const obj=raw&&typeof raw==='object'&&!Array.isArray(raw)?Object.fromEntries(Object.entries(raw)):{};
 const namesRaw=Array.isArray(obj.names)?obj.names:[];
 const names:string[]=[];
 for(const item of namesRaw){
  const text=clean(item,80);
  if(text&&!names.includes(text))names.push(text);
  if(names.length>=64)break;
 }
 return {names,title:clean(obj.title,140),vocabulary_version:clean(obj.vocabulary_version,64)};
}
