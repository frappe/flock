import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SpeechGate} from '../packages/live-speech/src/speech-gate.js';
import {SileroSpeechDetector, VadResampler, createSpeechDetector} from '../packages/live-speech/src/speech-detector.js';
test('silence never leaves the speech gate, speech ends at silence and DTX idle, utterances stay within 60 seconds',async()=>{
 let sends=0,commits=0,speech=false;
 const gate=new SpeechGate({mode:'vad',detect:async()=>({speech}),reset(){}},()=>{sends++;return true;},()=>{commits++;});
 for(let i=0;i<20;i++)await gate.write(Buffer.alloc(4800));assert.equal(sends,0);
 speech=true;for(let i=0;i<5;i++)await gate.write(Buffer.alloc(4800));
 speech=false;for(let i=0;i<12;i++)await gate.write(Buffer.alloc(4800));assert.equal(commits,1);assert.ok(sends>0);
 speech=true;for(let i=0;i<610;i++)await gate.write(Buffer.alloc(4800));assert.equal(commits,2);
 gate.idle(performance.now()+2000);assert.equal(commits,3);gate.close();
});
test('pinned Silero rejects digital silence and survives mid-inference reset without mutating in-flight buffers',async()=>{
 const vad=await createSpeechDetector();
 for(let i=0;i<10;i++)assert.equal((await vad.detect(Buffer.alloc(4800))).speech,false);
 vad.reset();

 let calls=0;
 let seenState!: Float32Array;
 let seenInput!: Float32Array;
 let secondState!: Float32Array;
 let entered!: () => void;
 let release!: () => void;
 const enteredPromise = new Promise<void>(r => { entered = r; });
 const releasePromise = new Promise<void>(r => { release = r; });
 const mockDetector = SileroSpeechDetector.fromSession({
  run: async feeds => {
   calls++;
   const stateData = feeds.state.data instanceof Float32Array ? feeds.state.data : new Float32Array(256);
   const inputData = feeds.input.data instanceof Float32Array ? feeds.input.data : new Float32Array(576);
   if (calls === 1) {
    return {output: {type: 'float32', data: Float32Array.from([0.8])}, stateN: {type: 'float32', data: new Float32Array(256).fill(0.25)}};
   }
   if (calls === 2) {
    seenState = stateData;
    seenInput = inputData;
    entered();
    await releasePromise;
    return {output: {type: 'float32', data: Float32Array.from([0.9])}, stateN: {type: 'float32', data: new Float32Array(256).fill(0.5)}};
   }
   secondState = stateData;
   return {output: {type: 'float32', data: Float32Array.from([0.1])}, stateN: {type: 'float32', data: new Float32Array(256)}};
  },
 });
 const pcm = Buffer.alloc(1600);
 for (let i = 0; i < 800; i++) pcm.writeInt16LE(Math.round(Math.sin(i * 0.1) * 10000), i * 2);
 assert.equal((await mockDetector.detect(pcm)).speech, true);
 const inFlight = mockDetector.detect(pcm);
 await enteredPromise;
 const stateBeforeReset = Float32Array.from(seenState);
 const inputBeforeReset = Float32Array.from(seenInput);
 assert.equal(stateBeforeReset[0], 0.25);
 mockDetector.reset();
 assert.deepEqual(seenState, stateBeforeReset);
 assert.deepEqual(seenInput, inputBeforeReset);
 release();
 assert.deepEqual(await inFlight, {speech: false});
 assert.equal((await mockDetector.detect(pcm)).speech, false);
 assert.notEqual(secondState, seenState);
 assert.equal(secondState[0], 0);
});
test('VadResampler matches reference Blackman-sinc polyphase FIR across arbitrary chunk sizes', () => {
 const kernels = [0, 0.5].map(fraction => {
  const taps = new Float64Array(63);
  let sum = 0;
  for (let index = 0; index < 63; index++) {
   const position = index - 31 + fraction;
   const cutoff = 7200 / 24000;
   const sinc = position === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * position) / (Math.PI * position);
   const window = 0.42 - 0.5 * Math.cos((2 * Math.PI * index) / 62) + 0.08 * Math.cos((4 * Math.PI * index) / 62);
   const value = sinc * window;
   taps[index] = value;
   sum += value;
  }
  return taps.map(v => v / sum);
 });
 const reference = (pcm: Buffer): Float32Array => {
  const ring = new Float64Array(63);
  let head = 0, phase = 0;
  const out: number[] = [];
  for (let i = 0; i < pcm.length; i += 2) {
   ring[head] = pcm.readInt16LE(i) / 32768;
   if (phase === 0 || phase === 1) {
    const k = kernels[phase]!;
    let sum = 0;
    for (let t = 0; t < 63; t++) sum += ring[(head - t + 63) % 63]! * k[t]!;
    out.push(Math.fround(sum));
   }
   head = (head + 1) % 63;
   phase = (phase + 1) % 3;
  }
  return Float32Array.from(out);
 };
 const totalSamples = 5000;
 const full = Buffer.alloc(totalSamples * 2);
 for (let i = 0; i < totalSamples; i++) {
  const s = Math.sin(i * 0.13) * 18000 + Math.cos(i * 0.71) * 9000;
  full.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s))), i * 2);
 }
 const expected = reference(full);
 for (const chunkSizes of [[4800], [2, 4, 6, 14, 38, 1920], [10, 12, 100]]) {
  const resampler = new VadResampler();
  const out = new Float32Array(totalSamples);
  let written = 0, offset = 0, ci = 0;
  while (offset < full.length) {
   const size = Math.min(chunkSizes[ci++ % chunkSizes.length]!, full.length - offset);
   written = resampler.processPcm(full.subarray(offset, offset + size), out, written);
   offset += size;
  }
  assert.equal(written, expected.length);
  for (let i = 0; i < written; i++) {
   assert.ok(Math.abs(out[i]! - expected[i]!) < 1e-6, `sample ${i}: ${out[i]} vs ${expected[i]}`);
  }
 }
});
