import {test} from 'node:test';
import assert from 'node:assert/strict';
import {opusSamples,rtpPayload} from '../packages/processing-protocol/src/index.js';
import {OpusPcm} from '../packages/live-speech/src/opus-pcm.js';

const packet=(...head:number[])=>(body=0)=>Buffer.concat([Buffer.from(head),Buffer.alloc(body,1)]);

test('packet length follows RFC 6716 framing and malformed packets have none',()=>{
 const wide=0x78,hybrid20=wide;
 assert.equal(opusSamples(packet(hybrid20)(60)),960);
 assert.equal(opusSamples(packet(hybrid20)()),960);
 assert.equal(opusSamples(packet(hybrid20|1)(60)),1920);
 assert.equal(opusSamples(packet(hybrid20|1)(61)),0);
 assert.equal(opusSamples(packet(hybrid20|2,10)(30)),1920);
 assert.equal(opusSamples(packet(hybrid20|2,31)(30)),0);
 assert.equal(opusSamples(packet(hybrid20|3,3)(60)),2880);
 assert.equal(opusSamples(packet(hybrid20|3,3)(61)),0);
 assert.equal(opusSamples(packet(hybrid20|3,0)(60)),0);
 assert.equal(opusSamples(packet(hybrid20|3,7)(70)),0);
 assert.equal(opusSamples(packet(hybrid20|3,128|2,20)(60)),1920);
 assert.equal(opusSamples(packet(hybrid20|3,128|2,61)(60)),0);
 assert.equal(opusSamples(packet(hybrid20|3,64|2,10)(30)),1920);
 assert.equal(opusSamples(packet(hybrid20|3,64|2,40)(30)),0);
 assert.equal(opusSamples(packet(hybrid20|3)()),0);
 assert.equal(opusSamples(packet(0x18)(20)),2880);
 assert.equal(opusSamples(packet(0xe0)(20)),120);
 assert.equal(opusSamples(packet(hybrid20)(1276)),0);
 assert.equal(opusSamples(Buffer.alloc(0)),0);
});

test('an RTP payload excludes contributing sources, extensions and padding',()=>{
 const header=Buffer.alloc(12);
 header[0]=0x80;
 assert.deepEqual(rtpPayload(Buffer.concat([header,Buffer.from([1,2,3])])),Buffer.from([1,2,3]));
 header[0]=0x80|0x20|0x10|1;
 const extension=Buffer.from([0xbe,0xde,0,1,9,9,9,9]);
 assert.deepEqual(rtpPayload(Buffer.concat([header,Buffer.alloc(4),extension,Buffer.from([1,2,3,0,2])])),Buffer.from([1,2,3]));
 assert.equal(rtpPayload(Buffer.concat([header,Buffer.alloc(4),Buffer.from([0xbe,0xde,1,0])])),undefined);
 assert.equal(rtpPayload(header.subarray(0,11)),undefined);
 header[0]=0;
 assert.equal(rtpPayload(Buffer.concat([header,Buffer.from([1])])),undefined);
});

test('the decoder turns packets into 24 kHz mono, ignores malformed ones and survives noise',async t=>{
 const decoder=await OpusPcm.open();
 t.after(()=>decoder.close());
 const errors=t.mock.method(console,'error',()=>{});
 assert.equal(decoder.decode(packet(0x78)()).length,960);
 assert.equal(decoder.decode(Buffer.from([0xff,0xff,1,2,3])).length,0);
 let seed=1;
 for(let i=0;i<3000;i++){
  const noise=Buffer.from(Array.from({length:1+i%200},()=>(seed=seed*48271%2147483647)&255));
  assert.equal(decoder.decode(noise).length,opusSamples(noise));
 }
 assert.equal(errors.mock.callCount(),0);
});
