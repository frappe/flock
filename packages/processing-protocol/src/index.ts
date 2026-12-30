export {opusSamples,rtpPayload} from './opus.js';
export type CaptionText = {id:string; text:string; final:boolean};
export type Spoken = {startedMsAgo:number; endedMsAgo:number; paused:boolean};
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
 | {type:'text'; stream:number; text:CaptionText; spoken?:Spoken}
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
  url => url.protocol === tls || (url.protocol === local && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)),
  'Processing endpoints require TLS outside loopback',
 );
}
