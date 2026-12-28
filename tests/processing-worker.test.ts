import {twiceAtOnce} from './fixtures/replay.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {spawn,spawnSync,type ChildProcess} from 'node:child_process';
import {createSocket} from 'node:dgram';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {createWorker,type types} from 'mediasoup';
import {WebSocket} from 'ws';
import type {CaptionStatus,CaptionText,Claim,TrackMessage} from '@flock/processing-protocol';
import {ProcessingGateway} from '../packages/server/src/captions/processing.js';
import {RtpTap} from '../packages/server/src/captions/rtp-tap.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
import {openStore} from '../packages/server/src/store.js';
import {ProcessingMeter} from '../packages/server/src/metering/processing.js';
import {captionStandIn} from './fixtures/caption-server.js';

async function until<T>(check:()=>T|Promise<T>,timeout=6000):Promise<NonNullable<T>>{
 const end=performance.now()+timeout;
 do{
  const found=await check();
  if(found)return found;
  await wait(50);
 }while(performance.now()<end);
 throw Error('Processing condition timed out');
}

test('attempt credentials scope audio and observations across rooms, expiry and replacement',async t=>{
 const store=openStore();
 const pool='node-'+randomUUID();
 const dir='.dev/data/processing-workers',keyPath=dir+'/'+pool,key=randomBytes(32).toString('hex');
 mkdirSync(dir,{recursive:true,mode:0o700});
 writeFileSync(keyPath,key,{flag:'wx',mode:0o600});
 const control=process.env.CONTROL_URL??'http://127.0.0.1:'+(process.env.CONTROL_PORT??8020);
 const call=async(method:string,body:Record<string,unknown>,credential=key)=>{
  const response=await fetch(control+'/internal/v1/processing-'+method,{
   method:'POST',headers:{authorization:'Bearer '+credential,'x-flock-protocol':'1'},
   body:JSON.stringify({pool,...body}),signal:AbortSignal.timeout(3000),
  });
  return {ok:response.ok,value:await response.json()};
 };
 const claim=()=>until(async()=>{
  const response=await call('claim',{});
  assert.ok(response.ok);
  return response.value as Claim|null;
 });
 const native=await createWorker(),gateway=await ProcessingGateway.start(store,{pool});
 const sockets=new Set<WebSocket>();
 function attach(value:Claim,options:{run?:string;path?:string;allowed?:boolean}={}){
  const {run=value.run,path='/processing',allowed=true}=options;
  const ws=new WebSocket(new URL(path,value.url),{
   headers:{authorization:'Bearer '+value.credential,'x-flock-run':run,'x-flock-attempt':value.attempt},
   handshakeTimeout:3000,
  });
  sockets.add(ws);
  const messages:TrackMessage[]=[];
  ws.on('message',(raw,binary)=>{if(!binary)messages.push(JSON.parse(decodeRawData(raw)));});
  const ready=Promise.race([
   once(ws,'open').then(()=>true),
   once(ws,'unexpected-response').then(([,response])=>{response.resume();ws.terminate();return false;}),
  ]).then(open=>{assert.equal(open,allowed);});
  ws.on('error',()=>{});
  return {ws,messages,ready};
 }
 const hints=()=>({title:'Workshop',names:['Speaker'],vocabulary_version:'frappe-v1'});
 const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
 const observations:{source_id:string;cumulative:string}[]=[];
 const meter=new ProcessingMeter({observeMany:rows=>{observations.push(...rows as typeof observations);},finish:()=>{}},'fixture');
 const lines:CaptionText[]=[],statuses:CaptionStatus[]=[];
 let authorized=true;
 try{
  const router=await native.createRouter({mediaCodecs:[
   {kind:'audio',mimeType:'audio/opus',clockRate:48000,channels:2},
   {kind:'video',mimeType:'video/VP8',clockRate:90000},
  ]});
  const input=await router.createDirectTransport();
  function produce(kind:types.MediaKind,pt:number,ssrc:number){
   return input.produce({kind,rtpParameters:{codecs:[kind==='audio'?
    {mimeType:'audio/opus',clockRate:48000,channels:2,payloadType:pt}:
    {mimeType:'video/VP8',clockRate:90000,payloadType:pt}],encodings:[{ssrc}]}});
  }
  const audio=await produce('audio',111,1234);
  const otherAudio=await produce('audio',111,4321);
  const video=await produce('video',112,1235);
  await assert.rejects(RtpTap.open(router,video,()=>{}),/requires audio/);

  async function room(producer:types.Producer,active:()=>boolean,withVideo=false){
   const room='processing-'+randomUUID();
   const selected=await store.call<{project:string;session:string}>('ensure-session',{backend_authorization:'Bearer '+secret,request:{room,operation_id:randomUUID()}});
   const run=gateway.room({project:selected.project,room,session:selected.session});
   const track=(source:types.Producer)=>run.track({
    router,producer:source,authorized:active,hints,
    events:{status:status=>statuses.push(status),text:line=>lines.push(line)},
    meter:()=>meter.open(()=>({project:selected.project,connection:'speaker',execution_generation:'fixture',jti:'fixture',exp:Date.now()/1000+600}),source.id),
   });
   track(producer);
   if(withVideo)track(video);
   run.setDemand(true);
   return run;
  }

  const firstRoom=await room(audio,()=>authorized,true);
  const first=await claim();
  const secondRoom=await room(otherAudio,()=>true);
  const other=await claim();
  assert.equal((await call('claim',{pool:'other-'+randomUUID()})).ok,false);
  await attach(first,{run:other.run,allowed:false}).ready;
  await attach(first,{path:'/signal',allowed:false}).ready;
  const channel=attach(first);
  await channel.ready;
  const firstTrack=await until(()=>channel.messages.find(message=>message.type==='track'));
  await wait(100);
  assert.equal(channel.messages.filter(message=>message.type==='track').length,1);
  async function expectPackets(connection:typeof channel,stream:number){
   const packet=Buffer.alloc(32);
   packet[0]=128;packet[1]=111;packet.writeUInt16BE(1,2);packet.writeUInt32BE(1234,8);
   const received:{stream:number;ssrc:number}[]=[];
   const collect=(data:Buffer,binary:boolean)=>{
    if(binary)received.push({stream:data.readUInt32BE(0),ssrc:data.readUInt32BE(12)});
   };
   connection.ws.on('message',collect);
   twiceAtOnce(t,()=>connection.ws.send(JSON.stringify({type:'receive',stream})));
   await wait(150);
   audio.send(packet);
   const otherPacket=Buffer.from(packet);
   otherPacket.writeUInt32BE(4321,8);
   otherAudio.send(otherPacket);
   await until(()=>received.length);
   connection.ws.off('message',collect);
   assert.equal(received.length,1);
   assert.equal(received[0].stream,stream);
  }
  await expectPackets(channel,firstTrack.stream);
  const send=(ws:WebSocket,event:Record<string,unknown>)=>ws.send(JSON.stringify(event));
  const caption=(stream:number,text:string)=>({type:'text',stream,text:{id:'item',text,final:true}});
  twiceAtOnce(t,()=>send(channel.ws,{type:'status',stream:firstTrack.stream,status:'ready'}));
  send(channel.ws,caption(firstTrack.stream+1,'outside scope'));
  twiceAtOnce(t,()=>send(channel.ws,{type:'samples',stream:firstTrack.stream,total:2400}));
  const pong=once(channel.ws,'pong');
  twiceAtOnce(t,()=>send(channel.ws,{type:'text',stream:firstTrack.stream,text:{id:'item',text:'first',final:false}}));
  twiceAtOnce(t,()=>send(channel.ws,caption(firstTrack.stream,'first')));
  channel.ws.ping();
  await pong;
  assert.equal(statuses.filter(s=>s==='ready').length,1);
  assert.deepEqual(lines.map(line=>[line.text,line.final]),[['first',false],['first',true]]);
  authorized=false;
  send(channel.ws,caption(firstTrack.stream,'revoked'));
  await wait(100);
  authorized=true;
  const closed=once(channel.ws,'close');
  await closed;
  await attach(first,{allowed:false}).ready;

  await secondRoom.close();
  const successor=await claim();
  assert.equal(successor.run,first.run);
  assert.notEqual(successor.attempt,first.attempt);
  await attach(first,{allowed:false}).ready;
  const replacement=attach(successor);
  await replacement.ready;
  const track=await until(()=>replacement.messages.find(message=>message.type==='track'));
  send(replacement.ws,{type:'receive',stream:track.stream});
  send(replacement.ws,{type:'status',stream:track.stream,status:'ready'});
  send(replacement.ws,{type:'samples',stream:track.stream,total:4800});
  send(replacement.ws,{type:'samples',stream:track.stream,total:4800});
  send(replacement.ws,caption(track.stream,'replacement'));
  await until(()=>lines.some(line=>line.text==='replacement'));
  assert.deepEqual(lines.map(line=>line.text),['first','first','replacement']);
  await firstRoom.close();
  await meter.checkpoint();
  assert.deepEqual(observations.map(row=>row.cumulative).sort(),['2400','4800']);
  assert.equal(new Set(observations.map(row=>row.source_id)).size,2);
 }finally{
  for(const ws of sockets)ws.terminate();
  await gateway.close();
  native.close();
  rmSync(keyPath,{force:true});
 }
});

