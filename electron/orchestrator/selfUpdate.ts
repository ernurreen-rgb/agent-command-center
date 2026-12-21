// Standalone on purpose: the handoff copies the compiled file outside the checkout before quitting.
// It has no ACC imports and never runs npm in the running installation.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFile, fork, spawn} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile), f=fs.promises;
const sha=(s:string)=>/^[a-f0-9]{40}$/.test(s);
const canonical=(s:string)=>['https://github.com/ernurreen-rgb/agent-command-center','https://github.com/ernurreen-rgb/agent-command-center.git',
  'git@github.com:ernurreen-rgb/agent-command-center.git','ssh://git@github.com/ernurreen-rgb/agent-command-center.git'].includes(s);
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const alive=(pid:number)=>{try {process.kill(pid,0);return true;}catch(e){return (e as NodeJS.ErrnoException).code!=='ESRCH';}};
const lockPath=(root:string)=>path.join(root,'.git','acc-idle-update.lock');
const errorPath=(root:string)=>path.join(root,'.git','acc-idle-update-error');
const stagePrefix=(root:string)=>'.acc-update-'+path.basename(root)+'-';
async function git(cwd:string,args:string[],hooks:string) {
  // Do not inherit a caller's checkout/index/config overrides. Normal host credential managers remain available.
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  return (await exec('git',['-C',cwd,'-c','core.hooksPath='+hooks,'-c','submodule.recurse=false',...args],
    {cwd:hooks,windowsHide:true,timeout:90_000,maxBuffer:1024*1024,env:{...env,GIT_TERMINAL_PROMPT:'0'}})).stdout.trim();
}
const regularDir=async(p:string)=>{try{return (await f.lstat(p)).isDirectory();}catch{return false;}};
const regularFile=async(p:string)=>{try{return (await f.lstat(p)).isFile();}catch{return false;}};
export interface UpdatePlan {root:string; stage:string; base:string; target:string; dependencies:boolean; parentPid:number}
export function safeStage(p:UpdatePlan) {
  return sha(p.base) && sha(p.target) && p.base!==p.target && Number.isSafeInteger(p.parentPid) && p.parentPid>0 &&
    path.isAbsolute(p.root) && path.dirname(p.root)===path.dirname(p.stage) && path.basename(p.stage).startsWith(stagePrefix(p.root));
}
export function handoffActive(root:string):boolean {
  try {
    const pid=JSON.parse(fs.readFileSync(lockPath(root),'utf8')).pid;
    return Number.isSafeInteger(pid) && pid>0 && alive(pid);
  } catch{return false;}
}
export function consumeUpdateError(root:string):boolean {
  try {if(fs.readFileSync(errorPath(root),'utf8')!=='update-failed')return false;fs.unlinkSync(errorPath(root));return true;}catch{return false;}
}
export interface UpdateInputs {
  root:string; node:string; idle:()=>boolean; failed:(reason:string,target?:string)=>void;
  handoff:(p:UpdatePlan)=>Promise<boolean>;
  // Test seams for a local bare repository and fake builder; not reachable through IPC/settings.
  eligible?:(url:string)=>boolean;
  build?:(candidate:string)=>Promise<void>;
  fixtureError?:(phase:string,error:unknown)=>void;
}
// One poller per running app. Keep retry timing independent of failure reporting.
export function createIdleUpdatePoll(
  idle: UpdateInputs['idle'],
  attempt: (failed: UpdateInputs['failed']) => Promise<unknown>,
  notify: UpdateInputs['failed'],
  now: () => number = Date.now,
) {
  const notifiedTargets = new Set<string>();
  let checking = false, retryAfter = 0;
  return async () => {
    if (checking || now() < retryAfter || !idle()) return;
    checking = true;
    try {
      await attempt((message, target) => {
        retryAfter = now() + 60 * 60_000;
        if (target) {
          if (notifiedTargets.has(target)) return;
          notifiedTargets.add(target);
        }
        notify(message, target);
      });
    } finally { checking = false; }
  };
}

