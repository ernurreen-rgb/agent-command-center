import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {getDefaultSettings,StateStore} from '../electron/orchestrator/store';
import {halt,MergeQueue,parseExactReview,readQueuePr,type MergeQueueDriver} from '../electron/orchestrator/mergeQueue';
import {ACC_REPOSITORY,syncOpenBranch} from '../electron/orchestrator/prAutoSync';
import {createMergeQueueDriver,exactQueueDiff,mergePolicy,parseProtectionResponse} from '../electron/orchestrator/mergeQueueGithub';
import {trustedQueueFrame} from '../electron/orchestrator/mergeQueueDesktop';
import {OrchestratorEngine} from '../electron/orchestrator/engine';
import * as runners from '../electron/orchestrator/runners';
import * as queueGithub from '../electron/orchestrator/mergeQueueGithub';
const sha=(c:string)=>c.repeat(40), verdict=(head:string,verdict='approved',openFindings=0)=>'ACC_REVIEW: '+JSON.stringify({verdict,head,openFindings});

it('requires desktop main frame identity and exact trusted renderer URL',()=>{
  const url='file:///app/dist/index.html';
  const frame={url},sender={mainFrame:frame},win={isDestroyed:()=>false,webContents:sender};
  const accepted=(s:unknown,f:unknown,w:unknown)=>trustedQueueFrame(s as never,f as never,w as never,url);
  expect(accepted(sender,frame,win)).toBe(true);
  expect(accepted({},frame,win)).toBe(false);
  expect(accepted(sender,{url},win)).toBe(false);
  expect(accepted(sender,frame,null)).toBe(false);
  frame.url='file:///app/dist/elsewhere.html';
  expect(accepted(sender,frame,win)).toBe(false);
});
describe('merge queue stops and durable approvals',()=>{
  let dir:string,store:StateStore,q:MergeQueue,io:MergeQueueDriver;
  const report=vi.fn();
  const state={number:1,branch:'feat/one',head:sha('a'),main:sha('b')};
  const okCheck={id:1,name:'verify',status:'completed',conclusion:'success'};
  function setup() {
    q=new MergeQueue(store,io,()=>{},report,{intervalMs:1,maxCiMs:15});
    q.enqueue(1,'desktop');q.enqueue(2,'duet');
  }
  beforeEach(()=>{
    dir=fs.mkdtempSync(path.join(os.tmpdir(),'acc-queue-'));store=new StateStore(dir);report.mockClear();
    io={
      pr:vi.fn(async n=>({...state,number:n})),
      sync:vi.fn(async(_pr,current)=>{await current();return {kind:'unchanged',head:state.head,main:state.main};}),
      checks:vi.fn(async()=>[okCheck]),
      review:vi.fn(async(_,h)=>verdict(h)),
      mergeAllowed:vi.fn(async()=>true),
      merge:vi.fn(async()=>sha('c')),
      verifyParents:vi.fn(async()=>true),
    };
    setup();
  });
  afterEach(()=>fs.rmSync(dir,{recursive:true,force:true}));
  async function done(){await vi.waitFor(()=>expect(q.list().running).toBe(false),{timeout:5000,interval:10});}
  it('accepts a unique final verdict without storing reviewer prose',async()=>{
    vi.mocked(io.review).mockResolvedValue('Review explanation\nDO NOT LOG SYNTHETIC CREDENTIAL\n\n  '+verdict(state.head)+'\r\n');
    expect(q.start().ok).toBe(true);await done();
    const json=JSON.stringify([q.list(),report.mock.calls,new StateStore(dir).getMergeQueueItems()]);
    expect(json).not.toContain('DO NOT LOG');expect(json).not.toContain('Review explanation');
    expect(q.list().items[0]).toMatchObject({stage:'awaiting_merge_approval',review:{head:state.head,verdict:'approved',openFindings:0}});
  });
  it('rejects duplicate marker lines, trailing prose, duplicate keys and extra fields',()=>{
    const head=state.head,ok=verdict(head);
    expect(parseExactReview('One note\n\n'+ok+'\n',head)).toMatchObject({head,verdict:'approved',openFindings:0});
    for(const output of [ok+'\n'+ok,ok+'\n'+verdict(head,'changes_requested',3),'  ACC_REVIEW: invalid\n'+ok,
      ok+'\nAnother ending',ok.replace('"openFindings":0','"openFindings":1,"openFindings":0'),
      ok.replace('"openFindings":0','"openFindings":0,"private":"excluded"')])
      expect(parseExactReview(output,head)).toBeUndefined();
  });
  it('stops at default gate after the exact reviewer; exact desktop approval starts only that PR',async()=>{
    expect(getDefaultSettings().mergeQueue?.allowMergeToMain).toBe(false);
    expect(q.start().ok).toBe(true);await done();
    expect(q.list().items[0]).toMatchObject({stage:'awaiting_merge_approval',stopReason:'merge_gate_off',ci:'green',
      review:{head:state.head,verdict:'approved'}});
    expect(io.review).toHaveBeenCalledWith(expect.anything(),state.head,'antigravity',expect.any(AbortSignal));
    expect(io.merge).not.toHaveBeenCalled();
    expect(q.start({prNumber:1,head:sha('d')}).ok).toBe(false);
    expect(q.start({prNumber:1,head:state.head}).ok).toBe(true);await done();
    expect(q.list().items.map(i=>i.stage)).toEqual(['merged','queued']);
    expect(io.merge).toHaveBeenCalledTimes(1);expect(q.list().allowMergeToMain).toBe(false);
  });
  it.each([
    ['merge_conflict',(io:MergeQueueDriver)=>vi.mocked(io.sync).mockResolvedValue({kind:'conflict'})],
    ['ci_failed',(io:MergeQueueDriver)=>vi.mocked(io.checks).mockResolvedValue([{...okCheck,conclusion:'failure',name:'Authorization: Bearer RAW-PRIVATE'}])],
    ['ci_failed',(io:MergeQueueDriver)=>vi.mocked(io.checks).mockResolvedValue([{...okCheck,conclusion:'cancelled'}])],
    ['ci_failed',(io:MergeQueueDriver)=>vi.mocked(io.checks).mockResolvedValue([{...okCheck,conclusion:'timed_out'}])],
    ['ci_timeout',(io:MergeQueueDriver)=>vi.mocked(io.checks).mockResolvedValue([])],
    ['ci_unavailable',(io:MergeQueueDriver)=>vi.mocked(io.checks).mockRejectedValue(Error('RAW-PRIVATE'))],
    ['changes_requested',(io:MergeQueueDriver)=>vi.mocked(io.review).mockResolvedValue(verdict(state.head,'changes_requested',1))],
    ['review_inconclusive',(io:MergeQueueDriver)=>vi.mocked(io.review).mockResolvedValue(verdict(sha('e')))],
    ['review_inconclusive',(io:MergeQueueDriver)=>vi.mocked(io.review).mockResolvedValue(verdict(state.head,'approved',2))],
    ['review_inconclusive',(io:MergeQueueDriver)=>vi.mocked(io.review).mockResolvedValue('RAW-PRIVATE')],
    ['review_error',(io:MergeQueueDriver)=>vi.mocked(io.review).mockRejectedValue(Error('RAW-PRIVATE'))],
    ['head_changed',(io:MergeQueueDriver)=>{vi.mocked(io.pr).mockResolvedValueOnce(state).mockResolvedValueOnce(state).mockResolvedValue({...state,head:sha('f')});}],
    ['head_changed',(io:MergeQueueDriver)=>{vi.mocked(io.review).mockImplementation(async()=>{vi.mocked(io.pr).mockResolvedValue({...state,head:sha('d')});return verdict(state.head);});}],
    ['head_changed',(io:MergeQueueDriver)=>{vi.mocked(io.mergeAllowed).mockImplementation(async()=>{vi.mocked(io.pr).mockResolvedValue({...state,head:sha('d')});return true;});}],
    ['main_changed',(io:MergeQueueDriver)=>{vi.mocked(io.mergeAllowed).mockImplementation(async()=>{vi.mocked(io.pr).mockResolvedValue({...state,main:sha('d')});return true;});}],
    ['merge_policy_unavailable',(io:MergeQueueDriver)=>vi.mocked(io.mergeAllowed).mockResolvedValue(false)],
    ['pr_ineligible',(io:MergeQueueDriver)=>vi.mocked(io.pr).mockImplementation(async()=>halt('pr_ineligible'))],
  ] as const)('stops FIFO without leaking errors or reviewer data (%s)',async(reason,alter)=>{
    alter(io);q.setGate(true); expect(q.start().ok).toBe(true);await done();
    expect(q.list().items[0]).toMatchObject({stage:'stopped',stopReason:reason});
    expect(q.list().items[1].stage).toBe('queued');expect(io.merge).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledExactlyOnceWith(1,'stopped',reason);
    expect(JSON.stringify([q.list(),report.mock.calls])).not.toContain('RAW-PRIVATE');
  });
  it('cancels the front item during checks without advancing on its own',async()=>{
    let resume!:(v:[])=>void;
    vi.mocked(io.checks).mockImplementation(()=>new Promise(r=>{resume=r;}));
    q.setGate(true);q.start();
    await vi.waitFor(()=>expect(resume).toBeTypeOf('function'));
    expect(q.remove(1).ok).toBe(true);resume([]);await done();
    expect(q.list().items.map(i=>i.prNumber)).toEqual([2]);
    expect(io.merge).not.toHaveBeenCalled();
  });
  it('stops at pause and keeps remote additions outside the approved batch',async()=>{
    q.remove(2);q.setGate(true);
    let reply!:(v:string)=>void;vi.mocked(io.review).mockImplementation(()=>new Promise(r=>{reply=r;}));
    q.start();await vi.waitFor(()=>expect(reply).toBeTypeOf('function'));
    q.enqueue(2,'duet');reply(verdict(state.head));await done();
    expect(q.list().items.map(i=>i.stage)).toEqual(['merged','queued']);
    store.updateSettings({remoteControl:{...store.getSettings().remoteControl,paused:true}});
    expect(q.start().ok).toBe(false);
  });
  it.each(['checking','merging'] as const)('reloads %s without replaying a write',stage=>{
    store.commitMergeQueue([{id:'first',prNumber:1,stage,source:'desktop'},{id:'second',prNumber:2,stage:'queued',source:'duet'}]);
    q.setGate(true);store=new StateStore(dir);q=new MergeQueue(store,io,()=>{},report);
    expect(q.list()).toMatchObject({running:false,allowMergeToMain:true,items:[{stage:'stopped',
      stopReason:stage==='merging'?'merge_unverified':'interrupted'},{stage:'queued'}]});
    expect(io.pr).not.toHaveBeenCalled();
    if(stage==='merging')expect(q.start().ok).toBe(false);
  });
  it('does not continue if a merge was not confirmed with both exact parents',async()=>{
    q.setGate(true);vi.mocked(io.verifyParents).mockResolvedValue(false);q.start();await done();
    expect(q.list().items[0]).toMatchObject({stage:'stopped',stopReason:'merge_unverified'});
    expect(q.start().ok).toBe(false);expect(io.merge).toHaveBeenCalledTimes(1);
  });
});

