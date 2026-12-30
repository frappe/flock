type Picture={videoWidth:number;videoHeight:number};

const SMALLEST=180;
const STRETCH=1.11;
const PATIENCE=10;

export class CameraLayer {
 private short=0;
 private extra=0;

 choose(width:number,height:number,picture?:Picture):number{
  const {videoWidth=0,videoHeight=0}=picture??{};
  const ratio=videoWidth&&videoHeight?videoWidth/videoHeight:16/9;
  const shown=Math.min(width,height,width/ratio,height*ratio);
  const wanted=[0,1].find(layer=>shown<=(SMALLEST<<layer)*STRETCH)??2;
  const received=Math.min(videoWidth,videoHeight);
  this.short=received&&received<(SMALLEST<<wanted)*0.75?this.short+1:0;
  if(this.short>=PATIENCE){this.extra++;this.short=0;}
  return Math.min(2,wanted+this.extra);
 }
}
