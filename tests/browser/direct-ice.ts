import type {BrowserContext} from '@playwright/test';
export async function directIce(context:BrowserContext){
 await context.addInitScript(()=>{
  const Native=window.RTCPeerConnection;
  (window as any).directIceConfigurations=[];
  const peers:RTCPeerConnection[]=[];
  const events=new WeakMap<RTCPeerConnection,unknown[]>();
  (window as any).directIceDiagnostics=async()=>Promise.all(peers.map(async(pc)=>({
   events:events.get(pc),state:pc.connectionState,ice:pc.iceConnectionState,gathering:pc.iceGatheringState,
   localCandidates:pc.signalingState==='closed'?[]:pc.localDescription?.sdp.split('\r\n').filter(line=>line.startsWith('a=candidate:')),
   remoteCandidates:pc.signalingState==='closed'?[]:pc.remoteDescription?.sdp.split('\r\n').filter(line=>line.startsWith('a=candidate:')),
   stats:await Promise.race([Promise.resolve().then(()=>pc.getStats()).then(report=>[...report.values()].filter(row=>['local-candidate','remote-candidate','candidate-pair','transport'].includes(row.type))),new Promise(r=>setTimeout(()=>r('stats timeout'),1500))]).catch(String),
  })));
  window.RTCPeerConnection=class extends Native {
   constructor(config?:RTCConfiguration){
    super({...config,iceServers:[]});
    peers.push(this);const history:unknown[]=[];events.set(this,history);
    this.addEventListener('icecandidate',e=>history.push({candidate:e.candidate?.candidate??null}));
    for(const event of ['icegatheringstatechange','iceconnectionstatechange','connectionstatechange'])this.addEventListener(event,()=>history.push({event,ice:this.iceConnectionState,gathering:this.iceGatheringState,state:this.connectionState}));
    (window as any).directIceConfigurations.push(this.getConfiguration());
   }
   override setConfiguration(config:RTCConfiguration){super.setConfiguration({...config,iceServers:[]});}
  };
 });
}
