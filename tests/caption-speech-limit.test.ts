import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ProcessingGateway} from '../packages/server/src/captions/processing.js';

test('captions show capacity, never unavailable, when a project runs out of speech minutes, and retry slowly',async()=>{
 const calls:string[]=[],statuses:string[]=[];
 const store={call:async(action:string,body:{run:string})=>{
  calls.push(action);
  if(calls.length===1)return {run:body.run,state:'queued'};
  if(action==='processing-touch')return {run:body.run,state:'cancelled',reason:'speech_limit'};
  throw Object.assign(new Error('refused'),{code:'project_speech_limit'});
 }};
 const gateway=await ProcessingGateway.start(store as never,{pool:'speech-limit'});
 const run=gateway.room({project:'p',room:'r',session:'s'});
 try{
  run.setDemand(true);
  run.track({events:{status:(value:string)=>statuses.push(value),text:()=>{}}} as never);
  await new Promise(resolve=>setTimeout(resolve,2200));
  assert.equal(calls.filter(action=>action==='processing-start').length,2);
  assert.equal(calls.filter(action=>action==='processing-touch').length,1);
  assert.deepEqual([...new Set(statuses)],['connecting','capacity']);
 }finally{run.setDemand(false);await gateway.close();}
});
