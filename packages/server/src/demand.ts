import type {Consumer} from 'mediasoup/types';
import {AuthError} from './auth.js';
export const NOBODY_WATCHING=-1;
export type LayerDemand={producerId:string;spatialLayer:number;temporalLayer:number};
export function forwardedLayers(consumer:Pick<Consumer,'type'|'rtpParameters'>,demand:LayerDemand):LayerDemand{
  const thumbnail=demand.spatialLayer===0&&consumer.type==='svc'&&/^L3T3/i.test(consumer.rtpParameters.encodings?.[0]?.scalabilityMode??'');
  return thumbnail?{...demand,temporalLayer:Math.min(demand.temporalLayer,1)}:demand;
}
export class ReceiverDemand {
  revision=0;
  private video?:Map<string,LayerDemand>;
  private pinList:LayerDemand[]=[];
  constructor(private readonly maxVisible=16){
    if(!Number.isSafeInteger(maxVisible)||maxVisible<1||maxVisible>49)throw new Error('maxVisible must be an integer from 1 to 49');
  }
  replace(revision:number,visible:LayerDemand[],pins:LayerDemand[]=[]){
    if(!Number.isSafeInteger(revision)||revision<1)throw new AuthError('invalid_demand','Positive revision required');
    if(revision<=this.revision)return false;
    if(!Array.isArray(visible)||visible.length>this.maxVisible||!Array.isArray(pins)||pins.length>49)throw new AuthError('invalid_demand',`Visible limit ${this.maxVisible}, pin limit 49`);
    const next=new Map<string,LayerDemand>();
    const dedupedPins=new Map<string,LayerDemand>();
    for(const d of visible){
      if(!d||typeof d.producerId!=='string'||!Number.isInteger(d.spatialLayer)||d.spatialLayer<0||d.spatialLayer>2||!Number.isInteger(d.temporalLayer)||d.temporalLayer<0||d.temporalLayer>2)throw new AuthError('invalid_demand','Invalid layer');
      const old=next.get(d.producerId);
      next.set(d.producerId,{...d,spatialLayer:Math.max(old?.spatialLayer??0,d.spatialLayer),temporalLayer:Math.max(old?.temporalLayer??0,d.temporalLayer)});
    }
    for(const d of pins){
      if(!d||typeof d.producerId!=='string'||!Number.isInteger(d.spatialLayer)||d.spatialLayer<0||d.spatialLayer>2||!Number.isInteger(d.temporalLayer)||d.temporalLayer<0||d.temporalLayer>2)throw new AuthError('invalid_demand','Invalid layer');
      const prevPin=dedupedPins.get(d.producerId);
      const mergedPin:LayerDemand={producerId:d.producerId,spatialLayer:Math.max(prevPin?.spatialLayer??0,d.spatialLayer),temporalLayer:Math.max(prevPin?.temporalLayer??0,d.temporalLayer)};
      dedupedPins.set(d.producerId,mergedPin);
      const old=next.get(d.producerId);
      next.set(d.producerId,{...mergedPin,spatialLayer:Math.max(old?.spatialLayer??0,mergedPin.spatialLayer),temporalLayer:Math.max(old?.temporalLayer??0,mergedPin.temporalLayer)});
    }
    this.video=next;this.pinList=[...dedupedPins.values()];this.revision=revision;return true;
  }
  pins():readonly LayerDemand[]{return this.pinList;}
  explicit():ReadonlyMap<string,LayerDemand>|undefined{return this.video;}
  trimCameras(limit:number,isScreen:(producerId:string)=>boolean){
    if(!this.video)return;
    let cameras=0;
    for(const id of this.video.keys()){
      if(isScreen(id))continue;
      if(++cameras>limit)this.video.delete(id);
    }
    this.pinList=this.pinList.filter(p=>this.video!.has(p.producerId));
  }
  requests(defaults:()=>string[]):Iterable<Readonly<LayerDemand>>{
    return this.video?.values()??defaults().slice(0,this.maxVisible).map(producerId=>({producerId,spatialLayer:2,temporalLayer:2}));
  }
  layer(id:string){return this.video?.get(id);}
  allows(id:string,kind:string,defaults:()=>string[]){return kind==='audio'||(this.video?this.video.has(id):defaults().slice(0,this.maxVisible).includes(id));}
}
export class PublisherDemand {
  private sources=new Map<string,{layer:number;revision:number;timer?:NodeJS.Timeout;target:number}>();
  update(id:string,layer:number,emit:(revision:number,layer:number)=>void){
    let state=this.sources.get(id);
    if(!state){state={layer:2,revision:0,target:2};this.sources.set(id,state);emit(++state.revision,2);}
    if(state.target===layer)return;
    state.target=layer;clearTimeout(state.timer);
    const current=state;
    const apply=()=>{if(this.sources.get(id)!==current)return;current.layer=layer;emit(++current.revision,layer);};
    if(layer>=state.layer)apply();else{state.timer=setTimeout(apply,3000);state.timer.unref();}
  }
  paused(id:string){return this.sources.get(id)?.layer===NOBODY_WATCHING;}
  remove(id:string){clearTimeout(this.sources.get(id)?.timer);this.sources.delete(id);}
  close(){for(const id of this.sources.keys())this.remove(id);}
}
