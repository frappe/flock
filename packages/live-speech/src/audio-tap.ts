import {spawn,type ChildProcess} from 'node:child_process';
import {createSocket} from 'node:dgram';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const pdeathsigExec = (() => {
  const built = fileURLToPath(new URL('./pdeathsig-exec', import.meta.url));
  return existsSync(built) ? built : fileURLToPath(new URL('../dist/pdeathsig-exec', import.meta.url));
})();
export type PcmFrame={pcm:Buffer;sample:number;rate:24000};
type Sink={write:(frame:PcmFrame)=>Promise<void>|void;failed:()=>void;queue:PcmFrame[];bytes:number;busy:boolean;active:boolean};
/** One decode per Producer. Each subscriber owns a bounded queue; a slow sink
 * detaches visibly without blocking decode or other sinks. Sample positions are
 * relative to this tap, independent of recognition-response arrival time. */
export class AudioTap {
 private static active=0;
 readonly startedAt=performance.timeOrigin+performance.now();
 private socket?:ReturnType<typeof createSocket>;
 private port?:number;
 private decoder?:ChildProcess;
 private sinks=new Set<Sink>();
 private stopped=false;
 private released=false;
 private sample=0;
 private tail=Buffer.alloc(0);
 private finish!:()=>void;
 readonly done=new Promise<void>(resolve=>{this.finish=resolve;});
 private constructor(){}
 static async open(payloadType:number,failure:()=>void,signal?:AbortSignal,options?:{ffmpeg:string;lowLatency:boolean}){
  if(AudioTap.active>=32)throw Error('Decoder capacity reached');
  if(!Number.isInteger(payloadType)||payloadType<0||payloadType>127)throw Error('Invalid RTP payload type');
  const tap=new AudioTap();AudioTap.active++;
  const check=()=>{if(signal?.aborted)throw Error('Audio tap cancelled');};
  try{
   check();
   const probe=createSocket('udp4');
   tap.port=await new Promise<number>((resolve,reject)=>{
    probe.once('error',error=>{probe.close();reject(error);});
    probe.bind(0,'127.0.0.1',()=>{const port=probe.address().port;probe.close(()=>resolve(port));});
   });
   check();
   const sdp=`v=0\no=- 0 0 IN IP4 127.0.0.1\ns=audio\nc=IN IP4 127.0.0.1\nt=0 0\nm=audio ${tap.port} RTP/AVP ${payloadType}\na=rtpmap:${payloadType} opus/48000/2\n`;
   check();
   // Linux terminates the decoder if the worker dies, including SIGKILL.
   // Check the parent after installing the signal to cover a crash during spawn.
   const child=tap.decoder=spawn(pdeathsigExec,[String(process.pid),options?.ffmpeg??process.env.FFMPEG_PATH??'ffmpeg',
    '-nostdin','-loglevel','error','-protocol_whitelist','pipe,udp,rtp','-listen_timeout','-1',
    ...(options?.lowLatency?['-probesize','32','-analyzeduration','0']:[]),
    '-f','sdp','-i','pipe:0',...(options?.lowLatency?['-flush_packets','1']:[]),'-f','s16le','-ar','24000','-ac','1','pipe:1'],{stdio:['pipe','pipe','ignore']});
   const failed=()=>{if(!tap.stopped){failure();void tap.close();}};
   child.stdin!.on('error',failed);
   child.stdin!.end(sdp);
   child.once('error',failed);
   child.once('exit',failed);
   child.stdout!.on('data',(chunk:Buffer)=>tap.decoded(chunk));
   tap.socket=createSocket('udp4');
   tap.socket.on('error',failed);
   const stop=()=>void tap.close();
   signal?.addEventListener('abort',stop,{once:true});
   void tap.done.then(()=>signal?.removeEventListener('abort',stop));
   return tap;
  }catch(error){await tap.close();throw error;}
 }
 packet(rtp:Buffer){
  if(this.stopped||!this.socket||this.socket.getSendQueueSize()>96000)return;
  this.socket.send(rtp,this.port,'127.0.0.1');
 }
 subscribe(write:Sink['write'],failed:()=>void){
  if(this.stopped)throw Error('Audio tap closed');
  const sink:Sink={write,failed,queue:[],bytes:0,busy:false,active:true};this.sinks.add(sink);
  return()=>{sink.active=false;sink.queue=[];sink.bytes=0;this.sinks.delete(sink);};
 }
 private decoded(chunk:Buffer){
  if(this.stopped)return;
  this.tail=Buffer.concat([this.tail,chunk]);
  while(this.tail.length>=4800){
   const frame={pcm:Buffer.from(this.tail.subarray(0,4800)),sample:this.sample,rate:24000 as const};this.sample+=2400;this.tail=this.tail.subarray(4800);
   for(const sink of this.sinks){
    if(sink.bytes+4800>96000){sink.active=false;sink.queue=[];sink.bytes=0;this.sinks.delete(sink);sink.failed();continue;}
    sink.queue.push(frame);sink.bytes+=4800;void this.drain(sink);
   }
  }
 }
 private async drain(sink:Sink){
  if(sink.busy)return;sink.busy=true;
  try{while(sink.active&&sink.queue.length){const frame=sink.queue.shift()!;await sink.write(frame);sink.bytes-=frame.pcm.length;}}
  catch{sink.active=false;this.sinks.delete(sink);sink.queue=[];sink.failed();}
  finally{sink.busy=false;}
 }
 async close(){
  if(this.stopped)return this.done;
  this.stopped=true;this.socket?.close();
  for(const sink of this.sinks){sink.active=false;sink.queue=[];}this.sinks.clear();this.tail=Buffer.alloc(0);
  const child=this.decoder;
  if(child&&child.exitCode===null&&child.signalCode===null){await new Promise<void>(resolve=>{const kill=setTimeout(()=>child.kill('SIGKILL'),1000);child.once('close',()=>{clearTimeout(kill);resolve();});child.kill('SIGTERM');});}
  if(!this.released){this.released=true;AudioTap.active--;}
  this.finish();
 }
}
