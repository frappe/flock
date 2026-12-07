import {start} from '../../packages/server/src/index.js';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {decodeRawData} from '../../packages/server/src/ws-data.js';
import assert from 'node:assert/strict';
const n=Number(process.env.N??25),sockets:WebSocket[]=[],times:number[]=[];
const app=await start({port:7899,rtcPort:50109,testParticipantLimit:Math.max(2,n)});
const secret=JSON.parse(readFileSync('.dev/data/backend-alpha.json','utf8')).secret, room='scale-'+randomUUID();
try{for(let i=0;i<n;i++){
 const start=performance.now();
 const grant=await(await fetch('http://127.0.0.1:7899/v1/grants',{method:'POST',headers:{authorization:`Bearer ${secret}`},body:JSON.stringify({room,subject:`load-${i}`})})).json();
 const ws=new WebSocket('ws://127.0.0.1:7899/signal');sockets.push(ws);
 await new Promise<void>((r,j)=>{ws.once('open',r);ws.once('error',j);});
 await new Promise<void>((r,j)=>{let settled=false;const finish=(err?:Error)=>{if(settled)return;settled=true;clearTimeout(t);if(err)j(err);else r();};const t=setTimeout(()=>finish(Error('join timeout')),10000);ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.id===1)finish(m.error?Error(JSON.stringify(m.error)):undefined);});ws.send(JSON.stringify({id:1,method:'join',data:{...grant,protocol:1}}));});
 times.push(performance.now()-start);
}
assert(sockets.every(s=>s.readyState===WebSocket.OPEN));times.sort((a,b)=>a-b);
console.log(JSON.stringify({profile:'control-and-signaling-only-no-media',n,joinIncludesGrantMs:{p50:times[Math.floor(n*.5)],p95:times[Math.floor(n*.95)],max:times[n-1]}}));
}finally{for(const ws of sockets)ws.terminate();await app.close();}
