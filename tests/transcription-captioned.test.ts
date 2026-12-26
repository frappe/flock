import assert from 'node:assert/strict';
import test from 'node:test';
import {CaptionedSources} from '../packages/server/src/transcription/captioned.js';

function fixture(){
 const captioned=new CaptionedSources(),texts:Record<string,string>={};
 captioned.listening('ada',true,0);
 captioned.begin(1000);
 return {
  captioned,texts,
  source:(name:string,start:number,end:number)=>captioned.source('ada',{start,end,fill:text=>{texts[name]=text;}}),
  say:(text:string,from:number,to:number,ended=true)=>captioned.phrase('ada',{text,from,to,ended}),
 };
}

test('a source takes the phrases that began in it once all of them are answered',()=>{
 const {source,say,texts}=fixture();
 source('first',2000,12_000);
 say('One.',1800,5000);
 say('Two is long',6000,11_500,false);
 assert.equal(Object.keys(texts).length,0);
 say('and goes on.',11_500,14_000);
 assert.equal(texts.first,'One. Two is long and goes on.');
 source('second',12_000,14_100);
 assert.equal(texts.second,'');
 source('after a tail',14_100,16_500);
 assert.equal(texts['after a tail'],undefined);
 source('third',17_000,19_000);
 say('Three.',16_800,18_800);
 assert.equal(texts.third,'Three.');
});

test('the end of a captioned sentence is not recognized a second time',()=>{
 const {captioned,source,say,texts}=fixture();
 source('first',2000,12_000);
 say('It ends in the next source.',9000,13_000);
 source('tail and quiet',12_000,22_000);
 source('only noise',22_000,32_000);
 captioned.tick(90_000);
 assert.deepEqual(texts,{first:'It ends in the next source.','tail and quiet':''});
});

test('noise after the last phrase waits until no answer can still come',()=>{
 const {captioned,source,say,texts}=fixture();
 source('noisy',2000,8000);
 say('Hello.',2000,4000);
 captioned.tick(37_999);
 assert.equal(Object.keys(texts).length,0);
 captioned.tick(38_000);
 assert.deepEqual(texts,{noisy:'Hello.'});
});

test('speech captions may have missed goes to the batch job',()=>{
 const {captioned,source,say,texts}=fixture();
 source('unheard',2000,4000);
 captioned.tick(40_000);
 source('interrupted',41_000,43_000);
 captioned.listening('ada',false);
 captioned.listening('ada',true,42_000);
 source('across',42_500,46_000);
 say('a sentence.',42_800,46_000);
 captioned.tick(90_000);
 assert.deepEqual(texts,{across:'a sentence.'});
});

test('a phrase from an unfilled source keeps the next one for the batch job too',()=>{
 const {captioned,source,say,texts}=fixture();
 captioned.listening('ada',false);
 captioned.listening('ada',true,3000);
 source('partly heard',2000,12_000);
 source('next',12_000,22_000);
 say('It starts here and',11_000,16_000,false);
 say('ends here.',16_000,21_900);
 source('last',30_000,32_000);
 say('Fine.',29_900,31_900);
 assert.deepEqual(texts,{last:'Fine.'});
});

test('words from before the capture started stay out of it',()=>{
 const {source,say,texts}=fixture();
 say('Private.',100,900);
 source('first',1000,5000);
 say('Still private, then not.',700,4900);
 assert.equal(Object.keys(texts).length,0);
 source('second',8000,9000);
 say('Public.',7900,9000);
 assert.deepEqual(texts,{second:'Public.'});
});

test('nothing is kept without a capture',()=>{
 const {captioned,source,say,texts}=fixture();
 captioned.end();
 source('first',2000,4000);
 say('Hello.',2000,4000);
 captioned.begin(5000);
 captioned.tick(90_000);
 assert.equal(Object.keys(texts).length,0);
});
