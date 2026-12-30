import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {captionConfig,draftInterval} from '../packages/live-speech/src/config.js';
test('caption configuration is optional and requires paired URL/key-file configuration',()=>{
 assert.equal(captionConfig({}),undefined);assert.throws(()=>captionConfig({STT_URL:'http://localhost'}));
 assert.throws(()=>captionConfig({STT_URL:'http://inline:credential@localhost',STT_API_KEY_FILE:'/does-not-exist'}),/Invalid STT_URL/);
});
test('caption configuration keeps a path prefix, defaults the model and reads a rotated key',()=>{
 const dir=mkdtempSync(join(tmpdir(),'flock-caption-config-'));
 try{
  const path=join(dir,'key');
  writeFileSync(path,'first\n',{mode:0o600});
  const env={STT_API_KEY_FILE:path};
  const server=captionConfig({...env,STT_URL:'https://gateway.example/openai/v1/'})!;
  assert.equal(server.url,'https://gateway.example/openai/v1');
  assert.deepEqual([server.phrases,server.model],[true,'morph/transcribe']);
  assert.equal(server.language,undefined);
  assert.equal(server.key(),'first');
  writeFileSync(path,'second');
  assert.equal(server.key(),'second');
  assert.equal(captionConfig({...env,STT_URL:'http://127.0.0.1:1234'})?.url,'http://127.0.0.1:1234/v1');
  const chosen=captionConfig({...env,STT_URL:'http://127.0.0.1:1234',STT_MODEL:'other/live',STT_LANGUAGE:'en-US',FLOCK_CAPTION_MODE:'live'});
  assert.deepEqual([chosen?.model,chosen?.language],['other/live','en-US']);
  assert.equal(chosen?.phrases,false);
  const phrases=captionConfig({...env,STT_URL:'http://127.0.0.1:1234',STT_MODEL:'other/live',STT_LANGUAGE:'en-US',FLOCK_CAPTION_MODE:''});
  assert.deepEqual([phrases?.phrases,phrases?.model,phrases?.language],[true,'morph/transcribe','en']);
  const prompted=(more:NodeJS.ProcessEnv)=>captionConfig({...env,STT_URL:'http://127.0.0.1:1234',...more})?.prompt;
  assert.match(prompted({})??'',/meeting/);
  assert.match(prompted({FLOCK_CAPTION_PROMPT:''})??'',/meeting/);
  for(const more of [{STT_LANGUAGE:'fr'},{STT_BATCH_MODEL:'other/batch'},{FLOCK_CAPTION_PROMPT:'none'},{FLOCK_CAPTION_MODE:'live'}])assert.equal(prompted(more),undefined);
  assert.equal(prompted({STT_LANGUAGE:'fr',FLOCK_CAPTION_PROMPT:' Un exemple. '}),'Un exemple.');
  assert.throws(()=>captionConfig({...env,STT_URL:'http://127.0.0.1:1234',FLOCK_CAPTION_MODE:'phrase'}),/FLOCK_CAPTION_MODE/);
  writeFileSync(path,'');
  assert.throws(()=>captionConfig({...env,STT_URL:'http://127.0.0.1:1234'}),/Invalid caption key file/);
 }finally{rmSync(dir,{recursive:true});}
});
test('unfinished phrases are shown every second and a half unless that is changed or turned off',()=>{
 const drafts=(value?:string)=>draftInterval({FLOCK_CAPTION_DRAFT_MS:value});
 assert.deepEqual([undefined,'','oops','-1','800','0'].map(drafts),[1500,1500,1500,1500,800,0]);
});
