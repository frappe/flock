import {setTimeout as delay} from 'node:timers/promises';
const began=Date.now();
for(;;){
 const response=await fetch(`http://127.0.0.1:${process.env.SERVER_PORT??7880}/health`,{signal:AbortSignal.timeout(3000)});
 if(!response.ok)throw Error(`Metering health HTTP ${response.status}`);
 const {metering}=await response.json();
 if(!metering||!Number.isSafeInteger(metering.pending))throw Error('Metering health unavailable');
 if(metering.rejected)throw Error(`Rejected FIFO head ${metering.rejected.id}: ${metering.rejected.code}; observed rejection age ${metering.rejected.ageSeconds}s; window age ${metering.rejected.windowAgeSeconds??'unknown'}s; review decision 0011, then ${metering.rejected.quarantineCommand}`);
 console.log('METERING_DRAIN',JSON.stringify({pending:metering.pending,deferred:metering.deferred??0,elapsedSeconds:Math.round((Date.now()-began)/1000)}));
 if(metering.pending===0 && !(metering.deferred??0))break;
 if(Date.now()-began>2*60*60*1000)throw Error('Metering has not caught up in two hours; retained every pending payload');
 await delay(15000);
}
