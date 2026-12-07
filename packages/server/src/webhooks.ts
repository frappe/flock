import type {openStore} from './store.js';
type WebhookEvent={id:string;token:string;url:string;headers:Record<string,string>;body:string};
export function deliverWebhooks(store:ReturnType<typeof openStore>){
 let stopped=false,flight:Promise<void>|undefined;
 const tick=async()=>{
  try{
   const {events}=await store.call<{events:WebhookEvent[]}>('webhook-claim',{});
   await Promise.all(events.map(async e=>{
    let ok=false;
    try{const response=await fetch(e.url,{method:'POST',headers:e.headers,body:e.body,redirect:'error',signal:AbortSignal.timeout(3000)});ok=response.ok;await response.body?.cancel();}catch{}
    await store.call('webhook-ack',{id:e.id,token:e.token,ok});
   }));
  }catch{}
 };
 const timer=setInterval(()=>{if(!stopped&&!flight){flight=tick().finally(()=>{flight=undefined;});}},250);timer.unref();
 return async()=>{stopped=true;clearInterval(timer);await flight;};
}
