import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {promisify} from 'node:util';

const exec=promisify(execFile);

type SocketMemory={inode:string|null;receive:number|null;send:number|null;drops:number|null};
const sockets=new Map<number,SocketMemory>();
const misses=new Map<number,number>();
const missRetryMs=30_000;
const dropsTtlMs=250;
let batch:{ports:Set<number>;done:Promise<Map<number,SocketMemory>>}|undefined;
let dropsTable:{at:number;rows:Promise<Map<string,number>>}|undefined;

function parseSs(stdout:string,pid?:number){
 const found=new Map<number,SocketMemory>();
 for(const row of stdout.split(/\n(?=\S)/)){
  const memory=row.match(/skmem:\(([^)]+)\)/)?.[1];
  if(!memory||(pid!==undefined&&!row.includes(`pid=${pid},`)))continue;
  const local=row.trim().split(/\s+/)[3]??'';
  const port=Number(local.slice(local.lastIndexOf(':')+1));
  if(!Number.isInteger(port)||found.has(port))continue;
  const d=memory.match(/(?:^|,)d(\d+)/);
  found.set(port,{
   inode:row.match(/\bino:(\d+)/)?.[1]??null,
   receive:Number(memory.match(/rb(\d+)/)?.[1])||null,
   send:Number(memory.match(/tb(\d+)/)?.[1])||null,
   drops:d?Number(d[1]):null,
  });
 }
 return found;
}

async function querySs(ports:number[],pid?:number){
 const filter=ports.map(port=>`sport = :${port}`).join(' or ');
 const {stdout}=await exec('ss',[pid===undefined?'-uanme':'-uanmpe',ports.length>1?`( ${filter} )`:filter],{timeout:1000,maxBuffer:16384+4096*ports.length});
 return parseSs(stdout,pid);
}

function discover(port:number){
 if(!batch){
  const ports=new Set<number>();
  batch={ports,done:new Promise<void>(resolve=>setImmediate(resolve)).then(()=>{batch=undefined;return querySs([...ports]);})};
 }
 batch.ports.add(port);
 return batch.done;
}

async function readDrops(){
 const rows=new Map<string,number>();
 for(const file of ['/proc/net/udp','/proc/net/udp6']){
  const text=await readFile(file,'utf8').catch(()=>'');
  for(const line of text.split('\n').slice(1)){
   const fields=line.trim().split(/\s+/);
   if(fields.length>12)rows.set(fields[9],Number(fields[12]));
  }
 }
 return rows;
}

function currentDrops(){
 const now=performance.now();
 if(!dropsTable||now-dropsTable.at>dropsTtlMs)dropsTable={at:now,rows:readDrops()};
 return dropsTable.rows;
}

async function observeSocket(port:number,pid?:number):Promise<SocketMemory|undefined>{
 if(pid!==undefined){
  const memory=(await querySs([port],pid)).get(port);
  if(memory?.inode){sockets.set(port,memory);misses.delete(port);}
  return memory;
 }
 const cached=sockets.get(port);
 if(cached?.inode){
  const drops=(await currentDrops()).get(cached.inode);
  if(drops!==undefined)return {...cached,drops};
  sockets.delete(port);
 }
 const missed=misses.get(port);
 if(missed!==undefined&&performance.now()-missed<missRetryMs)return undefined;
 const memory=(await discover(port).catch(()=>new Map<number,SocketMemory>())).get(port);
 if(memory?.inode){sockets.set(port,memory);misses.delete(port);}
 else misses.set(port,performance.now());
 return memory;
}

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
  const memory=await observeSocket(port,pid);
  if(memory)({receive,send,drops}=memory);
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
