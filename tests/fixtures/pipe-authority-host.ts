import {bootMs,deadlines,streamDeadlines,createAuthorityWorker} from '../../packages/server/src/authority/native.js';
import {AuthoritySupervisor} from '../../packages/server/src/authority/supervisor.js';
import {once} from 'node:events';
const supervisor=await AuthoritySupervisor.start();
const workers=await Promise.all([createAuthorityWorker({},supervisor),createAuthorityWorker({},supervisor)]);
async function close(){
 await Promise.all(workers.map(async worker=>{
  if(worker.subprocessClosed)return;
  const stopped=once(worker,'subprocessclose');worker.close();await stopped;
 }));
 await supervisor.close();
}
const routers=await Promise.all(workers.map(w=>w.createRouter({mediaCodecs:[{kind:'audio',mimeType:'audio/opus',clockRate:48000,channels:2}]})));
const transports=await Promise.all([routers[0],routers[0],routers[1],routers[1]].map(r=>r.createPipeTransport({listenInfo:{protocol:'udp',ip:'127.0.0.1'}})));
const [input,source,destination,output]=transports;
await source.connect({ip:'127.0.0.1',port:destination.tuple.localPort});
await destination.connect({ip:'127.0.0.1',port:source.tuple.localPort});
let streams:any[]=[];
let unaffected:any[]=[];
process.on('message',async (message:any)=>{
 try {
  if(message.op==='connect'){
   await input.connect({ip:'127.0.0.1',port:message.sender});
   await output.connect({ip:'127.0.0.1',port:message.sink});
   const create=async(ssrc:number)=>{
    const producer=await input.produce({kind:'audio',rtpParameters:{codecs:[{mimeType:'audio/opus',payloadType:111,clockRate:48000,channels:2}],encodings:[{ssrc}]}});
    const consumer=await source.consume({producerId:producer.id});
    const remote=await destination.produce({id:producer.id,kind:'audio',rtpParameters:consumer.rtpParameters});
    const endpoint=await output.consume({producerId:remote.id});
    return [producer,consumer,remote,endpoint];
   };
   streams=await create(12345);unaffected=await create(23456);
   process.send!({ok:true,ssrcs:[streams[3],unaffected[3]].map(c=>c.rtpParameters.encodings[0].ssrc)});return;
  }else if(message.op==='arm'){
   const now=bootMs();
   for(let i=0;i<4;i++){
    const expiry=now+message.duration;
    await deadlines(transports[i],message.target===`transport-${i}`&&message.bound==='authority'?expiry:now+20000,message.target===`transport-${i}`&&message.bound==='lease'?expiry:now+20000);
    await streamDeadlines(transports[i],streams[i].id,
     message.target===`stream-${i}`&&message.bound==='authority'?expiry:now+20000,
     message.target===`stream-${i}`&&message.bound==='sourceLease'?expiry:now+20000,
     message.target===`stream-${i}`&&message.bound==='destinationLease'?expiry:now+20000);
    await streamDeadlines(transports[i],unaffected[i].id,now+20000,now+20000,now+20000);
   }
   process.send!({ok:true,deadline:now+message.duration});return;
  }else if(message.op==='renew'){
   const i=Number(message.target.split('-')[1]),now=bootMs();
   if(message.target.startsWith('transport'))await deadlines(transports[i],now+10000,now+10000);
   else await streamDeadlines(transports[i],streams[i].id,now+10000,now+10000,now+10000);
  }else if(message.op==='close'){
   await close();process.disconnect();return;
  }
  process.send!({ok:true});
 }catch(error){process.send!({ok:false,error:String(error)});}
});
process.on('disconnect',()=>{void close();});
process.send!({ready:true,port:input.tuple.localPort,workerPids:workers.map(w=>w.pid)});
