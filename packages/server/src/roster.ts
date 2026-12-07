import { randomUUID } from 'node:crypto';
import { AuthError } from './auth.js';
type Participant = {connection:string;subject:string;role?:import("./auth.js").Grant["role"];name?:string};
export type Delta = {cursor:number;participant?:Participant;removed?:string};
export class Roster {
  private members = new Map<string,Participant>();
  private history:Delta[]=[];
  private _cursor=0;
  get cursor(){return this._cursor;}
  get size(){return this.members.size;}
  change(participant:Participant, removed=false) {
    if(removed)this.members.delete(participant.connection);else this.members.set(participant.connection,participant);
    const delta:Delta={cursor:++this._cursor,...removed?{removed:participant.connection}:{participant}};
    this.history.push(delta);if(this.history.length>256)this.history.shift();return delta;
  }
  snapshot(){return {items:[...this.members.values()],cursor:this.cursor};}
  deltas(cursor:number,limit:number){
    if(!Number.isSafeInteger(cursor)||cursor<Math.max(0,this.cursor-this.history.length)||cursor>this.cursor)
      throw new AuthError('roster_reset','Request a fresh roster snapshot');
    const items=this.history.filter(d=>d.cursor>cursor).slice(0,limit);
    return {items,cursor:items.at(-1)?.cursor??cursor,more:(items.at(-1)?.cursor??cursor)<this.cursor};
  }
}
export function rosterReader(roster:Roster,local:string){
  let snapshot:ReturnType<Roster['snapshot']>|undefined,token='',offset=0,expires=0;
  return (b:{limit?:number;next?:string})=>{
    const limit=Math.max(1,Math.min(64,Number.isSafeInteger(b.limit)?b.limit!:64));
    if(b.next){if(!snapshot||b.next!==token||Date.now()>expires)throw new AuthError('roster_reset','Snapshot expired');}
    else {snapshot=roster.snapshot();offset=0;expires=Date.now()+10000;}
    const page=snapshot!;const items=page.items.slice(offset,offset+limit).map(p=>({...p,local:p.connection===local}));offset+=items.length;
    token=offset<page.items.length?randomUUID():'';
    if(!token)snapshot=undefined;
    return {items,cursor:page.cursor,next:token||null};
  };
}
