import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {afterEach,describe,expect,it,vi} from 'vitest';
import ts from 'typescript';
import {createIdleUpdatePoll,startHandoff,applyAfterExit,consumeUpdateError,prepareIdleUpdate,type UpdateInputs,type UpdatePlan} from '../electron/orchestrator/selfUpdate';

const dirs:string[]=[];
const git=(cwd:string,...args:string[])=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const outputs=['dist/index.html','dist-electron/main.js','dist-electron/preload.js','node_modules/electron/dist/electron.exe'];
function runtime(at:string,label:string) {
  for(const name of outputs){const file=path.join(at,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,label);}
}
const read=(root:string,file:string)=>fs.readFileSync(path.join(root,file),'utf8');
function fixture(lock=false) {
  const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'acc-update-test-')));dirs.push(dir);
  const remote=path.join(dir,'remote.git'),author=path.join(dir,'author'),root=path.join(dir,'install');
  git(dir,'init','--bare','-b','main',remote);git(dir,'init','-b','main',author);
  git(author,'config','user.name','Fixture');git(author,'config','user.email','fixture@example.invalid');
  fs.writeFileSync(path.join(author,'.gitignore'),'/dist/\n/dist-electron/\n/node_modules/\n');
  fs.writeFileSync(path.join(author,'package-lock.json'),'{}\n');fs.writeFileSync(path.join(author,'version'),'old');
  git(author,'add','.');git(author,'commit','-qm','old');git(author,'push',remote,'main');
  git(dir,'clone','--quiet','--no-hardlinks',remote,root);runtime(root,'old');
  const base=git(root,'rev-parse','HEAD');
  fs.writeFileSync(path.join(author,'version'),'new');
  if(lock)fs.writeFileSync(path.join(author,'package-lock.json'),'{"fixture":1}\n');
  git(author,'add','.');git(author,'commit','-qm','new');git(author,'push',remote,'main');
  const target=git(author,'rev-parse','HEAD');let plan:UpdatePlan|undefined;
  const eligible=(url:string)=>path.resolve(url)===path.resolve(remote);
  const build=vi.fn(async(candidate:string)=>{
    expect(fs.realpathSync.native(path.dirname(path.dirname(candidate)))).toBe(fs.realpathSync.native(path.dirname(root)));
    expect(candidate).not.toBe(root);expect(git(candidate,'rev-parse','HEAD')).toBe(target);
    runtime(candidate,'new');
  });
  const failed=vi.fn(),handoff=vi.fn(async(p:UpdatePlan)=>{plan=p;return true;});
  let diagnostic='';
  const fixtureError=(phase:string,error:unknown)=>{diagnostic=phase+': '+(error instanceof Error?error.message:'unknown fixture error');};
  const options:UpdateInputs={root,eligible,fixtureError,node:process.execPath,idle:()=>true,failed,handoff,build};
  return {root,base,target,eligible,failed,handoff,build,options,dir,author,remote,diagnostic:()=>diagnostic,plan:()=>plan!};
}
afterEach(()=>{while(dirs.length)fs.rmSync(dirs.pop()!,{recursive:true,force:true,maxRetries:8,retryDelay:75});});
describe('idle updater (temporary repositories, fake build and simulated launch only)',{timeout:90_000},()=>{
  it('does no filesystem or network work without opt-in and idle status',async()=>{
    const build=vi.fn(),failed=vi.fn(),handoff=vi.fn();
    expect(await prepareIdleUpdate({root:'nonexistent',node:'',idle:()=>false,build,failed,handoff})).toBe('skipped');
    expect(build).not.toHaveBeenCalled();expect(failed).not.toHaveBeenCalled();expect(handoff).not.toHaveBeenCalled();
  });
  it('refuses an unapproved origin, a changed branch and a dirty install',async()=>{
    const x=fixture();
    expect(await prepareIdleUpdate({...x.options,eligible:undefined})).toBe('skipped');
    git(x.root,'switch','-c','local-edits');expect(await prepareIdleUpdate(x.options)).toBe('skipped');
    git(x.root,'switch','main');fs.writeFileSync(path.join(x.root,'untracked'),'retain');
    expect(await prepareIdleUpdate(x.options)).toBe('skipped');expect(x.build).not.toHaveBeenCalled();expect(read(x.root,'untracked')).toBe('retain');
  });
  it('records whether this fixture host uses a distinct temporary path spelling (no paths disclosed)',()=>{
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'acc-update-spelling-'));dirs.push(temp);
    const physical=fs.realpathSync.native(temp);
    console.info('[idle-update fixture] temporary path and physical path use different spellings:',temp!==physical);
    expect(fs.statSync(temp).ino).toBe(fs.statSync(physical).ino);
  });
  it('stages from the physical checkout when the install has another spelling',async()=>{
    const x=fixture(),alias=path.join(x.dir,'alternate install');
    fs.symlinkSync(x.root,alias,process.platform==='win32'?'junction':'dir');
    expect(await prepareIdleUpdate({...x.options,root:alias}),x.diagnostic()).toBe('staged');
    expect(fs.realpathSync.native(x.plan().root)).toBe(fs.realpathSync.native(x.root));
    expect(git(x.root,'rev-parse','HEAD')).toBe(x.base);expect(read(x.root,outputs[3])).toBe('old');
  });
  it('does not quit or mutate the installed app when the build fails',async()=>{
    const x=fixture();
    const fakeBuild=vi.fn(async(c:string)=>{runtime(c,'unfinished');throw Error('private failing command output');});
    expect(await prepareIdleUpdate({...x.options,build:fakeBuild})).toBe('failed');
    expect(fakeBuild).toHaveBeenCalledTimes(1);expect(path.basename(fakeBuild.mock.calls[0][0])).toBe('candidate');
    expect(x.diagnostic()).toBe('build candidate: private failing command output');expect(x.failed).toHaveBeenCalledTimes(1);expect(x.failed.mock.calls[0][0]).not.toContain('private');
    expect(x.handoff).not.toHaveBeenCalled();expect(git(x.root,'rev-parse','HEAD')).toBe(x.base);
    expect(outputs.map(n=>read(x.root,n))).toEqual(outputs.map(()=>'old'));
    expect(fs.readdirSync(x.dir).filter(s=>s.startsWith('.acc-update-'))).toEqual([]);
  });
  it('retries the failed build hourly but reports only once per target SHA',async()=>{
    const x=fixture(),built:string[]=[];
    let now=0;
    const retryHour=60*60_000;
    const build=async(candidate:string)=>{
      built.push(git(candidate,'rev-parse','HEAD'));
      throw Error('synthetic build failure');
    };
    const poll=createIdleUpdatePoll(x.options.idle,failed=>prepareIdleUpdate({...x.options,failed,build}),x.failed,()=>now);

    await poll();
    now=retryHour-1;await poll();
    expect(built).toEqual([x.target]);
    now=retryHour;await poll();
    expect(built).toEqual([x.target,x.target]);
    expect(x.failed.mock.calls.map(([,sha])=>sha)).toEqual([x.target]);

    fs.writeFileSync(path.join(x.author,'version'),'later');
    git(x.author,'commit','-qam','later');git(x.author,'push',x.remote,'main');
    const later=git(x.author,'rev-parse','HEAD');
    expect(later).not.toBe(x.target);
    now=2*retryHour-1;await poll();expect(built).toHaveLength(2);
    now=2*retryHour;await poll();
    expect(built).toEqual([x.target,x.target,later]);
    expect(x.failed.mock.calls.map(([,sha])=>sha)).toEqual([x.target,later]);
    expect(x.handoff).not.toHaveBeenCalled();expect(git(x.root,'rev-parse','HEAD')).toBe(x.base);
  });
  it('discards a successful build when a mission starts during staging',async()=>{
    const x=fixture();let idle=true;
    expect(await prepareIdleUpdate({...x.options,idle:()=>idle,build:async c=>{await x.build(c);idle=false;}}),x.diagnostic()).toBe('skipped');
    expect(x.handoff).not.toHaveBeenCalled();expect(x.failed).not.toHaveBeenCalled();
    expect(git(x.root,'rev-parse','HEAD')).toBe(x.base);expect(read(x.root,outputs[0])).toBe('old');
  });
  it.each([false,true])('advances only after confirmed exit; dependency replacement follows lockfile change=%s',async changed=>{
    const x=fixture(changed);
    expect(await prepareIdleUpdate(x.options),x.diagnostic()).toBe('staged');
    const p=x.plan();expect(p).toMatchObject({base:x.base,target:x.target,dependencies:changed});
    const launch=vi.fn(async()=>{});
    await expect(applyAfterExit(p,()=>false,launch,x.eligible)).rejects.toThrow();
    expect(launch).not.toHaveBeenCalled();expect(git(x.root,'rev-parse','HEAD')).toBe(x.base);
    expect(outputs.map(n=>read(x.root,n))).toEqual(outputs.map(()=>'old'));
    expect(await applyAfterExit(p,()=>true,launch,x.eligible)).toBe(true);expect(launch).toHaveBeenCalledExactlyOnceWith(x.root);
    expect(git(x.root,'rev-parse','HEAD')).toBe(x.target);expect(git(x.root,'status','--porcelain')).toBe('');
    expect(read(x.root,outputs[0])).toBe('new');expect(read(x.root,outputs[3])).toBe(changed?'new':'old');
    expect(read(path.join(p.stage,'previous'),outputs[0])).toBe('old');
  });
  it('does not overwrite edits that appeared after staging; reopens the old payload and records one notice',async()=>{
    const x=fixture();expect(await prepareIdleUpdate(x.options),x.diagnostic()).toBe('staged');
    fs.writeFileSync(path.join(x.root,'version'),'owner edit');
    const launch=vi.fn(async()=>{});expect(await applyAfterExit(x.plan(),()=>true,launch,x.eligible)).toBe(false);
    expect(read(x.root,'version')).toBe('owner edit');expect(read(x.root,outputs[0])).toBe('old');expect(git(x.root,'rev-parse','HEAD')).toBe(x.base);
    expect(launch).toHaveBeenCalledExactlyOnceWith(x.root);expect(consumeUpdateError(x.root)).toBe(true);expect(consumeUpdateError(x.root)).toBe(false);
  });
  it('rechecks idle after the real isolated helper handshake and releases its lock without quitting',async()=>{
    const x=fixture();expect(await prepareIdleUpdate(x.options),x.diagnostic()).toBe('staged');
    const source=path.join(x.dir,'helper-test.cjs');
    const original=fs.readFileSync(path.resolve('electron/orchestrator/selfUpdate.ts'),'utf8');
    fs.writeFileSync(source,ts.transpileModule(original,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText);
    const mayQuit=vi.fn().mockReturnValueOnce(true).mockReturnValue(false),quit=vi.fn();
    expect(await startHandoff(x.plan(),process.execPath,mayQuit,quit,source)).toBe(false);
    expect(mayQuit).toHaveBeenCalledTimes(2);expect(quit).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(x.root,'.git','acc-idle-update.lock'))).toBe(false);
    expect(git(x.root,'rev-parse','HEAD')).toBe(x.base);expect(read(x.root,outputs[3])).toBe('old');
  });
  it('restores the actual previous builds and dependencies if the replacement process cannot spawn',async()=>{
    const x=fixture(true);expect(await prepareIdleUpdate(x.options),x.diagnostic()).toBe('staged');
    const launch=vi.fn(async(_root:string)=>{}).mockRejectedValueOnce(Error('simulated launch failure'));
    expect(await applyAfterExit(x.plan(),()=>true,launch,x.eligible)).toBe(false);expect(launch).toHaveBeenCalledTimes(2);
    expect(outputs.map(n=>read(x.root,n))).toEqual(outputs.map(()=>'old'));expect(consumeUpdateError(x.root)).toBe(true);
  });
});
