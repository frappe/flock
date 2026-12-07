import {chromium} from 'playwright-core';
import {resolve} from 'node:path';
const server=await chromium.launchServer({
 executablePath:resolve('chrome/chrome-headless-shell'),port:18081,host:'127.0.0.1',headless:true,
 args:['--no-sandbox','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
  '--use-file-for-fake-audio-capture='+resolve('tone.wav')],
});
console.log(server.wsEndpoint());
let closing=false;
async function close(){if(closing)return;closing=true;await server.close();process.exit(0);}
process.stdin.resume();process.stdin.on('end',close);
process.on('SIGTERM',close);process.on('SIGINT',close);
