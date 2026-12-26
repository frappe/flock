import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CaptionRoom,selectCaptionSources,withMutedSources,type CaptionSource,type CaptionEvents} from '../packages/server/src/captions/room.js';

test('captions start once per speaker, follow current authority, and stop on unpublish, last off and room end',()=>{
 const messages=new Map<string,unknown[]>();
 const sources:CaptionSource[]=[];
 const attempts=new Map<string,CaptionEvents>();
 const stopped:string[]=[];
 const people=new Map(['one','two','three'].map(id=>[id,{allowed:true}]));
 const add=(id:string)=>sources.push({id,speaker:()=>({connection:id,subject:id,displayName:id})});
 add('speaker');
 const room=new CaptionRoom({
  sources:()=>sources, authorized:id=>people.get(id)?.allowed===true,
  deliver:(id,event)=>{const rows=messages.get(id)??[];rows.push(event);messages.set(id,rows);},
  process:(source,events)=>{attempts.set(source.id,events);return ()=>stopped.push(source.id);},
 });
 try {
  people.get('three')!.allowed=false;
  assert.throws(()=>room.toggle('three',true),{code:'action_denied'});
  assert.equal(attempts.size,0);
  room.toggle('one',true);room.toggle('two',true);
  assert.equal(attempts.size,1);
  const first=attempts.get('speaker')!;
  const caption={id:'item',text:'Hello',final:false};
  first.text(caption);
  for(const id of ['one','two']){
   const event=messages.get(id)?.at(-1) as {type:string;caption:Record<string,unknown>};
   assert.equal(event.type,'text');
   assert.deepEqual({...event.caption,id:'item'},{...caption,producerId:'speaker',connection:'speaker',subject:'speaker',displayName:'speaker'});
  }
  assert.equal(messages.has('three'),false);
  people.get('two')!.allowed=false;room.authorityChanged('two');
  const count=messages.get('two')!.length;
  first.text({...caption,final:true});assert.equal(messages.get('two')!.length,count);
  sources.length=0;room.reconcile();assert.deepEqual(stopped,['speaker']);
  const before=messages.get('one')!.length;
  first.text(caption);assert.equal(messages.get('one')!.length,before);
  add('new');room.reconcile();room.toggle('one',false);
  assert.deepEqual(stopped,['speaker','new']);
  room.toggle('one',true);add('late');room.reconcile();
  room.close();assert.deepEqual(stopped,['speaker','new','new','late']);
 }finally{room.close();}
});

test('fixed encrypted session refuses captions before opening processing',()=>{
 const room=new CaptionRoom({encrypted:true, sources:()=>[],authorized:()=>true,deliver:()=>{},process:()=>{throw Error('unexpected');}});
 assert.throws(()=>room.toggle('one',true),{code:'captions_encrypted'});
 room.close();
});

test('selectCaptionSources returns all when within limit and prioritizes active, recent, then order',()=>{
 const items=['a','b','c','d','e'].map(producerId=>({producerId}));
 const ids=(list:readonly {producerId:string}[])=>list.map(item=>item.producerId);

 assert.deepEqual(ids(selectCaptionSources(items,['e'],new Map(),5)),['a','b','c','d','e']);
 assert.deepEqual(ids(selectCaptionSources(items.slice(0,3),[],new Map(),5)),['a','b','c']);

 assert.deepEqual(
  ids(selectCaptionSources(items,['d','missing','b','d'],new Map([['e',100]]),2)),
  ['d','b'],
 );

 assert.deepEqual(
  ids(selectCaptionSources(items,['e'],new Map([['a',100],['c',200],['d',100]]),3)),
  ['e','c','a'],
 );

 assert.deepEqual(
  ids(selectCaptionSources(items,[],new Map([['d',50]]),3)),
  ['d','a','b'],
 );

 assert.deepEqual(
  ids(selectCaptionSources(items,[],new Map(),3)),
  ['a','b','c'],
 );
});

test('muted speakers keep their captions in the spare places, latest first, and leave one place open',()=>{
 const muted=new Map([['c',1],['d',3],['e',2]]);
 const pick=(limit:number)=>withMutedSources(['a','b'],['a','b','c','d','e'],id=>muted.get(id)??0,limit);
 assert.deepEqual(pick(8),['a','b','d','e','c']);
 assert.deepEqual(pick(4),['a','b','d']);
 assert.deepEqual(pick(3),['a','b']);
 assert.deepEqual(pick(2),['a','b']);
});
