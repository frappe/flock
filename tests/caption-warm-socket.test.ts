import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type AddressInfo,type Socket} from 'node:net';
import {setTimeout as wait} from 'node:timers/promises';
import {CaptionConnection} from '../packages/live-speech/src/connection.js';
import {WarmSocket} from '../packages/live-speech/src/warm-socket.js';
import {captionStandIn} from './fixtures/caption-server.js';

const chunk=Buffer.alloc(4800);

async function until(check:()=>boolean){
 const end=performance.now()+3000;
 while(!check()){
  if(performance.now()>end)throw Error('Warm socket condition timed out');
  await wait(5);
 }
}
async function listener(run:(url:string,sockets:Socket[])=>Promise<void>){
 const sockets:Socket[]=[];
 const server=createServer(socket=>{sockets.push(socket);socket.on('error',()=>{});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const {port}=server.address() as AddressInfo;
 try{await run('http://127.0.0.1:'+port,sockets);}
 finally{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));}
}

test('one spare connection is held only while something needs it, and replaced when taken or lost',async()=>listener(async(url,sockets)=>{
 const warm=new WarmSocket(url,{retryMs:20});
 assert.equal(warm.take(),undefined);
 const release=[warm.hold(),warm.hold()];
 await until(()=>sockets.length===1);
 await wait(20);
 const taken=warm.take();
 assert.ok(taken);
 await until(()=>sockets.length===2);
 sockets[1].destroy();
 await until(()=>sockets.length===3);
 release[0]();release[0]();
 await wait(20);
 assert.equal(sockets[2].destroyed,false);
 release[1]();
 await until(()=>sockets[2].destroyed);
 assert.equal(warm.take(),undefined);
 assert.equal(taken.destroyed,false);
 taken.destroy();
 await wait(40);
 assert.equal(sockets.length,3);
}));

test('a spare connection is replaced before it grows old',async()=>listener(async(url,sockets)=>{
 const release=new WarmSocket(url,{maxAgeMs:20}).hold();
 await until(()=>sockets.length===3);
 assert.ok(sockets[0].destroyed);
 release();
}));

async function captioned(standIn:Awaited<ReturnType<typeof captionStandIn>>,take:()=>Socket|undefined){
 const failures:string[]=[],texts:string[]=[];
 const connection=new CaptionConnection({
  server:{url:standIn.url+'/v1',model:'morph/transcribe-live',key:()=>'local-caption-fixture'},warm:{take},
  hints:()=>({names:[],title:'',vocabulary_version:'frappe-v1'}),onSamples:()=>{},
  onTranscript:text=>{if(text.final)texts.push(text.text);},onFailure:status=>failures.push(status),
  onRecovery:()=>{},onDisconnect:()=>{},leased:()=>true,retryMs:()=>40,
 });
 try{
  connection.append(chunk);
  connection.commit();
  await until(()=>texts.length===1);
  assert.equal(standIn.audio.connections,1);
  assert.deepEqual(failures,[]);
 }finally{connection.close();}
}

test('a session opens on the spare connection',async()=>{
 const standIn=await captionStandIn();
 const warm=new WarmSocket(standIn.url);
 const release=warm.hold();
 let taken:Socket|undefined;
 try{
  await wait(30);
  await captioned(standIn,()=>taken=warm.take());
  assert.ok(taken?.bytesWritten);
 }finally{release();await standIn.close();}
});

test('a spare connection the gateway has dropped costs only a new connection',async()=>{
 const standIn=await captionStandIn();
 try{
  await listener(async url=>{
   const warm=new WarmSocket(url);
   const release=warm.hold();
   await wait(30);
   const stale=warm.take();
   assert.ok(stale);
   stale.destroy();
   release();
   await captioned(standIn,()=>stale);
  });
 }finally{await standIn.close();}
});
