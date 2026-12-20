import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec=promisify(execFile);
export const ACC_REPOSITORY='ernurreen-rgb/agent-command-center';
const remote='https://github.com/'+ACC_REPOSITORY+'.git';
const hex=(s:unknown):s is string=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s);
const owned=(s:string)=>/^cc\/mission-[a-z0-9]+$/.test(s);
export type SyncResult={kind:'unchanged'|'stale'|'synced'|'conflict';main?:string;head?:string;merge?:string};
function cleanEnv() {
  const env={...process.env};
  for(const k of Object.keys(env)) if(/^GIT_/i.test(k)) delete env[k];
  return {...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:os.devNull,GIT_TERMINAL_PROMPT:'0',
    GH_PROMPT_DISABLED:'1',GH_DEBUG:'',GH_NO_UPDATE_NOTIFIER:'1'};
}
const git=async(cwd:string,args:string[])=> (await exec('git',['-c','core.hooksPath='+os.devNull,
  '-c','credential.helper=','-c','credential.https://github.com.helper=!gh auth git-credential',
  '-c','user.name=Agent Command Center','-c','user.email=acc-sync@users.noreply.github.com',...args],
  {cwd,env:cleanEnv(),windowsHide:true,timeout:45000,maxBuffer:1024*1024})).stdout.trim();
export async function isAccProject(project:string) {
  const origin=await git(project,['remote','get-url','origin']);
  return ['https://github.com/'+ACC_REPOSITORY,'https://github.com/'+ACC_REPOSITORY+'.git',
    'git@github.com:'+ACC_REPOSITORY+'.git','ssh://git@github.com/'+ACC_REPOSITORY+'.git'].includes(origin);
}
export type OpenPr={number:number;branch:string;head:string};
export async function readOpenAccPr(branch:string):Promise<OpenPr|undefined> {
  if(!owned(branch)) return;
  const {stdout}=await exec('gh',['api','--hostname','github.com','--method','GET','repos/'+ACC_REPOSITORY+'/pulls',
    '-f','state=open','-f','base=main','-f','head=ernurreen-rgb:'+branch,'-F','per_page=2',
    '--jq','[.[]|{n:.number,s:.state,h:.head.sha,b:.head.ref,r:.head.repo.full_name,base:.base.ref,repo:.base.repo.full_name}]'],
    {env:cleanEnv(),windowsHide:true,timeout:15000,maxBuffer:32768});
  const rows:unknown=JSON.parse(stdout);
  if(!Array.isArray(rows)||rows.length!==1) return;
  const p=rows[0];
  if(p?.s==='open' && p.r===ACC_REPOSITORY && p.repo===ACC_REPOSITORY && p.base==='main' && p.b===branch &&
    hex(p.h) && Number.isSafeInteger(p.n) && p.n>0) return {number:p.n,branch,head:p.h};
}

/** Bare object database: never checks out PR code, runs hooks, modifies a working tree or resolves conflicts itself.
 * The transport argument is a test seam supplied by a local bare Git fixture; production uses the constant above. */
export async function syncOpenBranch(pr:OpenPr,current:()=>Promise<boolean>,transport=remote):Promise<SyncResult> {
  if(!owned(pr.branch)||!hex(pr.head)||!await current()) return {kind:'stale'};
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'acc-pr-sync-'));
  try {
    await git(dir,['init','--bare','--quiet']);
    await git(dir,['fetch','--quiet','--no-tags','--no-recurse-submodules',transport,
      'refs/heads/main:refs/check/main','refs/heads/'+pr.branch+':refs/check/pr']);
    const main=await git(dir,['rev-parse','refs/check/main']),head=await git(dir,['rev-parse','refs/check/pr']);
    if(!hex(main)||head!==pr.head||!await current()) return {kind:'stale'};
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
    await git(dir,['push','--porcelain',transport,merge+':refs/heads/'+pr.branch]);
    return {kind:'synced',main,head,merge};
  } finally {await fs.rm(dir,{recursive:true,force:true});}
}
