import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Call} from '../packages/core/src/index.js';
import {twiceAtOnce} from './fixtures/replay.js';

test('overlapping SDK actions share one send and release it on success or error',async t=>{
  const call=new Call();
  const sent:{method:string; data:unknown; opId?:string}[]=[];
  let reject=false;
  Object.assign(call,{resumeKey:'test',sendSignalRequest:async(method:string,data:unknown,_timeout:number,opId?:string)=>{
    sent.push({method,data,opId});
    if(reject)throw Error('failed');
    return {};
  }});
  const actions=[
    ()=>call.createPoll('Q',['a','b']),()=>call.votePoll('poll',1),()=>call.closePoll('poll'),
    ()=>call.pinChat('message'),()=>call.setHand(true),()=>call.toggleCapture(true,{video:true,transcription:false}),
    ()=>call.toggleTranscription(true),()=>call.toggleCaptions(true),()=>call.sendChat('hello'),
    ()=>call.moderateParticipant('person','ban_subject'),()=>call.setRole('person','cohost'),
    ()=>call.decideLobby('admit',[]),
  ];
  for(const action of actions){
    sent.length=0;
    await Promise.all(twiceAtOnce<Promise<unknown>>(t,action));
    assert.equal(sent.length,1,sent[0].method);
    assert.ok(sent[0].opId);
    await action();
    assert.equal(sent.length,2);
    assert.notEqual(sent[0].opId,sent[1].opId);
  }
  sent.length=0;
  await Promise.all([call.setHand(true),call.setHand(false),call.setHand(true)]);
  assert.equal(sent.length,3);
  reject=true;
  const failed=await Promise.allSettled(twiceAtOnce(t,()=>call.sendChat('retry')));
  assert.deepEqual(failed.map(r=>r.status),['rejected','rejected']);
  reject=false;
  await call.sendChat('retry');
  assert.equal(sent.length,5);
});
