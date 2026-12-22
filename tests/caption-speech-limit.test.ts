import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {ProcessingGateway} from '../packages/server/src/captions/processing.js';

test('running captions go straight to capacity when a project runs out of speech minutes, and retry slowly',async()=>{
 const attempt='a'.repeat(32),starts:string[]=[],statuses:string[]=[];
 let exhausted=false;
 const first=Promise.withResolvers<{run:string;url:string}>();
 const store={call:async(action:string,body:{run:string;url:string})=>{
  if(action==='processing-start'){
   starts.push(body.run);first.resolve(body);
   if(exhausted)throw Object.assign(new Error('refused'),{code:'project_speech_limit'});
  }
  return exhausted?{run:body.run,state:'cancelled',reason:'speech_limit'}:{run:body.run,state:'running',attempt,remaining_ms:3000};
 }};
 const gateway=await ProcessingGateway.start(store as never,{pool:'speech-limit'});
 const run=gateway.room({project:'p',room:'r',session:'s'});
 try{
  run.setDemand(true);
  run.track({authorized:()=>false,events:{status:(value:string)=>statuses.push(value),text:()=>{}}} as never);
  const {run:id,url}=await first.promise;
  const worker=new WebSocket(url,{headers:{authorization:'Bearer '+'b'.repeat(64),'x-flock-run':id,'x-flock-attempt':attempt}});
  await once(worker,'open');
  const closed=once(worker,'close');
  exhausted=true;
  await closed;
  await new Promise(resolve=>setTimeout(resolve,1500));
  assert.equal(starts.length,2);
  assert.deepEqual([...new Set(statuses)],['connecting','capacity']);
 }finally{run.setDemand(false);await gateway.close();}
});
