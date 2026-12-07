import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import StackReporter from './browser/stack-reporter.js';
test('gate fails loudly when a stack process dies after startup',async()=>{
 const cwd=process.cwd(),dir=mkdtempSync(join(cwd,'.dev/reporter-'));
 const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);
 await once(child,'spawn');
 const reporter=new StackReporter();
 try{
  mkdirSync(join(dir,'.dev/control-bench'),{recursive:true});
  for(const name of ['server','demo','turn','control-bench/control','control-bench/mariadb','control-bench/redis'])writeFileSync(join(dir,`.dev/${name}.pid`),String(child.pid));
  process.chdir(dir);reporter.onBegin();
  const done=once(child,'exit');child.kill('SIGTERM');await done;
  assert.deepEqual(await reporter.onEnd({} as any),{status:'failed'});
 }finally{await reporter.onEnd({} as any);process.chdir(cwd);if(child.exitCode===null&&child.signalCode===null)child.kill();rmSync(dir,{recursive:true,force:true});}
});