export async function prepareIdleUpdate(input:UpdateInputs):Promise<'skipped'|'staged'|'failed'> {
  if(!input.idle()) return 'skipped';
  let stage='',retain=false,target='',phase='preflight';
  try {
    const root=await f.realpath(input.root);
    if(!await regularDir(path.join(root,'.git')) || handoffActive(root))return 'skipped';
    stage=await f.mkdtemp(path.join(path.dirname(root),stagePrefix(root)));
    const hooks=path.join(stage,'empty-hooks');await f.mkdir(hooks);
    const g=(...args:string[])=>git(root,args,hooks);
    if(!(input.eligible??canonical)(await g('remote','get-url','origin')) ||
       await g('symbolic-ref','--quiet','HEAD')!=='refs/heads/main' ||
       await g('status','--porcelain') || await g('ls-files','--','dist','dist-electron','node_modules')) return 'skipped';
    phase='pin target';
    const base=await g('rev-parse','HEAD');
    await g('fetch','--no-tags','--no-recurse-submodules','origin','refs/heads/main:refs/remotes/origin/main');
    target=await g('rev-parse','refs/remotes/origin/main');
    if(!sha(base)||!sha(target)||base===target || await g('merge-base',base,target)!==base || !input.idle() ||
      await g('ls-tree','--name-only',target,'--','dist','dist-electron','node_modules')) return 'skipped';
    for(const dir of ['dist','dist-electron','node_modules']) if(!await regularDir(path.join(root,dir)))return 'skipped';
    const dependencies=(await g('rev-parse',base+':package-lock.json'))!==(await g('rev-parse',target+':package-lock.json'));
    const candidate=path.join(stage,'candidate');
    phase='clone candidate';
    // Unambiguous file transport for Windows drive letters, UNC names and spaces.
    const source=pathToFileURL(root).href;
    await git(stage,['clone','--quiet','--no-checkout','--no-hardlinks','--no-recurse-submodules',source,candidate],hooks);
    // A clone of local main need not contain an object reachable only from its remote-tracking ref.
    phase='fetch candidate';
    await git(candidate,['fetch','--quiet','--no-tags',source,'refs/remotes/origin/main'],hooks);
    phase='check out target';
    await git(candidate,['checkout','--quiet','--detach',target],hooks);
    if(await git(candidate,['rev-parse','HEAD'],hooks)!==target || !input.idle()) return 'skipped';
    phase='build candidate';
    if(input.build) await input.build(candidate);
    else {
      if(!path.isAbsolute(input.node) || !await regularFile(input.node)) throw Error('Standalone Node is unavailable.');
      const npm=path.join(path.dirname(input.node),'node_modules','npm','bin','npm-cli.js');
      if(!await regularFile(npm)) throw Error('The Node installation has no npm CLI.');
      for(const argv of [['ci','--no-audit','--no-fund'],['run','build']]){
        if(!input.idle()) return 'skipped';
        await exec(input.node,[npm,...argv],{cwd:candidate,windowsHide:true,timeout:15*60_000,maxBuffer:8*1024*1024});
      }
    }
    phase='verify staged files';
    for(const file of ['dist/index.html','dist-electron/main.js','dist-electron/preload.js','node_modules/electron/dist/electron.exe'])
      if(!await regularFile(path.join(candidate,file))) throw Error('Missing staged runtime.');
    if(!input.idle())return 'skipped';
    await g('fetch','--no-tags','--no-recurse-submodules','origin','refs/heads/main:refs/remotes/origin/main');
    if(!input.idle() || await g('rev-parse','HEAD')!==base || await g('status','--porcelain') ||
      await g('rev-parse','refs/remotes/origin/main')!==target) return 'skipped';
    phase='handoff';
    const plan={root,stage,base,target,dependencies,parentPid:process.pid};
    retain=await input.handoff(plan);
    return retain?'staged':'skipped';
  } catch(error) {input.fixtureError?.(phase,error);input.failed('Не удалось подготовить обновление. Текущая версия продолжает работать.',target);return 'failed';}
  finally {if(stage&&!retain) await f.rm(stage,{recursive:true,force:true}).catch(()=>{});}
}

