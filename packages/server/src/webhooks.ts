import type {openStore} from './store.js';
export function deliverWebhooks(store:ReturnType<typeof openStore>){
 let stopped=false,flight:Promise<void>|undefined;
 const tick=async()=>{
  try{
   const {events}=await store.call('webhook-claim',{});
   await Promise.all(events.map(async(e:any)=>{
    let ok=false;
    try{const response=await fetch(e.url,{method:'POST',headers:e.headers,body:e.body,redirect:'error',signal:AbortSignal.timeout(3000)});ok=response.ok;await response.body?.cancel();}catch{}
    await store.call('webhook-ack',{id:e.id,token:e.token,ok});
   }));
  }catch{}
 };
 const timer=setInterval(()=>{if(!stopped&&!flight){flight=tick().finally(()=>{flight=undefined;});}},250);timer.unref();
 return async()=>{stopped=true;clearInterval(timer);await flight;};
}
