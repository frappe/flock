type Pending<T> = {input:string; work:Promise<T>};

export class PendingActions<Results> {
  private active: {[K in keyof Results]?: Map<string,Pending<Results[K]>>} = {};

  run<K extends keyof Results>(method:K, data:unknown, send:()=>Promise<Results[K]>, target=''):Promise<Results[K]> {
    const input=JSON.stringify(data);
    const group=this.active[method]??=new Map<string,Pending<Results[K]>>();
    const current=group.get(target);
    if(current?.input===input)return current.work;
    const work=send();
    group.set(target,{input,work});
    const clear=()=>{if(group.get(target)?.work===work)group.delete(target);};
    void work.then(clear,clear);
    return work;
  }

  clear(){this.active={};}
}
