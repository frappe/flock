import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';

test('default TURN capacity covers 1,000 participants and overlapping send ICE restarts',()=>{
 const root=mkdtempSync(join(tmpdir(),'flock-turn-capacity-'));
 try{
  const data=join(root,'data');mkdirSync(data);mkdirSync(join(root,'.dev'));
  for(const name of ['turn-cert.pem','turn-key.pem'])writeFileSync(join(data,name),'fixture');
  const env:Record<string,string|undefined>={...process.env,FLOCK_DATA_DIR:data};
  delete env.TURN_MIN_PORT;delete env.TURN_MAX_PORT;
  execFileSync(process.execPath,[resolve('scripts/configure-turn.mjs')],{cwd:root,env});
  const config=readFileSync(join(root,'.dev/turnserver.conf'),'utf8');
  const value=(name:string)=>Number(config.match(new RegExp('^'+name+'=(\\d+)$','m'))?.[1]);
  const participants=1000, peerConnections=3, turnUrls=3;
  const steadyPerCredential=peerConnections*turnUrls;
  const fitsSendRestart=(quota:number)=>steadyPerCredential+turnUrls<=quota;
  assert.equal(fitsSendRestart(8),false,'the old limit cannot cover a split participant and a send restart');
  assert.equal(value('min-port'),20_000);
  assert.equal(value('max-port'),32_000);
  assert.equal(value('user-quota'),12);
  assert.ok(fitsSendRestart(value('user-quota')),'per-credential quota must cover three PeerConnections and one send restart');
  const aggregateQuota=value('total-quota');
  assert.ok(aggregateQuota>=participants*(steadyPerCredential+turnUrls),'aggregate quota must cover every participant and an overlapping send restart');
  assert.ok(aggregateQuota<=value('max-port')-value('min-port')+1,'aggregate quota must fit the UDP relay pool');
  assert.ok(aggregateQuota<=value('cli-max-output-sessions'),'the supervisor must be able to list all allocations');
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('Suite pilot and cross-host relay pools cover the full split and send-restart budget',async()=>{
 const {suitePilotTurn:pilot,suiteCrosshostTurn:crosshost}=await import('../scripts/turn-config.mjs');
 for(const [profile,participants,protocols] of [
  [pilot,25,['udp','tcp']],
  [crosshost,2,['udp']],
 ] as const){
  assert.deepEqual(profile.urls.map((url:string)=>url.split('?transport=')[1]),protocols);
  assert.ok(profile.urls.every((url:string)=>url.startsWith('turn:')));
  assert.equal(profile.userQuota,4*protocols.length);
  assert.equal(profile.totalQuota,participants*profile.userQuota);
  assert.ok(profile.totalQuota<=profile.maxPort-profile.minPort+1);
 }
 assert.ok(crosshost.maxPort<pilot.minPort);
});

test('Batch 6 private binding probe has zero relay capacity',()=>{
 const script=readFileSync('scripts/batch-6-turn-start.sh','utf8');
 assert.match(script,/'stun-only'/);
 assert.doesNotMatch(script,/TURN_URLS|turns?:\/|(?:user|total)-quota=|relay-ip=|min-port=|max-port=/);
});
