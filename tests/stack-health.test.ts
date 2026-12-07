import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

test('browser gate refuses HTTP-200 degraded Workers and missing demo signaling',async()=>{
 let healthy=true,configured=true;
 const server=createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(req.url==='/health'?{status:'ok',protocol:1,workers:[{available:healthy}]}:configured?{signaling:'/signal'}:{}));});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const port=String((server.address() as {port:number}).port);
 const run=async()=>{const child=spawn(process.execPath,['scripts/check-stack.mjs'],{env:{...process.env,SERVER_PORT:port,DEMO_PORT:port},stdio:['ignore','pipe','pipe']});let output='';child.stderr.on('data',s=>output+=s);const [code]=await once(child,'exit');return {code,output};};
 try{
  assert.equal((await run()).code,0);
  healthy=false;let result=await run();assert.equal(result.code,1);assert.match(result.output,/Browser gate refused.*health/);
  healthy=true;configured=false;result=await run();assert.equal(result.code,1);assert.match(result.output,/Browser gate refused.*config/);
 }finally{await new Promise<void>(r=>server.close(()=>r()));}
});
