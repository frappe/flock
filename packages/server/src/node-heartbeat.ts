import {hostname} from 'node:os';

type Store={call<T=unknown>(method:string,body:unknown):Promise<T>};
export type NodeLoad={participants:number;workers:number};
export type NodeIdentity={id?:string;signalingUrl?:string};

const HEARTBEAT_MS=5000;

export function nodeId(configured=process.env.FLOCK_NODE_ID){
 return configured||(hostname()||'local').replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,64)||'local';
}

export async function startHeartbeat(store:Store,identity:{id:string;signalingUrl?:string},load:()=>NodeLoad){
 const {id,signalingUrl}=identity;
 if(!signalingUrl)return async()=>{};
 let status:string|undefined;
 let flight:Promise<void>|undefined;
 const send=async(stopping=false)=>{
  try{
   const reply=await store.call<{status:string}>('node-heartbeat',
    {node:id,signaling_url:signalingUrl,release:process.env.FLOCK_RELEASE??'',...load(),...(stopping&&{stopping})});
   if(reply.status!==status){
    status=reply.status;
    console.info(JSON.stringify({event:'media_node_status',node:id,status}));
   }
  }catch(error){console.error('Media Node heartbeat pending',error instanceof Error?error.message:String(error));}
 };
 const beat=()=>flight??=send().finally(()=>{flight=undefined;});
 await beat();
 const timer=setInterval(()=>void beat(),HEARTBEAT_MS);
 timer.unref();
 return async()=>{
  clearInterval(timer);
  await flight;
  await send(true);
 };
}
