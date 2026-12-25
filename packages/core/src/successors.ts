const successors=new WeakMap<MediaStreamTrack,MediaStreamTrack>();
const chromium=()=>typeof navigator!=='undefined'&&/Chrome\/\d/.test(navigator.userAgent);
export const markSuccessor=(old:MediaStreamTrack,next:MediaStreamTrack)=>{successors.set(old,next);};
export const hasSuccessor=(track:MediaStreamTrack)=>chromium()&&successors.has(track);
export function succeedIn(element:HTMLMediaElement,next:MediaStreamTrack):MediaStream|undefined{
 const stream=element.srcObject;
 if(!chromium()||typeof MediaStream==='undefined'||!(stream instanceof MediaStream))return undefined;
 const old=stream.getTracks?.().find(track=>successors.get(track)===next);
 if(!old)return undefined;
 stream.addTrack(next);
 stream.removeTrack(old);
 return stream;
}
