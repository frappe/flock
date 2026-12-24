import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import sherpa from 'sherpa-onnx-node';
import {Resampler} from './speech-detector.js';
import {speechServer} from './speech-server.js';

const {SPEECH_MODEL_DIR:directory,STT_API_KEY_FILE:keyFile,STT_BATCH_MODEL:model}=process.env;
if(!directory||!keyFile||!model)throw Error('The speech server needs SPEECH_MODEL_DIR, STT_API_KEY_FILE and STT_BATCH_MODEL');
const port=Number(process.env.SPEECH_PORT??8090);
const file=(name:string)=>join(directory,name);
const recognizer=await sherpa.OfflineRecognizer.createAsync({modelConfig:{
 transducer:{encoder:file('encoder.int8.onnx'),decoder:file('decoder.int8.onnx'),joiner:file('joiner.int8.onnx')},
 tokens:file('tokens.txt'),numThreads:1,modelType:'nemo_transducer',
}});
const QUIET=6000;
const resampler=new Resampler();

const server=speechServer({
 model,key:()=>readFileSync(keyFile,'utf8').trim(),
 async recognize(samples){
  resampler.reset();
  const padded=new Float32Array(samples.length+2*QUIET);
  padded.set(samples,QUIET);
  const stream=recognizer.createStream();
  stream.acceptWaveform({samples:resampler.process(padded),sampleRate:16000});
  return (await recognizer.decodeAsync(stream)).text.trim();
 },
});
for(const signal of ['SIGTERM','SIGINT'] as const)process.once(signal,()=>process.exit(0));
server.listen(port,'127.0.0.1',()=>console.log('Speech server worker ready on port '+port));
