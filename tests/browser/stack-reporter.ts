import {readdirSync, readFileSync} from 'node:fs';
import type {Reporter,FullResult} from '@playwright/test/reporter';
const files=['.dev/server.pid','.dev/demo.pid','.dev/turn.pid',...['control','mariadb','redis'].map(n=>`.dev/control-bench/${n}.pid`)];
function procIdentity(pid:number,label:string){
 if(!Number.isInteger(pid)||pid<=1)throw Error(`Invalid stack PID for ${label}`);
 const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
 const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
 if(fields[0]==='Z')throw Error(`Zombie stack process: ${label}`);
 return `${pid}:${fields[19]}`;
}
function identity(file:string){
 return procIdentity(Number(readFileSync(file,'utf8')),file);
}
function childPidsByProcScan(parentPid:number):number[]{
 const pids:number[]=[];
 for(const entry of readdirSync('/proc')){
  if(!/^\d+$/.test(entry))continue;
  const pid=Number(entry);
  try{
   const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
   const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
   if(Number(fields[1])===parentPid)pids.push(pid);
  }catch{}
 }
 return pids;
}
function workerIdentities():Map<number,string>{
 const serverPid=Number(readFileSync('.dev/server.pid','utf8'));
 const result=new Map<number,string>();
 const candidatePids=new Set<number>();
 try{
  for(const tid of readdirSync(`/proc/${serverPid}/task`)){
   try{
    const raw=readFileSync(`/proc/${serverPid}/task/${tid}/children`,'utf8').trim();
    for(const token of raw?raw.split(/\s+/):[]){
     const pid=Number(token);
     if(Number.isInteger(pid)&&pid>1)candidatePids.add(pid);
    }
   }catch{}
  }
 }catch{}
 if(candidatePids.size===0){
  for(const pid of childPidsByProcScan(serverPid))candidatePids.add(pid);
 }
 for(const pid of candidatePids){
  try{
   const cmd=readFileSync(`/proc/${pid}/cmdline`,'utf8');
   if(cmd.includes('mediasoup-worker'))result.set(pid,procIdentity(pid,`mediasoup-worker:${pid}`));
  }catch{}
 }
 return result;
}
export default class StackReporter implements Reporter {
 private saved=new Map<string,string>();private workers=new Map<number,string>();private failure='';private timer?:ReturnType<typeof setInterval>;
 onBegin(){
  try{
   for(const file of files)this.saved.set(file,identity(file));
   this.workers=workerIdentities();
  }
  catch(error){this.failure=`DEV STACK UNAVAILABLE AT GATE START: ${String(error)}`;console.error(this.failure);}
  this.timer=setInterval(()=>this.check(),250);
 }
 private check(){
  if(this.failure)return;
  try{
   for(const [file,expected]of this.saved)if(identity(file)!==expected)throw Error(`Stack process replaced: ${file}`);
   for(const [pid,expected]of this.workers)if(procIdentity(pid,`mediasoup-worker:${pid}`)!==expected)throw Error(`Mediasoup worker replaced: ${pid}`);
  }
  catch(error){this.failure=`DEV STACK DISAPPEARED MID-GATE: ${String(error)}`;console.error(this.failure);}
 }
 async onEnd(_result:FullResult){clearInterval(this.timer);this.check();if(this.failure)return {status:'failed' as const};}
}
