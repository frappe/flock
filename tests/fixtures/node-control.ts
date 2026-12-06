// Real control fixtures own their credentials, WAL spool and HTTP service.
// Shared modes are diagnostic negative controls, never gate defaults.
import {after} from 'node:test';
import {createServer,request,type Server} from 'node:http';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {mkdirSync,realpathSync,readFileSync,writeFileSync,symlinkSync,createWriteStream,mkdtempSync,rmSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {basename,join,resolve} from 'node:path';

export function closeHttp(server:Server){
 return new Promise<void>((ready,reject)=>{
  const timer=setTimeout(()=>{server.closeAllConnections();reject(Error('Owned HTTP fixture did not drain'));},7000);
  server.close(error=>{clearTimeout(timer);error&&error.code!=='ERR_SERVER_NOT_RUNNING'?reject(error):ready();});
  server.closeIdleConnections();
 });
}
type Credential={id:string;secret:string};
export async function nodeControl(file:string,options:{workers?:number;env?:Record<string,string>}={}){
 const label=basename(new URL(file).pathname).replace(/[^a-zA-Z0-9_-]/g,'-');
 const mode=process.env.NODE_CONTROL_FIXTURE??'owned';
 if(!['owned','project','shared'].includes(mode))throw Error('Unknown Node control fixture mode');
 const workers=options.workers??1;
 if(!Number.isSafeInteger(workers)||workers<1||workers>8)throw Error('Node control fixture workers must be an integer from 1 to 8');
 const fixtureEnv={...process.env,...options.env};
 const originalUrl=process.env.CONTROL_URL??'http://127.0.0.1:8020';
 if(mode==='shared'){
  const directory=resolve('.dev/data');
  const projects:Credential[]=JSON.parse(readFileSync(resolve(directory,'credentials.json'),'utf8')).projects;
  return {directory,projects,alpha:projects[0],beta:projects[1],url:originalUrl};
 }
 const id=randomBytes(6).toString('hex'),location=resolve('.dev/node-control',id);
 mkdirSync(location,{recursive:true,mode:0o700});
 // The serving Control app checks custody paths against its physical checkout.
 const directory=realpathSync(location);
 writeFileSync(resolve(directory,'owner.pid'),String(process.pid),{mode:0o600});
 const projects:Credential[]=['a','b'].map(role=>({id:`nt-${label.slice(0,24)}-${id}-${role}`,secret:randomBytes(32).toString('hex')}));
 writeFileSync(resolve(directory,'credentials.json'),JSON.stringify({projects}),{mode:0o600});
 symlinkSync(resolve('.dev/data/fleet-secret'),resolve(directory,'fleet-secret'));
 await promisify(execFile)(resolve('.dev/control-bench/env/bin/python'),['-c',
  "import frappe;from flock_control.bootstrap import run;frappe.init(site='control.localhost',sites_path='.');frappe.connect();run();frappe.destroy()"],
  {cwd:resolve('.dev/control-bench/sites'),env:{...fixtureEnv,FLOCK_DATA_DIR:directory}});
 process.env.FLOCK_DATA_DIR=directory;
 if(mode==='project'){
  process.env.CONTROL_URL=originalUrl;
  console.log('NODE_CONTROL_FIXTURE',JSON.stringify({label,mode,projects:projects.map(p=>p.id)}));
  after(async()=>{await cleanup();});
  return {directory,projects,alpha:projects[0],beta:projects[1],url:originalUrl};
 }
 async function cleanup(){
  const {stdout}=await promisify(execFile)(resolve('.dev/control-bench/env/bin/python'),['-m','flock_control.node_fixture_cleanup','--directory',directory],{cwd:resolve('.dev/control-bench/sites')});
  console.log('NODE_CONTROL_CLEANUP',stdout.trim());
 }
 // AF_UNIX paths are capped at 104 bytes on macOS and 108 on Linux. The custody
 // directory stays inside the checkout, but a nested worktree can push its path
 // over the limit, so bind a short private socket directory instead.
 const socketDir=mkdtempSync(join(process.env.FLOCK_NODE_CONTROL_SOCKET_DIR??tmpdir(),'flock-nc-'));
 const socket=join(socketDir,'c.sock');
 if(Buffer.byteLength(socket)>=104){
  rmSync(socketDir,{recursive:true,force:true});
  throw Error(`Owned control socket path too long: ${socket}`);
 }
 const output=createWriteStream(resolve(directory,'control.log'));
 const child=spawn(resolve('.dev/control-bench/env/bin/gunicorn'),['--workers',String(workers),'--graceful-timeout','5','--bind',`unix:${socket}`,'flock_control.api:application'],
  {cwd:resolve('.dev/control-bench/sites'),env:{...fixtureEnv,FLOCK_DATA_DIR:directory},stdio:['ignore','pipe','pipe']});
 child.stdout.pipe(output,{end:false});child.stderr.pipe(output,{end:false});
 const exited=once(child,'close');
 const proxy=createServer(async(incoming,response)=>{
  // The gateway calls this proxy through global fetch, which pools keep-alive
  // sockets. Node closes idle server sockets after 5s, so a later POST can
  // reuse a socket that is already gone and surface a transient `write EPIPE`.
  // Closing every proxied response keeps each request on a fresh connection.
  response.shouldKeepAlive=false;
  let body:Buffer;
  try{
   const chunks:Buffer[]=[];
   for await (const chunk of incoming)chunks.push(typeof chunk==='string'?Buffer.from(chunk):chunk);
   body=Buffer.concat(chunks);
  }catch(error){
   response.writeHead(502);response.end(JSON.stringify({code:'fixture_control_unavailable',message:(error as Error).message}));
   return;
  }
  // Re-send the body as a fresh, self-delimited request: piping the client's
  // keep-alive/transfer-encoding headers into gunicorn's unix socket makes a
  // reset mid-body surface as `write EPIPE` on a half-open upstream.
  const headers:{[name:string]:string|string[]|undefined}={...incoming.headers};
  for(const name of ['connection','keep-alive','transfer-encoding','expect'])delete headers[name];
  headers.connection='close';
  headers['content-length']=String(body.length);
  const send=(attempt:number)=>{
   const forwarded=request({agent:false,socketPath:socket,path:incoming.url,method:incoming.method,headers},upstream=>{
    const forwardedHeaders={...upstream.headers};delete forwardedHeaders.connection;
    response.writeHead(upstream.statusCode??502,forwardedHeaders);upstream.pipe(response);
   });
   forwarded.on('error',(error:NodeJS.ErrnoException)=>{
    // A pooled or just-accepted unix socket can reset before gunicorn reads the
    // request; retrying with the buffered body is safe while nothing was sent.
    if(attempt<2&&!response.headersSent&&['EPIPE','ECONNRESET','ECONNREFUSED'].includes(error.code??'')){
     setTimeout(()=>send(attempt+1),50);
     return;
    }
    if(!response.headersSent)response.writeHead(502);
    response.end(JSON.stringify({code:'fixture_control_unavailable',message:error.message}));
   });
   forwarded.end(body);
  };
  send(0);
 });
 let closing:Promise<void>|undefined;
 const close=()=>closing??=(async()=>{
  try{
   await closeHttp(proxy);
  }finally{
   if(child.pid&&child.exitCode===null&&child.signalCode===null){
    child.kill('SIGTERM');const escalation=setTimeout(()=>child.kill('SIGKILL'),7000);
    try{await exited;}finally{clearTimeout(escalation);}
   }
   await new Promise<void>(ready=>output.end(ready));
   try{await cleanup();}finally{rmSync(socketDir,{recursive:true,force:true});}
  }
 })();
 after(close);
 try{
  await new Promise<void>((ready,reject)=>{
   let log='';const timer=setTimeout(()=>reject(Error(`Control fixture failed to boot; see ${directory}/control.log`)),10000);
   child.stderr.on('data',chunk=>{log+=chunk;if(log.includes('Booting worker')){clearTimeout(timer);ready();}});
   child.once('error',error=>{clearTimeout(timer);reject(error);});
   exited.then(()=>{clearTimeout(timer);reject(Error(`Control fixture exited; see ${directory}/control.log`));});
  });
  await new Promise<void>((ready,reject)=>{proxy.once('error',reject);proxy.listen(0,'127.0.0.1',()=>ready());});
  const url=`http://127.0.0.1:${(proxy.address() as {port:number}).port}`;
  const fleet=readFileSync(resolve(directory,'fleet-secret'),'utf8').trim();
  const healthy=await fetch(url+'/internal/v1/health',{method:'POST',headers:{authorization:'Bearer '+fleet,'x-flock-protocol':'1'},signal:AbortSignal.timeout(workers>1?15000:5000)});
  if(!healthy.ok||(await healthy.json()).status!=='ok')throw Error('Owned control fixture unhealthy');
  process.env.CONTROL_URL=url;
  console.log('NODE_CONTROL_FIXTURE',JSON.stringify({label,mode,projects:projects.map(p=>p.id),url,pid:child.pid,directory}));
  return {directory,projects,alpha:projects[0],beta:projects[1],url};
 }catch(error){await close();throw error;}
}
