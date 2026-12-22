import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {WebSocketServer} from 'ws';
import {CaptionProcessor} from '../packages/live-speech/src/processor.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const speech=(url:string)=>({url,model:'morph/transcribe-live',key:()=>'stand-in'});
test('processor negotiates PCM and hints, replaces partial with final and meters accepted samples',async()=>{
 const events:any[]=[],transcripts:any[]=[],statuses:string[]=[];let samples=0;
 const server=createServer((_,res)=>res.end('{}'));
 const wss=new WebSocketServer({server});
 wss.on('connection',(ws,req)=>{assert.equal(req.headers.authorization,'Bearer stand-in');assert.equal(req.url,'/openai/v1/realtime?intent=transcription&model=morph%2Ftranscribe-live');ws.send(JSON.stringify({type:'session.created'}));ws.on('message',raw=>{const e=JSON.parse(decodeRawData(raw));events.push(e);if(e.type==='session.update')ws.send(JSON.stringify({type:'session.updated'}));if(e.type==='input_audio_buffer.commit')for(const event of [{type:'input_audio_buffer.committed',item_id:'one'},{type:'conversation.item.input_audio_transcription.delta',item_id:'one',delta:'Hello'},{type:'conversation.item.input_audio_transcription.delta',item_id:'one',delta:' world'},{type:'conversation.item.input_audio_transcription.completed',item_id:'one',transcript:'Hello world.'}])ws.send(JSON.stringify(event));});});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const p=new CaptionProcessor({server:{...speech(`http://127.0.0.1:${(server.address() as any).port}/openai/v1`),language:'en-US'},hints:()=>({names:['Speaker'],title:'Review',vocabulary_version:'frappe-v1'}),onTranscript:e=>transcripts.push(e),onStatus:s=>statuses.push(s),onSamples:n=>samples+=n});
 try{await p.connect();assert.equal(p.append(Buffer.alloc(4800)),true);p.commit();await new Promise(r=>setTimeout(r,100));assert.equal(samples,2400);assert.deepEqual(transcripts.map(e=>[e.id,e.text,e.final]),[['one','Hello',false],['one','Hello world',false],['one','Hello world.',true]]);assert.equal(events[0].session.audio.input.format.rate,24000);assert.equal(events[0].session.audio.input.transcription.language,'en-US');assert.deepEqual(events[0].session.audio.input.transcription.names,['Speaker']);assert.equal('model' in events[0].session.audio.input.transcription,false);assert.ok(statuses.includes('ready'));}
 finally{p.close();for(const ws of wss.clients)ws.terminate();await new Promise<void>(r=>wss.close(()=>server.close(()=>r())));}
});

async function standIn(run:(url:string,sockets:Set<any>,messages:any[])=>Promise<void>,mode:'capacity'|'speech-capacity'|'disconnect'|'expiry'|'slow'|'quiet'){
 const messages:any[]=[],server=createServer((_,res)=>res.end('{}')),wss=new WebSocketServer({server});
 wss.on('connection',ws=>{const created=mode==='expiry'?{type:'session.created',session:{expires_at:Date.now()/1000+.15}}:{type:'session.created'};ws.send(JSON.stringify(created));ws.on('message',raw=>{const e=JSON.parse(decodeRawData(raw));messages.push(e);if(mode==='speech-capacity'&&e.type==='input_audio_buffer.append')ws.close(1013,'STT stream capacity reached');if(e.type==='session.update'){
 if(mode==='capacity')ws.send(JSON.stringify({type:'error',error:{code:'capacity_exceeded'}}));
 else{ws.send(JSON.stringify({type:'session.updated'}));if(mode==='disconnect')setTimeout(()=>ws.terminate(),20);if(mode==='slow')ws.pause();}
 }});});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 try{await run(`http://127.0.0.1:${(server.address() as any).port}`,wss.clients,messages);}finally{for(const ws of wss.clients)ws.terminate();await new Promise<void>(r=>wss.close(()=>server.close(()=>r())));}
}
const defaults={hints:()=>({names:[],title:'',vocabulary_version:'frappe-v1'}),onTranscript:()=>{},onSamples:()=>{}};
test('capacity rejection fails visibly without buffering audio',async()=>standIn(async url=>{
 const status:string[]=[],p=new CaptionProcessor({...defaults,server:speech(url),onStatus:s=>status.push(s)});
 await assert.rejects(p.connect());assert.ok(status.includes('capacity'));assert.equal(p.append(Buffer.alloc(4800)),false);p.close();
},'capacity'));
test('disconnected attempts drop audio and a replacement attempt can reconnect',async()=>standIn(async url=>{
 for(let i=0;i<2;i++){
 const status:string[]=[],p=new CaptionProcessor({...defaults,server:speech(url),onStatus:s=>status.push(s)});
 await p.connect();await new Promise(r=>setTimeout(r,60));assert.ok(status.includes('unavailable'));assert.equal(p.append(Buffer.alloc(4800)),false);p.close();}
},'disconnect'));
test('server session expiry closes the attempt',async()=>standIn(async url=>{
 const status:string[]=[],p=new CaptionProcessor({...defaults,server:speech(url),onStatus:s=>status.push(s)});
 await p.connect();await new Promise(r=>setTimeout(r,220));assert.ok(status.includes('expired'));p.close();
},'expiry'));
test('slow processors cannot create unbounded audio queues',async()=>standIn(async url=>{
 const status:string[]=[],p=new CaptionProcessor({...defaults,server:speech(url),onStatus:s=>status.push(s)});await p.connect();
 try{let accepted=0;for(let i=0;i<10000;i++){if(!p.append(Buffer.alloc(48000)))break;accepted++;}assert.ok(accepted<10000);assert.ok(status.includes('overloaded'));}finally{p.close();}
},'slow'));
test('one utterance cannot exceed 60 seconds and unacknowledged commits are bounded',async()=>standIn(async(url,_,messages)=>{
 const status:string[]=[],p=new CaptionProcessor({...defaults,server:speech(url),onStatus:s=>status.push(s)});await p.connect();
 try{for(let i=0;i<61;i++){assert.equal(p.append(Buffer.alloc(48000)),true);await new Promise<void>(r=>setImmediate(r));}await new Promise(r=>setTimeout(r,30));const commit=messages.findIndex(e=>e.type==='input_audio_buffer.commit');assert.equal(commit,61);for(let i=0;i<9;i++){p.append(Buffer.alloc(4800));p.commit();}assert.ok(status.includes('overloaded'));}finally{p.close();}
},'quiet'));


test('capacity refusal on the first speech append is reported distinctly',async()=>standIn(async url=>{
 const status:string[]=[],p=new CaptionProcessor({...defaults,server:speech(url),onStatus:value=>status.push(value)});
 try{
  await p.connect();
  assert.equal(p.append(Buffer.alloc(4800)),true);
  const until=Date.now()+2000;
  while(!status.includes('capacity')&&Date.now()<until)await new Promise(r=>setTimeout(r,10));
  assert.equal(status.at(-1),'capacity');
  assert.equal(p.append(Buffer.alloc(4800)),false);
 }finally{p.close();}
},'speech-capacity'));
