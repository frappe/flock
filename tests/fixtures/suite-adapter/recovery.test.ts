import {relayPortRange} from '../../../scripts/turn-config.mjs'
import {groupNetwork} from '../../browser/group-network.js'
import {nodeControl} from '../node-control.js'
import {start} from '../../../packages/server/src/index.js'
import {chromium, expect, type Browser, type Page} from '@playwright/test'
import {writeFileSync,readFileSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {test} from 'node:test'
import {expectRemoteAudio, checkDecodedAudio, checkMovingVideo, writeTone} from './decoded-media.js'
const relay=process.env.SUITE_TEST_ICE==='relay';
const turnTransport=process.env.SUITE_TEST_TURN??'udp';
if(relay&&!['udp','tcp'].includes(turnTransport))throw Error('Expected SUITE_TEST_TURN to be udp or tcp');
const fixture=await nodeControl(import.meta.url)
async function settledVideo(page:Page){
 let sample:Awaited<ReturnType<typeof checkMovingVideo>>|undefined;
 await expect(async()=>{sample=await checkMovingVideo(page);}).toPass({timeout:12000});
 return sample;
}
test('Suite recovery restores media, preserves mute and fences Leave',async(t)=>{
 const root=process.cwd(),base=resolve('.dev/suite-adapter'),bench=base+'/test-bench';
 if(relay){process.env.TURN_SECRET_FILE=resolve('.dev/data/turn-secret');process.env.TURN_URLS='turn:127.0.0.1:3478?transport='+turnTransport;}
 const app=await start({port:0,rtcPort:50572,workerCount:1});
 t.after(()=>app.close());
 const port=(app.server.address() as any).port;
 const env={...process.env,PYTHONPATH:[base+'/full-source',base+'/python-deps',root+'/.dev/control-bench/apps/frappe',bench].join(':')};
 mkdirSync(base+'/browser-private',{mode:0o700,recursive:true});
 writeFileSync(base+'/browser-private/credential.json',JSON.stringify(fixture.alpha),{mode:0o600});
 writeFileSync(base+'/browser-private/input.json',JSON.stringify({port,password:crypto.randomUUID(),credential:base+'/browser-private/credential.json',project:fixture.alpha.id}),{mode:0o600});
 execFileSync(root+'/.dev/control-bench/env/bin/python',[root+'/tests/fixtures/suite-adapter/browser_boot.py'],{env,cwd:bench+'/sites',stdio:'pipe'});
 const state=JSON.parse(readFileSync(base+'/browser-private/output.json','utf8'));
 writeFileSync(bench+'/review_wsgi.py',`import frappe.app\nfrappe.app._sites_path=${JSON.stringify(bench+'/sites')}\napplication=frappe.app.application_with_statics()\n`);
 const server=spawn(root+'/.dev/control-bench/env/bin/gunicorn',['--bind','127.0.0.1:18079','--chdir',bench+'/sites','review_wsgi:application'],{cwd:bench,env,stdio:'ignore'});
 let browser:Browser|undefined;
 let network:Awaited<ReturnType<typeof groupNetwork>>|undefined;
 try{
  const url='http://127.0.0.1:18079';
  for(let i=0;i<50;i++){try{await fetch(url+'/api/method/ping',{headers:{'X-Frappe-Site-Name':'suite-adapter-review.localhost'}});break}catch{await new Promise(r=>setTimeout(r,100))}}
  const tone=resolve(base,'browser-private/tone.wav');writeTone(tone);
  browser=await chromium.launch({headless:true,args:['--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+tone]});
  const pages:Page[]=[];
  const admissionRequests:any[]=[];
  const sockets:Array<{disconnect:(rebuild?:boolean)=>void;connections:number;refuse:number}>=[];
  let failedFresh=0;
  const fresh:Array<{status:number;route:any}>=[];
  const capture=async(page:any)=>page.evaluate(()=>{
   const probe=(window as any).__captureProbe;
   return {calls:probe.calls,live:probe.tracks.filter((track:MediaStreamTrack)=>track.readyState==='live').map((track:MediaStreamTrack)=>track.kind)};
  });
  for(const user of state.users){
   const ctx=await browser.newContext({extraHTTPHeaders:{'X-Frappe-Site-Name':'suite-adapter-review.localhost'},permissions:['microphone','camera']});
   await ctx.addInitScript((forceRelay:boolean)=>{
    const Native=window.RTCPeerConnection, peers:RTCPeerConnection[]=[];
    (window as any).__recoveryPeers=peers;
    window.RTCPeerConnection=class extends Native {
     constructor(config?:RTCConfiguration){super(forceRelay?{...config,iceTransportPolicy:'relay'}:{...config,iceServers:[]});peers.push(this);}
     setConfiguration(config:RTCConfiguration){super.setConfiguration(forceRelay?{...config,iceTransportPolicy:'relay'}:{...config,iceServers:[]});}
    };

    const probe={calls:0,tracks:[] as MediaStreamTrack[]};(window as any).__captureProbe=probe;
    const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async options=>{probe.calls++;const stream=await original(options);probe.tracks.push(...stream.getTracks());return stream;};
   },relay);
   const socket={disconnect:(_rebuild?:boolean)=>{},connections:0,refuse:0};sockets.push(socket);
   await ctx.routeWebSocket('**/signal',ws=>{
    socket.connections++;
    if(socket.refuse>0){socket.refuse--;void ws.close({code:1001,reason:'Link still down'});return;}
    const remote=ws.connectToServer();
    socket.disconnect=(rebuild?:boolean)=>{
     const close={code:rebuild?4008:1001,reason:'Owned network interruption'};
     void remote.close(close);void ws.close(close);
    };
   });
   const login=await ctx.request.post(url+'/api/method/login',{form:{usr:user,pwd:state.password}});if(!login.ok())throw Error('Isolated login failed: '+login.status());
   const page=await ctx.newPage();
   if(pages.length===1)network=await groupNetwork(page,'127.0.0.1');
   page.on('request',r=>{if(r.url().endsWith('/suite.meet.api.internal_sdk.join'))admissionRequests.push(r);});page.on('pageerror', e=>console.log('PAGE_ERROR',e.name,e.message));page.on('response',async r=>{if(r.url().includes('suite.meet.api.internal_sdk.')){const d=await r.json().catch(()=>({}));console.log('ADAPTER_STATUS',r.status(),d.exc_type,typeof d.message==='string'&&/^[a-z_]+$/.test(d.message)?d.message:'');}});await page.goto(url+'/meet/internal-sdk/'+state.room);
   await page.getByRole('button',{name:'Join',exact:true}).click({timeout:20000});
   await page.getByRole('button',{name:'Enable microphone',exact:true}).waitFor({state:'visible',timeout:15000});
   await page.getByRole('button',{name:'Enable microphone',exact:true}).click();
   await page.getByRole('button',{name:'Mute microphone',exact:true}).waitFor({state:'visible',timeout:10000});
   page.on('requestfailed',request=>{if(request.url().endsWith('/suite.meet.api.internal_sdk.fresh_grant'))failedFresh++;});
   page.on('response',async response=>{
    if(response.url().endsWith('/suite.meet.api.internal_sdk.fresh_grant')){
     const body=await response.json().catch(()=>({}));fresh.push({status:response.status(),route:body.data?.route});
    }
   });
   pages.push(page);
   console.log('NORMAL_USER_MIC_ENABLED');
  }
  for (const page of pages) await expectRemoteAudio(page, 1, 10000);
  const host=pages[0], peer=pages[1];
  for(const page of pages)await page.getByRole('button',{name:'Enable camera',exact:true}).click();
  const initial=(await (await admissionRequests[0].response())!.json()).data.route;
  const interrupt=async()=>{
   const previous=sockets[0].connections,previousFresh=fresh.filter(row=>row.status===200).length,previousFailed=failedFresh;
   await host.context().setOffline(true);sockets[0].disconnect(true);
   await expect(host.getByRole('status')).toHaveText('Reconnecting');
   await expect.poll(()=>failedFresh,{timeout:3000}).toBeGreaterThan(previousFailed);
   await host.context().setOffline(false);
   await expect.poll(()=>sockets[0].connections,{timeout:15000}).toBeGreaterThan(previous);
   await expect(host.getByRole('button',{name:'Disable camera',exact:true})).toBeEnabled({timeout:15000});
   await expect.poll(()=>fresh.filter(row=>row.status===200).length,{timeout:15000}).toBeGreaterThan(previousFresh);
   for(const row of fresh.filter(row=>row.status===200))expect(row.route).toEqual(initial);
  };
  const checkPaths=async()=>{
   for(const page of pages){
    const paths=await page.evaluate(async()=>{
     const peers:RTCPeerConnection[]=(window as any).__recoveryPeers;
     return Promise.all(peers.flatMap(pc=>pc.connectionState==='connected'?[(async()=>{
      const stats=await pc.getStats();const transport=[...stats.values()].find(row=>row.type==='transport'&&row.selectedCandidatePairId);
      const pair=transport&&stats.get(transport.selectedCandidatePairId), local=pair&&stats.get(pair.localCandidateId);
      return {type:local?.candidateType,port:local?.port,relayProtocol:local?.relayProtocol};
     })()]:[]));
    });
    expect(paths.length).toBe(2);
    for(const path of paths){
     if(relay){
      expect(['relay','prflx']).toContain(path.type);
      expect(path.relayProtocol).toBe(turnTransport);
     }else{
      expect(['host','prflx']).toContain(path.type);
      expect(path.relayProtocol).toBeUndefined();
     }
    }
   }
   if(relay){
    const ports=network!.clientPorts(),range=relayPortRange();
    expect(ports.length).toBeGreaterThanOrEqual(2);
    for(const port of ports){
     expect(port).toBeGreaterThanOrEqual(range.min);
     expect(port).toBeLessThanOrEqual(range.max);
    }
   }
   console.log('RECOVERY_SELECTED_ICE_PATHS',relay?'relay-'+turnTransport:'direct');
  };
  if(!network)throw Error('Missing peer UDP bridge');
  for(const page of pages){await checkDecodedAudio(page);await settledVideo(page);}
  const link=network.state;
  link.dropEvery=20;
  link.delayMs=60;
  await expect.poll(()=>Math.min(link.droppedUp,link.droppedDown)).toBeGreaterThan(0);
  for(const page of pages){
   await checkDecodedAudio(page);
   await settledVideo(page);
  }
  console.log('IMPAIRED_MEDIA_DECODED',JSON.stringify(link));
  link.dropEvery=0;
  link.delayMs=0;
  const originalCapture=await capture(host),previousConnections=sockets[0].connections;
  sockets[0].refuse=2;
  sockets[0].disconnect();
  await expect(host.getByRole('status')).toHaveText('Reconnecting');
  await expect.poll(()=>sockets[0].connections,{timeout:10000}).toBe(previousConnections+3);
  await expect(host.getByText('Reconnecting',{exact:true})).toHaveCount(0);
  for(const page of pages){await checkDecodedAudio(page);await settledVideo(page);}
  expect(await capture(host)).toEqual(originalCapture);
  expect(fresh).toHaveLength(0);
  await checkPaths();
  const before=await capture(host);
  await interrupt();
  await expect.poll(async()=>(await capture(host)).calls).toBeGreaterThan(before.calls);
  for(let i=0;i<pages.length;i++){
   console.log('RECOVERED_AUDIO',i,JSON.stringify(await checkDecodedAudio(pages[i])));
   console.log('RECOVERED_VIDEO',i,JSON.stringify(await settledVideo(pages[i])));
  }
  await checkPaths();
  console.log('RECOVERY_RESTORED_BIDIRECTIONAL_MEDIA',JSON.stringify({failedFresh}));
  await host.getByRole('button',{name:'Mute microphone',exact:true}).click();
  await expectRemoteAudio(peer, 0);
  await interrupt();
  await expect(host.getByRole('button',{name:'Enable microphone',exact:true})).toBeEnabled();
  expect((await capture(host)).live.sort()).toEqual(['video']);
  await expectRemoteAudio(peer, 0);
  console.log('MUTED_RECOVERY_VIDEO',JSON.stringify(await settledVideo(peer)));
  console.log('MUTED_RECOVERY_RECEIVED_AUDIO',JSON.stringify(await checkDecodedAudio(host)));
  await checkPaths();
  console.log('RECOVERY_PRESERVED_MUTED_MICROPHONE',JSON.stringify({failedFresh}));
  let held=false,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await host.route('**/suite.meet.api.internal_sdk.fresh_grant',async route=>{
   const response=await route.fetch();held=true;await gate;await route.fulfill({response});
  });
  sockets[0].disconnect(true);
  await expect(host.getByRole('status')).toHaveText('Reconnecting');
  await expect.poll(()=>held,{timeout:15000}).toBe(true);
  await host.getByRole('button',{name:'Leave',exact:true}).click();
  await expect(host.getByRole('button',{name:'Join',exact:true})).toBeVisible();
  const left=await capture(host),connections=sockets[0].connections;
  expect(left.live).toEqual([]);
  release();
  await new Promise(r=>setTimeout(r,5000));
  expect(await capture(host)).toEqual(left);expect(sockets[0].connections).toBe(connections);
  await expect(host.getByRole('button',{name:'Join',exact:true})).toBeVisible();
  await expectRemoteAudio(peer, 0);
  await expect.poll(()=>peer.locator('video').evaluateAll((els:HTMLVideoElement[])=>els.filter(el=>!el.muted).length)).toBe(0);
  console.log('LEAVE_FENCED_LATE_GRANT_AND_RECAPTURE');
  await peer.getByRole('button',{name:'Leave',exact:true}).click();
 }finally{await browser?.close();network?.close();server.kill('SIGTERM');await app.close();execFileSync(root+'/.dev/control-bench/env/bin/python',[root+'/tests/fixtures/suite-adapter/browser_cleanup.py'],{env,cwd:bench+'/sites',stdio:'pipe'});}
})
