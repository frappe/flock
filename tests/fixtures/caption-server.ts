import {createServer} from 'node:http';
import {WebSocketServer} from 'ws';
import {decodeRawData} from '../../packages/server/src/ws-data.js';

export async function captionStandIn(port=0){
 const audio={samples:0,commits:0,connections:0};
 const uploads:{seconds:number;body:string}[]=[],answers:({status?:number;text?:string;wait?:number})[]=[];
 const hints:unknown[]=[];
 let mode:'ready'|'capacity'|'disconnect'|'slow'='ready';
 let counter=0;
 const server=createServer((request,response)=>{
  if(request.url==='/v1/audio/transcriptions'&&request.headers.authorization==='Bearer local-caption-fixture'){
   const parts:Buffer[]=[];
   request.on('data',(part:Buffer)=>parts.push(part)).on('end',()=>{
    const body=Buffer.concat(parts),{status=200,text='The morning train leaves at seven.',wait=0}=answers.shift()??{};
    uploads.push({seconds:body.readUInt32LE(body.indexOf('data',body.indexOf('WAVEfmt '))+4)/48000,body:body.toString('latin1')});
    setTimeout(()=>response.writeHead(status).end(JSON.stringify({text})),wait);
   });
   return;
  }
  const known=request.url==='/v1/models'&&request.headers.authorization==='Bearer local-caption-fixture';
  if(!known||mode==='disconnect'){response.writeHead(known?503:404).end();return;}
  response.end(JSON.stringify({data:[{id:'morph/transcribe-live'},{id:'morph/transcribe'}]}));
 });
 const sockets=new WebSocketServer({noServer:true});
 server.on('upgrade',(request,socket,head)=>{
  if(request.url!=='/v1/realtime?intent=transcription&model=morph%2Ftranscribe-live'||request.headers.authorization!=='Bearer local-caption-fixture'){
   socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return;
  }
  if(mode==='capacity'){
   socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');return;
  }
  if(mode==='disconnect'){
   socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');return;
  }
  sockets.handleUpgrade(request,socket,head,ws=>sockets.emit('connection',ws));
 });
 sockets.on('connection',socket=>{
  audio.connections++;
  let item='item-'+(++counter),started=false;
  type CaptionServerEvent={type:string;item_id?:string;delta?:string;transcript?:string};
  const send=(event:CaptionServerEvent)=>socket.send(JSON.stringify(event));
  send({type:'session.created'});
  socket.on('message',raw=>{
   const event=JSON.parse(decodeRawData(raw));
   if(event.type==='session.update'){
    hints.push(event.session.audio.input.transcription);
    send({type:'session.updated'});
    if(mode==='slow')socket.pause();
   }
   if(event.type==='input_audio_buffer.append'){
    audio.samples+=Buffer.from(event.audio,'base64').length/2;
    if(!started){
     started=true;
     send({type:'conversation.item.input_audio_transcription.delta',item_id:item,delta:'The morning train'});
    }
   }
   if(event.type==='input_audio_buffer.commit'){
    audio.commits++;
    send({type:'input_audio_buffer.committed',item_id:item});
    send({type:'conversation.item.input_audio_transcription.completed',item_id:item,transcript:'The morning train leaves at seven.'});
    item='item-'+(++counter);started=false;
   }
  });
 });
 await new Promise<void>(resolve=>server.listen(port,'127.0.0.1',resolve));
 return {
  url:'http://127.0.0.1:'+(server.address() as {port:number}).port,
  audio,hints,uploads,answers,active:()=>sockets.clients.size,
  mode(value:typeof mode){
   mode=value;
   if(value==='disconnect')for(const socket of sockets.clients)socket.terminate();
  },
  close:()=>new Promise<void>(resolve=>{
   for(const socket of sockets.clients)socket.terminate();
   sockets.close(()=>server.close(()=>resolve()));
  }),
 };
}
