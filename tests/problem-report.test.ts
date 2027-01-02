import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Call} from '../packages/core/src/engine.js';
test('problem report is explicit, bounded and excludes arbitrary browser and media strings',async()=>{
 const secret='known-secret-192.0.2.17-SDP-fingerprint-person-chat';
 const previous=Object.getOwnPropertyDescriptor(globalThis,'navigator');
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{userAgent:secret,mediaDevices:{enumerateDevices:async()=>Array.from({length:5000},()=>({kind:'audioinput',label:secret,deviceId:secret,groupId:secret}))}}});
 try{
  const call=new Call();
  for(let i=0;i<100;i++)await assert.rejects(call.createPoll(secret,[secret,'other']));
  const report=await call.createProblemReport();
  assert.ok(new TextEncoder().encode(report).length<=32768);
  assert.equal(report.includes(secret),false);assert.equal(report.includes('192.0.2.17'),false);
  const parsed=JSON.parse(report);assert.equal(parsed.sdkVersion,JSON.parse(readFileSync(new URL('../packages/core/package.json',import.meta.url),'utf8')).version);assert.deepEqual(parsed.deviceKinds,['audioinput']);
  assert.equal(parsed.errors.length,32);assert.ok(parsed.errors.every((e:any)=>e.code==='not_connected'));
  assert.equal(parsed.state,'idle');assert.equal(parsed.browser,'unknown');
 }finally{if(previous)Object.defineProperty(globalThis,'navigator',previous);else delete (globalThis as any).navigator;}
});
