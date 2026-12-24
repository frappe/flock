declare module 'sherpa-onnx-node' {
 export class OfflineStream {
  acceptWaveform(audio:{samples:Float32Array;sampleRate:number}):void;
 }
 export class OfflineRecognizer {
  static createAsync(config:{
   modelConfig:{transducer:{encoder:string;decoder:string;joiner:string};tokens:string;numThreads:number;modelType:string};
  }):Promise<OfflineRecognizer>;
  createStream():OfflineStream;
  decodeAsync(stream:OfflineStream):Promise<{text:string}>;
 }
}
