// The board is a read-only projection. No ref names, body text, URLs supplied by GitHub,
// reviewer prose, credentials, argv, or CLI diagnostics are ever included in its wire format.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readWithGh} from './prStatus';
import type {Mission} from './types';

export const PUBLIC_REPO='ernurreen-rgb/agent-command-center';
export const sandboxRepo=(s:unknown):s is string=>typeof s==='string' && /^ernurreen-rgb\/[a-z0-9][a-z0-9-]{0,65}-astra-sandbox$/.test(s);
const oid=(v:unknown):v is string=>typeof v==='string' && /^[0-9a-f]{40}$/.test(v);
const label=(v:unknown):v is string=>typeof v==='string' && /^[A-F0-9]{16}$/.test(v);
export interface BoardConfig {enabled:boolean; sandbox?:string; viewer?:string}
export interface Viewer {tag?:string; current:()=>boolean}
export type Verdict='approved'|'changes_requested'|'inconclusive';
export interface ReviewedSource {repo:string;branch:string;head:string;base?:string}
export interface ReviewEvidence extends ReviewedSource {verdict:Verdict;openFindings:number}
interface Candidate extends ReviewedSource {number:number;ci:string;headRepo:string|null}
export interface BoardRow {repo:string;number:number;head:string;ci:string;verdict:Verdict|null;openFindings:number|null}
export interface Board {rows:BoardRow[];unavailable:string[];viewer?:string}
const empty=():Board=>({rows:[],unavailable:[]});
export function allowed(repo:string,cfg:BoardConfig|undefined,v:Viewer|undefined) {
  if(cfg?.enabled!==true || !v?.current())return false;
  return repo===PUBLIC_REPO || (sandboxRepo(repo) && cfg.sandbox===repo && label(v.tag) && cfg.viewer===v.tag);
}
const QUERY=`query Board($name:String!,$after:String){repository(owner:"ernurreen-rgb",name:$name){
nameWithOwner isPrivate pullRequests(states:OPEN,first:100,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){
pageInfo{hasNextPage endCursor} nodes{number baseRefName headRefName headRefOid headRepository{nameWithOwner}
commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}}}}}`;
const states=['EXPECTED','PENDING','SUCCESS','FAILURE','ERROR'];
const text=(v:unknown):v is string=>typeof v==='string' && v.length>0 && v.length<512;
function parseNode(repo:string,v:any):Candidate {
  if(!Number.isSafeInteger(v?.number)||v.number<1||!oid(v.headRefOid)||!text(v.headRefName)||!text(v.baseRefName))throw Error('Invalid PR');
  const commit=v.commits?.nodes?.[0]?.commit,roll=commit?.statusCheckRollup;
  const ci=commit?.oid===v.headRefOid && states.includes(roll?.state)?roll.state:'UNKNOWN';
  return {repo,number:v.number,branch:v.headRefName,base:v.baseRefName,head:v.headRefOid,ci,
    headRepo:text(v.headRepository?.nameWithOwner)?v.headRepository.nameWithOwner.toLowerCase():null};
}
function validReview(v:unknown):v is Pick<ReviewEvidence,'openFindings'|'verdict'>{
  const d=v as any;
  return !!d && ['approved','changes_requested','inconclusive'].includes(d.verdict) &&
    Number.isSafeInteger(d.openFindings) && d.openFindings>=0 && d.openFindings<=100_000 &&
    (d.verdict!=='approved'||d.openFindings===0) && (d.verdict!=='changes_requested'||d.openFindings>0);
}
export function parseReview(output:string) {
  // A display-only result, never a launch, escalation, acceptance or merge instruction.
  const tail=output.trimEnd().split('\n').at(-1)?.trim()||'';
  if(!tail.startsWith('ACC_REVIEW: ')||tail.length>160)return;
  try {const d=JSON.parse(tail.slice(12));if(validReview(d) && Object.keys(d).length===2)return {verdict:d.verdict,openFindings:d.openFindings};}catch{}
}
export const reviewFormat='В последней строке укажи только ACC_REVIEW: {"verdict":"approved","openFindings":0} либо changes_requested / inconclusive с числом открытых замечаний. Это отметка ревью, а не приёмка или разрешение на действия.';
const exec=promisify(execFile);
export async function reviewedSource(path:string,base:string|undefined,config:BoardConfig|undefined):Promise<ReviewedSource|undefined>{
  if(config?.enabled!==true || !path)return;
  // Query only the already selected local mission checkout. Never fetch a remote to establish review identity.
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  const git=async(...argv:string[])=>(await exec('git',['-C',path,'-c','core.fsmonitor=false','-c','core.untrackedCache=false',...argv],
    {cwd:path,windowsHide:true,timeout:5000,maxBuffer:512*1024,env:{...env,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'}})).stdout.trim();
  try {
    const remote=await git('remote','get-url','origin');
    const repo=/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w-]+)(?:\.git)?$/.exec(remote)?.[1]?.toLowerCase();
    if(!repo || !(repo===PUBLIC_REPO || (sandboxRepo(repo)&&repo===config.sandbox)))return;
    const branch=await git('symbolic-ref','--quiet','--short','HEAD'),head=await git('rev-parse','HEAD');
    if(!text(branch)||!oid(head)||await git('status','--porcelain','--untracked-files=normal'))return;
    return {repo,branch,head,...(text(base)&&branch!==base?{base}:{})};
  }catch{return;}
}
export function createBoardReader(read:typeof readWithGh=readWithGh,now=Date.now){
  // Only GitHub metadata is cached, never a permission decision, mission verdict, or full response.
  const cache=new Map<string,{until:number;items:Candidate[]}>();
  let active=0;
  async function list(repo:string,guard:()=>boolean,cacheKey:string){
    if(!guard())throw Error();const hit=cache.get(cacheKey);if(hit && now()<hit.until)return hit.items;
    if(active>=4)throw Error();active++;
    try {
      const items=new Map<number,Candidate>(), cursors=new Set<string>();let after='';
      for(;;){
        if(!guard())throw Error();
        const a=['graphql','-f','query='+QUERY,'-f','name='+repo.split('/')[1],...(after?['-f','after='+after]:[])];
        const result:any=await read(a),r=result?.data?.repository,p=r?.pullRequests,pg=p?.pageInfo;
        if(!guard()||result?.errors||r?.nameWithOwner?.toLowerCase()!==repo||r.isPrivate!==(repo!==PUBLIC_REPO) ||
          !Array.isArray(p?.nodes)||p.nodes.length>100||typeof pg?.hasNextPage!=='boolean')throw Error();
        for(const n of p.nodes){const row=parseNode(repo,n);items.set(row.number,row);}
        if(!pg.hasNextPage)break;
        if(!text(pg.endCursor)||cursors.has(pg.endCursor)||!p.nodes.length)throw Error();
        cursors.add(pg.endCursor);after=pg.endCursor;
      }
      const rows=[...items.values()].sort((a,b)=>b.number-a.number);
      if(!guard())throw Error();if(cache.size>=4)cache.clear();cache.set(cacheKey,{until:now()+30_000,items:rows});return rows;
    }finally{active--;}
  }
  return async (getConfig:()=>BoardConfig|undefined,viewer:Viewer|undefined,missions:()=>Mission[]):Promise<Board>=>{
    const out=empty(),cfg=getConfig();if(!allowed(PUBLIC_REPO,cfg,viewer))return out;
    const repos=[PUBLIC_REPO,...(cfg?.sandbox && allowed(cfg.sandbox,cfg,viewer)?[cfg.sandbox]:[])];
    if(label(viewer?.tag))out.viewer=viewer.tag;
    for(const repo of repos){
      const guard=()=>allowed(repo,getConfig(),viewer);
      try{
        const rows=await list(repo,guard,repo===PUBLIC_REPO?repo:repo+'@'+viewer?.tag);if(!guard())continue;
        const evidence=missions().filter(m=>!m.dotsWorkerOnly).flatMap(m=>m.reports)
          .filter(r=>r.prReview?.repo===repo && validReview(r.prReview)).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
        const counts=new Map<string,number>();
        for(const row of rows)if(row.headRepo===repo){const key=JSON.stringify([row.branch,row.head]);counts.set(key,(counts.get(key)||0)+1);}
        for(const row of rows){
          if(!guard())break;
          const unique=counts.get(JSON.stringify([row.branch,row.head]))===1;
          const e=row.headRepo===repo?evidence.find(r=>{const v=r.prReview!;
            return v.branch===row.branch && v.head===row.head && (v.base?v.base===row.base:unique);})?.prReview:undefined;
          out.rows.push({repo,number:row.number,head:row.head,ci:row.ci,verdict:e?.verdict??null,openFindings:e?.openFindings??null});
        }
      }catch{if(guard())out.unavailable.push(repo);}
    }
    // A different session/setting must not inherit old rows while another repository was being awaited.
    out.rows=out.rows.filter(x=>allowed(x.repo,getConfig(),viewer));out.unavailable=out.unavailable.filter(r=>allowed(r,getConfig(),viewer));
    return viewer?.current()?out:empty();
  };
}
