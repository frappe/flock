export type SpokenPhrase={from:number;to:number;ended:boolean;text:string};
type Pending={start:number;end:number;fill:(text:string)=>void};
type Speaker={since:number;phrases:SpokenPhrase[];last?:SpokenPhrase;pending:Pending[];lost:number;filled:number};

const TAIL_MS=400;
const LEAD_MS=500;
const ANSWERED_MS=30_000;

export class CaptionedSources {
 private speakers=new Map<string,Speaker>();
 private began?:number;

 begin(now=performance.now()){
  this.end();
  this.began=now;
 }

 end(){
  this.began=undefined;
  for(const speaker of this.speakers.values()){
   speaker.phrases=[];
   speaker.last=undefined;
   speaker.pending=[];
   speaker.lost=speaker.filled=0;
  }
 }

 listening(id:string,ready:boolean,now=performance.now()){
  if(!ready)this.speakers.delete(id);
  else if(!this.speakers.has(id))this.speakers.set(id,{since:now,phrases:[],pending:[],lost:0,filled:0});
 }

 phrase(id:string,phrase:SpokenPhrase){
  const speaker=this.speakers.get(id);
  if(!speaker||this.began===undefined)return;
  speaker.phrases.push(phrase);
  speaker.last=phrase;
  this.settle(speaker,phrase.to);
  if(!speaker.pending.length)speaker.phrases=speaker.phrases.filter(p=>p.to>phrase.to-ANSWERED_MS);
 }

 source(id:string,source:Pending){
  const speaker=this.speakers.get(id);
  if(!speaker||this.began===undefined||speaker.since>source.start)return;
  speaker.pending.push(source);
  this.settle(speaker,source.end);
 }

 tick(now=performance.now()){
  for(const speaker of this.speakers.values())this.settle(speaker,now);
 }

 private settle(speaker:Speaker,now:number){
  for(let source=speaker.pending[0];source;source=speaker.pending[0]){
   const {start,end,fill}=source,{last}=speaker;
   const answered=last&&(last.to>=end||(last.ended&&last.to>=end-TAIL_MS));
   if(!answered&&now<end+ANSWERED_MS)return;
   speaker.pending.shift();
   const own=speaker.phrases.filter(phrase=>phrase.from<end&&phrase.to>start);
   speaker.phrases=speaker.phrases.filter(phrase=>phrase.from>=end);
   const until=Math.max(0,...own.map(phrase=>phrase.to));
   const early=Math.max(start-LEAD_MS,this.began??Infinity);
   const text=own.map(phrase=>phrase.text).filter(Boolean).join(' ');
   if(speaker.lost<=start&&own.every(phrase=>phrase.from>=early)&&(text||speaker.filled>start)){
    speaker.filled=Math.max(speaker.filled,until);
    fill(text);
   }else speaker.lost=Math.max(speaker.lost,until);
  }
 }
}
