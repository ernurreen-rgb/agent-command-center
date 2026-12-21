import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {missionWorktreeLocation} from './worktreeLocation';
import type {Mission} from './types';

const exec=promisify(execFile);
export const ACC_REPOSITORY='ernurreen-rgb/agent-command-center';
const remote='https://github.com/'+ACC_REPOSITORY+'.git';
export const hex=(s:unknown):s is string=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s);
export const eligible=(s:string)=>s.length<=200 && /^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(s) &&
  !/(?:^|\/)(?:\.|-|$)|\.\.|\/\/|\.lock(?:\/|$)|[./]$/.test(s) &&
  !/^(?:main|master|trunk|develop|dev|staging|prod|production|release|refs|HEAD)(?:\/|$)/i.test(s);
export type SyncResult={kind:'unchanged'|'stale'|'synced'|'conflict';main?:string;head?:string;merge?:string};
export function cleanEnv() {
  const env={...process.env};
  for(const k of Object.keys(env)) if(/^GIT_/i.test(k)) delete env[k];
  return {...env,GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',
    GH_PROMPT_DISABLED:'1',GH_DEBUG:'',GH_NO_UPDATE_NOTIFIER:'1'};
}
export async function git(cwd:string,args:string[],raw=false,beforeExec?:()=>void) {
  // Git for Windows rejects Node's device-path form of os.devNull as a config filename.
  // Real private paths work on both OSes and do not consult user hooks or global Git configuration.
  const isolated=await fs.mkdtemp(path.join(os.tmpdir(),'acc-git-cfg-'));
  try {
    const config=path.join(isolated,'empty.gitconfig'), hooks=path.join(isolated,'empty-hooks');
    await fs.writeFile(config,'',{flag:'wx',mode:0o600});await fs.mkdir(hooks);
    beforeExec?.();
    const result=await exec('git',['-C',cwd,'-c','core.hooksPath='+hooks,
      '-c','credential.helper=','-c','credential.https://github.com.helper=!gh auth git-credential',
      '-c','user.name=Agent Command Center','-c','user.email=acc-sync@users.noreply.github.com',...args],
      {cwd:isolated,env:{...cleanEnv(),GIT_CONFIG_GLOBAL:config},shell:false,windowsHide:true,timeout:45000,maxBuffer:1024*1024});
    return raw ? result.stdout : result.stdout.trim();
  } finally {await fs.rm(isolated,{recursive:true,force:true});}
}
export async function isAccProject(project:string) {
  const origin=await git(project,['remote','get-url','origin']);
  return ['https://github.com/'+ACC_REPOSITORY,'https://github.com/'+ACC_REPOSITORY+'.git',
    'git@github.com:'+ACC_REPOSITORY+'.git','ssh://git@github.com/'+ACC_REPOSITORY+'.git'].includes(origin);
}
export interface WorktreeIdentity {branch:string;localHead:string}
/** Compare the engine-created location, real Git registration, current symbolic ref and HEAD.
 * Mission text, markdown reports and the title/body of a PR are never authority. */
