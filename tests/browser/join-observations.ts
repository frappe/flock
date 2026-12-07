import type {BrowserContext,Page} from '@playwright/test';

const frames=new WeakMap<Page,any[]>();
export async function observeJoins(context:BrowserContext){
 context.on('page',page=>{
  const rows:any[]=[];frames.set(page,rows);
  const record=(row:any)=>{rows.push({at:Date.now(),...row});if(rows.length>160)rows.shift();};
  page.on('websocket',socket=>{
   const methods=new Map<number,string>();
   socket.on('framesent',event=>{
    try{const m=JSON.parse(String(event.payload));if(m.method){methods.set(m.id,m.method);record({event:'sent',id:m.id,method:m.method});}}catch{}
   });
   socket.on('framereceived',event=>{
    try{const m=JSON.parse(String(event.payload));record(m.event?{event:m.event}:{event:'received',id:m.id,method:methods.get(m.id),error:m.error?.code,scaleTiming:m.result?.scaleTiming});}catch{}
   });
   socket.on('close',()=>record({event:'socket-close'}));
  });
 });
 await context.addInitScript(()=>{
  const w=window as any;w.joinSchedulerGaps=[];w.joinCloseEvents=[];w.joinCaptureEvents=[];w.joinStates=[];
  if(navigator.mediaDevices){const capture=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia=constraints=>{
   const startedAt=Date.now(),kinds=[constraints?.audio?'audio':null,constraints?.video?'video':null].filter(Boolean);
   const record=(row:any)=>{w.joinCaptureEvents.push({startedAt,at:Date.now(),kinds,...row});if(w.joinCaptureEvents.length>20)w.joinCaptureEvents.shift();};
   return capture(constraints).then(stream=>{record({event:'capture-ready'});return stream;},error=>{record({event:'capture-error',name:error.name});throw error;});
  };}
  document.addEventListener('DOMContentLoaded',()=>{
   const status=document.querySelector('#status');if(!status)return;
   new MutationObserver(()=>{w.joinStates.push({at:Date.now(),status:status.textContent?.slice(0,160)});if(w.joinStates.length>40)w.joinStates.shift();}).observe(status,{childList:true,subtree:true,characterData:true});
  });
  const Native=window.WebSocket;
  window.WebSocket=class extends Native{
   constructor(url:string|URL,protocols?:string|string[]){
    super(url,protocols);this.addEventListener('close',event=>{
     w.joinCloseEvents.push({at:Date.now(),code:event.code,takeover:event.reason==='replacement_unavailable'});
     if(w.joinCloseEvents.length>12)w.joinCloseEvents.shift();
    });
   }
  };
  let last=performance.now();
  setInterval(()=>{const at=performance.now(),gap=at-last;last=at;if(gap>200){w.joinSchedulerGaps.push({at:Date.now(),gap});if(w.joinSchedulerGaps.length>20)w.joinSchedulerGaps.shift();}},50);
 });
}
export async function joinNetworkObservations(page:Page){
 return {network:frames.get(page),browser:await page.evaluate(()=>({at:Date.now(),
  status:document.querySelector('#status')?.textContent,gaps:(window as any).joinSchedulerGaps,
  closes:(window as any).joinCloseEvents,capture:(window as any).joinCaptureEvents,states:(window as any).joinStates,
 }))};
}
export async function joinObservations(page:Page){
 const browser=await page.evaluate(async()=>{const observed={
  at:Date.now(),status:document.querySelector('#status')?.textContent,
  gaps:(window as any).joinSchedulerGaps,closes:(window as any).joinCloseEvents,capture:(window as any).joinCaptureEvents,states:(window as any).joinStates,
 };try{return {...observed,diagnostics:JSON.parse(await (window as any).finch.exportDiagnostics())};}
 catch(error){return {...observed,diagnosticsError:String(error)};}}).catch(error=>({error:String(error)}));
 return {network:frames.get(page),browser};
}
