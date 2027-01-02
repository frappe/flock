import {repoRoot} from '../../packages/server/src/paths.js';
import {resolve} from 'node:path';
import {test,expect} from '@playwright/test';
import {readFileSync,readlinkSync} from 'node:fs';
test('SIGSTOP gateway loses the affected Worker and its live neighbouring publication',async({browser})=>{
  test.skip(process.env.RUN_AUTHORITY_FAULT !== '1','opt-in process fault against own local stack');
  const server=`http://127.0.0.1:${process.env.SERVER_PORT ?? 7880}`;
  const demo=`http://127.0.0.1:${process.env.ENGINE_PAGE_PORT ?? 7894}`;
  const ttl=Number(process.env.FAULT_AUTHORITY_TTL ?? 10);
  const observe=Number(process.env.FAULT_OBSERVE_MS ?? 12000);
  const bound=1000;
  test.setTimeout(observe+18000);
  const pid=Number(readFileSync(resolve(repoRoot,'.dev/server.pid'),'utf8'));
  expect(readFileSync(`/proc/${pid}/cmdline`,'utf8')).toContain('packages/server/dist/index.js');
  expect(pid).toBeGreaterThan(1);
  expect(readlinkSync(`/proc/${pid}/cwd`)).toBe(resolve(repoRoot));
  const started=readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ')[19];
  const signal=(kind:NodeJS.Signals)=>{
    expect(readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ')[19]).toBe(started);
    expect(readlinkSync(`/proc/${pid}/cwd`)).toBe(resolve(repoRoot));
    process.kill(pid,kind);
  };
  const credential=JSON.parse(readFileSync(resolve(process.env.FLOCK_DATA_DIR ?? resolve(repoRoot,'.dev/data'),'backend-alpha.json'),'utf8'));
  const context=await browser.newContext({permissions:['camera','microphone']});
  const pages=[await context.newPage(),await context.newPage()];
  const room='fault-'+Date.now();
  let stopped=false;
  try {
    for (const [i,page] of pages.entries()) {
      const res=await fetch(server+'/v1/grants',{method:'POST',headers:{authorization:`Bearer ${credential.secret}`},body:JSON.stringify({room,subject:`fault${i}`,ttl:i===0?ttl:120})});
      const grant=await res.json();
      await page.goto(demo);
      await page.evaluate(async({grant,server})=>{
        const call=(window as any).finch;
        await call.connect(server.replace('http:','ws:')+'/signal');
        await call.join(grant);
        await call.publishCamera();
      },{grant,server});
    }
    const bytes=async()=>Promise.all(pages.map(page=>page.evaluate(async()=> (await (window as any).finch.inboundStats()).reduce((n:number,s:any)=>n+s.bytesReceived,0))));
    await expect.poll(async()=>Math.min(...await bytes())).toBeGreaterThan(0);
    const initial=await bytes();
    await expect.poll(async()=>(await bytes()).every((n,i)=>n>initial[i])).toBe(true);
    const health=await (await fetch(server+'/health')).json();
    const affectedPids:number[]=health.workers.filter((worker:any)=>worker.participants>=2).map((worker:any)=>worker.pid);
    expect(affectedPids.length).toBeGreaterThan(0);
    const start=Date.now();
    signal('SIGSTOP'); stopped=true;
    const samples: {ms:number;bytes:number[]}[]=[];
    while(Date.now()-start<observe) { samples.push({ms:Date.now()-start,bytes:await bytes()}); await new Promise(r=>setTimeout(r,250)); }
    const last=samples.at(-1)!;
    const lastIncrease=samples.filter((v,i)=>i>0 && v.bytes.some((n,j)=>n>samples[i-1].bytes[j])).at(-1);
    expect(Math.min(...last.bytes)).toBeGreaterThan(0);
    const settled=samples.filter(s=>s.ms>bound+250);
    expect(settled.length).toBeGreaterThan(1);
    for(const sample of settled)expect(sample.bytes).toEqual(last.bytes);
    for(const workerPid of affectedPids){
      let stat:string|undefined;
      try{stat=readFileSync(`/proc/${workerPid}/stat`,'utf8');}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      if(stat)expect(stat).toMatch(/\) Z /);
    }
    console.log('SIGSTOP evidence',JSON.stringify({pid,affectedPids,ttl,bound,lastIncrease,final:last,samples}));
    expect(readFileSync(`/proc/${pid}/status`,'utf8')).toMatch(/State:\s+T/);
  } finally {
    if(stopped) signal('SIGCONT');
    await context.close();
  }
});
