import {suiteCrosshostTurn} from '../../../scripts/turn-config.mjs'
import {nodeControl} from '../node-control.js'
import {start} from '../../../packages/server/src/index.js'
import {chromium, expect, type Browser, type Page} from '@playwright/test'
import {writeFileSync,readFileSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {spawn,execFileSync,type ChildProcessWithoutNullStreams} from 'node:child_process'
import {test} from 'node:test'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {checkDecodedAudio, checkMovingVideo, writeTone} from './decoded-media.js'
const relay=process.env.SUITE_TEST_ICE==='relay';
const fixture=await nodeControl(import.meta.url)
test('cross-host Suite call and recovery over real public media paths',async(t)=>{
 const listenIp=process.env.CROSSHOST_LISTEN_IP??'127.0.0.1',publicIp=process.env.CROSSHOST_PUBLIC_IP??'127.0.0.1';
 process.env.RTC_LISTEN_IP=listenIp;process.env.RTC_ANNOUNCED_IP=publicIp;
 const root=process.cwd(),base=resolve('.dev/suite-adapter'),bench=base+'/test-bench';
 const cross=resolve('.dev/suite-crosshost');mkdirSync(cross,{recursive:true,mode:0o700});
 const sshTarget=process.env.CROSSHOST_SSH_TARGET;if(!sshTarget)throw Error('CROSSHOST_SSH_TARGET is required');
 const sshKey=process.env.CROSSHOST_SSH_KEY;
 const ssh=['-F','/dev/null','-o','IdentitiesOnly=yes','-o','BatchMode=yes'];
 if(sshKey)ssh.splice(2,0,'-i',sshKey);
 const remote=readFileSync(cross+'/remote-path','utf8').trim();
 if(!/^\/tmp\/flock-suite-crosshost-[a-f0-9]{12}$/.test(remote))throw Error('Unexpected remote runtime');
 let turn:any;
 if(relay){
  const {urls,minPort,maxPort,userQuota,totalQuota}=suiteCrosshostTurn;
  const secret=randomBytes(32).toString('hex');writeFileSync(cross+'/turn-secret',secret,{mode:0o600});
  const lines=[`listening-ip=${listenIp}`,`relay-ip=${listenIp}`,`external-ip=${publicIp}/${listenIp}`,'listening-port=13478',`min-port=${minPort}`,`max-port=${maxPort}`,'realm=suite-crosshost','fingerprint','use-auth-secret','static-auth-secret='+secret,'no-tls','no-dtls','no-cli','no-multicast-peers','no-tcp-relay',`user-quota=${userQuota}`,`total-quota=${totalQuota}`,'relay-threads=1','log-file=stdout','simple-log','pidfile='+cross+'/turn.pid',`allowed-peer-ip=${listenIp}`,`allowed-peer-ip=${publicIp}`,'denied-peer-ip=0.0.0.0-255.255.255.255','denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'];
  writeFileSync(cross+'/turn.conf',lines.join('\n')+'\n',{mode:0o600});
  turn=spawn(resolve('.dev/turn/bin/turnserver'),['-c',cross+'/turn.conf'],{stdio:'ignore'});
  t.after(()=>turn.kill('SIGTERM'));await new Promise(r=>setTimeout(r,1000));
  if(turn.exitCode!==null)throw Error('Owned public TURN fixture failed');
  process.env.TURN_SECRET_FILE=cross+'/turn-secret';process.env.TURN_URLS=urls.join(',');
 }

 const app=await start({port:18080,rtcPort:50572,workerCount:1});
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
 let browser:Browser|undefined,remoteBrowser:Browser|undefined,remoteProcess:ChildProcessWithoutNullStreams|undefined;
 try{
  const url='http://127.0.0.1:18079';
  for(let i=0;i<50;i++){try{await fetch(url+'/api/method/ping',{headers:{'X-Frappe-Site-Name':'suite-adapter-review.localhost'}});break}catch{await new Promise(r=>setTimeout(r,100))}}
  const tone=resolve(base,'browser-private/tone.wav');writeTone(tone);
  browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+tone]});
  execFileSync('ssh',[...ssh,sshTarget,'cat > '+remote+'/tone.wav'],{input:readFileSync(tone)});
  execFileSync('ssh',[...ssh,sshTarget,'cat > '+remote+'/browser-server.mjs'],{input:readFileSync('tests/fixtures/suite-adapter/crosshost-browser.mjs')});
  const sshProcess=spawn('ssh',[...ssh,'-o','ExitOnForwardFailure=yes','-L','127.0.0.1:18081:127.0.0.1:18081','-R','127.0.0.1:18079:127.0.0.1:18079','-R','127.0.0.1:18080:127.0.0.1:18080',sshTarget,'cd '+remote+' && exec env LD_LIBRARY_PATH='+remote+'/libs ./node browser-server.mjs'],{stdio:['pipe','pipe','pipe']});
  remoteProcess=sshProcess;
  const endpoint=await new Promise<string>((ready,reject)=>{
   let output='';const timer=setTimeout(()=>reject(Error('Remote native browser did not start')),20000);
   sshProcess.stdout.on('data',(chunk:Buffer)=>{output+=chunk;const line=output.split('\n').find(line=>line.startsWith('ws://'));if(line){clearTimeout(timer);ready(line.trim());}});
   sshProcess.once('exit',()=>{clearTimeout(timer);reject(Error('Remote browser/SSH fixture exited'));});
  });
  remoteBrowser=await chromium.connect(endpoint);
  const browsers=[browser,remoteBrowser];
  console.log('CROSSHOST_BROWSERS_READY','devbox + experiment VM');
  const pages:Page[]=[];
  const admissionRequests:any[]=[];
  const sockets:Array<{disconnect:()=>void;connections:number}>=[];
  let failedFresh=0;
  const fresh:Array<{status:number;route:any}>=[];
  const capture=async(page:any)=>page.evaluate(()=>{
   const probe=(window as any).__captureProbe;
   return {calls:probe.calls,live:probe.tracks.filter((track:MediaStreamTrack)=>track.readyState==='live').map((track:MediaStreamTrack)=>track.kind)};
  });
  for(const user of state.users){
   const ctx=await browsers[pages.length].newContext({extraHTTPHeaders:{'X-Frappe-Site-Name':'suite-adapter-review.localhost'},permissions:['microphone','camera']});
   await ctx.addInitScript((forceRelay:boolean)=>{
    const Native=window.RTCPeerConnection, peers:RTCPeerConnection[]=[];
    (window as any).__recoveryPeers=peers;
    window.RTCPeerConnection=class extends Native {
     constructor(config?:RTCConfiguration){super(forceRelay?{...config,iceTransportPolicy:'relay'}:config);peers.push(this);}
     setConfiguration(config:RTCConfiguration){super.setConfiguration(forceRelay?{...config,iceTransportPolicy:'relay'}:config);}
    };

    const probe={calls:0,tracks:[] as MediaStreamTrack[]};(window as any).__captureProbe=probe;
    const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=async options=>{probe.calls++;const stream=await original(options);probe.tracks.push(...stream.getTracks());return stream;};
   },relay);
   const socket={disconnect:()=>{},connections:0};sockets.push(socket);
   await ctx.routeWebSocket('**/signal',ws=>{
    const remote=ws.connectToServer();socket.connections++;
    socket.disconnect=()=>{void remote.close();void ws.close({code:1001,reason:'Owned network interruption'});};
   });
   const login=await ctx.request.post(url+'/api/method/login',{form:{usr:user,pwd:state.password}});if(!login.ok())throw Error('Isolated login failed: '+login.status());
   const page=await ctx.newPage();page.on('request',r=>{if(r.url().endsWith('/suite.meet.api.internal_sdk.join'))admissionRequests.push(r);});page.on('pageerror', e=>console.log('PAGE_ERROR',e.name,e.message));page.on('response',async r=>{if(r.url().includes('suite.meet.api.internal_sdk.')){const d=await r.json().catch(()=>({}));console.log('ADAPTER_STATUS',r.status(),d.exc_type,typeof d.message==='string'&&/^[a-z_]+$/.test(d.message)?d.message:'');}});await page.goto(url+'/meet/internal-sdk/'+state.room);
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
  for(const page of pages){
   await page.locator('audio').first().waitFor({state:'attached',timeout:10000});
   if(!await page.locator('audio').first().evaluate((el:any)=>el.srcObject?.getAudioTracks().some((t:any)=>t.readyState==='live')))throw Error('Remote live audio track missing');
  }
  const host=pages[1], peer=pages[0];
  for(const page of pages)await page.getByRole('button',{name:'Enable camera',exact:true}).click();
  const initial=(await (await admissionRequests[1].response())!.json()).data.route;
  const interrupt=async()=>{
   const previous=sockets[1].connections,previousFresh=fresh.filter(row=>row.status===200).length,previousFailed=failedFresh;
   await host.context().setOffline(true);sockets[1].disconnect();
   await expect(host.getByRole('status')).toHaveText('Reconnecting');
   await new Promise(r=>setTimeout(r,800));
   expect(failedFresh).toBeGreaterThan(previousFailed);
   await host.context().setOffline(false);
   await expect.poll(()=>sockets[1].connections,{timeout:15000}).toBeGreaterThan(previous);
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
      const remote=pair&&stats.get(pair.remoteCandidateId);
      return {type:local?.candidateType,relayProtocol:local?.relayProtocol,policy:pc.getConfiguration().iceTransportPolicy,localAddress:local?.address??local?.ip,remoteAddress:remote?.address??remote?.ip};
     })()]:[]));
    });
    expect(paths.length).toBe(2);
    for(const path of paths){expect(path.remoteAddress).toBe(publicIp);if(relay){expect(path.policy).toBe('relay');expect(path.relayProtocol).toBe('udp');}else expect(['host','srflx','prflx']).toContain(path.type);}
    console.log('CROSSHOST_SELECTED_PATHS',JSON.stringify(paths));
   }
   console.log('RECOVERY_SELECTED_ICE_PATHS',relay?'forced-relay-udp':'direct');
  };
  const before=await capture(host);
  await interrupt();
  await expect.poll(async()=>(await capture(host)).calls).toBeGreaterThan(before.calls);
  for(let i=0;i<pages.length;i++){
   console.log('RECOVERED_AUDIO',i,JSON.stringify(await checkDecodedAudio(pages[i])));
   console.log('RECOVERED_VIDEO',i,JSON.stringify(await checkMovingVideo(pages[i])));
  }
  await checkPaths();
  console.log('RECOVERY_RESTORED_BIDIRECTIONAL_MEDIA',JSON.stringify({failedFresh}));
  await host.getByRole('button',{name:'Mute microphone',exact:true}).click();
  await expect(peer.locator('audio')).toHaveCount(0);
  await interrupt();
  await expect(host.getByRole('button',{name:'Enable microphone',exact:true})).toBeEnabled();
  expect((await capture(host)).live.sort()).toEqual(['video']);
  await expect(peer.locator('audio')).toHaveCount(0);
  console.log('MUTED_RECOVERY_VIDEO',JSON.stringify(await checkMovingVideo(peer)));
  console.log('MUTED_RECOVERY_RECEIVED_AUDIO',JSON.stringify(await checkDecodedAudio(host)));
  await checkPaths();
  console.log('RECOVERY_PRESERVED_MUTED_MICROPHONE',JSON.stringify({failedFresh}));
  let held=false,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await host.route('**/suite.meet.api.internal_sdk.fresh_grant',async route=>{
   const response=await route.fetch();held=true;await gate;await route.fulfill({response});
  });
  sockets[1].disconnect();
  await expect(host.getByRole('status')).toHaveText('Reconnecting');
  await expect.poll(()=>held,{timeout:15000}).toBe(true);
  await host.getByRole('button',{name:'Leave',exact:true}).click();
  await expect(host.getByRole('button',{name:'Join',exact:true})).toBeVisible();
  const left=await capture(host),connections=sockets[1].connections;
  expect(left.live).toEqual([]);
  release();
  await new Promise(r=>setTimeout(r,5000));
  expect(await capture(host)).toEqual(left);expect(sockets[1].connections).toBe(connections);
  await expect(host.getByRole('button',{name:'Join',exact:true})).toBeVisible();
  await expect(peer.locator('audio')).toHaveCount(0);
  await expect.poll(()=>peer.locator('video').evaluateAll((els:HTMLVideoElement[])=>els.filter(el=>!el.muted).length)).toBe(0);
  console.log('LEAVE_FENCED_LATE_GRANT_AND_RECAPTURE');
  await peer.getByRole('button',{name:'Leave',exact:true}).click();
 }finally{await remoteBrowser?.close();if(remoteProcess){remoteProcess.stdin.end();await Promise.race([once(remoteProcess,'exit'),new Promise(r=>setTimeout(r,5000))]);if(remoteProcess.exitCode===null)remoteProcess.kill('SIGTERM');}await browser?.close();server.kill('SIGTERM');await app.close();execFileSync(root+'/.dev/control-bench/env/bin/python',[root+'/tests/fixtures/suite-adapter/browser_cleanup.py'],{env,cwd:bench+'/sites',stdio:'pipe'});}
})
