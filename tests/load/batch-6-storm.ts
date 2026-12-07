import {Call} from '../../examples/two-person/node_modules/@finch/core/dist/index.js';
import {WebSocket as NodeSocket} from 'ws';
const base=process.env.STORM_BASE??'http://103.48.90.155:7898',room=process.env.ROOM!,n=Number(process.env.N??1000),mode=process.env.STORM_MODE??'preissued';
const sends:number[]=[];
globalThis.WebSocket=class extends NodeSocket{index=sends.push(0)-1;send(data:any,...args:any[]){if(typeof data==='string'&&JSON.parse(data).method==='join')sends[this.index]++;return super.send(data,...args)}} as any;
const calls:Call[]=[];let issued=0;const start=performance.now();const grants:any[]=[];let connectMs=0,grantMs=0;
async function mint(i:number){const r=await fetch(base+'/grant',{method:'POST',body:JSON.stringify({room,subject:'storm-'+i,actions:[]}),signal:AbortSignal.timeout(35000)});const g=await r.json();if(!g.token)throw Error('Grant rejected '+g.code);issued++;return g;}
const percentile=(a:number[],p:number)=>a[Math.ceil(a.length*p)-1]??null;
try{
 let results:any[]=[];
 if(mode==='preissued'){
  for(let i=0;i<n;i+=4)grants.push(...await Promise.all(Array.from({length:Math.min(4,n-i)},(_,j)=>mint(i+j))));grantMs=performance.now()-start;
  const connecting=performance.now();const connections=await Promise.all(grants.map(async()=>{const call=new Call();calls.push(call);try{await call.connect('ws'+base.slice(4)+'/signal');return {call,ok:true}}catch(e:any){return {call,ok:false,code:e.code}}}));connectMs=performance.now()-connecting;
  results=await Promise.all(connections.map(async({call,ok,code},i)=>{const at=performance.now();if(!ok)return {index:i,joined:false,code,joinMs:0,totalMs:performance.now()-start};try{await call.join(grants[i]);return {index:i,joined:true,joinMs:performance.now()-at,totalMs:performance.now()-start}}catch(e:any){return {index:i,joined:false,code:e.code,joinMs:performance.now()-at,totalMs:performance.now()-start}}}));
 }else{
  let next=0;const origin=performance.now();const pending=Array.from({length:n},()=>{let done!:(value:any)=>void;const p=new Promise(r=>done=r);return {p,done}});
  const workers=Array.from({length:4},async()=>{while(next<n){const i=next++,began=performance.now();let call:Call|undefined;try{const g=await mint(i),mintDone=performance.now();call=new Call();calls.push(call);await call.connect('ws'+base.slice(4)+'/signal');const joining=performance.now();await call.join(g);pending[i].done({index:i,joined:true,queueMs:began-origin,grantMs:mintDone-began,joinMs:performance.now()-joining,totalMs:performance.now()-origin});}catch(e:any){pending[i].done({index:i,joined:false,code:e.code,totalMs:performance.now()-origin});}}});
  await Promise.all(workers);results=await Promise.all(pending.map(p=>p.p));
 }
 const times=results.filter(r=>r.joined).map(r=>r.joinMs).sort((a,b)=>a-b),totals=results.filter(r=>r.joined).map(r=>r.totalMs).sort((a,b)=>a-b);
 const failures=Object.fromEntries([...new Set(results.filter(r=>!r.joined).map(r=>r.code))].map(c=>[String(c),results.filter(r=>!r.joined&&r.code===c).length]));
 console.log('BATCH6_SDK_STORM',JSON.stringify({mode,requested:n,issued,connected:calls.length,admitted:times.length,admittedWithin3sTotal:results.filter(r=>r.joined&&r.totalMs<3000).length,grantPhaseMs:grantMs,connectPhaseMs:connectMs,elapsedMs:performance.now()-start,join:{p50:percentile(times,.5),p95:percentile(times,.95),max:times.at(-1)??null},total:{p50:percentile(totals,.5),p95:percentile(totals,.95),max:totals.at(-1)??null},joinAttempts:sends.reduce((a,b)=>a+b,0),failures,results}));
 if(results.some(r=>!r.joined))process.exitCode=2;
}catch(e:any){console.log('BATCH6_SDK_STORM_FATAL',JSON.stringify({mode,requested:n,issued,error:e.message,elapsedMs:performance.now()-start}));process.exitCode=1;}
finally{await Promise.all(calls.map(c=>c.leave().catch(()=>{})));}
