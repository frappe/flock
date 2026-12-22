export const ORDINARY_AUDIO_ROOM_SIZE = 25;

export class AudioSelection {
  constructor(private challengerHoldMs=200,private challengerMarginDb=6,private freshnessMs=800){}
  tuneForRoomSize(participants: number, intervalMs=460) {
    const ordinary = participants <= ORDINARY_AUDIO_ROOM_SIZE;
    this.challengerHoldMs = ordinary ? 0 : 200;
    this.challengerMarginDb = ordinary ? 3 : 6;
    this.freshnessMs = ordinary ? (intervalMs === 700 ? 450 : 300) : (intervalMs === 700 ? 1050 : 800);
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
    for(const r of rows)this.levels.set(r.id,{db:r.db,at:now,epoch,shard});
  }
  private fresh(id:string,now:number){
    if(!this.observed)return true;
    const level=this.levels.get(id);if(!level)return false;
    const clock=this.shardObservedAt.get(level.shard)??this.observedAt;
    return clock-level.at<this.freshnessMs && now-level.at<Math.max(800,this.freshnessMs);
  }
  private compare(a:string,b:string){
    const x=this.levels.get(a),y=this.levels.get(b);
    return (y?.db??-127)-(x?.db??-127);
  }
  rank(candidates:string[],now:number){return candidates.filter(id=>this.fresh(id,now)).sort((a,b)=>this.compare(a,b));}
  rankActive(candidates:string[],now:number){return this.observed?this.rank(candidates,now):[];}
  select(receiver:string,candidates:string[],now:number){
    const ranked=candidates.filter(id=>this.fresh(id,now)).sort((a,b)=>this.compare(a,b));
    const selected=(this.slots.get(receiver)??[]).filter(id=>ranked.includes(id));
    for(const id of ranked)if(selected.length<3&&!selected.includes(id))selected.push(id);
    const challenger=ranked.find(id=>!selected.includes(id));
    const weakest=[...selected].sort((a,b)=>this.compare(b,a))[0];
    const challengerLevel=challenger?this.levels.get(challenger):undefined;
    if(challenger&&weakest&&challengerLevel&&challengerLevel.epoch===this.shardEpochs.get(challengerLevel.shard)&&challengerLevel.db>=(this.levels.get(weakest)?.db??-127)+this.challengerMarginDb){
      const old=this.challengers.get(receiver);
      if(this.challengerHoldMs===0||old?.id===challenger&&now-old.since>=this.challengerHoldMs){selected[selected.indexOf(weakest)]=challenger;this.challengers.delete(receiver);}
      else if(old?.id!==challenger)this.challengers.set(receiver,{id:challenger,since:now});
    }else this.challengers.delete(receiver);
    this.slots.set(receiver,selected);return selected;
  }
  forget(receiver:string){this.slots.delete(receiver);this.challengers.delete(receiver);}
  remove(id:string){this.levels.delete(id);}
}
