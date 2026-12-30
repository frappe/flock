import {readFileSync} from 'node:fs';
export type CaptionServer={url:string;model:string;language?:string;key:()=>string};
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
 const path=url.pathname.replace(/\/+$/,'');
 return {
  url:url.origin+(path||'/v1'),key,
  model:env.STT_MODEL?.trim()||'morph/transcribe-live',
  language:env.STT_LANGUAGE?.trim()||undefined,
 };
}
