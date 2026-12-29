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
  const env:NodeJS.ProcessEnv={...process.env,FLOCK_DATA_DIR:data};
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

test('a public relay uses a real local address and allows it only for media on the same host',()=>{
 const data=mkdtempSync(join(tmpdir(),'flock-turn-relay-'));
 try{
  for(const name of ['turn-cert.pem','turn-key.pem'])writeFileSync(join(data,name),'fixture');
  const configure=(peers:string)=>{
   const file=join(data,'turnserver.conf');
   execFileSync(process.execPath,['scripts/configure-turn.mjs'],{env:{...process.env,FLOCK_PROFILE:'public',PUBLIC_IP:'198.51.100.7',TURN_LISTEN_IP:'0.0.0.0',TURN_ALLOWED_PEER_IPS:peers,FLOCK_DATA_DIR:data,TURN_CONFIG_FILE:file}});
   return (name:string)=>readFileSync(file,'utf8').split('\n').filter(line=>line.startsWith(name+'=')).map(line=>line.slice(name.length+1));
  };
  const same=configure('198.51.100.7'),[relay]=same('relay-ip');
  assert.notEqual(relay,'0.0.0.0');
  assert.deepEqual(same('external-ip'),['198.51.100.7']);
  assert.deepEqual(same('allowed-peer-ip'),['198.51.100.7',relay]);
  assert.deepEqual(configure('203.0.113.9')('allowed-peer-ip'),['203.0.113.9']);
 }finally{rmSync(data,{recursive:true,force:true});}
});
