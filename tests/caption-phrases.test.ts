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

type Options=ConstructorParameters<typeof CaptionPhrases>[0];
async function fixture(run:(f:Awaited<ReturnType<typeof setup>>)=>Promise<void>,options:Partial<Options>={},prompt?:string){
 const f=await setup(options,prompt);
 try{await run(f);}finally{f.phrases.close();await f.standIn.close();}
}
async function setup(options:Partial<Options>,prompt?:string){
 const standIn=await captionStandIn();
 const shown:{id:string;text:string;final:boolean}[]=[],spoken:(Spoken&{told:number})[]=[],failures:string[]=[];
 const f={standIn,shown,spoken,failures,samples:0,billed:0,recovered:0,leased:true};
 const phrases=new CaptionPhrases({
  server:{url:standIn.url+'/v1',model:'morph/transcribe',language:'en-US',prompt,phrases:true,key:()=>'local-caption-fixture'},
  onTranscript:(text,when)=>{shown.push(text);if(when)spoken.push({...when,told:performance.now()});},
  onSamples:count=>{assert.ok(count<=24000);f.samples+=count;},onFailure:status=>failures.push(status),onRecovery:()=>{f.recovered++;},
  onUpload:seconds=>{f.billed+=seconds;},leased:()=>f.leased,retryMs:()=>40,againMs:5,...options,
 });
 const say=(frames:number,pcm=loud)=>{for(let i=0;i<frames;i++)phrases.append(pcm);};
 return Object.assign(f,{phrases,say,texts:()=>shown.map(({text,final})=>[text,final])});
}

test('a phrase is uploaded once it ends, without most of the silence after it',async()=>fixture(async f=>{
 assert.equal(f.phrases.append(loud),true);
 f.say(9);
 f.say(15,quiet);
 await wait(30);
 assert.equal(f.standIn.uploads.length,0);
 f.phrases.commit(15*FRAME);
 await until(()=>f.shown.length===1);
 const [upload]=f.standIn.uploads;
 assert.equal(upload.seconds,0.68);
 assert.match(upload.body,/name="model"\r\n\r\nmorph\/transcribe\r\n/);
 assert.match(upload.body,/name="language"\r\n\r\nen-US\r\n/);
 assert.deepEqual([f.samples,f.billed,f.shown[0].final,f.standIn.audio.connections],[16320,0.68,true,0]);
 f.phrases.commit(0);
 await wait(20);
 assert.equal(f.standIn.uploads.length,1);
}));

test('a long turn is cut at its quietest moment and keeps every sample',async()=>fixture(async f=>{
 f.say(30);
 f.say(4,quiet);
 f.say(20);
 f.phrases.commit(0);
 await until(()=>f.shown.length===2);
 const lengths=f.standIn.uploads.map(({seconds})=>Math.round(seconds*1000)).toSorted((a,b)=>a-b);
 assert.equal(lengths[0]+lengths[1],2160);
 assert.equal(f.samples,2.16*24000);
 assert.ok(lengths[1]>=1200&&lengths[1]<=1360,String(lengths));
},{maxPhraseMs:2000}));

test('phrases appear in the order they were spoken',async()=>fixture(async f=>{
 f.standIn.answers.push({text:'first',wait:80},{text:' second '},{text:''},{text:'fourth'});
 for(let i=0;i<4;i++){f.say(1);f.phrases.commit(0);await until(()=>f.standIn.uploads.length===i+1);}
 await until(()=>f.shown.length===3);
 assert.deepEqual(f.texts(),[['first',true],['second',true],['fourth',true]]);
 assert.equal(new Set(f.shown.map(({id})=>id)).size,3);
}));

test('a busy gateway is asked once more, and one that stays busy pauses captions',async()=>fixture(async f=>{
 f.standIn.answers.push({status:503},{text:'recovered'});
 f.say(1);
 f.phrases.commit(0);
 await until(()=>f.shown.length===1);
 assert.deepEqual(f.failures,[]);
 f.standIn.answers.push({status:429},{status:429});
 f.say(1);
 f.phrases.commit(0);
 await until(()=>f.failures.length===1);
 assert.deepEqual(f.failures,['capacity']);
 assert.equal(f.phrases.append(loud),false);
 await until(()=>f.recovered===1);
 assert.equal(f.phrases.append(loud),true);
 f.standIn.answers.push({status:401});
 f.phrases.commit(0);
 await until(()=>f.failures.length===2);
 assert.equal(f.failures[1],'unavailable');
 assert.equal(f.standIn.uploads.length,5);
}));

