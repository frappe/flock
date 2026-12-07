import { randomUUID } from 'node:crypto';
export class ConnectionDuration {
 total=0n;
 private generation=randomUUID();
 get boot(){return this.generation;}
 rotateGeneration(){this.generation=randomUUID();}
 private end=0;
 observe(start:number,end:number){
  start=Math.max(start,this.end);
  if(end<=start)return;
  this.total+=BigInt(end-start);this.end=end;
  return {start,end,cumulative:this.total.toString()};
 }
}
