import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {ACC_REPOSITORY,cleanEnv,eligible,hex,git,syncOpenBranch} from './prAutoSync';
import {halt,readQueuePr,validPr,type MergeQueueDriver,type QueuePr,type Check} from './mergeQueue';
const exec=promisify(execFile), route='repos/'+ACC_REPOSITORY,transport='https://github.com/'+ACC_REPOSITORY+'.git';
type Gh=(args:string[])=>Promise<unknown>;
const gh:Gh=async args=>JSON.parse((await exec('gh',['api','--hostname','github.com',...args],
  {env:cleanEnv(),shell:false,windowsHide:true,timeout:15000,maxBuffer:512*1024})).stdout);
export function mergePolicy(repo:unknown,protection:unknown){
  const r=repo as {full_name?:string;delete_branch_on_merge?:boolean;allow_merge_commit?:boolean};
  const p=protection as {required_status_checks?:{strict?:boolean;contexts?:unknown[];checks?:unknown[]};
    enforce_admins?:{enabled?:boolean};required_linear_history?:{enabled?:boolean};allow_force_pushes?:{enabled?:boolean}};
  return r?.full_name===ACC_REPOSITORY&&r.delete_branch_on_merge===false&&r.allow_merge_commit===true&&
    p?.enforce_admins?.enabled===true&&p.required_linear_history?.enabled===false&&p.allow_force_pushes?.enabled===false&&
    p.required_status_checks?.strict===true&&Boolean(p.required_status_checks.contexts?.length||p.required_status_checks.checks?.length);
}
export async function exactQueueDiff(pr:QueuePr,head:string,remote=transport){
  if(!eligible(pr.branch)||!hex(head)||!hex(pr.main))return halt('review_error');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'acc-exact-review-'));
  try{
    await git(dir,['init','--bare','--quiet','--template=']);
    await git(dir,['fetch','--no-tags','--no-recurse-submodules',remote,'refs/heads/main:refs/check/main','refs/heads/'+pr.branch+':refs/check/pr']);
    if(await git(dir,['rev-parse','refs/check/main'])!==pr.main||await git(dir,['rev-parse','refs/check/pr'])!==head||
       await git(dir,['merge-base',pr.main,head])!==pr.main)return halt('review_error');
    const args=['diff','--no-ext-diff','--no-textconv','--no-renames'];
    if((await git(dir,[...args,'--numstat',pr.main,head,'--'])).split('\n').some(r=>r.startsWith('-\t-\t')))return halt('review_error');
    const diff=await git(dir,[...args,'--full-index',pr.main,head,'--'],true);
    if(Buffer.byteLength(diff)>96*1024||diff.includes('\uFFFD'))return halt('review_error');
    return diff;
  }finally{await fs.rm(dir,{recursive:true,force:true});}
}
export function createMergeQueueDriver(review:MergeQueueDriver['review'],request:Gh=gh):MergeQueueDriver{
  const get=(p:string,jq:string)=>request(['--method','GET',route+p,'--jq',jq]);
  return {
    pr:async n=>{
      if(!validPr(n))return halt('pr_ineligible');
      const [pr,main]=await Promise.all([get('/pulls/'+n,'{number,state,draft,merged,head:{ref:.head.ref,sha:.head.sha,repo:{full_name:.head.repo.full_name}},base:{ref:.base.ref,repo:{full_name:.base.repo.full_name}}}'),
        get('/git/ref/heads/main','{sha:.object.sha}')]);
      return readQueuePr(n,pr,(main as {sha?:unknown}|null)?.sha);
    },
    sync:(pr,current,beforePush)=>syncOpenBranch(pr,current,transport,pr.main,beforePush),
    checks:async head=>{
      if(!hex(head))return halt('ci_unavailable');
      const rows:Check[]=[],seen=new Set<number>();let total:number|undefined, verified=false;
      for(let page=1;page<=3;page++){
        const batch=(await get('/commits/'+head+'/check-runs?filter=latest&per_page=100&page='+page,'{total_count,check_runs:[.check_runs[]|{id,name,head_sha,status,conclusion,app_slug:.app.slug,details_url}]}')) as {total_count?:unknown;check_runs?:Array<Check&{head_sha?:string;app_slug?:string;details_url?:string}>};
        if(!batch||!Number.isSafeInteger(batch.total_count)||Number(batch.total_count)<0||
          (total!==undefined&&total!==batch.total_count)||!Array.isArray(batch.check_runs)||batch.check_runs.length>100)return halt('ci_unavailable');
        total=Number(batch.total_count);
        for(const c of batch.check_runs){
          if(c.head_sha!==head||!Number.isSafeInteger(c.id)||c.id<=0||seen.has(c.id)||typeof c.name!=='string'||
            typeof c.status!=='string'||(c.conclusion!==null&&typeof c.conclusion!=='string'))return halt('ci_unavailable');
          seen.add(c.id);rows.push({id:c.id,name:c.name,status:c.status,conclusion:c.conclusion});
          if(c.name==='verify'&&c.app_slug==='github-actions'&&typeof c.details_url==='string'&&
            /^https:\/\/github\.com\/ernurreen-rgb\/agent-command-center\/actions\/runs\/\d+\/job\/\d+(?:[?#].*)?$/.test(c.details_url)&&
            c.status==='completed'&&c.conclusion==='success')verified=true;
        }
        if(rows.length===total)return verified?rows:[...rows,{id:0,name:'verify',status:'waiting',conclusion:null}];
        if(rows.length>total||batch.check_runs.length<100)return halt('ci_unavailable');
      }
      return halt('ci_unavailable');
    },
    review,
    mergeAllowed:async()=>{
      const [r,p]=await Promise.all([get('','{full_name,delete_branch_on_merge,allow_merge_commit}'),
        get('/branches/main/protection','{required_status_checks,enforce_admins,required_linear_history,allow_force_pushes}')]);
      return mergePolicy(r,p);
    },
    merge:async(pr,head)=>{
      if(!validPr(pr.number)||!hex(head))return halt('merge_error');
      const r=await request(['--method','PUT',route+'/pulls/'+pr.number+'/merge','-f','merge_method=merge','-f','sha='+head,
        '--jq','{merged,sha}']) as {merged?:boolean;sha?:unknown};
      if(r?.merged===false)return halt('merge_error');
      if(r?.merged!==true||!hex(r.sha))return halt('merge_unverified');
      return r.sha;
    },
    verifyParents:async(merge,main,head)=>{
      if(![merge,main,head].every(hex))return false;
      const r=await get('/git/commits/'+merge,'{sha,parents:[.parents[].sha]}') as {sha?:string;parents?:string[]};
      return r?.sha===merge&&r.parents?.length===2&&r.parents[0]===main&&r.parents[1]===head;
    },
  };
}
