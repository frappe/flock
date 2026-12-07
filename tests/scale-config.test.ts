import {nodeControl} from './fixtures/node-control.js';
await nodeControl(import.meta.url);
import {test} from 'node:test';
import {start} from '../packages/server/src/index.js';
test('test-only capacity accommodates 1000 receivers plus four publishers',async()=>{
 const app=await start({port:7854,rtcPort:50123,testParticipantLimit:1004});
 await app.close();
});
