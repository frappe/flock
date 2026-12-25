import {setTimeout as wait} from 'node:timers/promises';

export async function until(check:()=>boolean){
 const end=performance.now()+3000;
 while(!check()){
  if(performance.now()>end)throw Error('Condition timed out');
  await wait(5);
 }
}
