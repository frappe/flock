import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import {once} from 'node:events';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {start} from '../packages/server/src/index.js';

test('failed signaling bind releases native ports so a subsequent gateway can start', {timeout:15000}, async()=>{
 const blocker=createServer();
 await new Promise<void>(r=>blocker.listen(7837,'127.0.0.1',r));
 try{await assert.rejects(start({port:7837,rtcPort:50197}), /EADDRINUSE/);}
 finally{await new Promise<void>(r=>blocker.close(()=>r()));}
 const next=await start({port:7837,rtcPort:50197});
 try{assert.equal((await fetch('http://127.0.0.1:7837/health')).status,200);}
 finally{await next.close();}
});

test('native bind rejection releases earlier Workers and the meter', {timeout:15000}, async()=>{
 const {createSocket}=await import('node:dgram');
 const blocker=createSocket('udp4');
 await new Promise<void>(r=>blocker.bind(50199,'127.0.0.1',r));
 try{await assert.rejects(start({port:7838,rtcPort:50198,workerCount:2}), /bind|address already in use/i);}
 finally{await new Promise<void>(r=>blocker.close(()=>r()));}
 const next=await start({port:7838,rtcPort:50198,workerCount:2});
 await next.close();
});


test('failed gateway startup cannot leave the admission fixture proxy alive',async()=>{
 const {createSocket}=await import('node:dgram');
 const {spawn}=await import('node:child_process');
 const {mkdtempSync,symlinkSync}=await import('node:fs');
 const {resolve}=await import('node:path');
 const directory=mkdtempSync(resolve('.dev/fixture-failed-start-'));
 symlinkSync(resolve('.dev/data/fleet-secret'),resolve(directory,'fleet-secret'));
 const blocker=createSocket('udp4');
 await new Promise<void>(r=>blocker.bind(18237,'127.0.0.1',r));
 const environment={...process.env};delete environment.NODE_TEST_CONTEXT;
 const child=spawn(process.execPath,['--import','tsx','--test','tests/room-admission.test.ts'],{env:{...environment,FLOCK_DATA_DIR:directory,TEST_ADMISSION_PORT:'0',TEST_ADMISSION_RTC_PORT:'18237',TEST_ADMISSION_PROXY_PORT:'0'},stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',s=>output+=s);child.stderr.on('data',s=>output+=s);
 const done=once(child,'exit');let timer:NodeJS.Timeout|undefined;
 const began=performance.now();
 try{
  const result=await Promise.race([done.then((args:unknown[])=>({code:args[0],signal:args[1],exited:true})),new Promise<{code:null;signal:null;exited:false}>(r=>{timer=setTimeout(()=>r({code:null,signal:null,exited:false}),5000);})]);
  console.log('FIXTURE_FAILED_START_CLEANUP',JSON.stringify({...result,elapsedMs:performance.now()-began}));
  assert.equal(result.exited,true,'Failed fixture must exit after reporting its startup failure');
  assert.match(output,/bind|EADDRINUSE|address already in use/i);
  assert.equal(result.code,1,'Controlled occupied-port startup must remain a failed test');
 }finally{
  clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await done;}
  blocker.close();
 }
});
