import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {waitForUsageEvidence} from '../../scripts/pilot-usage-readback.js';

test.describe.configure({mode:'parallel'});

const controlUrl=process.env.CONTROL_URL??'http://127.0.0.1:8020';

for(const path of ['direct','relay'])test(`synthetic ledger reconciles two-person ${path} traffic`,async({browser})=>{
 test.setTimeout(60000);
 const fleet=readFileSync('.dev/data/fleet-secret','utf8').trim();
 const legacy=process.env.METER_BASELINE==='native';
 const leg=legacy?(path==='relay'?'turn':'direct'):'sfu_egress';
 const turnConfig=legacy?readFileSync('.dev/turnserver.conf','utf8'):'';
 const min=Number(turnConfig.match(/^min-port=(\d+)/m)?.[1]);
 const max=Number(turnConfig.match(/^max-port=(\d+)/m)?.[1]);
 for(let attempt=0;attempt<3;attempt++){
  const room='meter-'+randomUUID();
  const session=createHash('sha256').update(JSON.stringify(['alpha',room,1])).digest('hex');
  const requestEvidence=(signal?:AbortSignal)=>fetch(`${controlUrl}/internal/v1/usage-evidence`,{
   method:'POST',signal,headers:{authorization:'Bearer '+fleet,'X-Flock-Protocol':'1','Content-Type':'application/json'},
   body:JSON.stringify({project:'alpha',session}),
  });
  const evidence=async()=>{
   const requestedAt=Date.now();
   const response=await requestEvidence();
   expect(response.ok).toBe(true);const view=await response.json();
   if(process.env.METER_TRACE==='1')console.log('METER_CONTROL_EVIDENCE',JSON.stringify({path,requestedAt,at:Date.now(),elapsedMs:Date.now()-requestedAt,serverTiming:response.headers.get('server-timing'),watermarks:view.watermarks.filter((m:any)=>m.leg_type===leg)}));
   return view;
  };
  const context=await browser.newContext(browser.browserType().name()==='firefox'?{}:{permissions:['camera','microphone']});
  await context.addInitScript(()=>{
   const Native=window.RTCPeerConnection;(window as any).meterPeerConnections=[];
   window.RTCPeerConnection=class extends Native{
    constructor(config?:RTCConfiguration){super(config);(window as any).meterPeerConnections.push(this);}
   };
  });
  try{
   const pages=[await context.newPage(),await context.newPage()];
   for(const [index,page] of pages.entries()){
    await page.goto(`http://127.0.0.1:${process.env.DEMO_PORT??7881}`+(path==='relay'?`?ice=relay&turn=${process.env.METER_TURN_TRANSPORT??'udp'}`:''));
    await page.locator('#room').fill(room);await page.locator('#subject').fill('meter-'+index);
    await page.locator('#join').click();await expect(page.locator('#status')).toHaveText('joined');
    await page.locator('#camera').click();await page.locator('#mic').click();
   }
   const selected=async()=> (await Promise.all(pages.map(page=>page.evaluate(async()=>
    (await (window as any).finch.selectedCandidates()).map((p:any)=>({kind:p.local.candidateType,port:p.local.port})),
   )))).flat();
   await expect.poll(async()=> (await selected()).map(p=>p.kind)).toEqual(Array(4).fill(path==='relay'?'relay':'host'));
   if(legacy&&path==='direct'&&(await selected()).some(p=>p.port>=min&&p.port<=max)){
    console.log('METER_PROFILE_RETRY',JSON.stringify({attempt:attempt+1,reason:'host_port_in_reserved_turn_range'}));
    continue;
   }
   const received=async()=>{
    const snapshots=await Promise.all(pages.map(page=>page.evaluate(async()=>{
     let bytes=0;const identities:string[]=[];
     for(const [index,pc] of (window as any).meterPeerConnections.entries()){
      if(pc.connectionState==='closed')continue;
      const stats=await pc.getStats();
      for(const row of stats.values())if(row.type==='transport'){
       if(typeof row.bytesReceived!=='number')throw Error('Transport byte evidence unavailable');
       bytes+=row.bytesReceived;identities.push(index+':'+row.id);
      }
     }
     return {bytes,identities};
    })));
    return {bytes:snapshots.reduce((sum,s)=>sum+s.bytes,0),identities:snapshots.map(s=>s.identities)};
   };
   await expect.poll(async()=> (await received()).bytes).toBeGreaterThan(10000);
   if(path==='relay'&&!legacy)await waitForUsageEvidence(requestEvidence,view=>Number(view.sfu_egress)>1000,{deadlineMs:5000});
   else await expect.poll(async()=> Number((await evidence())[leg])).toBeGreaterThan(1000);
   const sending=async(active:boolean)=>{
    for(const page of pages)await page.evaluate(async ({active,intentionalMute})=>{
     for(const pc of (window as any).meterPeerConnections)for(const sender of pc.getSenders()){
      // Native encoder quiescence is intentional mute, not an active-source
      // stall. Keep SDK health's public capture observation consistent with it.
      if(intentionalMute && sender.track)sender.track.enabled=active;
      const params=sender.getParameters();if(!params.encodings?.length)continue;
      params.encodings.forEach((e:RTCRtpEncodingParameters)=>e.active=active);await sender.setParameters(params);
     }
    },{active,intentionalMute:process.env.METER_CAPTURE_MUTE!=='0'});
   };
   // Quiesce real native encoders at BOTH boundaries. Wait for accepted event
   // watermarks, rather than treating HTTP response time as observation time.
   const boundary=async()=>{
    const quietAt=Date.now();
    await sending(false);await new Promise(r=>setTimeout(r,Number(process.env.METER_QUIET_MS??1000)));
    const repair=await Promise.all(pages.map(p=>p.evaluate(async at=>(JSON.parse(await (window as any).finch.exportDiagnostics())).recovery.filter((e:any)=>e.at>=at && ['replace_track','restart_send_ice','republish','replace_send_transport'].includes(e.action)),quietAt)));
    console.log('METER_QUIET_REPAIRS',JSON.stringify({path,repair}));
    expect(repair.flat(),'quiescent boundaries must not trigger sender repair').toHaveLength(0);
    const target=legacy?Date.now()-1000:Math.ceil(quietAt/1000)*1000;let view:any;
    console.log('METER_BOUNDARY_REQUEST',JSON.stringify({path,at:Date.now(),target}));
    await expect.poll(async()=>{
     view=await evidence();
     // The four SFU counters advance on the same sampling pass. The
     // historical baseline retains its original direct watermark barrier.
     const marks=view.watermarks.filter((m:any)=>m.leg_type===(legacy?'direct':leg));
     return marks.length===4 && marks.every((m:any)=>Date.parse(m.window_end.replace(' ','T')+'Z')>=target);
    },{timeout:5000}).toBe(true);
    const native=await received();
    console.log('METER_BOUNDARY',JSON.stringify({path,target,view,native}));
    return {view,native};
   };
   const {view:first,native:start}=await boundary();
   // 3s of encode/decode traffic stays well above the 1s ledger cadence and
   // the 50KB measured-byte threshold, and removes a redundant second of encode.
   await sending(true);await new Promise(resolve=>setTimeout(resolve,3000));
   const {view:last,native:end}=await boundary();
   console.log('METER_WINDOWS',JSON.stringify({path,first:first.watermarks,last:last.watermarks}));
   expect(start.identities.map(ids=>ids.length)).toEqual([2,2]);
   expect(end.identities).toEqual(start.identities);
   const direct=Number(last.direct)-Number(first.direct),turn=Number(last.turn)-Number(first.turn);
   const sfu=legacy?0:Number(last.sfu_egress)-Number(first.sfu_egress);
   const measured=end.bytes-start.bytes,ledger=legacy?direct+turn:sfu,relative=Math.abs(ledger-measured)/measured;
   console.log('METER_RECONCILIATION',JSON.stringify({path,measured,ledger,direct,turn,sfu,relative,tolerance:0.20}));
   expect(measured).toBeGreaterThan(50000);expect(relative).toBeLessThan(0.20);
   if(!legacy){expect(direct).toBe(0);expect(turn).toBe(0);}
   else if(path==='relay')expect(direct).toBe(0);else expect(turn).toBe(0);
   for(const page of pages)await page.locator('#leave').click();
   return;
  }catch(error){
   console.log('METER_FAILURE',JSON.stringify({path,evidence:await evidence(),diagnostics:await Promise.all(context.pages().map(p=>p.evaluate(async()=>JSON.parse(await (window as any).finch.exportDiagnostics())).catch(()=>null)))}));
   throw error;
  }finally{
   for(const p of context.pages())await p.evaluate(async()=>{await (window as any).finch?.leave();}).catch(()=>{});
   await new Promise(r=>setTimeout(r,250));
   await context.close();
  }
 }
 throw Error('Could not establish the qualified metering path in three attempts');
});
for(const forceSwitch of [false,true]) test(`packed SDK ${forceSwitch?'switches direct relay direct':'restarts ICE'} in-call and preserves eligible connection duration`,async({browser})=>{
 test.skip(forceSwitch && process.env.RUN_PATH_CHURN!=='1','Open qualification: phase-c-followups/07; RUN_PATH_CHURN=1 reproduces host-pair retention');
 const context=await browser.newContext(browser.browserType().name()==='firefox'?{}:{permissions:['camera','microphone']});
 // Browser fault fixture: use WebRTC's public configuration interface to force
 // a path switch; no SDK handler or gateway metering internals are inspected.
 await context.addInitScript(()=>{
  const Native=window.RTCPeerConnection;
  (window as any).testPeerConnections=[];
  window.RTCPeerConnection=class extends Native {
   constructor(config?:RTCConfiguration){super(config);(window as any).testPeerConnections.push(this);}
  };
 });
 try {
  const pages=[await context.newPage(),await context.newPage()];
  const room='restart-'+randomUUID();
  for(let i=0;i<2;i++){
   await pages[i].goto(`http://127.0.0.1:${process.env.DEMO_PORT??7881}`);
   await pages[i].locator('#room').fill(room);await pages[i].locator('#subject').fill('restart-'+i);
   await pages[i].locator('#join').click();await expect(pages[i].locator('#status')).toHaveText('joined');
   await pages[i].locator('#mic').click();
  }
  await expect.poll(()=>pages[0].evaluate(async()=> (await (window as any).finch.inboundStats()).length)).toBeGreaterThan(0);
  if(forceSwitch){
  const selected=()=>pages[0].evaluate(async()=> (await (window as any).finch.selectedCandidates()).map((p:any)=>p.local.candidateType));
  await expect.poll(selected).toEqual(['host','host']);
  await pages[0].evaluate(async()=>{
   for(const pc of (window as any).testPeerConnections) if(pc.signalingState!=='closed')pc.setConfiguration({...pc.getConfiguration(),iceTransportPolicy:'relay'});
   await (window as any).finch.restartIce();
  });
  await expect.poll(selected,{timeout:10000}).toEqual(['relay','relay']);
  await pages[0].evaluate(async()=>{
   for(const pc of (window as any).testPeerConnections) if(pc.signalingState!=='closed')pc.setConfiguration({...pc.getConfiguration(),iceTransportPolicy:'all'});
   await (window as any).finch.restartIce();
  });
  await expect.poll(selected,{timeout:20000}).toEqual(['host','host']);
  }else await pages[0].evaluate(async()=>{await (window as any).finch.restartIce();});
  await expect.poll(()=>pages[0].evaluate(async()=> (await (window as any).finch.inboundStats()).length)).toBeGreaterThan(0);
  const fleet=readFileSync('.dev/data/fleet-secret','utf8').trim();
  const session=createHash('sha256').update(JSON.stringify(['alpha',room,1])).digest('hex');
  await expect.poll(async()=>{
   const r=await fetch(`${controlUrl}/internal/v1/usage-evidence`,{method:'POST',headers:{authorization:'Bearer '+fleet,'X-Flock-Protocol':'1','Content-Type':'application/json'},body:JSON.stringify({project:'alpha',session})});
   return Number((await r.json()).connected_milliseconds);
  }).toBeGreaterThan(1000);
  for(const page of pages)await page.locator('#leave').click();
 }finally{await context.close();}
});
