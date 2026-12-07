export class EgressCounter {
 total=0n;
 private prior?:{raw:bigint;epoch:number};
 observe(eligible:boolean,raw:string,epoch:number) {
  const n=BigInt(raw),p=this.prior;
  this.prior=eligible?{raw:n,epoch}:undefined;
  if(eligible && p?.epoch===epoch && n>=p.raw)this.total+=n-p.raw;
 }
}
