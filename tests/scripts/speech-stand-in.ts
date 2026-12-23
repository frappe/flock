import {captionStandIn} from '../fixtures/caption-server.js';

const {url}=await captionStandIn(Number(process.argv[2]));
console.log('Speech stand-in ready on '+url);
