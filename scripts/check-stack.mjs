const checks=[
 {endpoint:`http://127.0.0.1:${process.env.SERVER_PORT??7880}/health`,valid:data=>data.status==='ok'&&data.turnAvailable!==false&&data.protocol===1&&Array.isArray(data.workers)&&data.workers.length>0&&data.workers.every(w=>w.available===true)},
 {endpoint:`http://127.0.0.1:${process.env.DEMO_PORT??7881}/config`,valid:data=>typeof data.signaling==='string'&&data.signaling.length>0},
];
for(const {endpoint,valid} of checks){
 try{
  const response=await fetch(endpoint,{signal:AbortSignal.timeout(3000)});
  if(!response.ok)throw Error(`HTTP ${response.status}`);
  const data=await response.json();
  if(data.metering?.cursors?.full)throw Error('Metering source cursor budget exhausted; size FLOCK_METERING_MAX_CURSORS without removing source high-water marks');
  if(data.metering?.rejected){const r=data.metering.rejected;throw Error(`Metering FIFO head ${r.id} rejected: ${r.code}; rejected for ${r.ageSeconds}s; window ended ${r.windowAgeSeconds??'unknown'}s ago; review exact payload under decision 0011, then run ${r.quarantineCommand}`);}
  if(!valid(data))throw Error('invalid or degraded response');
 }catch(error){
  console.error(`Browser gate refused: stack unhealthy at ${endpoint}: ${error instanceof Error ? error.message : String(error)}; run ./scripts/dev.sh start and verify health`);
  process.exitCode=1;break;
 }
}
