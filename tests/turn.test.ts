import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer, get as httpGet } from 'node:http';
import { createConnection, createServer as createNetServer, type AddressInfo } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { turnAuthority } from '../packages/server/src/turn.js';
import { bootMs } from '../packages/server/src/authority/supervisor.js';
import { type Grant } from '../packages/server/src/auth.js';
test('TURN REST credentials bind verified grant expiry and identity', ({mock}) => {
  const dir=mkdtempSync(`${tmpdir()}/flock-turn-`);
  const previous={secret:process.env.TURN_SECRET_FILE,urls:process.env.TURN_URLS,health:process.env.TURN_HEALTH_FILE};
  try {
    const grant: Grant = {v:1, iss:'flock-local', aud:'flock-participant', project:'alpha', room:'room', subject:'alice', jti:'test-grant', connection:'test-connection', session:'test-session', endpoint:'alice', actions:['join','publish','subscribe'], incarnation:1, exp:Math.floor(Date.now()/1000)+60};
    process.env.TURN_SECRET_FILE=`${dir}/secret`;
    process.env.TURN_URLS='turn:example.com:3478?transport=udp,turn:example.com:3478?transport=tcp';
    process.env.TURN_HEALTH_FILE=`${dir}/health`;
    const turn=turnAuthority();
    assert.equal(turn.available(),false);
    assert.deepEqual(turn.credentials(grant),{iceServers:[],relayUnavailable:true});
    writeFileSync(`${dir}/secret`,'test-secret-012345',{mode:0o600});
    const fields = readFileSync('/proc/self/stat', 'ascii').split(') ').at(-1)!.split(' ');
    const processIdentity = {pid:process.pid, started:fields[19]};
    const heartbeat = (generation:string, boot=bootMs(), alive=true) => {
      const supervisor = alive ? processIdentity : {...processIdentity, started:'0'};
      writeFileSync(`${dir}/health`,JSON.stringify({
        generation, heartbeat:boot, deadline:boot+1000, processes:[processIdentity, supervisor, processIdentity],
      }),{mode:0o600});
    };
    heartbeat('one');
    const ready=turn.credentials(grant);
    assert.ok(!Object.hasOwn(ready,'relayUnavailable'));
    const [ice]=ready.iceServers;
    assert.equal(ice.username,`${grant.exp}:alpha:alice:${grant.jti}`);
    assert.equal(ice.credential,createHmac('sha1','test-secret-012345').update(ice.username).digest('base64'));
    assert.equal(ice.urls.length,2);
    const now=Math.floor(Date.now()/1000);
    const [capped]=turn.credentials({...grant,exp:now+600}).iceServers;
    assert.ok(Number(capped.username.split(':')[0])<=Math.floor(Date.now()/1000)+300);
    heartbeat('one',bootMs()-600);
    assert.equal(turn.available(),true,'a scheduler gap inside the stall bound preserves readiness');
    heartbeat('one',bootMs()-1100);
    assert.deepEqual(turn.credentials(grant),{iceServers:[],relayUnavailable:true});
    heartbeat('two');
    assert.equal(turn.available(),true,'the same gateway can use a newly supervised relay');
    assert.equal(turn.credentials(grant).iceServers.length,1);
    const read = fs.readFileSync;
    const secretRead = mock.method(fs,'readFileSync',(...args: Parameters<typeof read>) => {
      if (args[0] === process.env.TURN_SECRET_FILE) heartbeat('two',bootMs(),false);
      return read(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(turn.credentials(grant),{iceServers:[],relayUnavailable:true});
    } finally {
      secretRead.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(turn.available(),false,'a replaced process invalidates even a fresh heartbeat');
    assert.throws(()=>turn.credentials({...grant,exp:now-1}),{code:'authority_expired'});
    delete process.env.TURN_SECRET_FILE;
    assert.deepEqual(turnAuthority().credentials(grant),{iceServers:[]});
  } finally {
    for(const [key,value] of [['TURN_SECRET_FILE',previous.secret],['TURN_URLS',previous.urls],['TURN_HEALTH_FILE',previous.health]]) {
      if(value===undefined) delete process.env[key!]; else process.env[key!]=value;
    }
    rmSync(dir,{recursive:true,force:true});
  }
});

test('a gateway trusts a separate TURN host only within its signed, nonce-bound health window', async () => {
  const dir=mkdtempSync(`${tmpdir()}/flock-turn-remote-`);
  const keys=['TURN_SECRET_FILE','TURN_URLS','TURN_HEALTH_URL','TURN_HEALTH_FILE'] as const;
  const previous=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  const freePort=()=>new Promise<number>(done=>{const s=createNetServer().listen(0,'127.0.0.1',()=>{const {port}=s.address() as AddressInfo;s.close(()=>done(port));});});
  const until=async(check:()=>boolean,ms=3000)=>{const end=Date.now()+ms;while(!check()&&Date.now()<end)await setTimeout(25);return check();};
  const servers:{close():void}[]=[];
  try {
    writeFileSync(`${dir}/secret`,'remote-secret-0123',{mode:0o600});
    const fields=readFileSync('/proc/self/stat','ascii').split(') ').at(-1)!.split(' ');
    const me={pid:process.pid,started:fields[19]};
    const heartbeat=(generation:string,validMs=1000)=>{const boot=bootMs();writeFileSync(`${dir}/health`,JSON.stringify({generation,heartbeat:boot,deadline:boot+validMs,processes:[me,me,me],sessions:5}));};
    const port=await freePort();
    const relay=spawn('python3',['scripts/turn-health-server.py','::1',String(port),`${dir}/secret`,`${dir}/health`],{stdio:'ignore'});
    servers.push({close:()=>relay.kill()});
    process.env.TURN_SECRET_FILE=`${dir}/secret`;
    process.env.TURN_URLS='turns:turn.example.com:443?transport=tcp';
    process.env.TURN_HEALTH_FILE=`${dir}/unused`;
    process.env.TURN_HEALTH_URL=`http://[::1]:${port}/turn-health`;
    const turn=turnAuthority();
    assert.equal(turn.available(),false,'no signed reply yet');
    const beat=setInterval(()=>heartbeat('remote-one'),200);
    try {
      assert.ok(await until(()=>turn.available()),'the TURN host reports its supervised relay');
      assert.deepEqual(turn.health(),{status:'ready',generation:'remote-one'});
      assert.equal(turn.credentials({v:1,iss:'flock-local',aud:'flock-participant',project:'alpha',room:'room',subject:'alice',jti:'remote',connection:'c',session:'s',endpoint:'alice',actions:['join'],incarnation:1,exp:Math.floor(Date.now()/1000)+60}).iceServers.length,1);
    } finally { clearInterval(beat); }
    assert.ok(await until(()=>!turn.available(),2500),'a stalled scanner lapses within the remote heartbeat window');
    const metrics=async()=>(await fetch(`http://[::1]:${port}/metrics`)).text();
    const hostLapse=Date.now()+1000;
    while(!/^flock_tern_ready 0$/m.test(await metrics())&&Date.now()<hostLapse)await setTimeout(25);
    assert.doesNotMatch(await metrics(),/flock_tern_sessions/,'a relay that is not ready has no session count');
    assert.match(await metrics(),/^flock_tern_ready 0$/m);
    heartbeat('remote-two');
    assert.match(await metrics(),/^flock_tern_ready 1$[^]*^flock_tern_sessions 5$/m);
    assert.ok(await until(()=>turn.available()));
    rmSync(`${dir}/health`);
    assert.ok(await until(()=>!turn.available(),1500),'a TURN host without supervision withdraws readiness');
    relay.kill();
    for(const forge of ['signature','raw-key','nonce','oversized'] as const) {
      const fakePort=await freePort();
      const fake=createHttpServer((req,res)=>{
        const nonce=forge==='nonce'?'0'.repeat(32):new URL(req.url!,'http://x').searchParams.get('nonce');
        const body=forge==='oversized'
          ? JSON.stringify({status:'ready',generation:'forged',remainingMs:1000,nonce,pad:'a'.repeat(5000)})
          : JSON.stringify({status:'ready',generation:'forged',remainingMs:1000,nonce});
        const secret=forge==='signature'?'wrong-secret-01234':'remote-secret-0123';
        const signingKey=forge==='raw-key'?secret:createHmac('sha256',secret).update('flock-turn-health-v1').digest();
        res.setHeader('X-Flock-Signature',createHmac('sha256',signingKey).update(body).digest('hex'));
        res.end(body);
      }).listen(fakePort,'127.0.0.1');
      servers.push(fake);
      process.env.TURN_HEALTH_URL=`http://127.0.0.1:${fakePort}/turn-health`;
      const forged=turnAuthority();
      await setTimeout(600);
      assert.equal(forged.available(),false,`a reply with a bad ${forge} is ignored`);
    }
  } finally {
    for(const s of servers)s.close();
    for(const k of keys){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}
    rmSync(dir,{recursive:true,force:true});
  }
});

const turnEnvKeys = ['TURN_SECRET_FILE', 'TURN_URLS', 'TURN_HEALTH_URL', 'TURN_HEALTH_FILE'] as const;
const turnGrant = (jti: string): Grant => ({
  v: 1, iss: 'flock-local', aud: 'flock-participant', project: 'alpha', room: 'room', subject: 'alice', jti,
  connection: 'c', session: 's', endpoint: 'alice', actions: ['join'], incarnation: 1, exp: Math.floor(Date.now() / 1000) + 60,
});
async function withTurnEnv(prefix: string, work: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(`${tmpdir()}/${prefix}`);
  const previous = Object.fromEntries(turnEnvKeys.map(k => [k, process.env[k]]));
  try { await work(dir); }
  finally {
    for (const k of turnEnvKeys) if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k];
    rmSync(dir, {recursive: true, force: true});
  }
}

test('a TURN host shows its metrics only to itself', async () => {
  const dir=mkdtempSync(`${tmpdir()}/flock-turn-metrics-`);
  const probe=createNetServer();
  await new Promise<void>(done=>{probe.listen(0,'127.0.0.1',done);});
  const {port}=probe.address() as AddressInfo;
  await new Promise(done=>{probe.close(done);});
  const server=spawn('python3',['scripts/turn-health-server.py','0.0.0.0',String(port),`${dir}/secret`,`${dir}/health`],{stdio:'ignore'});
  const status=(host:string,localAddress:string)=>new Promise<number|undefined>((done,fail)=>{
    httpGet({host,port,path:'/metrics',localAddress,agent:false},response=>{response.resume();done(response.statusCode);}).on('error',fail);
  });
  try {
    for(let left=200;left&&!await status('127.0.0.1','127.0.0.1').catch(()=>undefined);left--)await setTimeout(50);
    assert.equal(await status('127.0.0.1','127.0.0.1'),200);
    assert.equal(await status('127.0.0.2','127.0.0.1'),200,'the host may use another of its addresses');
    assert.equal(await status('127.0.0.1','127.0.0.2'),404);
  } finally {
    server.kill();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('remote TURN credentials use cached async secret without blocking readFileSync', async ({mock}) => {
  await withTurnEnv('flock-turn-remote-cache-', async dir => {
    const secretPath = `${dir}/secret`;
    writeFileSync(secretPath, 'cached-remote-secret', {mode: 0o600});
    let serverSecret = 'cached-remote-secret', serveMalformed = false;
    const server = createHttpServer((req, res) => {
      const nonce = new URL(req.url!, 'http://x').searchParams.get('nonce');
      const body = JSON.stringify({status: 'ready', generation: serveMalformed ? '' : 'remote-cached', remainingMs: 1500, nonce});
      const derivedKey = createHmac('sha256', serverSecret).update('flock-turn-health-v1').digest();
      res.setHeader('X-Flock-Signature', createHmac('sha256', derivedKey).update(body).digest('hex'));
      res.end(body);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const until = async (check: () => boolean, ms = 3000) => {
      const end = Date.now() + ms;
      while (!check() && Date.now() < end) await setTimeout(25);
      return check();
    };
    try {
      process.env.TURN_SECRET_FILE = secretPath;
      process.env.TURN_URLS = 'turns:turn.example.com:443?transport=tcp';
      process.env.TURN_HEALTH_FILE = `${dir}/unused`;
      process.env.TURN_HEALTH_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/turn-health`;
      const turn = turnAuthority();
      assert.ok(await until(() => turn.available()), 'remote TURN becomes ready');

      let secretSyncReads = 0;
      const origRead = fs.readFileSync;
      const spy = mock.method(fs, 'readFileSync', (...args: Parameters<typeof origRead>) => {
        if (args[0] === secretPath) secretSyncReads++;
        return origRead(...args);
      });
      syncBuiltinESMExports();
      try {
        const grant = turnGrant('remote-cache-jti');
        const creds = turn.credentials(grant);
        assert.equal(creds.iceServers.length, 1);
        assert.equal(creds.iceServers[0].credential, createHmac('sha1', 'cached-remote-secret').update(creds.iceServers[0].username).digest('base64'));
        assert.equal(secretSyncReads, 0, 'remote credentials() must not call readFileSync on TURN_SECRET_FILE');

        serverSecret = 'rotated-secret-012';
        writeFileSync(secretPath, serverSecret, {mode: 0o600});
        serveMalformed = true;
        assert.ok(await until(() => !turn.available(), 2000), 'malformed probe withdraws readiness atomically without pairing rotated secret');
        assert.deepEqual(turn.credentials(grant), {iceServers: [], relayUnavailable: true});
      } finally { spy.mock.restore(); syncBuiltinESMExports(); }
    } finally { server.close(); }
  });
});

test('local TURN caches parsed metadata without caching stale process liveness after scanner death', async ({mock}) => {
  await withTurnEnv('flock-turn-local-liveness-', dir => {
    delete process.env.TURN_HEALTH_URL;
    process.env.TURN_SECRET_FILE = `${dir}/secret`;
    process.env.TURN_URLS = 'turn:example.com:3478?transport=udp';
    process.env.TURN_HEALTH_FILE = `${dir}/health`;
    writeFileSync(`${dir}/secret`, 'local-liveness-secret', {mode: 0o600});
    const me = {pid: process.pid, started: readFileSync('/proc/self/stat', 'ascii').split(') ').at(-1)!.split(' ')[19]};
    const boot = bootMs();
    writeFileSync(`${dir}/health`, JSON.stringify({generation: 'live-one', heartbeat: boot, deadline: boot + 1000, processes: [me, me, me]}), {mode: 0o600});

    const turn = turnAuthority(), grant = turnGrant('local-liveness-jti');
    let scannerDead = false, parseCalls = 0;
    const origParse = JSON.parse, origRead = fs.readFileSync;
    const parseSpy = mock.method(JSON, 'parse', (...args: Parameters<typeof origParse>) => { parseCalls++; return origParse(...args); });
    const readSpy = mock.method(fs, 'readFileSync', (...args: Parameters<typeof origRead>) => {
      if (scannerDead && typeof args[0] === 'string' && args[0].startsWith('/proc/') && args[0].endsWith('/stat'))
        throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
      return origRead(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual([turn.credentials(grant).iceServers.length, turn.credentials(grant).iceServers.length, parseCalls], [1, 1, 1]);
      scannerDead = true;
      assert.deepEqual(turn.credentials(grant), {iceServers: [], relayUnavailable: true});
    } finally { parseSpy.mock.restore(); readSpy.mock.restore(); syncBuiltinESMExports(); }
  });
});

test('TURN health server drops slowloris trickle connections at the absolute deadline and caps per-IP slots', async () => {
  const dir = mkdtempSync(`${tmpdir()}/flock-turn-slowloris-`);
  const freePort = () => new Promise<number>(done => { const s = createNetServer().listen(0, '127.0.0.1', () => { const {port} = s.address() as AddressInfo; s.close(() => done(port)); }); });
  try {
    writeFileSync(`${dir}/secret`, 'slowloris-secret-012345', {mode: 0o600});
    const me = {pid: process.pid, started: readFileSync('/proc/self/stat', 'ascii').split(') ').at(-1)!.split(' ')[19]};
    const boot = bootMs();
    writeFileSync(`${dir}/health`, JSON.stringify({generation: 'slow-1', heartbeat: boot, deadline: boot + 10_000, processes: [me, me, me]}));
    const port = await freePort();
    const relay = spawn('python3', ['scripts/turn-health-server.py', '127.0.0.1', String(port), `${dir}/secret`, `${dir}/health`], {stdio: 'ignore'});
    try {
      const nonce = '0'.repeat(32);
      const waitReady = async () => {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try {
            const res = await fetch(`http://127.0.0.1:${port}/turn-health?nonce=${nonce}`);
            if (res.status === 200) return;
          } catch {}
          await setTimeout(50);
        }
        throw new Error('health server did not start');
      };
      await waitReady();
      const holders = Array.from({length: 4}, () => {
        const s = createConnection({host: '127.0.0.1', port});
        s.write('G');
        return s;
      });
      await setTimeout(100);
      const fifth = createConnection({host: '127.0.0.1', port});
      const fifthClosed = new Promise<number>(done => {
        const t0 = performance.now();
        fifth.once('close', () => done(performance.now() - t0));
      });
      const fifthElapsed = await fifthClosed;
      assert.ok(fifthElapsed < 500, `expected 5th same-IP connection dropped immediately, got ${fifthElapsed}ms`);
      for (const s of holders) s.destroy();
      await setTimeout(100);
      const slow = createConnection({host: '127.0.0.1', port});
      const started = performance.now();
      const closed = new Promise<number>(done => slow.once('close', () => done(performance.now() - started)));
      slow.write('G');
      const trickle = setInterval(() => { if (!slow.destroyed) slow.write('E'); }, 400);
      try {
        const elapsed = await closed;
        assert.ok(elapsed >= 1500 && elapsed < 3500, `expected slowloris close around 2s, got ${elapsed}ms`);
      } finally {
        clearInterval(trickle);
        slow.destroy();
      }
      const res = await fetch(`http://127.0.0.1:${port}/turn-health?nonce=${nonce}`);
      assert.equal(res.status, 200);
    } finally {
      relay.kill();
    }
    const missingToken = spawn('python3', ['scripts/turn-health-server.py', '127.0.0.1', String(await freePort()), `${dir}/secret`, `${dir}/health`], {
      stdio: 'ignore',
      env: {...process.env, TURN_HEALTH_AUTH_TOKEN_FILE: `${dir}/missing-token`},
    });
    const code = await new Promise<number | null>(resolve => missingToken.once('exit', resolve));
    assert.notEqual(code, 0, 'unreadable TURN_HEALTH_AUTH_TOKEN_FILE must fail startup');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
