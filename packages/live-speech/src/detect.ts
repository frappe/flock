import {SileroSpeechDetector} from './speech-detector.js';

const FRAME_BYTES=1920;
const detector=await SileroSpeechDetector.create();
let parts:Buffer[]=[],held=0;

async function answer(pcm:Buffer){
 let line='';
 detector.reset();
 for(let at=0;at<pcm.length;at+=FRAME_BYTES){
  const frame=Buffer.alloc(FRAME_BYTES);
  pcm.copy(frame,0,at,at+FRAME_BYTES);
  const {probability=0}=await detector.detect(frame);
  line+=String.fromCodePoint(48+Math.min(9,Math.floor(probability*10)));
 }
 process.stdout.write(line+'\n');
}

for await(const chunk of process.stdin){
 const bytes=Buffer.from(chunk);
 parts.push(bytes);
 held+=bytes.length;
 while(held>=4){
  if(parts[0].length<4)parts=[Buffer.concat(parts)];
  const end=4+parts[0].readUInt32LE(0);
  if(held<end)break;
  const input=Buffer.concat(parts);
  await answer(input.subarray(4,end));
  parts=[input.subarray(end)];
  held-=end;
 }
}
