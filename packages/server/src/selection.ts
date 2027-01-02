export const ORDINARY_AUDIO_ROOM_SIZE = 25;

export class AudioSelection {
  constructor(private challengerHoldMs=200,private challengerMarginDb=6,private freshnessMs=800){}
  tuneForRoomSize(participants: number, ptime:40|60=40) {
    const ordinary = participants <= ORDINARY_AUDIO_ROOM_SIZE;
    this.challengerHoldMs = ordinary ? 0 : 200;
    this.challengerMarginDb = ordinary ? 3 : 6;
    this.freshnessMs = ordinary ? (ptime === 60 ? 450 : 300) : (ptime === 60 ? 1050 : 800);
  }
  private levels=new Map<string,{db:number;at:number;epoch:number;shard:string}>();
  private shardEpochs=new Map<string,number>();
  private shardObservedAt=new Map<string,number>();
  private slots=new Map<string,string[]>();
  private challengers=new Map<string,{id:string;since:number}>();
  private observed=false;
  private observedAt=0;
  observe(rows:{id:string;db:number}[],now:number,shard='default'){
    this.observed=true;this.observedAt=now;
    const epoch=(this.shardEpochs.get(shard)??0)+1;
    this.shardEpochs.set(shard,epoch);
    this.shardObservedAt.set(shard,now);
    for(let i=0;i<rows.length;i++){
      const r=rows[i]!;
      const existing=this.levels.get(r.id);
      if(existing){existing.db=r.db;existing.at=now;existing.epoch=epoch;existing.shard=shard;}
      else this.levels.set(r.id,{db:r.db,at:now,epoch,shard});
    }
  }
  private fresh(id:string,now:number){
    if(!this.observed)return true;
    const level=this.levels.get(id);if(!level)return false;
    const clock=this.shardObservedAt.get(level.shard)??this.observedAt;
    return clock-level.at<this.freshnessMs && now-level.at<Math.max(800,this.freshnessMs);
  }
  private dbOf(id:string){return this.levels.get(id)?.db??-127;}
  rank(candidates:readonly string[],now:number){
    const out:string[]=[];
    for(let i=0;i<candidates.length;i++){
      const id=candidates[i]!;
      if(this.fresh(id,now))out.push(id);
    }
    if(out.length>1)out.sort((a,b)=>this.dbOf(b)-this.dbOf(a));
    return out;
  }
  rankActive(candidates:readonly string[],now:number){return this.observed?this.rank(candidates,now):[];}
  selectFromTop(receiver:string,topRanked:readonly string[],now:number,isCandidate:(id:string)=>boolean):string[]{
    const prev=this.slots.get(receiver);
    if(prev&&this.matchesTop(prev,topRanked)){
      if(this.challengers.has(receiver))this.challengers.delete(receiver);
      return prev;
    }
    if(!prev||!prev.length)return this.selectRanked(receiver,topRanked,now);
    const merged:string[]=[];
    for(let i=0;i<topRanked.length;i++)merged.push(topRanked[i]!);
    for(let i=0;i<prev.length;i++){
      const id=prev[i]!;
      if(isCandidate(id)&&!merged.includes(id)&&this.fresh(id,now))merged.push(id);
    }
    if(merged.length>topRanked.length)merged.sort((a,b)=>this.dbOf(b)-this.dbOf(a));
    return this.selectRanked(receiver,merged,now);
  }
  private matchesTop(prev:readonly string[],topRanked:readonly string[]):boolean{
    const target=Math.min(3,topRanked.length);
    if(prev.length!==target)return false;
    for(let i=0;i<target;i++){
      const id=prev[i]!;
      if(id!==topRanked[0]&&(target<2||id!==topRanked[1])&&(target<3||id!==topRanked[2]))return false;
    }
    return true;
  }
  select(receiver:string,candidates:readonly string[],now:number){
    return this.selectRanked(receiver,this.rank(candidates,now),now);
  }
  private selectRanked(receiver:string,ranked:readonly string[],now:number){
    const prev=this.slots.get(receiver);
    const selected:string[]=[];
    if(prev){
      for(let i=0;i<prev.length;i++){
        const id=prev[i]!;
        if(ranked.includes(id))selected.push(id);
      }
    }
    for(let i=0;i<ranked.length&&selected.length<3;i++){
      const id=ranked[i]!;
      if(!selected.includes(id))selected.push(id);
    }
    let challenger:string|undefined;
    for(let i=0;i<ranked.length;i++){
      const id=ranked[i]!;
      if(!selected.includes(id)){challenger=id;break;}
    }
    let weakestIdx=-1,weakestDb=Infinity;
    for(let i=0;i<selected.length;i++){
      const db=this.dbOf(selected[i]!);
      if(db<weakestDb){weakestDb=db;weakestIdx=i;}
    }
    const challengerLevel=challenger?this.levels.get(challenger):undefined;
    if(challenger&&weakestIdx>=0&&challengerLevel&&challengerLevel.epoch===this.shardEpochs.get(challengerLevel.shard)&&challengerLevel.db>=weakestDb+this.challengerMarginDb){
      const old=this.challengers.get(receiver);
      if(this.challengerHoldMs===0||(old?.id===challenger&&now-old.since>=this.challengerHoldMs)){
        selected[weakestIdx]=challenger;
        this.challengers.delete(receiver);
      }else if(old?.id!==challenger)this.challengers.set(receiver,{id:challenger,since:now});
    }else if(this.challengers.has(receiver))this.challengers.delete(receiver);
    this.slots.set(receiver,selected);
    return selected;
  }
  forget(receiver:string){this.slots.delete(receiver);this.challengers.delete(receiver);}
  remove(id:string){this.levels.delete(id);}
}
