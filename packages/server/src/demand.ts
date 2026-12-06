import {AuthError} from './auth.js';
export type LayerDemand={producerId:string;spatialLayer:number;temporalLayer:number};
/** Complete receiver intent. Publication IDs are activation identities, never authority.
 * The visible-camera budget is a gateway setting (default 16); pins and recorder
 * scoped demand sit on top of it and screenshares keep their existing treatment. */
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
    for(const d of [...visible,...pins]){
      if(!d||typeof d.producerId!=='string'||!Number.isInteger(d.spatialLayer)||d.spatialLayer<0||d.spatialLayer>2||!Number.isInteger(d.temporalLayer)||d.temporalLayer<0||d.temporalLayer>2)throw new AuthError('invalid_demand','Invalid layer');
      const old=next.get(d.producerId);
      next.set(d.producerId,{...d,spatialLayer:Math.max(old?.spatialLayer??0,d.spatialLayer),temporalLayer:Math.max(old?.temporalLayer??0,d.temporalLayer)});
    }
    this.video=next;this.pinList=pins.map(d=>({...d}));this.revision=revision;return true;
  }
  /** Explicit pins, for shared-stage popularity aggregation. */
  pins():readonly LayerDemand[]{return this.pinList;}
  requests(defaults:()=>string[]):Iterable<Readonly<LayerDemand>>{
    return this.video?.values()??defaults().slice(0,this.maxVisible).map(producerId=>({producerId,spatialLayer:2,temporalLayer:2}));
  }
  layer(id:string){return this.video?.get(id);}
  allows(id:string,kind:string,defaults:()=>string[]){return kind==='audio'||(this.video?this.video.has(id):defaults().slice(0,this.maxVisible).includes(id));}
}
/** Maximum requested layers, with immediate upshift and a cancellable downshift. */
export class PublisherDemand {
  private sources=new Map<string,{layer:number;revision:number;timer?:NodeJS.Timeout;target:number}>();
  update(id:string,layer:number,emit:(revision:number,layer:number)=>void,downshiftMs=3000){
    let state=this.sources.get(id);
    if(!state){state={layer:2,revision:0,target:2};this.sources.set(id,state);emit(++state.revision,2);}
    if(state.target===layer)return;
    state.target=layer;clearTimeout(state.timer);
    const current=state;
    const apply=()=>{if(this.sources.get(id)!==current)return;current.layer=layer;emit(++current.revision,layer);};
    if(layer>=state.layer)apply();else{state.timer=setTimeout(apply,downshiftMs);state.timer.unref();}
  }
  remove(id:string){clearTimeout(this.sources.get(id)?.timer);this.sources.delete(id);}
  close(){for(const id of this.sources.keys())this.remove(id);}
}
