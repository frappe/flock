import {start} from '../../packages/server/dist/index.js';
const app=await start({
  port:Number(process.env.SERVER_PORT),
  rtcPort:Number(process.env.RTC_PORT),
  workerCount:Number(process.env.SHARDED_WORKERS??2),
  roomWorkerParticipantLimit:2,
  testParticipantLimit:8,
  testFaults:true,
});
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>void app.close().then(()=>process.exit(0)));
