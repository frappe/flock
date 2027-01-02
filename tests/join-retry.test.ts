import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocketServer,WebSocket} from 'ws';
import {Call} from '../packages/core/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
test('SDK retries explicit room_busy with the same proof and reports a typed exhausted join budget',async()=>{
 const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
 const server=new WebSocketServer({port:7866});let attempts=0;const tokens:string[]=[];
 server.on('connection',ws=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));attempts++;tokens.push(m.data.token);ws.send(JSON.stringify({id:m.id,error:{code:'room_busy',message:'retry'}}));}));
 const call=new Call();
 try{await call.connect('ws://127.0.0.1:7866');const began=Date.now();await assert.rejects(call.join({token:'same-proof',project:'alpha',room:'retry',session:'s',incarnation:1}),{code:'join_budget_exceeded'});assert.ok(attempts>=3);assert.ok(Date.now()-began<3300);assert.deepEqual([...new Set(tokens)],['same-proof']);console.log('RETRY',JSON.stringify({attempts,elapsedMs:Date.now()-began}));}
 finally{await call.leave();for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});
test('SDK join budget also bounds accepted admission with stalled roster preparation',async()=>{
 const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
 const server=new WebSocketServer({port:7866});server.on('connection',ws=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));if(m.method==='join')ws.send(JSON.stringify({id:m.id,result:{actions:[],connection:'presence',session:'s',incarnation:1,rosterProtocol:1}}));}));
 const call=new Call();try{await call.connect('ws://127.0.0.1:7866');const began=Date.now();await assert.rejects(call.join({token:'proof',project:'alpha',room:'slow-roster',session:'s',incarnation:1}),{code:'join_budget_exceeded'});assert.ok(Date.now()-began<3300);console.log('TOTAL_JOIN_BUDGET_MS',Date.now()-began);}finally{await call.leave();for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});
test('SDK keeps short room-busy retries paced within the admission budget',async()=>{
 const original=globalThis.WebSocket;globalThis.WebSocket=WebSocket as any;
 const server=new WebSocketServer({port:7866});let attempts=0;
 server.on('connection',ws=>ws.on('message',raw=>{const m=JSON.parse(decodeRawData(raw));ws.send(JSON.stringify({id:m.id,...(++attempts<=8?{error:{code:'room_busy',message:'retry'}}:{result:{actions:[],connection:'presence',session:'s',incarnation:1}})}));}));
 const call=new Call();
 try{await call.connect('ws://127.0.0.1:7866');const began=performance.now();await call.join({token:'proof',project:'alpha',room:'paced',session:'s',incarnation:1});assert.ok(performance.now()-began<1700,'Eight unconsumed busy replies must leave time in the 3s budget for admission');}
 finally{await call.leave();for(const ws of server.clients)ws.terminate();await new Promise<void>(r=>server.close(()=>r()));globalThis.WebSocket=original;}
});
