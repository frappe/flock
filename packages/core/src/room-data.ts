export type DataValue=null|boolean|number|string|DataValue[]|{[key:string]:DataValue};
export type DataPolicy={mode:'append'|'state';write:'all'|'host'|'self';history?:number;maxLength?:number;values?:DataValue[];once?:boolean;guestWrite?:boolean;presence?:boolean;closed?:boolean};
export type DataEntry={sequence:number;id:string;time:number;subject:string;connection:string;channel:string;key?:string;value:DataValue;clientId?:string;target?:string};
export type DataWrite={channel:string;value:DataValue;key?:string;clientId?:string;target?:string;remove?:boolean};
export type RoomDataState={sequence:number;channels:{channel:string;policy:DataPolicy;entries:DataEntry[]}[]};
export type DataDelta={sequence:number;entry?:DataEntry;policy?:{channel:string;value:DataPolicy};deleted?:{channel:string;key:string}};
const clampHistory=(history?:number):number=>Math.max(1,Math.min(200,typeof history==='number'&&Number.isInteger(history)?history:200));
function normalizeSnapshot(snapshot:RoomDataState):RoomDataState{
 const channels=Array.isArray(snapshot.channels)?snapshot.channels.map(c=>{
  const limit=clampHistory(c.policy?.history);
  return {channel:c.channel,policy:c.policy,entries:Array.isArray(c.entries)?c.entries.slice(-limit):[]};
 }):[];
 return {sequence:typeof snapshot.sequence==='number'?snapshot.sequence:0,channels};
}
export class RoomDataClient {
 state:RoomDataState={sequence:0,channels:[]};
 onChange?:(state:RoomDataState)=>void;
 private pending?:Promise<void>;
 private dirty=false;
 private generation=0;
 private initialized=false;
 constructor(private request:(method:string,data?:unknown)=>Promise<unknown>){}
 reset(){this.generation++;this.initialized=false;this.pending=undefined;this.state={sequence:0,channels:[]};this.onChange?.(this.state);}
 async configure(channel:string,policy:DataPolicy){
  const result=await this.request('roomDataConfigure',{channel,policy});
  await this.sync();
  // SAFETY: Server roomDataConfigure RPC returns a DataDelta payload.
  return result as DataDelta;
 }
 async write(write:DataWrite){
  const result=await this.request('roomDataWrite',write);
  await this.sync();
  // SAFETY: Server roomDataWrite RPC returns a DataEntry payload.
  return result as DataEntry;
 }
 sync():Promise<void>{
  this.dirty=true;if(this.pending)return this.pending;
  const generation=this.generation;
  const run=async()=>{do{
   this.dirty=false;
   if(!this.initialized){
    const snapshot=await this.request('roomDataSnapshot');
    if(generation!==this.generation)return;
    // SAFETY: Server roomDataSnapshot RPC returns a RoomDataState snapshot.
    this.state=normalizeSnapshot(snapshot as RoomDataState);
    this.initialized=true;
   }
   try{
    let more=true;while(more){
     const rawPage=await this.request('roomDataReplay',{sequence:this.state.sequence});
     if(generation!==this.generation)return;
     // SAFETY: Server roomDataReplay RPC returns deltas and pagination cursor.
     const page=rawPage as {deltas:DataDelta[];more:boolean};
     const state=structuredClone(this.state);
     for(const delta of page.deltas){
      if(delta.sequence<=state.sequence)continue;
      if(delta.sequence!==state.sequence+1)throw Object.assign(Error('Room data cursor gap'),{code:'data_reset'});
      if(delta.policy){const old=state.channels.find(c=>c.channel===delta.policy!.channel);if(old){old.policy=delta.policy.value;old.entries=old.entries.slice(-clampHistory(old.policy.history));}else state.channels.push({channel:delta.policy.channel,policy:delta.policy.value,entries:[]});}
      if(delta.entry){const e=delta.entry,c=state.channels.find(c=>c.channel===e.channel);if(c){if(e.key!==undefined)c.entries=c.entries.filter(row=>row.key!==e.key);c.entries.push(e);c.entries=c.entries.slice(-clampHistory(c.policy.history));}}
      if(delta.deleted){const c=state.channels.find(c=>c.channel===delta.deleted!.channel);if(c)c.entries=c.entries.filter(e=>e.key!==delta.deleted!.key);}
      state.sequence=delta.sequence;
     }
     this.state=state;more=page.more;
    }
   }catch(error){
    const code=typeof error==='object'&&error!==null&&'code' in error?error.code:undefined;
    if(code!=='data_reset')throw error;
    this.initialized=false;this.dirty=true;continue;
   }
   this.onChange?.(structuredClone(this.state));
  }while(this.dirty&&generation===this.generation);};
  const promise=run();this.pending=promise;void promise.finally(()=>{if(this.pending===promise)this.pending=undefined;}).catch(()=>{});return promise;
 }
}
