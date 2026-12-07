import {server as proxy} from './batch-6-proxy.mjs';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
const direct='http://103.48.90.155:7898',base='http://127.0.0.1:17898',total=Number(process.env.TOTAL??250),publishers=Number(process.env.PUBLISHERS??49);
const room=await(await fetch(base+'/room')).text();
const browser=await chromium.launch({headless:true,args:['--no-sandbox','--use-fake-device-for-media-stream=fps=30','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required',`--unsafely-treat-insecure-origin-as-secure=${base}`]});
const pages=[],spots=[];let child,stats;
const deadline=setTimeout(()=>{console.log('ROW_DEADLINE');process.exitCode=3;void close()},540000);
async function close(){clearTimeout(deadline);clearInterval(stats);child?.kill('SIGTERM');await browser.close();proxy.closeAllConnections();await new Promise(r=>proxy.close(r));}
try{
 console.log('BATCH6_ROW',JSON.stringify({total,publishers,room,browser:browser.version(),at:Date.now()}));
 const p=await browser.newPage();p.on('pageerror',e=>console.log('PUBLISHER_PAGE_ERROR',String(e)));await p.goto(base);await p.waitForFunction(()=>typeof window.startProbe==='function');
 for(let i=0;i<publishers;i++){
  pages.push(p);
  await p.evaluate(({room,i})=>window.startProbe({room,publisher:true,publisherSubject:'publisher-'+i,microphone:i<8,camera:true,screen:i<2,microphoneGain:i<3?0.2:0.000001}),{room,i});
  console.log('PUBLISHER_ADMITTED',i,Date.now());
 }
 console.log('PUBLISHER_READY',room,'publishers',publishers);
 stats=setInterval(async()=>{try{console.log('PUBLISHER_STATS',JSON.stringify(await Promise.all(pages.map(async(p,i)=>({publisher:i,sources:await p.evaluate(i=>window.controllers[i].senderStats(),i)})))))}catch{}},5000);
 for(let i=0;i<2;i++){
  const p=await browser.newPage();spots.push(p);p.on('console',m=>{if(m.text().startsWith('SPOT_'))console.log(m.text())});await p.goto(base);await p.waitForFunction(()=>typeof window.startSpot==='function');
  console.log('SPOT_JOIN',JSON.stringify(await p.evaluate(({room,i})=>window.startSpot({room,subject:i===0?'sample-receiver':'recorder-shared-stage'}),{room,i})));
 }
 const n=total-publishers-spots.length;
 let ready=0,failures=0,qualityBegan=false;
 async function quality(){if(qualityBegan)return;qualityBegan=true;for(let i=0;i<3;i++){console.log('SPOT_SAMPLE',JSON.stringify(await Promise.all(spots.map(p=>p.evaluate(()=>window.spot.sample())))));await new Promise(r=>setTimeout(r,2000));}}
 child=spawn('.dev/scale-batch-2/receivers',['-url',direct,'-room',room,'-n',String(n),'-burst',process.env.BURST??'10','-hold','30s','-camera-layer','0','-pin-extra'],{stdio:['ignore','pipe','inherit']});
 for await(const line of createInterface({input:child.stdout})){
  console.log(line);try{const row=JSON.parse(line);if(row.timings)ready++;if(row.error)failures++;if(ready+failures===n&&!qualityBegan)void quality();}catch{}
 }
 const status=child.exitCode??await new Promise(r=>child.once('exit',r));
 clearInterval(stats);await quality();
 console.log('BATCH6_ROW_RESULT',JSON.stringify({total,publishers,receiverTarget:n,ready,failures,receiverExit:status,qualityBegan}));
 if(status)process.exitCode=status;
}catch(e){console.log('BATCH6_ROW_ERROR',String(e),e.stack);process.exitCode=1;}finally{await close();}