test('killing the live speech process mid-utterance preserves the media path and resumes captions', {timeout:30000},async()=>{
 const store=openStore(),pool='kill-'+randomUUID();
 const keys=resolve('.dev/data/processing-workers'),keyPath=resolve(keys,pool);
 mkdirSync(keys,{recursive:true,mode:0o700});
 writeFileSync(keyPath,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
 const directory=mkdtempSync(resolve(tmpdir(),'flock-worker-kill-'));
 const captionKey=resolve(directory,'caption-key');
 writeFileSync(captionKey,'local-caption-fixture',{mode:0o600});
 const standIn=await captionStandIn(),native=await createWorker(),gateway=await ProcessingGateway.start(store,{pool});
 const udp=createSocket('udp4');
 await new Promise<void>(done=>udp.bind(0,'127.0.0.1',done));
 const local=resolve('.dev/captions/bin/ffmpeg');
 const ffmpeg=process.env.FFMPEG_PATH??(existsSync(local)?local:'ffmpeg');
 let child:ChildProcess|undefined,sender:ChildProcess|undefined;
 async function stop(process:ChildProcess|undefined,signal:NodeJS.Signals){
  if(!process||process.exitCode!==null||process.signalCode!==null)return;
  const done=once(process,'exit');
  process.kill(signal);
  await done;
 }
 function worker(){
  child=spawn(process.execPath,['packages/live-speech/dist/index.js'],{stdio:'ignore',env:{
   ...process.env,FLOCK_PROCESSING_POOL:pool,FLOCK_PROCESSING_KEY_FILE:keyPath,
   STT_URL:standIn.url,STT_API_KEY_FILE:captionKey,FFMPEG_PATH:ffmpeg,
  }});
 }
 try{
  const router=await native.createRouter({mediaCodecs:[{kind:'audio',mimeType:'audio/opus',clockRate:48000,channels:2}]});
  const input=await router.createDirectTransport();
  const producer=await input.produce({kind:'audio',rtpParameters:{codecs:[
   {mimeType:'audio/opus',clockRate:48000,channels:2,payloadType:111}],encodings:[{ssrc:1234}]}});
  const listener=await router.createDirectTransport();
  const consumer=await listener.consume({producerId:producer.id,rtpCapabilities:router.rtpCapabilities});
  let packets=0;
  consumer.on('rtp',()=>{packets++;});
  udp.on('message',packet=>{if((packet[1]&127)===111)producer.send(packet);});

  const {secret}=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8'));
  const room='worker-kill-'+randomUUID();
  const selected=await store.call<{project:string;session:string}>('ensure-session',{backend_authorization:'Bearer '+secret,request:{room,operation_id:randomUUID()}});
  const run=gateway.room({project:selected.project,room,session:selected.session});
  const meter=new ProcessingMeter({observeMany:()=>{},finish:()=>{}},'fixture');
  const captions:CaptionText[]=[],status:CaptionStatus[]=[];
  run.track({router,producer,authorized:()=>true,
   hints:()=>({title:'',names:[],vocabulary_version:'frappe-v1'}),
   events:{status:value=>status.push(value),text:value=>captions.push(value)},
   meter:()=>meter.open(()=>({project:selected.project,connection:'speaker',execution_generation:'fixture',jti:'fixture',exp:Date.now()/1000+600}),producer.id),
  });
  run.setDemand(true);
  worker();
  await until(()=>status.at(-1)==='ready');
  sender=spawn(ffmpeg,['-nostdin','-loglevel','error','-re','-stream_loop','-1','-i','tests/fixtures/captions/english.wav',
   '-ac','2','-c:a','libopus','-payload_type','111','-ssrc','1234','-f','rtp',`rtp://127.0.0.1:${udp.address().port}`],{stdio:'ignore'});
  const partial=await until(()=>captions.find(item=>!item.final),10000);
  const packetsBefore=packets,killed=performance.now();
  await stop(child,'SIGKILL');
  await until(()=>status.at(-1)==='unavailable');
  const statusMs=Math.round(performance.now()-killed);
  await until(()=>packets>packetsBefore);
  worker();
  await until(()=>status.at(-1)==='ready');
  const readyMs=Math.round(performance.now()-killed);
  await until(()=>captions.some(item=>item.final&&item.id!==partial.id),12000);
  assert.equal(captions.some(item=>item.final&&item.id===partial.id),false);
  assert.ok(packets>packetsBefore);
  console.log(JSON.stringify({workerKill:{statusMs,readyMs,finalMs:Math.round(performance.now()-killed)}}));
 }finally{
  await gateway.close();
  await stop(child,'SIGTERM');
  await stop(sender,'SIGKILL');
  udp.close();
  native.close();
  await standIn.close();
  rmSync(directory,{recursive:true,force:true});
  rmSync(keyPath,{force:true});
 }
});

test('gateway process does not load decode, VAD or caption server modules',()=>{
 const probe=spawnSync(process.execPath,['--input-type=module','--eval',`
  import {registerHooks} from 'node:module';
  const forbidden=/live-speech|onnxruntime|speech-(?:gate|detector)|caption[s]?\\/processor|captions\\/audio-tap/;
  registerHooks({resolve(specifier,context,next){
   const resolution=next(specifier,context);
   if(forbidden.test(specifier)||forbidden.test(resolution.url))throw Error('Processing loaded in gateway');
   return resolution;
  }});
  const {start}=await import('./packages/server/dist/index.js');
  const gateway=await start({port:0,rtcPort:50918});
  await gateway.close();
 `],{stdio:'pipe',encoding:'utf8',timeout:10000,env:{...process.env,FLOCK_PROCESSING_POOL:'load-probe'}});
 assert.ifError(probe.error);
 assert.equal(probe.status,0,probe.stderr);
});
