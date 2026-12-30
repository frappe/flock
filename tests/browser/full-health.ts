import type {WebSocketRoute} from '@playwright/test';

export function askForFullHealthReports(socket:WebSocketRoute,server:WebSocketRoute){
 socket.onMessage(raw=>{
  const message=JSON.parse(String(raw));
  if(message.method==='mediaEvidence')delete message.data?.since;
  server.send(JSON.stringify(message));
 });
}
