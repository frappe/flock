import {describe,test} from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {bootMs,deadlines,pipeStreamDeadlines,createAuthorityWorker} from '../packages/server/src/authority/native.js';
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
test('RoomPipes authorizes each publication before creating its pipe stream',async()=>{
 const {RoomPipes}=await import('../packages/server/src/pipes.js');
 const workers=await Promise.all([createAuthorityWorker(),createAuthorityWorker()]);
 const pipes=new RoomPipes();
 try{
  const shards=await Promise.all(workers.map(async(worker,index)=>{
   const router=await worker.createRouter({mediaCodecs:[{kind:'audio',mimeType:'audio/opus',clockRate:48000,channels:2}]});
   const rtc=await worker.createWebRtcServer({listenInfos:[{protocol:'udp',ip:'127.0.0.1',port:0}]});
   const observer=await router.createAudioLevelObserver();
   return {id:String(index),index,generation:String(index),project:'test',session:'test',worker,router,rtc,observer,lease:bootMs()+10000,participants:0};
  }));
  const input=await shards[0].router.createDirectTransport();
  let pipeConsumers=0,pipeProducers=0;
  for(const shard of shards)shard.router.observer.on('newtransport',t=>{
   t.observer.on('newconsumer',()=>pipeConsumers++);
   t.observer.on('newproducer',()=>pipeProducers++);
  });
  const publish=(ssrc:number)=>input.produce({kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],encodings:[{ssrc}]}});
  const live=await publish(12345),denied=await publish(23456);
  const origin={shard:shards[0],producer:live,authority:()=>bootMs()+10000};
  const allowed=await pipes.acquire(origin,shards[1],'allowed');
  await assert.rejects(pipes.acquire({...origin,producer:denied,authority:()=>bootMs()-1},shards[1],'denied'),/flock_deadline_expired/);
  assert.equal(pipeConsumers,1,'expired origin created a forwarding pipe Consumer');
  assert.equal(pipeProducers,1,'expired origin created a destination pipe Producer');
  assert.equal(allowed.producer.closed,false);
  allowed.release();
 }finally{pipes.close();workers.forEach(w=>w.close());}
});

