import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {WebSocket} from 'ws';
import {observeReceiveEpochs,sampleInbound,expectMediaProgress} from './progress';
import {freePort,freeRtcBase} from './free-ports';
import {useTurnEnv} from './turn-env';

test('bounded lease renewal preserves exact media past its native horizon under Worker scheduling gaps',async({browser})=>{
 test.setTimeout(90000);
 const {start}=await import('../../packages/server/dist/index.js');
 const restoreTurn=useTurnEnv();
 const port=await freePort();
 let app:Awaited<ReturnType<typeof start>>;
 try{app=await start({port,rtcPort:await freeRtcBase(1),workerCount:1,testParticipantLimit:160,testFaults:true,testNativeLeaseMs:5000});}catch(error){restoreTurn();throw error;}
 // A stricter test horizon, never a production budget increase. Native boottime
 // continues while the Worker is repeatedly descheduled. Real control leases
 // remain the standard sixty seconds.
 const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret;
 const room='lease-fanout-'+Date.now(),sockets:WebSocket[]=[];
 const context=await browser.newContext();await observeReceiveEpochs(context);
 let pulse=true,pulsing:Promise<void>|undefined,pid:number|undefined,startTime:string|undefined;
 const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
 const grant=async(subject:string,actions:string[])=>await(await fetch(`http://127.0.0.1:${port}/v1/grants`,{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject,actions})})).json();
 const signal=(kind:NodeJS.Signals)=>{if(pid&&readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ')[19]===startTime)process.kill(pid,kind);};
 try{
  const pages=[];
  for(let i=0;i<2;i++){
   const p=await context.newPage();pages.push(p);
   await p.route('**/config',r=>r.fulfill({json:{signaling:`ws://127.0.0.1:${port}/signal`}}));
   await p.route('**/join-token',async r=>r.fulfill({json:await grant(i?'listener':'source',i?['subscribe']:['publish_audio'])}));
   await p.goto('http://127.0.0.1:7881');
   if(!i)await p.evaluate(()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();osc.connect(dest);osc.start();navigator.mediaDevices.getUserMedia=async()=>{await ctx.resume();return dest.stream.clone();};});
   await p.locator('#room').fill(room);await p.locator('#subject').fill(i?'listener':'source');await p.locator('#join').click();await expect(p.locator('#status')).toHaveText('joined');
   if(!i)await p.locator('#mic').click();else await p.evaluate(async()=>(window as any).finch.setReceiverDemand(1,{visible:[]}));
  }
  await expect.poll(async()=>(await sampleInbound(pages[1])).some((s:any)=>s.bytesReceived>0)).toBe(true);
  const connect=async(subject:string,actions:string[])=>{
   const g=await grant(subject,actions),ws=new WebSocket(`ws://127.0.0.1:${port}/signal`);sockets.push(ws);await new Promise(r=>ws.once('open',r));
   let id=0;const pending=new Map<number,{resolve:(v:any)=>void;reject:(e:any)=>void}>();
   ws.on('message',raw=>{const m=JSON.parse(String(raw)),p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);}});
   const request=(method:string,data:any)=>new Promise<any>((resolve,reject)=>{const key=++id;pending.set(key,{resolve,reject});ws.send(JSON.stringify({id:key,method,data}));});
   const joined=await request('join',{...g,protocol:1,receiverDemandProtocol:1});return {request,joined};
  };
  const offered:string[]=[];
  for(let i=0;i<3;i++){
   const p=await connect('video-source-'+i,['publish_video','publish_screen']);const t=await p.request('createTransport',{direction:'send'});
   for(let j=0;j<2;j++){const result=await p.request('produce',{transportId:t.id,kind:'video',source:j?'screen':'camera',rtpParameters:{codecs:[{mimeType:'video/VP8',payloadType:96,clockRate:90000,parameters:{},rtcpFeedback:[]}],encodings:[{ssrc:100000+i*2+j}],rtcp:{cname:'fanout-'+i}}});offered.push(result.id);}
  }
  for(let i=0;i<120;i++){
   const p=await connect('reserved-listener-'+i,['subscribe']);const t=await p.request('createTransport',{direction:'recv'});
   for(const producerId of offered)await p.request('consume',{transportId:t.id,producerId,rtpCapabilities:p.joined.rtpCapabilities});
  }
  const initial=(await sampleInbound(pages[1])).find((s:any)=>s.kind==='audio');expect(initial?.bytesReceived).toBeGreaterThan(0);
  const health=await(await fetch(`http://127.0.0.1:${port}/health`)).json();pid=health.workers[0].pid;
  const stat=readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ');expect(Number(stat[1])).toBe(process.pid);startTime=stat[19];
  pulsing=(async()=>{while(pulse){signal('SIGCONT');await wait(1);signal('SIGSTOP');await wait(299);}})();
  await wait(7000);pulse=false;await pulsing;signal('SIGCONT');
  let before=(await sampleInbound(pages[1])).find((s:any)=>s.producerId===initial.producerId);
  expect(before?.consumerId).toBe(initial.consumerId);
  for(let i=0;i<3;i++){await wait(500);const after=(await sampleInbound(pages[1])).find((s:any)=>s.producerId===initial.producerId);expectMediaProgress(before,after);before=after;}
  console.log('LEASE_FANOUT_PROOF',JSON.stringify({nativeHorizonMs:5000,deschedulingWindowMs:300,demandReservations:720,producerId:before.producerId,consumerId:before.consumerId,bytes:before.bytesReceived}));
 }finally{pulse=false;if(pulsing)await pulsing;try{signal('SIGCONT');}catch{};for(const ws of sockets)ws.terminate();try{await context.close();}finally{try{await app.close();}finally{restoreTurn();}}}
});
