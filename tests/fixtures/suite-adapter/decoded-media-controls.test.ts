import {test} from 'node:test'
import assert from 'node:assert/strict'
import {chromium} from '@playwright/test'
import {checkDecodedAudio, checkMovingVideo} from './decoded-media.js'

test('decoded-media gates reject silent audio and frozen video',async()=>{
 const browser=await chromium.launch({headless:true,args:['--autoplay-policy=no-user-gesture-required']});
 try {
  const page=await browser.newPage();
  await page.setContent('<audio autoplay></audio><video autoplay playsinline></video>');
  await page.evaluate(async()=>{
   const context=new AudioContext(), oscillator=context.createOscillator(), gain=context.createGain();
   const output=context.createMediaStreamDestination();
   gain.gain.value=0;oscillator.connect(gain);gain.connect(output);oscillator.start();await context.resume();
   const audio=document.querySelector('audio')!;audio.srcObject=output.stream;await audio.play();
   const canvas=document.createElement('canvas');canvas.width=320;canvas.height=240;
   const painter=canvas.getContext('2d')!;painter.fillStyle='white';painter.fillRect(0,0,160,240);
   const stream=canvas.captureStream(0), track=stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
   setInterval(()=>track.requestFrame(),50);
   const video=document.querySelector('video')!;video.srcObject=stream;await video.play();
  });
  await assert.rejects(()=>checkDecodedAudio(page),/toBeGreaterThanOrEqual/);
  await assert.rejects(()=>checkMovingVideo(page),/toBeGreaterThan/);
 } finally {await browser.close();}
});
