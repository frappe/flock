import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {CaptionPhrases} from '../packages/live-speech/src/phrases.js';
import type {Spoken} from '@flock/processing-protocol';
import {captionStandIn} from './fixtures/caption-server.js';
import {until} from './fixtures/until.js';

const FRAME=1920;
const loud=Buffer.alloc(FRAME);
for(let i=0;i<FRAME;i+=2)loud.writeInt16LE(i%4?4000:-4000,i);
const quiet=Buffer.alloc(FRAME);

async function fixture(run:(f:{standIn:Awaited<ReturnType<typeof captionStandIn>>;phrases:CaptionPhrases;texts:string[];ids:string[];
 failures:string[];recovered:()=>number;samples:()=>number;billed:()=>number;lease:(held:boolean)=>void})=>Promise<void>){
 const standIn=await captionStandIn();
 const texts:string[]=[],ids:string[]=[],failures:string[]=[];
 let samples=0,billed=0,recovered=0,leased=true;
 const phrases=new CaptionPhrases({
  server:{url:standIn.url+'/v1',model:'morph/transcribe',language:'en-US',phrases:true,key:()=>'local-caption-fixture'},
  onTranscript:({id,text,final})=>{assert.equal(final,true);ids.push(id);texts.push(text);},
  onSamples:count=>{assert.ok(count<=24000);samples+=count;},onFailure:status=>failures.push(status),onRecovery:()=>{recovered++;},
  onUpload:seconds=>{billed+=seconds;},leased:()=>leased,retryMs:()=>40,againMs:5,maxPhraseMs:2000,
 });
 try{await run({standIn,phrases,texts,ids,failures,recovered:()=>recovered,samples:()=>samples,billed:()=>billed,lease:held=>{leased=held;}});}
 finally{phrases.close();await standIn.close();}
}

test('a phrase is uploaded once it ends, without most of the silence after it',async()=>fixture(async f=>{
 for(let i=0;i<10;i++)assert.equal(f.phrases.append(loud),true);
 for(let i=0;i<15;i++)f.phrases.append(quiet);
 await wait(30);
 assert.equal(f.standIn.uploads.length,0);
 f.phrases.commit(15*FRAME);
 await until(()=>f.texts.length===1);
 const [upload]=f.standIn.uploads;
 assert.equal(upload.seconds,0.68);
 assert.match(upload.body,/name="model"\r\n\r\nmorph\/transcribe\r\n/);
 assert.match(upload.body,/name="language"\r\n\r\nen-US\r\n/);
 assert.equal(f.samples(),16320);
 assert.equal(f.billed(),0.68);
 assert.equal(f.standIn.audio.connections,0);
 f.phrases.commit(0);
 await wait(20);
 assert.equal(f.standIn.uploads.length,1);
}));

test('a long turn is cut at its quietest moment and keeps every sample',async()=>fixture(async f=>{
 for(let i=0;i<30;i++)f.phrases.append(loud);
 for(let i=0;i<4;i++)f.phrases.append(quiet);
 for(let i=0;i<20;i++)f.phrases.append(loud);
 f.phrases.commit(0);
 await until(()=>f.texts.length===2);
 const lengths=f.standIn.uploads.map(({seconds})=>Math.round(seconds*1000)).toSorted((a,b)=>a-b);
 assert.equal(lengths[0]+lengths[1],2160);
 assert.equal(f.samples(),2.16*24000);
 assert.ok(lengths[1]>=1200&&lengths[1]<=1360,String(lengths));
}));

test('phrases appear in the order they were spoken',async()=>fixture(async f=>{
 f.standIn.answers.push({text:'first',wait:80},{text:' second '},{text:''},{text:'fourth'});
 for(let i=0;i<4;i++){f.phrases.append(loud);f.phrases.commit(0);await until(()=>f.standIn.uploads.length===i+1);}
 await until(()=>f.texts.length===3);
 assert.deepEqual(f.texts,['first','second','fourth']);
 assert.equal(new Set(f.ids).size,3);
}));

test('a busy gateway is asked once more, and one that stays busy pauses captions',async()=>fixture(async f=>{
 f.standIn.answers.push({status:503},{text:'recovered'});
 f.phrases.append(loud);
 f.phrases.commit(0);
 await until(()=>f.texts.length===1);
 assert.deepEqual(f.failures,[]);
 f.standIn.answers.push({status:429},{status:429});
 f.phrases.append(loud);
 f.phrases.commit(0);
 await until(()=>f.failures.length===1);
 assert.deepEqual(f.failures,['capacity']);
 assert.equal(f.phrases.append(loud),false);
 await until(()=>f.recovered()===1);
 assert.equal(f.phrases.append(loud),true);
 f.standIn.answers.push({status:401});
 f.phrases.commit(0);
 await until(()=>f.failures.length===2);
 assert.equal(f.failures[1],'unavailable');
 assert.equal(f.standIn.uploads.length,5);
}));

test('a phrase is neither sent nor shown without the lease, or after closing',async()=>fixture(async f=>{
 f.phrases.append(loud);
 f.lease(false);
 assert.equal(f.phrases.append(loud),false);
 f.phrases.commit(0);
 await wait(20);
 assert.equal(f.standIn.uploads.length,0);
 f.lease(true);
 f.standIn.answers.push({wait:40});
 f.phrases.append(loud);
 f.phrases.commit(0);
 await until(()=>f.standIn.uploads.length===1);
 f.phrases.close();
 await wait(80);
 assert.deepEqual([f.texts,f.failures],[[],[]]);
}));