test('a phrase is neither sent nor shown without the lease, or after closing',async()=>fixture(async f=>{
 f.say(1);
 f.leased=false;
 assert.equal(f.phrases.append(loud),false);
 f.phrases.commit(0);
 await wait(20);
 assert.equal(f.standIn.uploads.length,0);
 f.leased=true;
 f.standIn.answers.push({wait:40});
 f.say(1);
 f.phrases.commit(0);
 await until(()=>f.standIn.uploads.length===1);
 f.phrases.close();
 await wait(80);
 assert.deepEqual([f.shown,f.failures],[[],[]]);
}));

test('drafts show an unfinished phrase, are replaced by its final text and are not counted',async()=>fixture(async f=>{
 const {standIn,shown,say,phrases}=f;
 standIn.answers.push({text:'the mor'},{status:503},{text:'the morning tr',wait:60},{text:'The morning train.',wait:30},{text:'next'});
 say(10);
 await until(()=>shown.length===1);
 say(10);
 await until(()=>standIn.uploads.length===2);
 await wait(100);
 say(10);
 await until(()=>standIn.uploads.length===3);
 phrases.commit(0);
 await until(()=>standIn.uploads.length===4);
 say(10);
 await until(()=>shown.length===2);
 await wait(60);
 assert.deepEqual(f.texts(),[['the mor',false],['The morning train.',true]]);
 assert.equal(shown[0].id,shown[1].id);
 assert.equal(f.samples,30*FRAME/2);
 standIn.answers.push({text:''});
 say(1);
 await until(()=>shown.length===3);
 assert.equal(shown[2].final,false);
 assert.notEqual(shown[2].id,shown[0].id);
 phrases.commit(0);
 await until(()=>shown.length===4);
 assert.deepEqual(shown[3],{id:shown[2].id,text:'',final:true});
 assert.deepEqual(f.failures,[]);
},{draftMs:400}));

test('a phrase says when it was spoken',async()=>fixture(async f=>{
 const began=performance.now();
 for(let i=0;i<50;i++){if(i===45)await wait(200);f.phrases.append(i===46?quiet:loud);}
 const paused=performance.now();
 await wait(100);
 f.say(5,quiet);
 f.phrases.commit(8*FRAME);
 await until(()=>f.spoken.length===2);
 const [cut,ended]=f.spoken,near=(value:number,expected:number)=>assert.ok(Math.abs(value-expected)<60,`${value} is not near ${expected}`);
 assert.deepEqual([cut.paused,ended.paused],[false,true]);
 near(cut.startedMsAgo,cut.told-began+40);
 near(cut.startedMsAgo-cut.endedMsAgo,200);
 near(ended.endedMsAgo,ended.told-paused-100);
},{maxPhraseMs:2000}));

test('an answer that repeats the example sentence is asked for again without it',async()=>fixture(async f=>{
 const {standIn,shown,say,phrases}=f;
 standIn.answers.push({text:'Uh, कल की Meeting में.'},{text:'कल की meeting में हमने budget'},{text:'हाँ, ठीक है।'},{text:'आज की meeting में'});
 say(10);
 await until(()=>standIn.uploads.length===1);
 await wait(50);
 assert.deepEqual(shown,[]);
 phrases.commit(0);
 await until(()=>shown.length===1);
 say(1);
 phrases.commit(0);
 await until(()=>shown.length===2);
 assert.deepEqual(f.texts(),[['हाँ, ठीक है।',true],['आज की meeting में',true]]);
 assert.deepEqual(standIn.uploads.map(({body})=>body.includes('name="prompt"')),[true,true,false,true]);
 assert.equal(Math.round(f.billed*100),84);
},{draftMs:400},'कल की meeting में हमने budget discuss किया।'));

test('drafts spread out as a phrase grows',async()=>fixture(async f=>{
 for(let i=0;i<100;i++){
  f.say(1);
  await until(()=>f.shown.length===f.standIn.uploads.length);
  await wait(5);
 }
 const lengths=f.standIn.uploads.map(({seconds})=>seconds),steps=lengths.map((length,i)=>length-(lengths[i-1]??0));
 assert.ok(lengths.length>=4&&lengths.length<=9,String(lengths));
 assert.ok(steps.at(-1)!>=0.7,String(steps));
},{draftMs:400}));
