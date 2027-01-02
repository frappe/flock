import {test,expect} from '@playwright/test';

for(const stale of [true,false])test(`example ${stale?'ignores removed-track abort':'reports active-track autoplay refusal'}`,async({page})=>{
 await page.goto('http://127.0.0.1:7894');
 await page.evaluate(async stale=>{
  const call=(window as any).finch;
  const canvas=document.createElement('canvas'),track=canvas.captureStream().getVideoTracks()[0];
  let reject!:(error:DOMException)=>void;
  const original=HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play=function(){return new Promise<void>((_,fail)=>reject=fail);};
  try{
   call.onTrack(track,'owned-playback');
   if(stale){call.onTrackClosed('owned-playback');track.stop();}
   call.onStateChange('joined');
   reject(new DOMException('owned playback rejection',stale?'AbortError':'NotAllowedError'));
   await new Promise(r=>setTimeout(r,0));
  }finally{HTMLMediaElement.prototype.play=original;track.stop();}
 },stale);
 await expect(page.locator('#status')).toHaveText(stale?'joined':'Click the page to enable remote audio');
});
