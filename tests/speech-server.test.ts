import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import type {AddressInfo} from 'node:net';
import {speechServer} from '../packages/live-speech/src/speech-server.js';
import {CaptionPhrases} from '../packages/live-speech/src/phrases.js';

const key='local-key';

async function serve(recognize:(samples:Float32Array)=>Promise<string>,run:(url:string)=>Promise<void>,maxWaiting?:number){
 const server=speechServer({model:'parakeet',key:()=>key,recognize,maxWaiting});
 await new Promise<void>(resolve=>{server.listen(0,'127.0.0.1',resolve);});
 const address=server.address() as AddressInfo;
 try{await run('http://127.0.0.1:'+address.port+'/v1');}
 finally{server.closeAllConnections();server.close();}
}
function phrases(url:string,texts:string[],failures:string[]){
 return new CaptionPhrases({server:{url,model:'parakeet',phrases:true,key:()=>key},
  onTranscript:({text})=>texts.push(text),onSamples:()=>{},onFailure:status=>failures.push(status),onRecovery:()=>{},
  onUpload:()=>{},leased:()=>true,retryMs:()=>1000,againMs:5});
}
async function until(check:()=>boolean){
 const end=performance.now()+3000;
 while(!check()){
  if(performance.now()>end)throw Error('Speech server condition timed out');
  await wait(5);
 }
}

test('phrases are recognized one at a time from the samples that were sent',async()=>{
 const heard:number[][]=[];
 let running=0,most=0;
 await serve(async samples=>{
  most=Math.max(most,++running);
  await wait(10);
  running--;
  heard.push([samples.length,samples[0]]);
  return 'phrase '+heard.length;
 },async url=>{
  const texts:string[]=[],failures:string[]=[];
  const captions=phrases(url,texts,failures);
  for(const level of [8192,-16384]){
   const pcm=Buffer.alloc(4800);
   for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(level,i);
   captions.append(pcm);
   captions.commit();
  }
  await until(()=>texts.length===2);
  captions.close();
  assert.deepEqual(failures,[]);
  assert.equal(most,1);
  assert.deepEqual(heard.toSorted((a,b)=>b[1]-a[1]),[[2400,0.25],[2400,-0.5]]);
 });
});

test('it lists its model, and refuses a wrong key, a bad clip and a full queue',async()=>{
 let release=()=>{};
 const held=new Promise<void>(resolve=>{release=resolve;});
 await serve(async()=>{await held;return 'late';},async url=>{
  const headers={authorization:'Bearer '+key};
  const models=await fetch(url+'/models',{headers});
  assert.deepEqual(await models.json(),{data:[{id:'parakeet',object:'model'}]});
  assert.equal((await fetch(url+'/models',{headers:{authorization:'Bearer other'}})).status,401);
  const form=new FormData();
  form.set('file',new Blob(['not audio']),'speech.wav');
  assert.equal((await fetch(url+'/audio/transcriptions',{method:'POST',headers,body:form})).status,415);
  assert.equal((await fetch(url+'/audio/transcriptions',{method:'POST',headers,body:'x'})).status,415);
  const texts:string[]=[],failures:string[]=[];
  const first=phrases(url,texts,failures),second=phrases(url,[],failures);
  first.append(Buffer.alloc(4800));
  first.commit();
  await wait(50);
  second.append(Buffer.alloc(4800));
  second.commit();
  await until(()=>failures.length===1);
  assert.deepEqual(failures,['capacity']);
  release();
  await until(()=>texts.length===1);
  first.close();
  second.close();
 },1);
});
