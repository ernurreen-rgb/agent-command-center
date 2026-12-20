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