// The independent packet sender stays live through both responsive expiry and
// a process pause. The sink checks the origin timestamps over UDP.
const expiryCases:[string,string,number?,('heartbeat'|'deadline')?][]=[
 ...[0,1,2,3].flatMap(i=>['authority','lease'].map((b):[string,string]=>[`transport-${i}`,b])),
 ...[0,1,2,3].flatMap(i=>['authority','sourceLease','destinationLease'].map((b):[string,string]=>[`stream-${i}`,b])),
 ['transport-1','lease',250],
 ['stream-1','authority',0,'heartbeat'],
 ['stream-1','authority',0,'deadline'],
];
// Three files at a time keeps the 4-vCPU CI runner out of the all-files burst
// that starved the sibling-stream observation window in run 47712187251.
describe('pipe authority expiry',{concurrency:3},()=>{
for(const [target,bound,receiverDelayOverride,pause] of expiryCases)test(`${pause?'SIGSTOP '+pause:'responsive'}: ${target} ${bound} stops pipe packets and rejects late renewal${receiverDelayOverride?' with delayed receiver callbacks':''}`,{timeout:10000},async()=>{
 const {fork}=await import('node:child_process');
 const {once}=await import('node:events');
 const {readFileSync}=await import('node:fs');
 const child=fork(new URL('./fixtures/pipe-authority-host.ts',import.meta.url),[],{execArgv:['--import','tsx'],stdio:['ignore','pipe','pipe','ipc']});
 const sender=dgram.createSocket('udp4'),sink=dgram.createSocket('udp4');
 let timer:ReturnType<typeof setInterval>|undefined,stopped=false,error='';
 const observerTimers=new Set<ReturnType<typeof setTimeout>>();
 child.stderr!.on('data',s=>error+=s);
 const next=()=>new Promise<any>((resolve,reject)=>{
  const message=(m:any)=>{child.off('exit',exit);resolve(m);};
  const exit=()=>{child.off('message',message);reject(new Error(`fixture exited: ${error}`));};
  child.once('message',message);child.once('exit',exit);
 });
 const request=async(message:any)=>{const result=next();child.send(message);return result;};
 try{
  const ready=await next();assert.ok(ready.ready);
  await new Promise<void>(r=>sender.bind(0,'127.0.0.1',r));
  await new Promise<void>(r=>sink.bind(0,'127.0.0.1',r));
  const connected=await request({op:'connect',sender:sender.address().port,sink:sink.address().port});assert.ok(connected.ok,connected.error);
  // Establish forwarding before spending the short deadline. Packet setup and
  // receiver callback scheduling are not native expiry measurements.
  const prepared=await request({op:'arm',target,bound,duration:20000});assert.ok(prepared.ok,prepared.error);
  let packets=0,lastPacket=0,lastOrigin=0,seq=0,unaffected=0,arrivedPackets=0,afterArm=0,armOrigin=Infinity;
  const receiverDelay=receiverDelayOverride??Number(process.env.PIPE_RECEIVER_SCHEDULING_DELAY_MS??(process.env.PIPE_RECEIVER_SCHEDULING_FAULT==='1'?100:0));
  sink.on('message',p=>{if((p[0]>>6)===2&&!(p[1]>=192&&p[1]<=223)&&p.readUInt32BE(8)===connected.ssrcs[0])arrivedPackets++;const observe=()=>{if((p[0]>>6)===2 && !(p[1]>=192 && p[1]<=223)){if(p.readUInt32BE(8)===connected.ssrcs[0]){packets++;lastPacket=bootMs();const origin=Number(p.readBigUInt64BE(p.length-8));lastOrigin=Math.max(lastOrigin,origin);if(origin>armOrigin)afterArm++;}else if(p.readUInt32BE(8)===connected.ssrcs[1])unaffected++;}};if(receiverDelay){const timer=setTimeout(()=>{observerTimers.delete(timer);observe();},receiverDelay);observerTimers.add(timer);}else observe();});
  timer=setInterval(()=>{const p=Buffer.alloc(23);p[0]=0x80;p[1]=111;p.writeUInt16BE(seq++%65536,2);p.writeUInt32BE(seq*960,4);p.writeUInt32BE(12345,8);p.set([0xf8,0xff,0xfe],12);p.writeBigUInt64BE(BigInt(bootMs()),15);sender.send(p,ready.port,'127.0.0.1');const other=Buffer.from(p);other.writeUInt32BE(23456,8);sender.send(other,ready.port,'127.0.0.1');},10);
  const positiveStarted=bootMs();
  while(packets<=5&&bootMs()-positiveStarted<3000)await wait(10);
  assert.ok(packets>5,'positive cross-Worker RTP control before short deadline');
  // Leave headroom above the 500ms expiry close margin while adding any receiver delay.
  const armStarted=bootMs(),armed=await request({op:'arm',target,bound,duration:pause==='heartbeat'?5000:700+receiverDelay});assert.ok(armed.ok,armed.error);const armReceived=bootMs();armOrigin=armReceived;
  while(afterArm<=5&&bootMs()<armed.deadline-100)await wait(10);
  console.log('PIPE_POSITIVE_WINDOW',JSON.stringify({target,bound,armStarted,armReceived,positiveStarted,observed:bootMs(),deadline:armed.deadline,packets,afterArm,arrivedPackets,unaffected,lastPacket,lastOrigin,receiverDelay}));
  assert.ok(afterArm>5,'positive cross-Worker RTP control under short deadline');
  assert.ok(bootMs()<armed.deadline,'Short deadline expired before SIGSTOP');
  const pauseAt=bootMs();
  if(pause){child.kill('SIGSTOP');stopped=true;}
  // Drain the explicitly injected observation delay. Origin timestamps still
  // measure forwarding against the deadline or the last heartbeat window.
  const cutoff=pause==='heartbeat'?pauseAt+1000:armed.deadline;
  await wait(Math.max(0,cutoff+50+receiverDelay-bootMs()));
  // 150ms tolerates a loaded event loop: the live sibling stream sends every
  // 10ms, so a slow callback batch still clears the six-packet floor.
  const atDeadline=packets,unaffectedAtDeadline=unaffected;await wait(150);
  if(pause){
   assert.ok(unaffectedAtDeadline>5,'live neighbour had RTP before the gateway pause');
   assert.equal(unaffected,unaffectedAtDeadline,'unresponsive gateway must lose the Worker and its live neighbour');
   assert.ok(lastOrigin<=cutoff,'forwarding survived the supervisor cutoff');
   if(pause==='deadline')assert.ok(bootMs()<pauseAt+1000,'the independent deadline must fire before the heartbeat cutoff');
   else assert.ok(bootMs()<armed.deadline,'the heartbeat must fire before the resource deadline');
   for(const [index,pid] of ready.workerPids.entries()){
    let stat: string|undefined;
    try{stat=readFileSync(`/proc/${pid}/stat`,'utf8');}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const terminated=!stat||/\) Z /.test(stat);
    assert.equal(terminated,pause==='heartbeat'||index===0,
     'only the Worker with a missed deadline dies while the heartbeat is within budget');
   }
  }
  else if(target.startsWith('stream'))assert.ok(unaffected>unaffectedAtDeadline+5,'unexpired publication on shared pipe stopped');
  assert.equal(packets,atDeadline,'pipe RTP continued past deadline while Node stopped');
  assert.ok(lastOrigin<=armed.deadline,`last source timestamp ${lastOrigin}, deadline ${armed.deadline}, receive callback ${lastPacket}`);
  if(stopped){child.kill('SIGCONT');stopped=false;}
  const renewal=await request({op:'renew',target});assert.equal(renewal.ok,false);assert.match(renewal.error,/flock_deadline_expired/);
  await wait(50);assert.equal(packets,atDeadline,'late renewal revived pipe');
  console.log(JSON.stringify({target,bound,packets,deadline:armed.deadline,lastPacket,lastOrigin,lateRenewal:renewal.error,ssrcs:connected.ssrcs,unaffected}));
 }finally{
  if(stopped)child.kill('SIGCONT');if(timer)clearInterval(timer);for(const observer of observerTimers)clearTimeout(observer);sender.close();sink.close();
  if(child.exitCode===null){const exited=once(child,'exit');const timer=setTimeout(()=>child.kill('SIGTERM'),1000);if(child.connected)child.send({op:'close'});else child.kill('SIGTERM');await exited;clearTimeout(timer);}
 }
});
});
