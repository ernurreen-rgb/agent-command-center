import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {describe,it,expect,vi} from 'vitest';
import {createBoardReader,parseReview,reviewedSource,PUBLIC_REPO,PRIVATE_BOARD_REPO, type BoardConfig} from '../electron/orchestrator/prBoard';
import type {Mission} from '../electron/orchestrator/types';
const extra=PRIVATE_BOARD_REPO,sha='1'.repeat(40), old='2'.repeat(40),tag='ABCDEF0123456789';
const cfg:BoardConfig={enabled:true,ownerSession:tag},owner={tag,current:()=>true},guest={...owner,tag:'1111111111111111'};
const number=(n:number,repo=PUBLIC_REPO)=>({number:n,headRefOid:sha,headRefName:'feature',baseRefName:'main',headRepository:{nameWithOwner:repo},
  commits:{nodes:[{commit:{oid:sha,statusCheckRollup:{state:'SUCCESS'}}}]},title:'example-private-text',body:'FAKE-CREDENTIAL-NOT-FOR-DISPLAY'});
const page=(repo:string,nodes:any[],next:string|null=null)=>({data:{repository:{nameWithOwner:repo,isPrivate:repo!==PUBLIC_REPO,
  pullRequests:{nodes,pageInfo:{hasNextPage:!!next,endCursor:next}}}}});
const evidence=(repo:string,head:string,createdAt:string,verdict:string,openFindings:number,base:string|undefined='main')=>({
  createdAt,prReview:{repo,branch:'feature',base,head,verdict,openFindings},summary:'private detailed findings',title:'example-private-text'});
