import type {SpeechDetector} from './speech-detector.js';
export class SpeechGate {
 private active=false;
 private stopped=false;
 private pre:Buffer[]=[];
 private tail=0;
 private bytes=0;
 private last=0;
 private generation=0;
 constructor(private detector:SpeechDetector,private send:(pcm:Buffer)=>boolean,private commit:(silent:number)=>void){}
 async write(pcm:Buffer){
  if(this.stopped)return;
  const generation=this.generation;
  const decision=await this.detector.detect(pcm);
  if(this.stopped||generation!==this.generation)return;
  this.last=performance.now();
  if(decision.speech){
   if(!this.active){this.active=true;for(const frame of this.pre)this.forward(frame);this.pre=[];}
   this.tail=0;this.forward(pcm);
  }else if(this.active){this.forward(pcm);this.tail+=pcm.length;if(this.tail>=28800)this.finalize();}
  else{this.pre.push(Buffer.from(pcm));if(this.pre.length>3)this.pre.shift();}
 }
 private forward(pcm:Buffer){
  if(this.bytes+pcm.length>2880000){this.finalize();this.active=true;}
  if(this.send(pcm))this.bytes+=pcm.length;
 }
 idle(now=performance.now()){if(this.active&&now-this.last>=1200)this.finalize();}
 private finalize(){if(this.bytes)this.commit(this.tail);this.bytes=0;this.tail=0;this.active=false;this.pre=[];this.detector.reset();}
 close(){if(this.stopped)return;this.generation++;this.stopped=true;this.finalize();}
}