test('drafts show an unfinished phrase, are replaced by its final text and are not counted',async()=>{
 const standIn=await captionStandIn(),shown:{id:string;text:string;final:boolean}[]=[];
 let samples=0;
 const phrases=new CaptionPhrases({
  server:{url:standIn.url+'/v1',model:'morph/transcribe',phrases:true,key:()=>'local-caption-fixture'},
  onTranscript:text=>shown.push(text),onSamples:count=>{samples+=count;},onFailure:status=>assert.fail(status),onRecovery:()=>{},
  onUpload:()=>{},leased:()=>true,retryMs:()=>40,draftMs:400,
 });
 try{
  standIn.answers.push({text:'the mor'},{status:503},{text:'the morning tr',wait:60},{text:'The morning train.',wait:30},{text:'next'});
  for(let i=0;i<10;i++)phrases.append(loud);
  await until(()=>shown.length===1);
  for(let i=0;i<10;i++)phrases.append(loud);
  await until(()=>standIn.uploads.length===2);
  await wait(100);
  for(let i=0;i<10;i++)phrases.append(loud);
  await until(()=>standIn.uploads.length===3);
  phrases.commit(0);
  await until(()=>standIn.uploads.length===4);
  for(let i=0;i<10;i++)phrases.append(loud);
  await until(()=>shown.length===2);
  await wait(60);
  assert.deepEqual(shown.map(({text,final})=>[text,final]),[['the mor',false],['The morning train.',true]]);
  assert.equal(shown[0].id,shown[1].id);
  assert.equal(samples,30*FRAME/2);
  standIn.answers.push({text:''});
  phrases.append(loud);
  await until(()=>shown.length===3);
  assert.equal(shown[2].final,false);
  assert.notEqual(shown[2].id,shown[0].id);
  phrases.commit(0);
  await until(()=>shown.length===4);
  assert.deepEqual(shown[3],{id:shown[2].id,text:'',final:true});
 }finally{phrases.close();await standIn.close();}
});

test('a phrase says when it was spoken',async()=>{
 const standIn=await captionStandIn();
 const spoken:(Spoken&{told:number})[]=[];
 const phrases=new CaptionPhrases({
  server:{url:standIn.url+'/v1',model:'morph/transcribe',phrases:true,key:()=>'local-caption-fixture'},
  onTranscript:(_,when)=>{spoken.push({...when!,told:performance.now()});},onSamples:()=>{},onFailure:()=>{},onRecovery:()=>{},onUpload:()=>{},
  leased:()=>true,retryMs:()=>40,maxPhraseMs:2000,
 });
 try{
  const began=performance.now();
  for(let i=0;i<50;i++){if(i===45)await wait(200);phrases.append(i===46?quiet:loud);}
  const paused=performance.now();
  await wait(100);
  for(let i=0;i<5;i++)phrases.append(quiet);
  phrases.commit(8*FRAME);
  await until(()=>spoken.length===2);
  const [cut,ended]=spoken,near=(value:number,expected:number)=>assert.ok(Math.abs(value-expected)<60,`${value} is not near ${expected}`);
  assert.deepEqual([cut.paused,ended.paused],[false,true]);
  near(cut.startedMsAgo,cut.told-began+40);
  near(cut.startedMsAgo-cut.endedMsAgo,200);
  near(ended.endedMsAgo,ended.told-paused-100);
 }finally{phrases.close();await standIn.close();}
});

test('an answer that repeats the example sentence is asked for again without it',async()=>{
 const standIn=await captionStandIn(),shown:{text:string;final:boolean}[]=[];
 let billed=0;
 const phrases=new CaptionPhrases({
  server:{url:standIn.url+'/v1',model:'morph/transcribe',prompt:'कल की meeting में हमने budget discuss किया।',phrases:true,key:()=>'local-caption-fixture'},
  onTranscript:({text,final})=>shown.push({text,final}),onSamples:()=>{},onFailure:status=>assert.fail(status),onRecovery:()=>{},
  onUpload:seconds=>{billed+=seconds;},leased:()=>true,retryMs:()=>40,draftMs:400,
 });
 try{
  standIn.answers.push({text:'Uh, कल की Meeting में.'},{text:'कल की meeting में हमने budget'},{text:'हाँ, ठीक है।'},{text:'आज की meeting में'});
  for(let i=0;i<10;i++)phrases.append(loud);
  await until(()=>standIn.uploads.length===1);
  await wait(50);
  assert.deepEqual(shown,[]);
  phrases.commit(0);
  await until(()=>shown.length===1);
  phrases.append(loud);
  phrases.commit(0);
  await until(()=>shown.length===2);
  assert.deepEqual(shown,[{text:'हाँ, ठीक है।',final:true},{text:'आज की meeting में',final:true}]);
  assert.deepEqual(standIn.uploads.map(({body})=>body.includes('name="prompt"')),[true,true,false,true]);
  assert.equal(Math.round(billed*100),84);
 }finally{phrases.close();await standIn.close();}
});

test('drafts spread out as a phrase grows',async()=>{
 const standIn=await captionStandIn();
 let shown=0;
 const phrases=new CaptionPhrases({
  server:{url:standIn.url+'/v1',model:'morph/transcribe',phrases:true,key:()=>'local-caption-fixture'},
  onTranscript:()=>{shown++;},onSamples:()=>{},onFailure:status=>assert.fail(status),onRecovery:()=>{},
  onUpload:()=>{},leased:()=>true,retryMs:()=>40,draftMs:400,
 });
 try{
  for(let i=0;i<100;i++){
   phrases.append(loud);
   await until(()=>shown===standIn.uploads.length);
   await wait(5);
  }
  const lengths=standIn.uploads.map(({seconds})=>seconds),steps=lengths.map((length,i)=>length-(lengths[i-1]??0));
  assert.ok(lengths.length>=4&&lengths.length<=9,String(lengths));
  assert.ok(steps.at(-1)!>=0.7,String(steps));
 }finally{phrases.close();await standIn.close();}
});
