import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Call} from '../packages/core/src/engine.js';

test('identical overlapping SDK actions share one send, on success or error',async()=>{
  const call=new Call();
  let sent=0,reject=false;
  Object.assign(call,{resumeKey:'test',sendSignalRequest:async()=>{sent++;if(reject)throw Error('failed');return {};}});
  for(const action of [
    ()=>call.createPoll('Q',['a','b']),()=>call.votePoll('poll',1),()=>call.closePoll('poll'),
    ()=>call.pinChat('message'),()=>call.setHand(true),()=>call.toggleCapture(true,{video:true,transcription:false}),
    ()=>call.toggleTranscription(true),()=>call.toggleCaptions(true),()=>call.sendChat('hello'),
    ()=>call.moderateParticipant('person','ban_subject'),()=>call.setRole('person','cohost'),()=>call.decideLobby('admit',[]),
  ]){
    sent=0;reject=false;
    await Promise.all([action(),action()]);
    assert.equal(sent,1,action.toString());
    reject=true;
    assert.deepEqual((await Promise.allSettled([action(),action()])).map(r=>r.status),['rejected','rejected']);
    assert.equal(sent,2,action.toString());
  }
  sent=0;reject=false;
  await Promise.all([call.setHand(true),call.setHand(false),call.setHand(true)]);
  assert.equal(sent,3);
});
