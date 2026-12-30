import {readFileSync} from 'node:fs';
export type CaptionServer={url:string;model:string;language?:string;prompt?:string;phrases?:boolean;key:()=>string};
const BATCH_MODEL='morph/transcribe';
const MIXED_PROMPT='कल की meeting में हमने budget discuss किया। अब आप अपना update share कर दीजिए, ठीक है?';
export function captionConfig(env:NodeJS.ProcessEnv=process.env):CaptionServer|undefined{
 const {STT_URL:address,STT_API_KEY_FILE:keyFile}=env;
 if(!address&&!keyFile)return undefined;
 if(!address||!keyFile)throw Error('Captions require STT_URL and STT_API_KEY_FILE');
 const url=new URL(address);
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error('Invalid STT_URL');
 const key=()=>{
  const value=readFileSync(keyFile,'utf8').trim();
  if(!value||value.length>4096||/[\r\n]/.test(value))throw Error('Invalid caption key file');
  return value;
 };
 key();
 const mode=env.FLOCK_CAPTION_MODE?.trim()||'phrases';
 if(mode!=='live'&&mode!=='phrases')throw Error('FLOCK_CAPTION_MODE must be live or phrases');
 const phrases=mode==='phrases';
 const language=env.STT_LANGUAGE?.trim()||undefined;
 const batch=env.STT_BATCH_MODEL?.trim()||BATCH_MODEL;
 const prompt=env.FLOCK_CAPTION_PROMPT?.trim()||(batch===BATCH_MODEL&&!language?MIXED_PROMPT:'none');
 const path=url.pathname.replace(/\/+$/,'');
 return {
  url:url.origin+(path||'/v1'),key,phrases,
  model:phrases?batch:env.STT_MODEL?.trim()||'morph/transcribe-live',
  language:phrases?language?.split('-')[0].toLowerCase():language,
  prompt:phrases&&prompt!=='none'?prompt:undefined,
 };
}
export function draftInterval(env:NodeJS.ProcessEnv=process.env):number{
 const value=Number(env.FLOCK_CAPTION_DRAFT_MS?.trim()||1500);
 return Number.isFinite(value)&&value>=0?value:1500;
}