const mission=(...reports:any[])=>[{reports}] as Mission[];
describe('read-only phone PR board',()=>{
  it('paginates both authorised repositories, consumes matching commit rollup and joins newest exact review',async()=>{
    const read=vi.fn(async(args:string[])=>{const repo=args.includes('name=agent-command-center')?PUBLIC_REPO:extra;
      if(repo===extra)return page(repo,[number(8,repo)]);
      return args.includes('after=opaque')?page(repo,[number(2)]):page(repo,[number(1)],'opaque');});
    const b=await createBoardReader(read)(()=>cfg,owner,()=>mission(
      evidence(PUBLIC_REPO,sha,'2025-01-02','changes_requested',2),evidence(PUBLIC_REPO,sha,'2025-01-01','approved',0),
      evidence(PUBLIC_REPO,old,'2025-01-04','approved',0),evidence(extra,sha,'2025-01-01','inconclusive',1)));
    expect(read).toHaveBeenCalledTimes(3);expect(read.mock.calls.every(([a])=>a[0]==='graphql'&&!a.join(' ').includes('mutation'))).toBe(true);
    expect(b.rows.map(r=>[r.repo,r.number,r.head,r.ci,r.verdict,r.openFindings])).toEqual([
      [PUBLIC_REPO,2,sha,'SUCCESS','changes_requested',2],[PUBLIC_REPO,1,sha,'SUCCESS','changes_requested',2],[extra,8,sha,'SUCCESS','inconclusive',1]]);
    for(const marker of ['FAKE-CREDENTIAL','example-private-text','private detailed findings','feature','opaque'])expect(JSON.stringify(b)).not.toContain(marker);
  });
  it('does not attribute stale heads, ambiguous unbound branches, forks or reviews for a different base',async()=>{
    const fork=number(3);fork.headRepository.nameWithOwner='fixture-user/fork';
    const newer=number(4);newer.headRefOid=old;
    const secondary={...number(1),baseRefName:'release'},main={...number(2)};
    const b=await createBoardReader(async()=>page(PUBLIC_REPO,[main,secondary,fork,newer]))(()=>({enabled:true}),owner,()=>mission(
      {...evidence(PUBLIC_REPO,sha,'2025-02-03','approved',0),prReview:{repo:PUBLIC_REPO,head:sha,branch:'feature',verdict:'approved',openFindings:0}},
      evidence(PUBLIC_REPO,sha,'2025-02-02','changes_requested',3,'main')));
    expect(b.rows.map(r=>[r.number,r.ci,r.openFindings])).toEqual([[4,'UNKNOWN',null],[3,'SUCCESS',null],[2,'SUCCESS',3],[1,'SUCCESS',null]]);
  });
  it('uses no gh access while disabled or unsigned in and no private query for a different session even after warm cache',async()=>{
    const read=vi.fn(async(a:string[])=>{const r=a.includes('name=agent-command-center')?PUBLIC_REPO:extra;return page(r,[number(1,r)]);});
    const b=createBoardReader(read);expect((await b(()=>({enabled:false}),owner,()=>[])).rows).toEqual([]);
    expect((await b(()=>cfg,undefined,()=>[])).rows).toEqual([]);expect(read).not.toHaveBeenCalled();
    expect((await b(()=>cfg,guest,()=>[])).rows.map(r=>r.repo)).toEqual([PUBLIC_REPO]);expect(read).toHaveBeenCalledTimes(1);
    expect((await b(()=>cfg,owner,()=>[])).rows).toHaveLength(2);
    const guestView=await b(()=>cfg,guest,()=>[]);expect(JSON.stringify(guestView)).not.toContain(extra);expect(read).toHaveBeenCalledTimes(2);
    const unsupported=await b(()=>({enabled:true,sandbox:'another-owner/fixture-astra-sandbox',viewer:tag}),owner,()=>[]);
    expect(unsupported.rows.map(r=>r.repo)).toEqual([PUBLIC_REPO]);
  });
  it('loses private rows on revoke while preparing /api/status and does not read a next page',async()=>{
    let config=cfg;const read=vi.fn(async(a:string[])=>{
      if(a.includes('name=agent-command-center'))return page(PUBLIC_REPO,[]);
      config={enabled:true};return page(extra,[number(9,extra)],'next');
    });
    const b=await createBoardReader(read)(()=>config,owner,()=>[]);
    expect(b.rows).toEqual([]);expect(b.unavailable).toEqual([]);expect(read).toHaveBeenCalledTimes(2);
  });
  it('reports an unavailable repo without leaking redirects, errors, malformed fields or secrets',async()=>{
    const bad=page(extra,[number(2)]);bad.data.repository.isPrivate=false;
    for(const response of [bad,{errors:[{message:'FAKE-CREDENTIAL'}]},page(PUBLIC_REPO,[{...number(2),headRefOid:'FAKE-CREDENTIAL'}])]){
      const res=await createBoardReader(async()=>response)(()=>({enabled:true}),owner,()=>[]);
      expect(res).toMatchObject({rows:[],unavailable:[PUBLIC_REPO]});expect(JSON.stringify(res)).not.toContain('FAKE-CREDENTIAL');expect(JSON.stringify(res)).not.toContain(extra);
    }
  });
  it('does not turn malformed, unstructured or contradictory reviewer prose into a verdict or a count',()=>{
    expect(parseReview('summary\nACC_REVIEW: {"verdict":"approved","openFindings":0}')).toEqual({verdict:'approved',openFindings:0});
    for(const v of ['looks good','ACC_REVIEW: {"verdict":"approved","openFindings":3}','ACC_REVIEW: {"verdict":"changes_requested","openFindings":0}',
      'ACC_REVIEW: {"verdict":"approved","openFindings":0,"secret":"marker"}','ACC_REVIEW: {"verdict":"inconclusive","openFindings":-1}'])expect(parseReview(v)).toBeUndefined();
  });
  it('takes identity from a clean local Git checkout, not reviewer text and not a network call',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'board-source-'));
    const git=(...a:string[])=>execFileSync('git',a,{cwd:root,encoding:'utf8',stdio:'pipe'}).trim();
    try{
      git('init','-b','feature');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
      fs.writeFileSync(path.join(root,'sample'),'v1');git('add','.');git('commit','-qm','base');
      git('remote','add','origin','https://github.com/'+PUBLIC_REPO+'.git');
      expect(await reviewedSource(root,'main',cfg)).toEqual({repo:PUBLIC_REPO,head:git('rev-parse','HEAD'),branch:'feature',base:'main'});
      fs.appendFileSync(path.join(root,'sample'),'new');expect(await reviewedSource(root,'main',cfg)).toBeUndefined();
      git('remote','set-url','origin','https://example.invalid/other/repository');expect(await reviewedSource(root,'main',cfg)).toBeUndefined();
    }finally{fs.rmSync(root,{recursive:true,force:true,maxRetries:5});}
  });
});
