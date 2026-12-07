import {readdirSync,readFileSync} from 'node:fs';

export function supervisorPids(){
 const pids=new Set<number>();
 for(const tid of readdirSync('/proc/self/task')){
  try{
   const children=readFileSync(`/proc/self/task/${tid}/children`,'utf8').trim().split(/\s+/).filter(Boolean);
   for(const pid of children){
    try{
     if(readFileSync(`/proc/${pid}/cmdline`,'utf8').includes('mediasoup-deadline-watchdog.py'))pids.add(Number(pid));
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
   }
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 }
 return [...pids];
}