/** Only a copied, detached system-Node helper calls this, after the old Electron has exited. */
export async function applyAfterExit(p:UpdatePlan, hasExited:()=>boolean, launch:(root:string)=>Promise<void>,eligible=canonical) {
  if(!safeStage(p)||!hasExited()) throw Error('Parent is still running or invalid handoff.');
  const hooks=path.join(p.stage,'empty-hooks'),candidate=path.join(p.stage,'candidate'),backup=path.join(p.stage,'previous');
  const saved:string[]=[],installed:string[]=[];
  try {
    const g=(...args:string[])=>git(p.root,args,hooks);
    if(!await regularDir(p.stage) || !await regularDir(path.join(p.root,'.git')) || !eligible(await g('remote','get-url','origin')) ||
      await g('symbolic-ref','--quiet','HEAD')!=='refs/heads/main' || await g('rev-parse','HEAD')!==p.base ||
      await g('rev-parse','refs/remotes/origin/main')!==p.target || await g('merge-base',p.base,p.target)!==p.base ||
      await g('status','--porcelain') || await g('ls-files','--','dist','dist-electron','node_modules') ||
      await git(candidate,['rev-parse','HEAD'],hooks)!==p.target) throw Error('Update inputs changed.');
    await f.mkdir(backup);
    for (const dir of ['dist','dist-electron',...(p.dependencies?['node_modules']:[])]) {
      if(!hasExited() || !await regularDir(path.join(p.root,dir)) || !await regularDir(path.join(candidate,dir))) throw Error('Runtime path unavailable.');
      await f.rename(path.join(p.root,dir),path.join(backup,dir));saved.push(dir);
      await f.rename(path.join(candidate,dir),path.join(p.root,dir));installed.push(dir);
    }
    await g('merge','--ff-only','--no-edit',p.target);
    await launch(p.root);return true;
  } catch {
    // Never hard reset or overwrite user edits. Restore the actual old runtime directories in reverse order.
    for(const dir of installed.reverse()) await f.rename(path.join(p.root,dir),path.join(candidate,dir));
    for(const dir of saved.reverse()) await f.rename(path.join(backup,dir),path.join(p.root,dir));
    await f.writeFile(errorPath(p.root),'update-failed');
    await launch(p.root);return false;
  }
}

export async function startHandoff(p:UpdatePlan,node:string,mayQuit:()=>boolean,quit:()=>void,helperSource=__filename):Promise<boolean> {
  if(!safeStage(p)||!mayQuit()||!path.isAbsolute(node)) return false;
  const helper=path.join(p.stage,'handoff.cjs');
  await f.copyFile(helperSource,helper);await f.writeFile(path.join(p.stage,'plan.json'),JSON.stringify(p),{flag:'wx',mode:0o600});
  return new Promise<boolean>((resolve,reject)=>{
    const child=fork(helper,['--apply-idle-update'],{cwd:p.stage,execPath:node,detached:true,windowsHide:true,
      execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
    let done=false;
    // A canceled child releases its own exclusive lock before the parent removes staging.
    const stop=()=>{if(done)return;done=true;clearTimeout(timer);
      if(child.exitCode!==null || child.signalCode!==null || !child.pid){resolve(false);return;}
      child.once('exit',()=>resolve(false));if(child.connected)child.disconnect();
    };
    const timer=setTimeout(stop,20_000);child.once('error',stop);child.once('exit',stop);
    child.once('message',msg=>{
      if(msg!=='ready'||!mayQuit()){stop();return;}
      clearTimeout(timer);
      try {
        // No await between the last idle check and Electron's synchronous before-quit shutdown gate.
        child.send('go');quit();done=true;child.unref();resolve(true);
      } catch(e){stop();reject(e);}
    });
  });
}

async function helperMain() {
  const stage=__dirname, p:UpdatePlan=JSON.parse(await f.readFile(path.join(stage,'plan.json'),'utf8'));
  if(p.stage!==stage||!safeStage(p)||!process.send) throw Error('Invalid helper.');
  const lock=lockPath(p.root);let locked=false;
  const unlock=()=>{if(locked && JSON.parse(fs.readFileSync(lock,'utf8')).pid===process.pid){fs.unlinkSync(lock);locked=false;}};
  try {
    await f.writeFile(lock,JSON.stringify({pid:process.pid}),{flag:'wx',mode:0o600});locked=true;
    const go=new Promise<boolean>(r=>{process.once('message',m=>r(m==='go'));process.once('disconnect',()=>r(false));});
    process.send('ready');if(!await go) return;
    if(process.connected) process.disconnect();
    for(let i=0;i<240 && alive(p.parentPid);i++) await delay(250);
    if(alive(p.parentPid)) {await f.writeFile(errorPath(p.root),'update-failed');return;}
    const relaunch=async(root:string)=>{
      const exe=path.join(root,'node_modules','electron','dist','electron.exe');
      unlock();
      const child=spawn(exe,[root],{cwd:root,detached:true,stdio:'ignore',windowsHide:false});
      await new Promise<void>((ok,fail)=>{child.once('spawn',ok);child.once('error',fail);});
      child.unref();
    };
    if(await applyAfterExit(p,()=>!alive(p.parentPid),relaunch)) {
      // Old artifacts are retained until the replacement process is actually spawned.
      process.chdir(path.dirname(stage));await f.rm(stage,{recursive:true,force:true}).catch(()=>{});
    }
  } finally {unlock();}
}
if(require.main===module && process.argv[2]==='--apply-idle-update') void helperMain().catch(()=>{process.exitCode=1;});
