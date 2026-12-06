import {test,expect} from '@playwright/test';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {createSocket} from 'node:dgram';
import {readFileSync} from 'node:fs';
import {build} from 'esbuild';
import {networkInterfaces} from 'node:os';
const bridgeIp=Object.values(networkInterfaces()).flat().find(row=>row?.family==='IPv4'&&!row.internal)?.address??'127.0.0.1';
import {bootMs} from '../../packages/server/src/authority/native.js';
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
// Bundle the browser fixture once per worker process: five parallel scenarios
// otherwise repeat the same esbuild pass.
let wireBundle:Promise<string>|undefined;
const browserBundle=()=>wireBundle??=build({entryPoints:['tests/fixtures/authority-wire-browser.ts'],bundle:true,write:false,format:'esm'}).then(result=>result.outputFiles[0].text);
test.describe.configure({mode:'parallel'});
const rtcp=(b:Buffer)=>b.length>=8&&b[1]>=192&&b[1]<=223;
// Plain pipe compound RTCP is independently attributable on the UDP seam.
function reportSources(packet:Buffer){
 const sources=new Set<number>();
 for(let offset=0;offset+4<=packet.length;){
  const size=(packet.readUInt16BE(offset+2)+1)*4,end=offset+size,type=packet[offset+1],count=packet[offset]&31;
  if(size<4||end>packet.length)break;
  const add=(at:number)=>{if(at+4<=end)sources.add(packet.readUInt32BE(at));};
  if(type===200){add(offset+4);for(let i=0;i<count;i++)add(offset+28+i*24);}
  if(type===201)for(let i=0;i<count;i++)add(offset+8+i*24);
  if(type===205||type===206){add(offset+8);if(type===206&&count===4)for(let at=offset+12;at+8<=end;at+=8)add(at);}
  if(type===203)for(let i=0;i<count;i++)add(offset+4+i*4);
  if(type===202){let at=offset+4;for(let i=0;i<count&&at+4<=end;i++){add(at);at+=4;while(at<end&&packet[at]!==0){if(at+2>end)break;at+=2+packet[at+1];}at++;while((at-offset)%4)at++;}}
  if(type===207){add(offset+4);for(let at=offset+8;at+4<=end;){const n=(packet.readUInt16BE(at+2)+1)*4;if(n<4||at+n>end)break;if(packet[at]===5)for(let item=at+4;item+12<=at+n;item+=12)add(item);at+=n;}}
  offset=end;
 }
 return sources;
}

