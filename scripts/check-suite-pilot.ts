import {suitePilotTurn} from './turn-config.mjs';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {chromium,expect,type Page} from '@playwright/test';
import {checkDecodedAudio,checkMovingVideo,writeTone} from '../tests/fixtures/suite-adapter/decoded-media.js';
import {waitForUsageEvidence} from './pilot-usage-readback.js';
execFileSync('python3',['scripts/check-suite-pilot-assets.py'],{stdio:'inherit'});
const root=resolve('.dev/suite-pilot');
const state=JSON.parse(readFileSync(root+'/private/accounts.json','utf8'));
const tone=root+'/private/check-tone.wav';writeTone(tone);
const browser=await chromium.launch({headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+tone]});
const pages:Page[]=[];
const relay=process.env.PILOT_CHECK_ICE==='relay';
const sessions: {project:string;session:string}[]=[];
const {minPort:relayMin,maxPort:relayMax}=suitePilotTurn;
try{
 for(const [user,password] of Object.entries(state.accounts)){
  const context=await browser.newContext({permissions:['microphone','camera']});
  if(relay)await context.routeWebSocket('**/signal',socket=>{
   const server=socket.connectToServer();
   const joins=new Map<number,string>();
   socket.onMessage(message=>{
    const {id,method,data}=JSON.parse(String(message));
    if(method==='join')joins.set(id,data.project);
    server.send(message);
   });
   server.onMessage(message=>{
    const {id,result}=JSON.parse(String(message));
    const project=joins.get(id);
    if(project&&result?.session)sessions.push({project,session:result.session});
    joins.delete(id);
    if(Array.isArray(result?.iceServers)){
     result.iceServers=result.iceServers.map((server: RTCIceServer)=>({
      ...server,urls:[`turn:${process.env.TURN_LISTEN_IP ?? process.env.RTC_LISTEN_IP ?? '127.0.0.1'}:13479?transport=udp`],
     }));
     socket.send(JSON.stringify({id,result}));
    }else socket.send(message);
   });
  });
  if(relay)await context.addInitScript(()=>{
   const Native=window.RTCPeerConnection,peers:RTCPeerConnection[]=[];Object.assign(window,{__pilotPeers:peers});
   window.RTCPeerConnection=class extends Native {
    constructor(config?:RTCConfiguration){super({...config,iceTransportPolicy:'relay'});peers.push(this);}
    setConfiguration(config:RTCConfiguration){super.setConfiguration({...config,iceTransportPolicy:'relay'});}
   };
  });
  const page=await context.newPage();pages.push(page);
  await page.goto(state.url);
  try{
   await page.locator('#login_email').fill(user);
   await page.locator('#login_password').fill(String(password));
  }catch{
   throw Error('Pilot login form could not be filled');
  }
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByRole('button',{name:'Join',exact:true})).toBeVisible({timeout:20000});
  await page.getByRole('button',{name:'Join',exact:true}).click();
 }
 const fleet=relay?readFileSync(root+'/data/fleet-secret','utf8').trim():'';
 if(relay){
  await expect.poll(()=>sessions.length).toBe(pages.length);
  expect(sessions.every(row=>row.project===sessions[0].project&&row.session===sessions[0].session)).toBe(true);
 }
 const evidence=(signal:AbortSignal)=>fetch('http://127.0.0.1:18084/internal/v1/usage-evidence',{
  method:'POST',signal,
  headers:{authorization:'Bearer '+fleet,'X-Flock-Protocol':'1','Content-Type':'application/json'},
  body:JSON.stringify(sessions[0]),
 });
 const baseline=relay?await waitForUsageEvidence(evidence,()=>true):undefined;
 const mediaStarted=Math.floor(Date.now()/1000)*1000;
 for(const page of pages){
  await page.getByRole('button',{name:'Enable microphone',exact:true}).click();
  await page.getByRole('button',{name:'Enable camera',exact:true}).click();
 }
 for(let i=0;i<pages.length;i++){
  console.log('PERSISTENT_PILOT_AUDIO',i,JSON.stringify(await checkDecodedAudio(pages[i])));
  console.log('PERSISTENT_PILOT_VIDEO',i,JSON.stringify(await checkMovingVideo(pages[i])));
  if(relay){
   let selected: {protocol?:string;kind?:string;port?:number}[]=[];
   await expect.poll(async()=>{
    selected=await pages[i].evaluate(async()=>{
     const peers='__pilotPeers'in window&&Array.isArray(window.__pilotPeers)?window.__pilotPeers.filter((pc):pc is RTCPeerConnection=>pc instanceof RTCPeerConnection&&pc.connectionState==='connected'):[];
     return Promise.all(peers.map(async pc=>{
      const stats=await pc.getStats();const transport=[...stats.values()].find(s=>s.type==='transport'&&s.selectedCandidatePairId);const pair=transport&&stats.get(transport.selectedCandidatePairId),local=pair&&stats.get(pair.localCandidateId);
      return {protocol:local?.relayProtocol,kind:local?.candidateType,port:local?.port};
     }));
    });
    return selected.length===2&&selected.every(row=>row.protocol==='udp'&&
     ['relay','prflx'].includes(row.kind??'')&&row.port!==undefined&&row.port>=relayMin&&row.port<=relayMax);
   },{timeout:10000}).toBe(true);
   console.log('PERSISTENT_PILOT_FORCED_RELAY',i,JSON.stringify(selected));
  }
 }
 if(baseline){
  const prior=new Map(baseline.watermarks.map(row=>[row.generation,BigInt(row.cumulative)]));
  const advanced=(view:typeof baseline)=>view.watermarks.filter(row=>row.leg_type==='sfu_egress'&&
   Date.parse(row.window_end.replace(' ','T')+'Z')>=mediaStarted&&
   BigInt(row.cumulative)>(prior.get(row.generation)??0n));
  const view=await waitForUsageEvidence(evidence,view=>
   BigInt(view.sfu_egress)>BigInt(baseline.sfu_egress)&&advanced(view).length>=pages.length*2);
  console.log('PERSISTENT_PILOT_USAGE',JSON.stringify({
   octets:(BigInt(view.sfu_egress)-BigInt(baseline.sfu_egress)).toString(),
   sources:advanced(view).length,
  }));
 }
 for(const page of pages){await page.getByRole('button',{name:'Leave',exact:true}).click();await expect(page.getByRole('button',{name:'Join',exact:true})).toBeEnabled({timeout:15000});}
 console.log('PERSISTENT_PILOT_LOGIN_AND_CALL_PASS');
}finally{
 for(const page of pages){if(!page.isClosed())await page.getByRole('button',{name:'Leave',exact:true}).click({timeout:1000}).catch(()=>{});}
 await browser.close();
}
