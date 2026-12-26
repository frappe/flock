import {readFileSync} from 'node:fs';
const PRIVATE_STT_HOST = /^(127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\]|\[f[cd][0-9a-f]{2}:[0-9a-f:]+\]|localhost)$/i;
export type CaptionServer={url:string;model:string;language?:string;key:()=>string};
export function captionConfig(env:NodeJS.ProcessEnv=process.env):CaptionServer|undefined{
 const {STT_URL:address,STT_API_KEY_FILE:keyFile}=env;
 if(!address&&!keyFile)return undefined;
 if(!address||!keyFile)throw Error('Captions require STT_URL and STT_API_KEY_FILE');
 const url=new URL(address);
 const allowHttp=PRIVATE_STT_HOST.test(url.hostname)||env.FLOCK_ALLOW_INSECURE_STT==='1';
 if(!(url.protocol==='https:'||(url.protocol==='http:'&&allowHttp))||url.username||url.password||url.search||url.hash)throw Error('Invalid STT_URL');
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
