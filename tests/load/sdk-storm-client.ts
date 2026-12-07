import {Call} from '../../examples/two-person/node_modules/@finch/core/dist/index.js';
import {WebSocket as NodeSocket} from 'ws';
const joinSends:number[]=[];
globalThis.WebSocket=class extends NodeSocket{
 index=joinSends.push(0)-1;
 send(data:any,...args:any[]){if(typeof data==='string'&&JSON.parse(data).method==='join')joinSends[this.index]++;return super.send(data,...args);}
} as any;
async function main(){
const base=process.env.STORM_BASE!,room=process.env.ROOM!,n=Number(process.env.N??1000);
const calls:Call[]=[],grants:any[]=[];const started=performance.now();
try{
 for(let offset=0;offset<n;offset+=20)grants.push(...await Promise.all(Array.from({length:Math.min(20,n-offset)},async(_,j)=>{
  const response=await fetch(base+'/grant',{method:'POST',body:JSON.stringify({room,subject:'remote-sdk-'+(offset+j),actions:[]}),signal:AbortSignal.timeout(35000)});
  const grant=await response.json();if(!grant.token)throw Error('Grant rejected: '+String(grant.code));return grant;
 })));
 const grantMs=performance.now()-started;
 const connections=await Promise.all(grants.map(async(_,i)=>{const call=new Call();calls[i]=call;try{await call.connect('ws'+base.slice(4)+'/signal');return {ok:true};}catch(e:any){return {ok:false,code:e.code};}}));
 const began=performance.now();const results=await Promise.all(calls.map(async(call,i)=>{const at=performance.now();if(!connections[i].ok)return {joined:false,code:connections[i].code,ms:0};try{await call.join(grants[i]);return {joined:true,ms:performance.now()-at};}catch(e:any){return {joined:false,code:e.code,ms:performance.now()-at};}}));
 console.log('SDK_REMOTE_STORM',JSON.stringify({requested:n,connected:connections.filter(c=>c.ok).length,joined:results.filter(r=>r.joined).length,grantMs,joinPhaseMs:performance.now()-began,joinSendAttempts:joinSends.reduce((a,b)=>a+b,0),joinSendsByClient:joinSends,results}));
 if(results.some(r=>!r.joined))process.exitCode=2;
}catch(e:any){console.log('SDK_REMOTE_FATAL',JSON.stringify({issued:grants.length,message:e.message}));process.exitCode=1;}
finally{await Promise.all(calls.map(c=>c.leave().catch(()=>{})));}

}
void main().catch(error=>{console.error("SDK_CLIENT_FATAL",String(error));process.exitCode=1;});
