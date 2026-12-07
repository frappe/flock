import {writeFileSync} from 'node:fs'
import {expect, type Page} from '@playwright/test'

export function writeTone(path: string) {
 const rate=48000, seconds=8, samples=rate*seconds;
 const wav=Buffer.alloc(44+samples*2);
 wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
 wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
 wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*2,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
 wav.write('data',36);wav.writeUInt32LE(samples*2,40);
 for(let i=0;i<samples;i++)wav.writeInt16LE(Math.round(8000*Math.sin(2*Math.PI*440*i/rate)),44+i*2);
 writeFileSync(path,wav,{mode:0o600});
}

export async function expectRemoteAudio(page: Page, count: 0 | 1, timeout = 5000) {
 await expect.poll(() => page.locator('audio').evaluateAll((elements: HTMLAudioElement[]) =>
  elements.flatMap(element => !element.muted ? [
   (element.srcObject as MediaStream | null)?.getAudioTracks().some(track => track.readyState === 'live') ?? false
  ] : [])
 ), {timeout}).toEqual(count ? [true] : []);
}

export async function checkDecodedAudio(page: Page) {
 await expectRemoteAudio(page, 1);
 const result=await page.locator('audio').evaluateAll(async elements=>{
  const element=elements.find(e=>!(e as HTMLAudioElement).muted) as HTMLAudioElement;
  if(!element)throw Error('Remote audio absent');
  if(element.paused||element.muted||element.volume===0)throw Error('Remote audio playback blocked');
  const context=new AudioContext();
  const input=context.createMediaStreamSource(element.srcObject as MediaStream), analyser=context.createAnalyser();
  analyser.fftSize=8192;input.connect(analyser);
  await context.resume();
  try {
   const samples=new Float32Array(analyser.fftSize), spectrum=new Float32Array(analyser.frequencyBinCount);
   let warmupMs=0;
   for(;warmupMs<2000;warmupMs+=100){
    await new Promise(r=>setTimeout(r,100));
    analyser.getFloatTimeDomainData(samples);analyser.getFloatFrequencyData(spectrum);
    const rms=Math.sqrt(samples.reduce((sum,v)=>sum+v*v,0)/samples.length);
    let peak=1;for(let bin=2;bin<spectrum.length;bin++)if(spectrum[bin]>spectrum[peak])peak=bin;
    if(rms>0.005&&Math.abs(peak*context.sampleRate/analyser.fftSize-440)<25)break;
   }
   const rows=[];
   for(let i=0;i<10;i++){
    await new Promise(r=>setTimeout(r,100));
    analyser.getFloatTimeDomainData(samples);analyser.getFloatFrequencyData(spectrum);
    const rms=Math.sqrt(samples.reduce((sum,v)=>sum+v*v,0)/samples.length);
    let peak=1;for(let bin=2;bin<spectrum.length;bin++)if(spectrum[bin]>spectrum[peak])peak=bin;
    rows.push({rms,hz:peak*context.sampleRate/analyser.fftSize});
   }
   return {sampleRate:context.sampleRate,warmupMs,rows};
  } finally {input.disconnect();analyser.disconnect();await context.close();}
 });
 expect(result.rows.filter(row=>row.rms>0.005&&Math.abs(row.hz-440)<25).length,JSON.stringify(result)).toBeGreaterThanOrEqual(8);
 return result;
}

export async function checkMovingVideo(page: Page) {
 await page.bringToFront();
 await expect.poll(()=>page.locator('video').evaluateAll((els:HTMLVideoElement[])=>els.filter(el=>!el.muted&&el.videoWidth>0&&!el.paused).length),{timeout:15000}).toBe(1);
 const result=await page.evaluate(async()=>{
  const element=[...document.querySelectorAll('video')].find(el=>!el.muted)!;
  const canvas=document.createElement('canvas');canvas.width=160;canvas.height=120;
  const context=canvas.getContext('2d',{willReadFrequently:true})!;
  const before=element.getVideoPlaybackQuality().totalVideoFrames;
  const initialTrack=(element.srcObject as MediaStream)?.getVideoTracks()[0];
  let presented=0,callback=0;
  type FrameWatcher = {frame: VideoFrameRequestCallback};
  const watcher: FrameWatcher = {frame: () => {}};
  watcher.frame=()=>{presented++;callback=element.requestVideoFrameCallback(watcher.frame);};
  callback=element.requestVideoFrameCallback(watcher.frame);
  const hashes:number[]=[],ranges:number[]=[];
  for(let i=0;i<8;i++){
   await new Promise(r=>setTimeout(r,250));
   context.drawImage(element,0,0,160,120);
   const pixels=context.getImageData(0,0,160,120).data;
   let hash=2166136261,min=255,max=0;
   for(let p=0;p<pixels.length;p+=4){hash=Math.imul(hash^pixels[p],16777619);min=Math.min(min,pixels[p]);max=Math.max(max,pixels[p]);}
   hashes.push(hash>>>0);ranges.push(max-min);
  }
  element.cancelVideoFrameCallback(callback);
  return {width:element.videoWidth,height:element.videoHeight,frames:presented,
   cumulativeFramesDelta:element.getVideoPlaybackQuality().totalVideoFrames-before,
   sourceChanged:initialTrack!==(element.srcObject as MediaStream)?.getVideoTracks()[0],
   uniqueFrames:new Set(hashes).size,minRange:Math.min(...ranges)};
 });
 expect(result.frames,JSON.stringify(result)).toBeGreaterThan(10);
 expect(result.uniqueFrames).toBeGreaterThanOrEqual(4);
 expect(result.minRange).toBeGreaterThan(30);
 return result;
}
