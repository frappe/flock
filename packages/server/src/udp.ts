import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec=promisify(execFile);

export function udpBuffer(name:string):number {
 const raw=process.env[name]??String(8*1024*1024);
 if(!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw))||Number(raw)<16384||Number(raw)>1073741824)
  throw new Error(`${name} must be integer bytes between 16384 and 1073741824`);
 return Number(raw);
}

export function udpGrantPolicy(receive:number,send:number){
 const policy=process.env.RTC_UDP_BUFFER_POLICY??'warn';
 if(policy!=='warn'&&policy!=='require')throw Error('RTC_UDP_BUFFER_POLICY must be warn or require');
 return {policy,minimumReceive:receive,minimumSend:send};
}

export async function udpObservation(port:number,requestedReceive:number,requestedSend:number,pid?:number){
 let receive:number|null=null,send:number|null=null,drops:number|null=null;
 try{
  const {stdout}=await exec('ss',[pid===undefined?'-uanm':'-uanmp',`sport = :${port}`],{timeout:1000,maxBuffer:8192});
  const rows=stdout.split(/\n(?=\S)/);
  const row=rows.find(row=>row.includes('skmem:')&&(pid===undefined||row.includes(`pid=${pid},`)));
  const memory=row?.match(/skmem:\(([^)]+)\)/)?.[1];
  if(memory){
   receive=Number(memory.match(/rb(\d+)/)?.[1])||null;
   send=Number(memory.match(/tb(\d+)/)?.[1])||null;
   const d=memory.match(/(?:^|,)d(\d+)/);
   drops=d?Number(d[1]):null;
  }
 }catch{}
 const effectiveReceive=receive===null?null:receive/2;
 const effectiveSend=send===null?null:send/2;
 const grant=effectiveReceive===null||effectiveSend===null?'unavailable':
  effectiveReceive>=requestedReceive&&effectiveSend>=requestedSend?'full':'clamped';
 return {requestedReceive,requestedSend,receive,send,effectiveReceive,effectiveSend,grant,drops,accounting:'linux_doubled',observedAt:Date.now()};
}

export async function verifyUdpGrant(port:number,pid:number,receive:number,send:number,settings:ReturnType<typeof udpGrantPolicy>){
 const observed=await udpObservation(port,receive,send,pid);
 const meetsMinimum=observed.effectiveReceive!==null&&observed.effectiveSend!==null&&
  observed.effectiveReceive>=settings.minimumReceive&&observed.effectiveSend>=settings.minimumSend;
 if(!meetsMinimum){
  const message=`UDP buffer minimum unmet on Worker ${pid} port ${port}: receive ${observed.effectiveReceive??'unavailable'}/${settings.minimumReceive}, send ${observed.effectiveSend??'unavailable'}/${settings.minimumSend} bytes`;
  if(settings.policy==='require')throw Error(message);
  console.warn(message);
 }
 return {...settings,meetsMinimum,observedAt:observed.observedAt,effectiveReceive:observed.effectiveReceive,effectiveSend:observed.effectiveSend};
}
