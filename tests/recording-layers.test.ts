import assert from 'node:assert/strict';
import test from 'node:test';
import {CameraLayer} from '../workers/recording/layers.js';

const wide=(short:number)=>({videoWidth:short*16/9,videoHeight:short});
const tall=(short:number)=>({videoWidth:short,videoHeight:short*16/9});

test('the recorder asks for the smallest size that fills each tile',()=>{
 const choose=(width:number,height:number,picture?:{videoWidth:number;videoHeight:number})=>new CameraLayer().choose(width,height,picture);
 assert.equal(choose(1248,688),2);
 assert.equal(choose(620,688),1);
 assert.equal(choose(620,688,wide(720)),1);
 assert.equal(choose(620,688,tall(720)),1);
 assert.equal(choose(620,688,{videoWidth:960,videoHeight:720}),2);
 assert.equal(choose(620,340),1);
 assert.equal(choose(410,224),1);
 assert.equal(choose(306,166),0);
 assert.equal(choose(260,688,wide(720)),0);
 assert.equal(choose(260,688,tall(720)),1);
});

test('a camera with fewer pixels than usual is asked for at a larger size, and keeps it',()=>{
 const small=new CameraLayer();
 const during=Array.from({length:10},()=>small.choose(620,688,wide(180)));
 assert.deepEqual(during,[...Array.from({length:9},()=>1),2]);
 assert.equal(small.choose(620,688,wide(360)),2);
 const switching=new CameraLayer();
 for(let i=0;i<9;i++)switching.choose(620,688,wide(180));
 assert.equal(switching.choose(620,688,wide(360)),1);
 for(let i=0;i<9;i++)assert.equal(switching.choose(620,688,wide(180)),1);
});
