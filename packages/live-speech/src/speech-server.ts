import {createHash,timingSafeEqual} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';

const MAX_BODY=8*1024*1024;
const RATE=24000;
const HEADER=44;

type Options={model:string;key:()=>string;recognize:(samples:Float32Array)=>Promise<string>;maxWaiting?:number};

const digest=(value:string)=>createHash('sha256').update(value).digest();

function reply(response:ServerResponse,status:number,body:unknown){
 response.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
}

async function read(request:IncomingMessage){
 const parts:Buffer[]=[];
 let size=0;
 for await(const chunk of request){
  const part=Buffer.from(chunk);
  size+=part.length;
  if(size>MAX_BODY)return undefined;
  parts.push(part);
 }
 return new Uint8Array(Buffer.concat(parts));
}

async function clip(request:IncomingMessage){
 const body=await read(request);
 if(!body)return undefined;
 const form=await new Response(body,{headers:{'content-type':request.headers['content-type']??''}}).formData();
 const audio=form.get('file');
 if(!(audio instanceof Blob))return undefined;
 const wav=Buffer.from(await audio.arrayBuffer());
 const plain=wav.length>HEADER&&wav.toString('latin1',0,4)==='RIFF'&&wav.toString('latin1',8,16)==='WAVEfmt '&&wav.readUInt16LE(20)===1
  &&wav.readUInt16LE(22)===1&&wav.readUInt32LE(24)===RATE&&wav.readUInt16LE(34)===16&&wav.toString('latin1',36,40)==='data';
 if(!plain)return undefined;
 const samples=new Float32Array((wav.length-HEADER)>>1);
 for(let i=0;i<samples.length;i++)samples[i]=wav.readInt16LE(HEADER+i*2)/32768;
 return samples;
}

/** Answers the two OpenAI-compatible requests Flock makes, one clip at a time. */
export function speechServer(options:Options){
 const {maxWaiting=64}=options;
 let waiting=0;
 let last:Promise<unknown>=Promise.resolve();
 const allowed=(request:IncomingMessage)=>timingSafeEqual(digest(request.headers.authorization??''),digest('Bearer '+options.key()));

 async function transcribe(request:IncomingMessage,response:ServerResponse){
  const samples=await clip(request).catch(()=>undefined);
  if(!samples){reply(response,415,{error:{message:'Send mono 16-bit 24 kHz WAV'}});return;}
  if(waiting>=maxWaiting){reply(response,429,{error:{message:'Too many clips are waiting'}});return;}
  waiting++;
  const turn=last.then(async()=>response.destroyed?undefined:options.recognize(samples)).finally(()=>{waiting--;});
  last=turn.catch(()=>{});
  const text=await turn;
  if(text!==undefined)reply(response,200,{text});
 }

 return createServer((request,response)=>{
  if(!allowed(request)){request.resume();reply(response,401,{error:{message:'Wrong key'}});return;}
  if(request.method==='GET'&&request.url==='/v1/models'){reply(response,200,{data:[{id:options.model,object:'model'}]});return;}
  if(request.method==='POST'&&request.url==='/v1/audio/transcriptions'){
   transcribe(request,response).catch(()=>{
    console.error('A clip could not be recognized');
    if(!response.headersSent)reply(response,500,{error:{message:'Recognition failed'}});
   });
   return;
  }
  request.resume();
  reply(response,404,{error:{message:'Not found'}});
 });
}
