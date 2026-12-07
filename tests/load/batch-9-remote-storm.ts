import {Call} from '../../examples/two-person/node_modules/@finch/core/dist/index.js';
const base=process.env.REMOTE_URL??'http://103.48.90.155:7898';
const n=Number(process.env.N??40);
if(!Number.isSafeInteger(n)||n<1||n>1000)throw Error('N must be from 1 to 1000');
const room='sdk-storm-'+Date.now(),calls:Call[]=[],grants:any[]=[];
try{
 for(let offset=0;offset<n;offset+=20)grants.push(...await Promise.all(Array.from({length:Math.min(20,n-offset)},async(_,j)=>{const response=await fetch(base+'/grant',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({room,subject:'storm-'+(offset+j),actions:[]})});const g=await response.json();if(!g.token)throw Error(JSON.stringify(g));return g;})));
 await Promise.all(grants.map(async()=>{const call=new Call();calls.push(call);await call.connect(base.replace('http','ws')+'/signal');}));
 const began=performance.now();const results=await Promise.all(calls.map(async(call,i)=>{const at=performance.now();try{await call.join(grants[i]);return {joined:true,ms:performance.now()-at};}catch(e:any){return {joined:false,code:e.code,ms:performance.now()-at};}}));
 if(results.some(r=>!r.joined))process.exitCode=2;
 const times=results.filter(r=>r.joined).map(r=>r.ms).sort((a,b)=>a-b);
 console.log('SDK_STORM_PERCENTILES',JSON.stringify({requested:n,admitted:times.length,p50:times[Math.ceil(times.length*.5)-1],p95:times[Math.ceil(times.length*.95)-1],max:times.at(-1)}));
 const codes:Record<string,number>={};for(const r of results)if(!r.joined)codes[r.code]=(codes[r.code]??0)+1;
 console.log('SDK_STORM',JSON.stringify({requested:n,joined:results.filter(r=>r.joined).length,elapsedMs:performance.now()-began,codes,failures:results.filter(r=>!r.joined).slice(0,8),joinMs:results.filter(r=>r.joined).map(r=>r.ms)}));
}finally{await Promise.all(calls.map(c=>c.leave().catch(()=>{})));}
