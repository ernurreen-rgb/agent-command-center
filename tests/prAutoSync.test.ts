import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {syncOpenBranch} from '../electron/orchestrator/prAutoSync';

const branch='cc/mission-mabcdef1';
let root:string,repo:string,bare:string,base:string;
const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const commit=(file:string,value:string)=>{fs.writeFileSync(path.join(repo,file),value);git(repo,'add','--',file);git(repo,'commit','-m','fixture');return git(repo,'rev-parse','HEAD');};
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'sync-fixture-'));repo=path.join(root,'author');bare=path.join(root,'remote.git');
  fs.mkdirSync(repo);git(root,'init','--bare',bare);git(repo,'init','-b','main');
  git(repo,'config','user.name','Fixture');git(repo,'config','user.email','test@example.invalid');
  base=commit('base.txt','base\n');git(repo,'remote','add','origin',bare);git(repo,'push','origin','main');
  git(repo,'checkout','-b',branch);
});
afterEach(()=>fs.rmSync(root,{recursive:true,force:true}));
it('pushes exactly one two-parent merge to the PR branch, preserves main and does not repeat',async()=>{
  const head=commit('feature.txt','feature\n');git(repo,'push','origin',branch);git(repo,'checkout','main');
  const main=commit('main.txt','upstream\n');git(repo,'push','origin','main');
  const r=await syncOpenBranch({number:7,branch,head},async()=>true,bare);
  expect(r).toMatchObject({kind:'synced',head,main});expect(git(bare,'rev-parse',branch)).toBe(r.merge);
  expect(git(bare,'log','-1','--format=%P',branch)).toBe(head+' '+main);
  expect(git(bare,'rev-parse','main')).toBe(main);
  expect(git(bare,'show',branch+':feature.txt')).toBe('feature');
  expect(git(bare,'show',branch+':main.txt')).toBe('upstream');
  expect((await syncOpenBranch({number:7,branch,head:r.merge!},async()=>true,bare)).kind).toBe('unchanged');
});
it('reports a conflict without pushing or changing either checkout',async()=>{
  const head=commit('base.txt','PR\n');git(repo,'push','origin',branch);git(repo,'checkout','main');
  const main=commit('base.txt','main\n');git(repo,'push','origin','main');
  expect(await syncOpenBranch({number:7,branch,head},async()=>true,bare)).toEqual({kind:'conflict',main,head});
  expect(git(bare,'rev-parse',branch)).toBe(head);expect(git(bare,'rev-parse','main')).toBe(main);
  expect(git(repo,'status','--porcelain')).toBe('');
});
it('does not push after opt-out or on a stale head or an unrelated branch',async()=>{
  const head=commit('feature.txt','PR');git(repo,'push','origin',branch);git(repo,'checkout','main');
  commit('new.txt','main');git(repo,'push','origin','main');
  let checks=0;expect((await syncOpenBranch({number:7,branch,head},async()=>++checks<3,bare)).kind).toBe('stale');
  expect((await syncOpenBranch({number:7,branch,head:base},async()=>true,bare)).kind).toBe('stale');
  expect((await syncOpenBranch({number:7,branch:'main',head},async()=>true,bare)).kind).toBe('stale');
  expect(git(bare,'rev-parse',branch)).toBe(head);
});

it('links a named branch only through the actual ACC-owned registered worktree, canonical remotes, PR ref and head',async()=>{
  const {verifiedMissionBranch,boundPr,ACC_REPOSITORY}=await import('../electron/orchestrator/prAutoSync');
  const {createMissionWorktree}=await import('../electron/orchestrator/worktree');
  const {vi}=await import('vitest');
  vi.stubEnv('HOME',root);vi.stubEnv('USERPROFILE',root);
  try {
    git(repo,'checkout','main');
    const id='m_a1b2c3d4',wt=await createMissionWorktree(repo,id);
    const m={id,projectPath:repo,worktreeOwned:true,worktreePath:wt.worktreePath,worktreeBranch:wt.branch};
    const named='feat/explicit-owned-example';
    git(wt.worktreePath,'switch','-c',named);
    fs.writeFileSync(path.join(wt.worktreePath,'owned.txt'),'fixture');
    git(wt.worktreePath,'add','owned.txt');git(wt.worktreePath,'commit','-m','owned feature');
    const head=git(wt.worktreePath,'rev-parse','HEAD');git(wt.worktreePath,'push','origin',named);
    // Configure the canonical identity only after fixture pushes; no network access follows.
    expect(await verifiedMissionBranch(m)).toBeUndefined();
    git(repo,'remote','set-url','origin','https://github.com/'+ACC_REPOSITORY+'.git');
    const binding=await verifiedMissionBranch(m);
    expect(binding).toEqual({branch:named,localHead:head});
    const pr={number:12,branch:named,head};
    expect(boundPr({},binding!,pr)).toBe(true);
    expect(boundPr({},binding!,{...pr,head:base})).toBe(false);
    expect(boundPr({},binding!,{...pr,branch:'feat/unrelated'})).toBe(false);
    expect(await verifiedMissionBranch({...m,worktreeOwned:false})).toBeUndefined();
    expect(await verifiedMissionBranch({...m,worktreePath:repo})).toBeUndefined();
    git(wt.worktreePath,'switch','--detach',head);
    expect(await verifiedMissionBranch(m)).toBeUndefined();
    git(wt.worktreePath,'switch',named);
    // Leave the owner working tree untouched and push only to a local bare remote.
    commit('main2.txt','main advanced');git(repo,'push',bare,'main');
    const updated=await syncOpenBranch(pr,async()=>{
      const actual=await verifiedMissionBranch(m);return !!actual && boundPr({},actual,pr);
    },bare);
    expect(updated.kind).toBe('synced');expect(git(bare,'rev-parse',named)).toBe(updated.merge);
    expect(git(wt.worktreePath,'rev-parse','HEAD')).toBe(head);
    expect(boundPr({prSyncProof:{number:pr.number,branch:named,localHead:head,lastPushed:updated.merge!}},
      binding!,{...pr,head:updated.merge!})).toBe(true);
  } finally {vi.unstubAllEnvs();}
});
it('requires one open same-repository named PR targeting main, and rejects forks, other refs and invalid heads',async()=>{
  const {ACC_REPOSITORY:r,parseOpenAccPr}=await import('../electron/orchestrator/prAutoSync');
  const branch='feat/verified',p={n:13,s:'open',h:base,b:branch,r,base:'main',repo:r};
  expect(parseOpenAccPr(branch,[p])).toEqual({number:13,branch,head:base});
  for(const patch of [{s:'closed'},{base:'release'},{b:'feat/unrelated'},{r:'other/fork'},{repo:'other/base'},{h:'not-a-sha'}])
    expect(parseOpenAccPr(branch,[{...p,...patch}])).toBeUndefined();
  expect(parseOpenAccPr(branch,[p,p])).toBeUndefined();
});
