import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SpeechGate} from '../packages/live-speech/src/speech-gate.js';
import {createSpeechDetector} from '../packages/live-speech/src/speech-detector.js';
test('silence never leaves the speech gate, speech ends at silence and DTX idle, utterances stay within 60 seconds',async()=>{
 let sends=0,commits=0,speech=false;
 const gate=new SpeechGate({mode:'vad',detect:async()=>({speech}),reset(){}},()=>{sends++;return true;},()=>{commits++;});
 for(let i=0;i<20;i++)await gate.write(Buffer.alloc(4800));assert.equal(sends,0);
 speech=true;for(let i=0;i<5;i++)await gate.write(Buffer.alloc(4800));
 speech=false;for(let i=0;i<12;i++)await gate.write(Buffer.alloc(4800));assert.equal(commits,1);assert.ok(sends>0);
 speech=true;for(let i=0;i<610;i++)await gate.write(Buffer.alloc(4800));assert.equal(commits,2);
 gate.idle(performance.now()+2000);assert.equal(commits,3);gate.close();
});
test('pinned Silero rejects digital silence',async()=>{
 const vad=await createSpeechDetector();for(let i=0;i<10;i++)assert.equal((await vad.detect(Buffer.alloc(4800))).speech,false);vad.reset();
});
