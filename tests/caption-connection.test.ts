import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {CaptionConnection} from '../packages/live-speech/src/connection.js';
import {CaptionHealth} from '../packages/live-speech/src/health.js';
import {captionStandIn} from './fixtures/caption-server.js';

type StandIn=Awaited<ReturnType<typeof captionStandIn>>;
const chunk=Buffer.alloc(4800);
const server=(standIn:StandIn)=>({url:standIn.url+'/v1',model:'morph/transcribe-live',key:()=>'local-caption-fixture'});

async function until(check:()=>boolean){
 const end=performance.now()+3000;
 while(!check()){
  if(performance.now()>end)throw Error('Caption connection condition timed out');
  await wait(5);
 }
}
async function fixture(run:(f:{standIn:StandIn;connection:CaptionConnection;texts:{id:string;text:string;final:boolean}[];
 failures:string[];recovered:boolean[];samples:()=>number;connected:number[];lease:(held:boolean)=>void})=>Promise<void>,maxQueuedBytes?:number){
 const standIn=await captionStandIn();
 const texts:{id:string;text:string;final:boolean}[]=[],failures:string[]=[],connected:number[]=[];
 const recovered:boolean[]=[];
 let samples=0,leased=true;
 const connection=new CaptionConnection({
  server:server(standIn),hints:()=>({names:['Ada'],title:'',vocabulary_version:'frappe-v1'}),
  onTranscript:text=>texts.push(text),onSamples:count=>{samples+=count;},
  onFailure:status=>failures.push(status),onRecovery:()=>recovered.push(connection.connected),onDisconnect:ms=>connected.push(ms),leased:()=>leased,
  retryMs:()=>40,idleMs:80,paddingMs:0,maxQueuedBytes,
 });
 try{await run({standIn,connection,texts,failures,connected,recovered,samples:()=>samples,lease:held=>{leased=held;}});}
 finally{connection.close();await standIn.close();}
}

test('a connection opens on speech, keeps the opening audio and closes once idle',async()=>fixture(async f=>{
 await wait(50);
 assert.equal(f.standIn.audio.connections,0);
 for(let i=0;i<5;i++)assert.equal(f.connection.append(chunk),true);
 f.connection.commit();
 await until(()=>f.texts.some(text=>text.final));
 assert.equal(f.standIn.audio.samples,12000);
 assert.equal(f.samples(),12000);
 assert.equal(f.standIn.audio.commits,1);
 assert.equal(f.standIn.active(),1);
 await until(()=>f.standIn.active()===0);
 assert.equal(f.connected.length,1);
 assert.deepEqual(f.recovered,[true,false]);
 f.connection.append(chunk);
 f.connection.commit();
 await until(()=>f.texts.filter(text=>text.final).length===2);
 assert.equal(f.standIn.audio.connections,2);
 assert.equal(new Set(f.texts.filter(text=>text.final).map(text=>text.id)).size,2);
 assert.deepEqual(f.failures,[]);
}));

test('a session outlasts its last utterance by no more than that utterance',async()=>{
 const standIn=await captionStandIn(),connected:number[]=[];
 const connection=new CaptionConnection({server:server(standIn),hints:()=>({names:[],title:'',vocabulary_version:'frappe-v1'}),
  onTranscript:()=>{},onSamples:()=>{},onFailure:()=>{},onRecovery:()=>{},onDisconnect:ms=>connected.push(ms),leased:()=>true,
  retryMs:()=>40,idleMs:600,paddingMs:200});
 const say=async(chunks:number)=>{
  const session=connected.length;
  for(let i=0;i<chunks;i++)connection.append(chunk);
  connection.commit();
  await until(()=>connected.length===session+1);
  return connected[session];
 };
 try{
  const short=await say(2),middle=await say(5),long=await say(20);
  assert.ok(middle-short>200&&middle-short<450,`${short} ${middle}`);
  assert.ok(long-short>500&&long-short<800,`${short} ${long}`);
 }finally{connection.close();await standIn.close();}
});

test('speech keeps an idle connection open',async()=>fixture(async f=>{
 for(let i=0;i<4;i++){
  f.connection.append(chunk);
  f.connection.commit();
  await until(()=>f.texts.filter(text=>text.final).length===i+1);
  await wait(40);
 }
 f.connection.append(chunk);
 await wait(200);
 assert.equal(f.standIn.active(),1);
 assert.equal(f.standIn.audio.connections,1);
}));

test('a refused connection drops its audio and recovers only once a later one opens',async()=>fixture(async f=>{
 f.standIn.mode('capacity');
 f.connection.append(chunk);
 await until(()=>f.failures.length===1);
 assert.deepEqual(f.failures,['capacity']);
 assert.equal(f.connection.append(chunk),false);
 f.standIn.mode('ready');
 await wait(80);
 assert.equal(f.recovered.length,0);
 f.connection.append(chunk);
 f.connection.commit();
 await until(()=>f.texts.some(text=>text.final));
 assert.equal(f.recovered.length,1);
 assert.equal(f.standIn.audio.samples,2400);
 assert.equal(f.samples(),2400);
}));

test('a dropped session recovers after the backoff without speech',async()=>fixture(async f=>{
 f.connection.append(chunk);
 await until(()=>f.recovered.length===1);
 f.standIn.mode('disconnect');
 await until(()=>f.recovered.length===2);
 assert.deepEqual(f.failures,['unavailable']);
}));

test('audio waiting for a connection is not sent once the lease ends',async()=>fixture(async f=>{
 f.connection.append(chunk);
 f.lease(false);
 await until(()=>f.connected.length===1);
 assert.equal(f.standIn.audio.samples,0);
 assert.deepEqual(f.recovered,[]);
 assert.deepEqual(f.failures,[]);
}));

test('closing while connecting leaves no session or failure',async()=>fixture(async f=>{
 f.connection.append(chunk);
 f.connection.close();
 await wait(80);
 assert.equal(f.standIn.active(),0);
 assert.deepEqual(f.failures,[]);
 assert.equal(f.connection.append(chunk),false);
}));

test('audio waiting for a connection is bounded',async()=>fixture(async f=>{
 assert.equal(f.connection.append(chunk),true);
 assert.equal(f.connection.append(chunk),true);
 assert.equal(f.connection.append(chunk),false);
 assert.deepEqual(f.failures,['overloaded']);
 await wait(30);
 assert.equal(f.standIn.audio.samples,0);
},9600));

test('health is shared, needs the model and tolerates one failed check',async()=>{
 const standIn=await captionStandIn();
 try{
  const seen:(boolean|undefined)[]=[];
  const health=new CaptionHealth(server(standIn),{intervalMs:20,retryMs:60});
  const stop=[health.subscribe(()=>seen.push(health.available)),health.subscribe(()=>{})];
  await until(()=>health.available===true);
  standIn.mode('disconnect');
  await wait(50);
  assert.equal(health.available,true);
  await until(()=>health.available===false);
  standIn.mode('ready');
  await until(()=>health.available===true);
  assert.deepEqual(seen,[true,false,true]);
  for(const unsubscribe of stop)unsubscribe();
  assert.equal(health.available,undefined);
  const absent=new CaptionHealth({...server(standIn),model:'morph/other'});
  const unsubscribe=absent.subscribe(()=>{});
  await until(()=>absent.available===false);
  unsubscribe();
 }finally{await standIn.close();}
});