export async function verifiedMissionBranch(m:Pick<Mission,'id'|'worktreeOwned'|'projectPath'|'worktreePath'|'worktreeBranch'>):Promise<WorktreeIdentity|undefined> {
  if(m.worktreeOwned!==true || !m.worktreePath) return;
  const expected=missionWorktreeLocation(m.projectPath,m.id), wt=m.worktreePath;
  if(m.worktreeBranch!==expected.branch || path.relative(expected.managed,wt)!=='' ||
    !(await fs.lstat(wt)).isDirectory() || !await isAccProject(m.projectPath) || !await isAccProject(wt)) return;
  const real=await fs.realpath(wt);
  const common=(cwd:string)=>git(cwd,['rev-parse','--path-format=absolute','--git-common-dir']).then(v=>fs.realpath(v));
  if(path.relative(await common(m.projectPath),await common(wt))!=='') return;
  const ref=await git(wt,['symbolic-ref','--quiet','HEAD']).catch(()=>'');
  if(!ref.startsWith('refs/heads/')) return;
  const branch=ref.slice(11);
  if(!eligible(branch) || (branch.startsWith('cc/mission-') && branch!==expected.branch)) return;
  const localHead=await git(wt,['rev-parse','HEAD']);
  const worktrees=await git(m.projectPath,['worktree','list','--porcelain','-z']);
  for(const row of worktrees.split('\0\0')) {
    const fields=row.split('\0'),loc=fields.find(v=>v.startsWith('worktree '))?.slice(9);
    if(!loc || !fields.includes('branch '+ref) || !fields.includes('HEAD '+localHead) || !hex(localHead)) continue;
    if(path.relative(await fs.realpath(loc),real)==='') return {branch,localHead};
  }
}
export function boundPr(m:Pick<Mission,'prSyncProof'>,worktree:WorktreeIdentity,p:OpenPr):boolean {
  const proof=m.prSyncProof;
  return p.branch===worktree.branch && (p.head===worktree.localHead || Boolean(proof &&
    proof.number===p.number && proof.branch===p.branch && proof.localHead===worktree.localHead && proof.lastPushed===p.head));
}
export type OpenPr={number:number;branch:string;head:string};
export async function readOpenAccPr(branch:string):Promise<OpenPr|undefined> {
  if(!eligible(branch)) return;
  const {stdout}=await exec('gh',['api','--hostname','github.com','--method','GET','repos/'+ACC_REPOSITORY+'/pulls',
    '-f','state=open','-f','base=main','-f','head=ernurreen-rgb:'+branch,'-F','per_page=2',
    '--jq','[.[]|{n:.number,s:.state,h:.head.sha,b:.head.ref,r:.head.repo.full_name,base:.base.ref,repo:.base.repo.full_name}]'],
    {env:cleanEnv(),windowsHide:true,timeout:15000,maxBuffer:32768});
  return parseOpenAccPr(branch,JSON.parse(stdout));
}
export function parseOpenAccPr(branch:string,rows:unknown):OpenPr|undefined {
  if(!eligible(branch) || !Array.isArray(rows) || rows.length!==1) return;
  const p=rows[0];
  if(p?.s==='open' && p.r===ACC_REPOSITORY && p.repo===ACC_REPOSITORY && p.base==='main' && p.b===branch &&
    hex(p.h) && Number.isSafeInteger(p.n) && p.n>0) return {number:p.n,branch,head:p.h};
}

/** Bare object database: never checks out PR code, runs hooks, modifies a working tree or resolves conflicts itself.
 * The transport argument is a test seam supplied by a local bare Git fixture; production uses the constant above. */
export async function syncOpenBranch(pr:OpenPr,current:()=>Promise<boolean>,transport=remote,expectedMain?:string,beforePush?:()=>void):Promise<SyncResult> {
  if(!eligible(pr.branch)||!hex(pr.head)||!await current()) return {kind:'stale'};
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'acc-pr-sync-'));
  try {
    await git(dir,['init','--bare','--quiet','--template=']);
    await git(dir,['fetch','--quiet','--no-tags','--no-recurse-submodules',transport,
      'refs/heads/main:refs/check/main','refs/heads/'+pr.branch+':refs/check/pr']);
    const main=await git(dir,['rev-parse','refs/check/main']),head=await git(dir,['rev-parse','refs/check/pr']);
    if(!hex(main)||(expectedMain!==undefined && main!==expectedMain)||head!==pr.head||!await current()) return {kind:'stale'};
    const ancestor=await git(dir,['merge-base',main,head]);
    if(ancestor===main) return {kind:'unchanged',main,head};
    let tree:string;
    try {tree=await git(dir,['merge-tree','--write-tree',head,main]);}
    catch(error) {
      if((error as {code?:number}).code===1 && await current()) return {kind:'conflict',main,head};
      throw error;
    }
    if(!hex(tree)) throw Error('Unexpected merge tree.');
    const merge=await git(dir,['commit-tree',tree,'-p',head,'-p',main,'-m','Merge main into '+pr.branch]);
    if(!hex(merge)||!await current()) return {kind:'stale'};
    // Ordinary fast-forward update of the PR ref to a two-parent commit. Git rejects a concurrent diverging push.
    const refs=await git(dir,['ls-remote','--heads',transport,'refs/heads/main','refs/heads/'+pr.branch]);
    const latest=new Map(refs.split('\n').map(l=>l.split(/\s+/)).map(([sha,ref])=>[ref,sha]));
    if(latest.get('refs/heads/main')!==main||latest.get('refs/heads/'+pr.branch)!==head||!await current())return {kind:'stale'};
    await git(dir,['push','--porcelain',transport,merge+':refs/heads/'+pr.branch],false,beforePush);
    return {kind:'synced',main,head,merge};
  } finally {await fs.rm(dir,{recursive:true,force:true});}
}
