import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {Call} from '../packages/core/src/index.js';

type Internals={bindSignalMessages:(socket:unknown)=>void;subscriptions:Promise<void>;transports:object;successions:Map<string,unknown>;consumers:Map<string,unknown>};
type Socket={readyState:number;close():void;onmessage?:(event:{data:string})=>void};
type Signal={id:string;kind?:string;source?:string;connection?:string;expected?:boolean;replaces?:string};
const internals=(call:never):Internals=>call;
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

async function viewer(t:TestContext){
 const call=new Call(),inner=internals(call as never),log:string[]=[],requests:string[]=[],decoded=new Set<string>(),closed:string[]=[];
 Reflect.set(call,'state','joined');
 Reflect.set(call,'actions',new Set(['subscribe']));
 const recv={id:'recv',closed:false,async consume({id,producerId}:{id:string;producerId:string}){
  return {id,producerId,kind:'video',closed:false,track:{},observer:{on(){}},close(){closed.push(producerId);},
   getStats:async()=>new Map([['in',{type:'inbound-rtp',framesDecoded:decoded.has(producerId)?1:0}]])};
 }};
 t.mock.method(inner.transports as never,'receive' as never,(()=>recv) as never);
 t.mock.method(inner.transports as never,'canRoute' as never,(()=>true) as never);
 t.mock.getter(inner.transports as never,'rtpCapabilities' as never,(()=>({})) as never);
 t.mock.method(call as never,'request' as never,(async(method:string,data:{producerId:string;consumerId:string})=>{
  requests.push(method+':'+(data.producerId??data.consumerId));
  return method==='consume'?{id:'c-'+data.producerId,producerId:data.producerId,kind:'video',rtpParameters:{}}:{};
 }) as never);
 call.onTrack=(_track,id)=>log.push('track '+id);
 call.onTrackClosed=id=>log.push('closed '+id);
 call.onPublications=rows=>log.push('list '+rows.map(row=>row.id).join());
 const socket:Socket={readyState:1,close(){}};
 Reflect.set(call,'socket',socket);
 inner.bindSignalMessages.call(call,socket);
 const signal=(event:string,data:Signal)=>socket.onmessage?.({data:JSON.stringify({event,data})});
 const share=(id:string,replaces?:string)=>signal('producer',{id,kind:'video',source:'screen',connection:'ada',expected:true,replaces});
 share('av1');
 await inner.subscriptions;
 await wait(5);
 assert.deepEqual(log.splice(0),['list av1','track av1']);
 return {call,inner,log,requests,decoded,closed,signal,share};
}

test('a replaced screen share stays until its successor has a picture, then changes in one step',async t=>{
 const f=await viewer(t);
 f.share('vp9','av1');
 await wait(80);
 assert.deepEqual(f.call.getPublications().map(row=>row.id),['av1']);
 assert.equal(f.log.some(entry=>!entry.endsWith('list av1')),false);
 f.log.length=0;
 f.decoded.add('vp9');
 await wait(80);
 assert.deepEqual(f.log,['track vp9','list vp9','closed av1']);
 assert.deepEqual(f.closed,[]);
 await wait(550);
 assert.deepEqual(f.closed,['av1']);
 assert.equal(f.requests.at(-1),'closeConsumer:c-av1');
});

test('a share that closes before its successor has a picture stays on screen until then',async t=>{
 const f=await viewer(t);
 f.share('vp9','av1');
 f.signal('producerClosed',{id:'av1'});
 await wait(60);
 assert.equal(f.log.includes('closed av1'),false);
 f.decoded.add('vp9');
 await wait(80);
 assert.deepEqual(f.log.slice(-3),['track vp9','list vp9','closed av1']);
});

test('a share is removed at once when it and its successor both end',async t=>{
 const f=await viewer(t);
 f.share('vp9','av1');
 await wait(20);
 f.signal('producerClosed',{id:'av1'});
 f.signal('producerClosed',{id:'vp9'});
 assert.deepEqual(f.call.getPublications(),[]);
 assert.equal(f.inner.successions.size,0);
 assert.ok(f.log.includes('closed av1'));
 await wait(60);
 assert.equal(f.log.includes('track vp9'),false);
});

test('a viewer that never received the first share takes the successor directly',async t=>{
 const f=await viewer(t);
 f.inner.consumers.delete('av1');
 f.share('vp9','av1');
 await wait(20);
 assert.deepEqual(f.call.getPublications().map(row=>row.id),['vp9']);
 assert.ok(f.log.includes('track vp9'));
});