async function proxy(port:number){
 const front=createSocket('udp4'),back=createSocket('udp4');
 await new Promise<void>(r=>front.bind(0,bridgeIp,r));await new Promise<void>(r=>back.bind(0,'127.0.0.1',r));
 let client:{port:number;address:string}|undefined;
 const state={frontPackets:0,backPackets:0,hold:false,held:[] as Buffer[],drop:new Set<number>(),rtp:new Map<number,number>(),pli:0,pliTimes:[] as number[],firTimes:[] as number[]};
 front.on('message',(b,remote)=>{state.frontPackets++;client=remote;if(state.hold&&rtcp(b))state.held.push(Buffer.from(b));else back.send(b,port,'127.0.0.1');});
 back.on('message',b=>{state.backPackets++;
  if(rtcp(b)){
   if(b[1]===206&&(b[0]&31)===1){state.pli++;state.pliTimes.push(bootMs());}
   if(b[1]===206&&(b[0]&31)===4)state.firTimes.push(bootMs());
  }
  else if(b.length>=12&&(b[0]>>6)===2){const ssrc=b.readUInt32BE(8);state.rtp.set(ssrc,(state.rtp.get(ssrc)??0)+1);if(state.drop.has(ssrc)&&b.readUInt16BE(2)%5===0)return;}
  if(client)front.send(b,client.port,client.address);
 });
 return {state,port:(front.address() as {port:number}).port,release(){state.hold=false;for(const b of state.held)back.send(b,port,'127.0.0.1');state.held=[];},close(){front.close();back.close();}};
}
for(const [kind,requestDelay] of [['authority',0],['sourceLease',0],['destinationLease',0],['revocation',0],['destinationLease',1000]] as const)test(`responsive publication ${kind}${requestDelay?' with pending delayed feedback':''} bounds late feedback and stops cached endpoint retransmission while its shared-pipe neighbour continues`,async({browser})=>{
 test.setTimeout(45000);
 const injectedKeyframeDelay=Number(process.env.WIRE_KEYFRAME_DELAY_MS??requestDelay);
 const child=fork(new URL('../fixtures/authority-wire-host.ts',import.meta.url),[],{env:{...process.env,WIRE_KEYFRAME_DELAY_MS:String(injectedKeyframeDelay)},execArgv:['--import','tsx'],stdio:['ignore','pipe','pipe','ipc']});
 let stderr='';child.stderr!.on('data',s=>stderr+=s);
 const ready=await new Promise<any>((resolve,reject)=>{child.once('message',resolve);child.once('exit',()=>reject(Error(stderr)));});
 for(const pid of ready.workerPids)expect(Number(readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ')[1])).toBe(child.pid);
 const started=readFileSync(`/proc/${child.pid}/stat`,'utf8').split(') ')[1].split(' ')[19];
 let sequence=0;const pending=new Map<number,{resolve:(v:any)=>void;reject:(e:any)=>void}>();
 child.on('message',(m:any)=>{const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(Error(m.error)):p.resolve(m.result);}});
 child.once('exit',()=>{for(const p of pending.values())p.reject(Error('Native fixture exited: '+stderr));pending.clear();});
 const native=(body:any)=>new Promise<any>((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{pending.delete(id);reject(Error('Native fixture command timed out: '+body.op));},5000);pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});child.send({id,body});});
 const bridges:Awaited<ReturnType<typeof proxy>>[]=[];
 const a=createSocket('udp4'),b=createSocket('udp4'),pipeRtcp=new Map<number,number>();
 const record=(packet:Buffer)=>{if(rtcp(packet))for(const ssrc of reportSources(packet))pipeRtcp.set(ssrc,(pipeRtcp.get(ssrc)??0)+1);};
 const context=await browser.newContext();
 try{
  await new Promise<void>(r=>a.bind(0,'127.0.0.1',r));await new Promise<void>(r=>b.bind(0,'127.0.0.1',r));
  a.on('message',packet=>{record(packet);b.send(packet,ready.pipePorts[1],'127.0.0.1');});b.on('message',packet=>{record(packet);a.send(packet,ready.pipePorts[0],'127.0.0.1');});
  const sourceBridges=[];for(const source of ready.sources){const bridge=await proxy(source.iceCandidates[0].port);sourceBridges.push(bridge);bridges.push(bridge);}
  const endpointBridge=await proxy(ready.endpoint.iceCandidates[0].port);bridges.push(endpointBridge);
  const config=(value:any,port:number)=>({...value,iceCandidates:value.iceCandidates.map((candidate:any)=>({...candidate,address:bridgeIp,ip:bridgeIp,port}))});
  const bundle=await browserBundle();
  await context.route('**/native-wire',r=>r.fulfill({contentType:'text/html',body:'<html><body><script type="module">'+bundle+'</script></body></html>'}));
  const source=await context.newPage(),receiver=await context.newPage();
  for(const page of [source,receiver]){await page.exposeFunction('native',native);await page.goto('http://127.0.0.1:7881/native-wire');await page.waitForFunction(()=>!!(window as any).startSources);}
  await source.evaluate(({configs,capabilities})=>(window as any).startSources(configs,capabilities),{configs:ready.sources.map((s:any,i:number)=>config(s,sourceBridges[i].port)),capabilities:ready.capabilities});
  const capabilities=await receiver.evaluate(c=>(window as any).receiverCapabilities(c),ready.capabilities);
  const consumers=await native({op:'pipe',ports:[(a.address() as {port:number}).port,(b.address() as {port:number}).port],capabilities});
  const ssrcs=consumers.map((c:any)=>({primary:c.rtpParameters.encodings[0].ssrc,rtx:c.rtpParameters.encodings[0].rtx?.ssrc,pipe:c.pipeSsrc}));
  for(const s of ssrcs){expect(s.rtx).toBeTruthy();endpointBridge.state.drop.add(s.primary);}
  await receiver.evaluate(({config,consumers})=>(window as any).startReceiver(config,consumers),{config:config(ready.endpoint,endpointBridge.port),consumers});
  const count=(ssrc:number)=>endpointBridge.state.rtp.get(ssrc)??0;
  await expect.poll(()=>Math.min(...ssrcs.map((s:any)=>count(s.rtx))),{timeout:10000}).toBeGreaterThan(0);
  // The delayed-request fault also delays an initial keyframe. Establish the
  // positive decode control before arming the unchanged native expiry window.
  const decodeAt=Date.now();
  await expect.poll(async()=>{const rows=await receiver.evaluate(()=>(window as any).inbound());return rows.filter((s:any)=>s?.frames>0).length;},{timeout:5000+injectedKeyframeDelay}).toBe(2);
  console.log('PUBLICATION_WIRE_READY',JSON.stringify({kind,injectedKeyframeDelay,decodeWaitMs:Date.now()-decodeAt,frames:await receiver.evaluate(()=>(window as any).inbound())}));
  const pli=(ssrc:number)=>{const p=Buffer.alloc(12);p[0]=0x81;p[1]=206;p.writeUInt16BE(2,2);p.writeUInt32BE(424242,4);p.writeUInt32BE(ssrc,8);a.send(p,ready.pipePorts[0],'127.0.0.1');};
  for(let i=0;i<5;i++){for(const s of ssrcs)pli(s.pipe);await wait(150);}
  expect(sourceBridges.every(s=>s.state.pli>0)).toBe(true);
  await expect.poll(()=>Math.min(...ssrcs.map((s:any)=>pipeRtcp.get(s.pipe)??0)),{timeout:10000}).toBeGreaterThan(0);
  if(kind==='revocation'){endpointBridge.state.hold=true;await wait(600);}
  const {deadline}=await native({op:'arm',kind,fault:process.env.WIRE_OMIT_BOUND});
  const quietBefore=Number(process.env.WIRE_PRE_EXPIRY_QUIET_MS??0);
  while(bootMs()<deadline-500){if(bootMs()<deadline-quietBefore)for(const s of ssrcs)pli(s.pipe);await wait(100);}
  endpointBridge.state.hold=true;
  while(bootMs()<deadline+25){if(bootMs()<deadline-quietBefore||bootMs()>=deadline)for(const s of ssrcs)pli(s.pipe);await wait(25);}
  const before={target:count(ssrcs[0].primary)+count(ssrcs[0].rtx),targetPli:sourceBridges[0].state.pli,other:count(ssrcs[1].primary),otherRtx:count(ssrcs[1].rtx),otherPli:sourceBridges[1].state.pli,targetPipeRtcp:pipeRtcp.get(ssrcs[0].pipe)??0,otherPipeRtcp:pipeRtcp.get(ssrcs[1].pipe)??0};
  while(bootMs()<deadline+75)await wait(10);
  const held=endpointBridge.state.held.length;expect(held).toBeGreaterThan(0);endpointBridge.release();
  // The no-retransmission assertion below filters events after closedAt+2000
  // (the stock delayed-retry window), so the probe must still run past it.
  // 2100 keeps that window observable while dropping the old 500ms tail.
  while(bootMs()<deadline+2100){for(const s of ssrcs)pli(s.pipe);await wait(100);}
  const after={target:count(ssrcs[0].primary)+count(ssrcs[0].rtx),targetPli:sourceBridges[0].state.pli,other:count(ssrcs[1].primary),otherRtx:count(ssrcs[1].rtx),otherPli:sourceBridges[1].state.pli,targetPipeRtcp:pipeRtcp.get(ssrcs[0].pipe)??0,otherPipeRtcp:pipeRtcp.get(ssrcs[1].pipe)??0};
  const closedAt=await native({op:'targetPipeClosedAt'});
  expect(closedAt).toBeLessThanOrEqual(deadline);
  for(const pid of ready.workerPids)expect(readFileSync(`/proc/${pid}/status`,'utf8')).not.toMatch(/State:\s+Z/);
  console.log('PUBLICATION_WIRE_PROOF',JSON.stringify({controllerPid:child.pid,controllerStartTime:started,controllerStopped:false,workerPids:ready.workerPids,pipePorts:ready.pipePorts,bridgeIp,kind,requestDelay,deadline,closedAt,observed:bootMs(),heldFeedback:held,ssrcs,before,after,targetPliTimes:sourceBridges[0].state.pliTimes,targetFirTimes:sourceBridges[0].state.firTimes,fault:process.env.WIRE_OMIT_BOUND??null}));
  expect(after.other).toBeGreaterThan(before.other+5);expect(after.otherRtx).toBeGreaterThan(before.otherRtx);expect(after.otherPli).toBeGreaterThan(before.otherPli);
  expect(after.target,'cached target RTP/RTX after delayed fresh feedback').toBe(before.target);
  expect([...sourceBridges[0].state.pliTimes,...sourceBridges[0].state.firTimes].filter(at=>at>closedAt+2000),'upstream PLI/FIR after the stock delayed-retry window').toEqual([]);
  expect(after.otherPipeRtcp).toBeGreaterThan(before.otherPipeRtcp);
  expect(after.targetPipeRtcp,'expired publication emitted pipe RTCP').toBe(before.targetPipeRtcp);
 }catch(error){
  console.log('PUBLICATION_WIRE_FAILURE',JSON.stringify({kind,bridgeIp,udp:bridges.map(p=>({frontPackets:p.state.frontPackets,backPackets:p.state.backPackets,rtp:[...p.state.rtp],pli:p.state.pli})),fixtureError:stderr}));
  throw error;
 }finally{
  await context.close();for(const bridge of bridges)bridge.close();a.close();b.close();
  if(child.exitCode===null){const exited=once(child,'exit');const timer=setTimeout(()=>child.kill('SIGTERM'),1000);if(child.connected)await native({op:'close'}).catch(()=>{});await exited;clearTimeout(timer);}
 }
});