describe('isolated bare Git queue and GitHub adapter',()=>{
  let dir:string;
  beforeEach(()=>{dir=fs.mkdtempSync(path.join(os.tmpdir(),'acc-merge-fixture-'));});
  afterEach(()=>fs.rmSync(dir,{recursive:true,force:true}));
  it.each([false,true])('checks real refs and performs normal two-parent sync commits; conflict=%s',async conflict=>{
    const remote=path.join(dir,'bare'),work=path.join(dir,'work');
    fs.mkdirSync(remote);fs.mkdirSync(work);
    const g=(cwd:string,...argv:string[])=>execFileSync('git',argv,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true}).trim();
    const w=(...argv:string[])=>g(work,...argv);
    const r=(...argv:string[])=>g(remote,...argv);
    const add=(file:string,text:string)=>{fs.writeFileSync(path.join(work,file),text);w('add',file);w('commit','-m','fixture '+text);};
    r('init','--bare','--initial-branch=main');w('init','--initial-branch=main');
    w('config','user.name','ACC fixture');w('config','user.email','fixture@example.test');
    add('shared','base');const base=w('rev-parse','HEAD');
    for(const [branch,i] of [['feat/one','1'],['feat/two','2']]){
      w('checkout','-b',branch,base);add(conflict&&i==='1'?'shared':'feature-'+i,i);w('push',remote,branch);
    }
    w('checkout','main');add(conflict?'shared':'main-change','upstream');w('push',remote,'main');
    const initial=r('rev-parse','main'), oldHead=r('rev-parse','feat/one');
    const store=new StateStore(path.join(dir,'state'));const merges:Array<{head:string;main:string}>=[];
    const seen=new Map<string,number>();
    const review=vi.fn(async (pr,head)=>{
      const diff=await exactQueueDiff(pr,head,remote);expect(diff).toContain('feature-'+pr.number);return verdict(head);
    });
    const io:MergeQueueDriver={
      pr:async n=>{const branch=n===1?'feat/one':'feat/two';return {number:n,branch,head:r('rev-parse',branch),main:r('rev-parse','main')};},
      sync:(p,current,beforePush)=>syncOpenBranch(p,current,remote,p.main,beforePush),
      checks:async head=>{
        seen.set(head,(seen.get(head)??0)+1);
        return [{id:17,name:'verify',status:seen.get(head)===1?'in_progress':'completed',conclusion:seen.get(head)===1?null:'success'}];
      },
      review,mergeAllowed:async()=>true,merge:async()=>{throw Error('fixture not installed');},
      verifyParents:async (merge,main,head)=>r('show','-s','--format=%P',merge)===main+' '+head,
    };
    io.merge=async(pr,head)=>{
      expect(r('rev-parse','main')).toBe(pr.main);expect(r('rev-parse',pr.branch)).toBe(head);
      expect(r('show','-s','--format=%P',head).split(' ')[1]).toBe(pr.main);
      const merge=r('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit-tree',
        r('rev-parse',head+'^{tree}'),'-p',pr.main,'-p',head,'-m','synthetic merge');
      r('update-ref','refs/heads/main',merge,pr.main);merges.push({head,main:merge});return merge;
    };
    const q=new MergeQueue(store,io,()=>{},()=>{},{intervalMs:1,maxCiMs:30000});
    q.enqueue(1,'desktop');q.enqueue(2,'desktop');q.setGate(true);q.start();
    await vi.waitFor(()=>expect(q.list().running).toBe(false),{timeout:25000});
    if(conflict){
      expect(merges).toEqual([]);expect(q.list().items[0].stopReason).toBe('merge_conflict');
      expect(r('rev-parse','feat/one')).toBe(oldHead);expect(r('rev-parse','main')).toBe(initial);return;
    }
    expect(merges).toHaveLength(2);
    expect(q.list().items.map(i=>i.stage)).toEqual(['merged','merged']);
    expect(r('show','-s','--format=%P',merges[1].head).split(' ')[1]).toBe(merges[0].main);
    expect(r('rev-parse','feat/one')).toBe(merges[0].head);expect(r('rev-parse','feat/two')).toBe(merges[1].head);
    expect(r('for-each-ref','--format=%(refname)','refs/tags')).toBe('');
    expect(review.mock.calls.map(c=>c[1])).toEqual(merges.map(m=>m.head));
  });
  it('uses exact check pages and only the ordinary SHA-guarded merge API',async()=>{
    const head=sha('a'),main=sha('b'),merge=sha('c');
    const request=vi.fn(async(args:string[])=>{
      if(args.includes('--method')&&args.includes('PUT'))return {merged:true,sha:merge};
      if(args[2].includes('/git/commits/'))return {sha:merge,parents:[main,head]};
      if(args[2].endsWith('/git/ref/heads/main'))return {sha:main};
      if(args[2].endsWith('/pulls/9'))return {number:9,state:'open',draft:false,merged:false,
        head:{ref:'feat/test',sha:head,repo:{full_name:ACC_REPOSITORY}},base:{ref:'main',repo:{full_name:ACC_REPOSITORY}}};
      const identity={app_slug:'github-actions',details_url:'https://github.com/ernurreen-rgb/agent-command-center/actions/runs/11/job/22'};
      if(args[2].endsWith('&page=2'))return {total_count:101,
        check_runs:[{...identity,id:101,head_sha:head,name:'verify',status:'completed',conclusion:'success'}]};
      return {total_count:101,check_runs:Array.from({length:100},(_,i)=>({id:i+1,head_sha:head,name:'verify',status:'completed',conclusion:'success'}))};
    });
    const driver=createMergeQueueDriver(async()=>'',request);
    expect(await driver.checks(head)).toHaveLength(101);
    const untrusted=createMergeQueueDriver(async()=>'',async()=>({total_count:1,check_runs:[{id:51,head_sha:head,name:'verify',status:'completed',conclusion:'success'}]}));
    expect((await untrusted.checks(head)).at(-1)).toMatchObject({status:'waiting',name:'verify'});
    const pr=await driver.pr(9);expect(pr).toEqual({head,main,number:9,branch:'feat/test'});
    expect(await driver.merge(pr,head)).toBe(merge);expect(await driver.verifyParents(merge,main,head)).toBe(true);
    expect(request.mock.calls.find(([args])=>args[1]==='PUT')![0].slice(0,7)).toEqual(['--method','PUT','repos/'+ACC_REPOSITORY+'/pulls/9/merge','-f','merge_method=merge','-f','sha='+head]);
    request.mockResolvedValue({total_count:301,check_runs:[]});
    await expect(driver.checks(head)).rejects.toThrow('ci_unavailable');
  });
  it.each([
    [404,'Branch not protected',false,true],
    [404,'Branch not protected',true,false],
    [404,'Not Found',false,false],
    [403,'Branch not protected',false,false],
    [500,'Branch not protected',false,false],
  ] as const)('validates protection status=%s message=%s protected=%s',async(status,message,protectedFlag,ok)=>{
    const response=parseProtectionResponse('HTTP/2.0 '+status+' fixture\r\nContent-Type: application/json\r\n\r\n'+JSON.stringify({message}));
    const driver=createMergeQueueDriver(async()=>'', async args=>{
      if(args[2].endsWith('/protection')){expect(args).toContain('--include');return response;}
      if(args[2].endsWith('/branches/main'))return {name:'main',protected:protectedFlag};
      return {full_name:ACC_REPOSITORY,allow_merge_commit:true,delete_branch_on_merge:false};
    });
    expect(await driver.mergeAllowed()).toBe(ok);
  });
  it('rejects malformed response bodies, ambiguous errors and failed CLI reads',async()=>{
    expect(()=>parseProtectionResponse('gh: Branch not protected (HTTP 404)')).toThrow('merge_policy_unavailable');
    expect(()=>parseProtectionResponse('HTTP/1.1 404 Not Found\n\nnot JSON')).toThrow('merge_policy_unavailable');
    const driver=createMergeQueueDriver(async()=>'',async()=>{throw Error('fixture request failure');});
    expect(await driver.mergeAllowed()).toBe(false);
  });
  it('uses only redacted data in the real engine reviewer path',async()=>{
    const key='sk-proj-'+'A'.repeat(31), privateBlock='fixture-synthetic-key-lines';
    const rawDiff='diff --git a/test b/test\n+++ b/test\n+  '+key+
      '\n+-----BEGIN OPENSSH PRIVATE KEY-----\n+'+privateBlock+'\n+-----END OPENSSH PRIVATE KEY-----';
    const head=sha('a'),main=sha('b');
    const diff=vi.spyOn(queueGithub,'exactQueueDiff').mockResolvedValue(rawDiff);
    const cli=vi.spyOn(runners,'runCliAgent').mockImplementation(async opts=>{
      expect(opts).toMatchObject({agent:'codex',isChief:false,permissionPreset:'safe',queueReview:true,bridgeToken:''});
      expect(opts.prompt).toContain('redacted, JSON-encoded unified diff');expect(opts.prompt).toContain('[REDACTED');expect(opts.prompt).toContain(head);
      expect(opts.prompt).not.toContain(key);expect(opts.prompt).not.toContain(privateBlock);
      return {ok:true,aborted:false,exitCode:0,usage:{},outputText:'do not record this prose\n'+verdict(head)};
    });
    const engine=new OrchestratorEngine(dir,dir,{onSnapshotChanged(){},onNotify(){},onStreamEvent(){}});
    try{
      engine.getSnapshot().cliStatuses.codex.installed=true;
      const pr={head,main,number:31,branch:'feat/test'};
      const output=await (engine as any).reviewQueuedPr(pr,head,'codex',new AbortController().signal);
      expect(diff).toHaveBeenCalledExactlyOnceWith(pr,head);expect(cli).toHaveBeenCalledTimes(1);
      expect(parseExactReview(output,head)).toMatchObject({head,verdict:'approved'});
      expect(JSON.stringify(engine.getSnapshot().mergeQueue)).not.toContain('do not record');
      expect(JSON.stringify(engine.getSnapshot().mergeQueue)).not.toContain(key);
    }finally{await engine.shutdown();vi.restoreAllMocks();}
  });
  it('rejects forks, protected names, closed, draft and wrong-base PRs and invalid merge policy',()=>{
    const ref={ref:'feat/test',sha:sha('a'),repo:{full_name:ACC_REPOSITORY}};
    const pr={number:1,state:'open',merged:false,draft:false,head:ref,base:{...ref,ref:'main'}};
    expect(readQueuePr(1,pr,sha('b')).head).toBe(ref.sha);
    for(const patch of [{state:'closed'},{draft:true},{merged:true},{head:{...ref,ref:'master'}},
      {head:{...ref,repo:{full_name:'fork/repo'}}},{base:{...pr.base,ref:'other'}}])
      expect(()=>readQueuePr(1,{...pr,...patch},sha('b'))).toThrow('pr_ineligible');
    const r={full_name:ACC_REPOSITORY,delete_branch_on_merge:false,allow_merge_commit:true};
    const p={status:200,body:{required_linear_history:{enabled:false}}};
    const unprotected={status:404,body:{message:'Branch not protected'}};
    expect(mergePolicy(r,p)).toBe(true);
    expect(mergePolicy(r,unprotected,{name:'main',protected:false})).toBe(true);
    expect(mergePolicy(r,{status:200,body:{required_linear_history:{enabled:true}}})).toBe(false);
    expect(mergePolicy(r,{status:200,body:{required_linear_history:{enabled:'false'}}})).toBe(false);
    expect(mergePolicy(r,{status:200,body:{}})).toBe(false);
    expect(mergePolicy(r,unprotected,{name:'other',protected:false})).toBe(false);
    expect(mergePolicy(r,unprotected)).toBe(false);
    expect(mergePolicy({...r,delete_branch_on_merge:undefined},p)).toBe(false);
    expect(mergePolicy({...r,delete_branch_on_merge:true},p)).toBe(false);
    expect(mergePolicy({...r,allow_merge_commit:false},p)).toBe(false);
  });
});
