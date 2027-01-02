import {test} from 'node:test';
import assert from 'node:assert/strict';
import {attachTrack} from '../packages/core/src/attach-track.js';
class BrowserEvents {
 listeners=new Map<string,Set<(event:any)=>void>>();
 visibilityState='visible';
 addEventListener(name:string,fn:any){if(!this.listeners.has(name))this.listeners.set(name,new Set());this.listeners.get(name)!.add(fn);}
 removeEventListener(name:string,fn:any){this.listeners.get(name)?.delete(fn);}
 fire(name:string,isTrusted=true){for(const fn of new Set(this.listeners.get(name)))fn({isTrusted});}
 count(){return [...this.listeners.values()].reduce((n,s)=>n+s.size,0);}
}
test('blocked playback resumes on ordinary trusted input, deduplicates bursts and tears down',async()=>{
 const original=globalThis.MediaStream;
 globalThis.MediaStream=class {constructor(public tracks:any[]){}} as any;
 const doc=new BrowserEvents(),win=new BrowserEvents();Object.assign(doc,{defaultView:win});
 let plays=0,finish!:()=>void;const states:boolean[]=[];
 const element:any={ownerDocument:doc,srcObject:null,paused:true,play(){plays++;return plays===1?Promise.reject(new DOMException('blocked','NotAllowedError')):new Promise<void>(r=>finish=r);},pause(){}};
 try{
  const detach=attachTrack(element,{} as any,()=>{},b=>states.push(b));
  await new Promise(r=>setImmediate(r));assert.equal(states.at(-1),true);
  doc.fire('pointerdown',false);assert.equal(plays,1);
  doc.fire('keydown');doc.fire('pointerdown');win.fire('pageshow');assert.equal(plays,2);
  finish();await new Promise(r=>setImmediate(r));assert.equal(states.at(-1),false);
  doc.fire('pointerdown');assert.equal(plays,2);
  detach();assert.equal(doc.count()+win.count(),0);doc.fire('keydown');assert.equal(plays,2);assert.equal(element.srcObject,null);
 }finally{globalThis.MediaStream=original;}
});
for(const outcome of ['resolve','reject'])test(`late old play ${outcome} cannot affect a new attachment`,async()=>{
 const original=globalThis.MediaStream;globalThis.MediaStream=class {constructor(public tracks:any[]){}} as any;
 let resolve!:()=>void,reject!:(e:Error)=>void;let plays=0;const firstStates:boolean[]=[],secondStates:boolean[]=[];
 const element:any={srcObject:null,pause(){},play(){return ++plays===1?new Promise<void>((ok,fail)=>{resolve=ok;reject=fail;}):Promise.resolve();}};
 try{
  const first=attachTrack(element,{} as any,()=>{},b=>firstStates.push(b));
  const second=attachTrack(element,{} as any,()=>{},b=>secondStates.push(b));const stream=element.srcObject;
  await new Promise(r=>setImmediate(r));const before=[...firstStates];
  if(outcome==='resolve')resolve();else reject(Error('old blocked'));
  await new Promise(r=>setImmediate(r));first();
  assert.equal(element.srcObject,stream);assert.deepEqual(firstStates,before);assert.equal(secondStates.at(-1),false);
  second();
 }finally{globalThis.MediaStream=original;}
});

test('lifecycle resumes paused playback, hidden documents wait, superseded owners release listeners',async()=>{
 const original=globalThis.MediaStream;globalThis.MediaStream=class {} as any;
 const doc=new BrowserEvents(),win=new BrowserEvents();Object.assign(doc,{defaultView:win});
 let plays=0;const element:any={ownerDocument:doc,srcObject:null,paused:true,pause(){},play(){plays++;return Promise.resolve();}};
 try{
  const old=attachTrack(element,{} as any,()=>{});await new Promise(r=>setImmediate(r));
  const next=attachTrack(element,{} as any,()=>{});await new Promise(r=>setImmediate(r));
  old();doc.visibilityState='hidden';doc.fire('visibilitychange');assert.equal(plays,2);
  doc.visibilityState='visible';doc.fire('visibilitychange');doc.fire('resume');win.fire('pageshow');assert.equal(plays,3);
  await new Promise(r=>setImmediate(r));next();assert.equal(doc.count()+win.count(),0);
 }finally{globalThis.MediaStream=original;}
});
test('repeated blocked attempts retain one listener set and ended track releases it',async()=>{
 const original=globalThis.MediaStream;globalThis.MediaStream=class {} as any;
 const doc=new BrowserEvents();let ended!:()=>void,plays=0;
 const track:any={addEventListener(_:string,fn:any){ended=fn;},removeEventListener(){}};
 const element:any={ownerDocument:doc,srcObject:null,pause(){},play(){plays++;return Promise.reject(new DOMException('blocked','NotAllowedError'));}};
 try{
  const detach=attachTrack(element,track,()=>{});
  for(let i=0;i<4;i++){await new Promise(r=>setImmediate(r));doc.fire('keydown');doc.fire('pointerdown');}
  await new Promise(r=>setImmediate(r));assert.equal(plays,5);assert.equal(doc.count(),4);
  ended();detach();assert.equal(doc.count(),0);assert.equal(element.srcObject,null);
 }finally{globalThis.MediaStream=original;}
});
