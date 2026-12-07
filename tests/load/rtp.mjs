import * as mediasoup from 'mediasoup';
import {createSocket} from 'node:dgram';
import {readFileSync} from 'node:fs';
import {hostname} from 'node:os';
import assert from 'node:assert/strict';
const n=Number(process.env.N??2), publishers=Number(process.env.PUBLISHERS??4);
const seconds=Number(process.env.SECONDS??5), burst=Number(process.env.BURST??1);
const buffer=Number(process.env.BUFFER??8388608);
assert(n>0&&n<=4096&&publishers>0&&publishers<=25&&seconds<=60&&burst<=100);
const baselineMemory=Number(readFileSync("/proc/pressure/memory","utf8").match(/some avg10=([\d.]+)/)[1]);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const codec={kind:'audio',mimeType:'audio/opus',preferredPayloadType:111,clockRate:48000,channels:2};
const caps={codecs:[codec],headerExtensions:[]};
const worker=await mediasoup.createWorker({logLevel:'error'}), sockets=[], receivers=[], sources=[];
const psi=()=>Object.fromEntries(['memory','cpu'].map(k=>[k,readFileSync('/proc/pressure/'+k,'utf8')]));
function safe(){const p=psi();assert(!/some avg10=(?:[5-9]\d|[1-9]\d\d)/.test(p.cpu),'CPU pressure budget exceeded');assert(Number(p.memory.match(/some avg10=([\d.]+)/)[1])<=baselineMemory+.1,'Memory pressure climbed');return p;}
const udp=()=>readFileSync('/proc/net/snmp','utf8').split('\n').filter(s=>s.startsWith('Udp:'));
const net=()=>readFileSync('/proc/net/dev','utf8');
const quantile=(a,q)=>a.sort((x,y)=>x-y)[Math.min(a.length-1,Math.floor(a.length*q))]??null;
try{
 const beforePressure=safe(),router=await worker.createRouter({mediaCodecs:[codec]});
 const input=await router.createPlainTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1',recvBufferSize:buffer,sendBufferSize:buffer},rtcpMux:true,comedia:true});
 const sender=createSocket('udp4');sockets.push(sender);
 for(let j=0;j<publishers;j++){
  const ssrc=1000+j;
  const producer=await input.produce({kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],encodings:[{ssrc}],rtcp:{cname:'scale-'+j}}});
  sources.push({producer,ssrc,seq:0,times:new Map()});
 }
 const joins=[];
 for(let i=0;i<n;i++){
  const begin=performance.now(),sock=createSocket('udp4');sockets.push(sock);
  await new Promise(r=>sock.bind(0,'127.0.0.1',r));sock.setRecvBufferSize(buffer);sock.setSendBufferSize(buffer);
  const rec={receiveGrant:sock.getRecvBufferSize(),sendGrant:sock.getSendBufferSize(),packets:0,bytes:0,bySsrc:new Map(),latencies:[],duplicates:0};receivers.push(rec);
  sock.on('message',b=>{if(b.length<12||b[1]>=192&&b[1]<=223)return;
   const ssrc=b.readUInt32BE(8),seq=b.readUInt16BE(2),ts=b.readUInt32BE(4);
   let state=rec.bySsrc.get(ssrc);if(!state){state={count:0,last:null};rec.bySsrc.set(ssrc,state);}state.count++;if(state.last===seq)rec.duplicates++;state.last=seq;
   rec.packets++;rec.bytes+=b.length;
   const sent=sources.find(s=>s.times.has(ts))?.times.get(ts);if(sent!==undefined)rec.latencies.push(performance.now()-sent);
  });
  const t=await router.createPlainTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1',sendBufferSize:buffer,recvBufferSize:buffer},rtcpMux:true});
  await t.connect({ip:'127.0.0.1',port:sock.address().port});
  for(const s of sources)await t.consume({producerId:s.producer.id,rtpCapabilities:caps});
  joins.push(performance.now()-begin);if(i%100===0)safe();
 }
 let ticks=0;
 function send(){for(const [j,s]of sources.entries())for(let k=0;k<burst;k++){
  const b=Buffer.alloc(15);b[0]=0x80;b[1]=111;b.writeUInt16BE(s.seq++%65536,2);
  const ts=s.seq*960+j;s.times.set(ts,performance.now());b.writeUInt32BE(ts,4);b.writeUInt32BE(s.ssrc,8);b.set([0xf8,0xff,0xfe],12);
  sender.send(b,input.tuple.localPort,'127.0.0.1');
 }}
 const timer=setInterval(send,20);await sleep(500);
 const sourceFirst=receivers.map(r=>new Map([...r.bySsrc].map(([id,s])=>[id,s.count])));
 const first=receivers.map(r=>r.packets),usage=await worker.getResourceUsage(),hostBefore=net(),udpBefore=udp(),start=performance.now();
 let pressure;
 try{for(let i=0;i<seconds;i++){await sleep(1000);pressure=safe();}}finally{clearInterval(timer);}
 await sleep(100);
 const elapsed=performance.now()-start,after=await worker.getResourceUsage();
 for(const r of receivers){assert.equal(r.bySsrc.size,publishers,'Missing actual source RTP');assert(r.packets>first[receivers.indexOf(r)],'Receive path stalled');for(const [id,s]of r.bySsrc)assert(s.count>(sourceFirst[receivers.indexOf(r)].get(id)??0),'Individual source stalled');}
 const latency=receivers.flatMap(r=>r.latencies);
 assert(latency.length>0,"No correlated real RTP latency samples");
 const output={host:hostname(),sha:process.env.SOURCE_SHA??'working-tree',profile:'plain-opus-silence-loopback-no-SRTP-no-decode',n,publishers,seconds,burst,buffer,receiverSocketGrant:{receive:receivers[0].receiveGrant,send:receivers[0].sendGrant},elapsedMs:elapsed,workerCpuPercent:100*(after.ru_utime+after.ru_stime-usage.ru_utime-usage.ru_stime)/elapsed,workerMaxRssKiB:after.ru_maxrss,receivedPackets:receivers.reduce((a,r)=>a+r.packets,0),minReceiverProgress:Math.min(...receivers.map((r,i)=>r.packets-first[i])),payloadReceiveMbps:receivers.reduce((a,r,i)=>a+(r.packets-first[i])*15*8,0)/elapsed/1000,nativeAllocationP95Ms:quantile(joins,.95),latencySamples:latency.length,latencyP99Ms:quantile(latency,.99),sentPackets:sources.reduce((a,s)=>a+s.seq,0),lossFraction:1-receivers.reduce((a,r)=>a+r.packets,0)/(n*sources.reduce((a,s)=>a+s.seq,0)),endpointPackets:receivers.map(r=>r.packets),beforePressure,pressure,udpBefore,udpAfter:udp(),hostBefore,hostAfter:net(),socketGrants:readFileSync('/proc/net/udp','utf8')};
 console.log(JSON.stringify(output));
}finally{for(const s of sockets)s.close();worker.close();}
