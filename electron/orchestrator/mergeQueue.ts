import crypto from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {ACC_REPOSITORY, eligible, hex, type OpenPr, type SyncResult} from './prAutoSync';
import type {StateStore} from './store';
import type {AgentId,MergeQueueItem,MergeQueueView,MergeStage,MergeStop} from './types';

export const validPr = (n:unknown): n is number => typeof n==='number' && Number.isInteger(n) && n>0 && n<=2147483647;
export const queueNames=['merge_queue_enqueue','merge_queue_list','merge_queue_remove'] as const;
export const isQueueTool=(name:string)=>queueNames.some(n=>n===name);
export const queueTools=queueNames.map(name=>{
  const readOnlyHint=name==='merge_queue_list';
  return {name,description:readOnlyHint?'Read ACC’s merge queue.':name.endsWith('enqueue')?
    'Append an ACC PR; only the desktop can authorize or start this queue.':'Remove an ACC PR from the queue before a write is dispatched.',
    annotations:{readOnlyHint,destructiveHint:!readOnlyHint,idempotentHint:readOnlyHint,openWorldHint:false},
    inputSchema:{type:'object',additionalProperties:false,properties:readOnlyHint?{}:{pr_number:{type:'integer',minimum:1,maximum:2147483647}},
      ...(readOnlyHint?{}:{required:['pr_number']})}};
});
export type QueuePr=OpenPr & {main:string};
export type Check={id:number; name:string; status:string; conclusion:string|null};
export interface MergeQueueDriver {
  pr(n:number):Promise<QueuePr>;
  sync(pr:QueuePr,current:()=>Promise<boolean>,beforePush:()=>void):Promise<SyncResult>;
  checks(head:string):Promise<Check[]>;
  review(pr:QueuePr,head:string,reviewer:AgentId,signal:AbortSignal):Promise<string>;
  mergeAllowed():Promise<boolean>;
  merge(pr:QueuePr,head:string):Promise<string>;
  verifyParents(merge:string,main:string,head:string):Promise<boolean>;
}
class QueueFailure extends Error {constructor(readonly code:MergeStop){super(code);}}
export const halt=(reason:MergeStop):never=>{throw new QueueFailure(reason);};
export function readQueuePr(n:number,raw:unknown,main:unknown):QueuePr {
  const p=raw as {number?:unknown;state?:unknown;merged?:unknown;draft?:unknown;
    head?:{sha?:unknown;ref?:unknown;repo?:{full_name?:unknown}};
    base?:{ref?:unknown;repo?:{full_name?:unknown}}} | null;
  if(p?.number===n&&p.state==='open'&&p.merged===false&&p.draft===false&&p.base?.ref==='main'&&
    p.base.repo?.full_name===ACC_REPOSITORY&&p.head?.repo?.full_name===ACC_REPOSITORY&&typeof p.head.ref==='string'&&
    eligible(p.head.ref)&&hex(p.head.sha)&&hex(main))return {number:n,branch:p.head.ref,head:p.head.sha,main};
  return halt('pr_ineligible');
}
export function parseExactReview(output:string,head:string):MergeQueueItem['review'] {
  if(output.length>32768)return;
  const lines=output.split(/\r\n?|\n/).map(s=>s.trim()).filter(Boolean);
  if(lines.filter(s=>s.startsWith('ACC_REVIEW:')).length!==1)return;
  const m=/^ACC_REVIEW:\s+(\{[^\r\n]+\})$/.exec(lines.at(-1)??'');
  if(!m)return;
  // Require three flat fields so JSON.parse cannot silently collapse duplicate keys.
  const field=/"(?:verdict|head|openFindings)"\s*:\s*(?:"(?:approved|changes_requested|inconclusive|[a-f0-9]{40})"|(?:0|[1-9]\d*))/;
  const object=new RegExp('^\\{\\s*'+[field.source,field.source,field.source].join('\\s*,\\s*')+'\\s*\\}$');
  if(!object.test(m[1]))return;
  try{
    const r=JSON.parse(m[1]) as Record<string,unknown>;
    if(Object.keys(r).length!==3||r.head!==head||!Number.isSafeInteger(r.openFindings)||Number(r.openFindings)<0||
      (r.verdict!=='approved'&&r.verdict!=='changes_requested'&&r.verdict!=='inconclusive')||
      (r.verdict==='approved'&&r.openFindings!==0))return;
    return {head,verdict:r.verdict,openFindings:Number(r.openFindings)};
  }catch{return;}
}
function ci(checks:Check[]) {
  const failed=checks.filter(c=>['failure','cancelled','timed_out','action_required','startup_failure','stale'].includes(c.conclusion??''));
  if(failed.length)return {state:'failed' as const,checks:failed.slice(0,20).map(c=>/^(verify|build|typecheck|lint|test|CI)$/i.test(c.name)?c.name:'check #'+c.id)};
  if(checks.some(c=>!['queued','in_progress','waiting','requested','pending','completed'].includes(c.status)))return halt('ci_unavailable');
  if(!checks.length||checks.some(c=>c.status!=='completed'))return {state:'pending' as const};
  if(checks.every(c=>['success','neutral','skipped'].includes(c.conclusion??''))&&checks.some(c=>c.conclusion==='success'))return {state:'green' as const};
  return halt('ci_unavailable');
}
type Approval={prNumber:number;head:string};
type Run={batch:Set<string>; abort:AbortController; pr:number; writing:boolean; stopped?:MergeStop; approval?:Approval; gate:boolean};
export class MergeQueue {
  private run?:Run;
  private storageStop?:{id:string;reason:MergeStop};
  constructor(private store:StateStore,private driver:MergeQueueDriver,private changed:()=>void,
    private notify:(n:number,stage:MergeStage,reason?:MergeStop)=>void,private timing={intervalMs:15000,maxCiMs:1200000}) {}
  consentFingerprint(){return JSON.stringify([this.list(),this.store.getMergeQueueItems().map(i=>i.id)]);}
  list():MergeQueueView {
    return {allowMergeToMain:this.store.getSettings().mergeQueue?.allowMergeToMain===true,running:!!this.run,activePr:this.run?.pr??null,
      items:this.store.getMergeQueueItems().map(({id,...rest})=>({...rest,review:rest.review&&{...rest.review},checks:rest.checks&&[...rest.checks],
        ...(id===this.storageStop?.id?{stage:'stopped',stopReason:this.storageStop.reason}:{})}))};
  }
  private save(items:MergeQueueItem[]){this.store.commitMergeQueue(items);this.changed();}
  private patch(id:string,p:Partial<MergeQueueItem>){
    if(this.store.getMergeQueueItems().some(i=>i.id===id))this.save(this.store.getMergeQueueItems().map(i=>i.id===id?{...i,...p}:i));
  }
  enqueue(n:unknown,source:'desktop'|'duet'){
    const items=this.store.getMergeQueueItems();
    if(!validPr(n)||items.some(i=>i.prNumber===n)||items.length>=100)return {ok:false,error:'invalid_or_duplicate'};
    try{this.save([...items,{id:crypto.randomUUID(),prNumber:n,source,stage:'queued'}]);return {ok:true};}
    catch{return {ok:false,error:'storage_error'};}
  }
  remove(n:unknown){
    if(!validPr(n))return {ok:false,error:'invalid_pr'};
    const items=this.store.getMergeQueueItems(),item=items.find(i=>i.prNumber===n);
    if(!item)return {ok:false,error:'not_found'};
    if(this.run?.pr===n&&this.run.writing)return {ok:false,error:'write_in_progress'};
    try{this.save(items.filter(i=>i!==item));if(this.storageStop?.id===item.id)this.storageStop=undefined;if(this.run?.pr===n)this.stop();return {ok:true};}
    catch{return {ok:false,error:'storage_error'};}
  }
  setGate(allow:unknown){
    if(typeof allow!=='boolean')return {ok:false,error:'invalid_gate'};
    if(this.run?.writing)return {ok:false,error:'write_in_progress'};
    try{
      this.store.setMergeQueueGate(allow);
      if(!allow&&this.run){this.run.gate=false;this.run.approval=undefined;}
      this.changed();return {ok:true};
    }catch{return {ok:false,error:'storage_error'};}
  }
  start(approval?:Approval){
    if(this.run||this.store.getSettings().remoteControl.paused)return {ok:false,error:'busy_or_paused'};
    const items=this.store.getMergeQueueItems().filter(i=>i.stage!=='merged'),front=items[0];
    if(!front)return {ok:false,error:'queue_empty'};
    if(front.stopReason==='merge_unverified'||this.storageStop?.reason==='merge_unverified')return {ok:false,error:'check_github_before_removing'};
    if(approval&&(front.stage!=='awaiting_merge_approval'||front.prNumber!==approval.prNumber||!hex(approval.head)||
        front.expectedHead!==approval.head))return {ok:false,error:'invalid_approval'};
    const run:Run={batch:new Set((approval?[front]:items).map(i=>i.id)),abort:new AbortController(),pr:front.prNumber,
      writing:false,approval,gate:this.list().allowMergeToMain};
    this.run=run;this.storageStop=undefined;this.changed();void this.drain(run);
    return {ok:true};
  }
  stop(reason:'user_paused'|'remote_paused'|'interrupted'='user_paused'){
    if(!this.run)return {ok:true};
    this.run.stopped=reason;this.run.abort.abort();
    return this.run.writing?{ok:false,error:'write_in_progress'}:{ok:true};
  }
  private guard(run:Run){if(run.abort.signal.aborted||this.store.getSettings().remoteControl.paused)halt(run.stopped??'remote_paused');}
  private async drain(run:Run){
    try {
      while(!run.abort.signal.aborted){
        const item=this.store.getMergeQueueItems().find(i=>i.stage!=='merged');
        if(!item||!run.batch.has(item.id))break;
        run.pr=item.prNumber;
        try{await this.process(item,run);}
        catch(e){
          let reason=e instanceof QueueFailure?e.code:'storage_error';
          if(this.store.getMergeQueueItems().some(i=>i.id===item.id)){
            const stage=reason==='merge_gate_off'?'awaiting_merge_approval' as const:'stopped' as const;
            try{this.patch(item.id,{stage,stopReason:reason});}
            catch{reason=run.writing?'merge_unverified':'storage_error';this.storageStop={id:item.id,reason};}
            this.notify(item.prNumber,stage,reason);
          }else if(run.stopped)this.notify(item.prNumber,'stopped',run.stopped);
          break;
        }finally{run.writing=false;}
      }
    }finally{this.run=undefined;this.changed();}
  }
  private async process({id,prNumber:n,syncedMainSha}:MergeQueueItem,run:Run){
    const guard=()=>this.guard(run);
    const lookup=()=>this.driver.pr(n).catch(e=>{guard();if(e instanceof QueueFailure)throw e;return halt('pr_ineligible');});
    guard();
    this.patch(id,{stage:'preflight',expectedHead:undefined,syncedMainSha:undefined,ci:undefined,stopReason:undefined,checks:undefined,review:undefined});
    const pr=await lookup();guard();
    const same=async(head:string)=>{
      guard();const now=await lookup();guard();
      if(now.branch!==pr.branch||now.head!==head)halt('head_changed');
      if(now.main!==pr.main)halt('main_changed');
    };
    if(run.approval&&run.approval.head!==pr.head)halt('head_changed');
    if(run.approval&&syncedMainSha!==pr.main)halt('main_changed');
    this.patch(id,{stage:'syncing',expectedHead:pr.head,syncedMainSha:pr.main});
    let synced:SyncResult;
    try{synced=await this.driver.sync(pr,()=>same(pr.head).then(()=>true),()=>{guard();run.writing=true;});}
    catch(e){if(e instanceof QueueFailure)throw e;return halt('sync_error');}
    finally{run.writing=false;}
    guard();
    if(synced.kind==='stale'){await same(pr.head);halt('sync_error');}
    if(synced.kind==='conflict')halt('merge_conflict');
    const head=synced.kind==='synced'?synced.merge:synced.head;
    if(!hex(head)||synced.main!==pr.main)return halt('sync_error');
    if(run.approval&&run.approval.head!==head)halt('head_changed');
    this.patch(id,{stage:'checking',expectedHead:head,ci:'pending'});
    const check=async()=>{
      await same(head);
      let c:ReturnType<typeof ci>;
      try{c=ci(await this.driver.checks(head));}catch{this.patch(id,{ci:'unavailable'});return halt('ci_unavailable');}
      guard();if(c.state==='failed'){this.patch(id,{ci:'failed',checks:c.checks});halt('ci_failed');}
      return c.state;
    };
    const until=Date.now()+this.timing.maxCiMs;
    while(await check()!=='green'){
      if(Date.now()>=until)halt('ci_timeout');
      try{await sleep(Math.min(this.timing.intervalMs,Math.max(0,until-Date.now())),undefined,{signal:run.abort.signal});}
      catch{guard();return halt('ci_unavailable');}
    }
    this.patch(id,{stage:'reviewing',ci:'green'});await same(head);
    const reviewer=this.store.getSettings().pipeline.reviewerAgent;
    let review:MergeQueueItem['review'];
    try{review=parseExactReview(await this.driver.review(pr,head,reviewer,run.abort.signal),head);}
    catch{guard();return halt('review_error');}
    await same(head);
    if(!review)return halt('review_inconclusive');
    this.patch(id,{review});
    if(review.verdict!=='approved')halt(review.verdict==='changes_requested'?'changes_requested':'review_inconclusive');
    const gate=()=>(run.gate&&this.list().allowMergeToMain)||(run.approval?.prNumber===n&&run.approval.head===head);
    if(!gate())halt('merge_gate_off');
    if(await check()!=='green'){this.patch(id,{ci:'pending'});halt('ci_unavailable');}
    if(!await this.driver.mergeAllowed().catch(()=>false))halt('merge_policy_unavailable');
    await same(head);if(!gate())halt('merge_gate_off');
    if(this.store.getSettings().pipeline.reviewerAgent!==reviewer)halt('review_inconclusive');

    // GitHub protects HEAD, not base. Keep provider protection as-is.
    // The final base read can race; verify parents afterwards without trying to undo a server-side write.
    this.patch(id,{stage:'merging'});
    guard();if(!gate())halt('merge_gate_off');
    run.writing=true;
    const merge=await this.driver.merge(pr,head).catch(e=>{if(e instanceof QueueFailure)throw e;return halt('merge_unverified');});
    if(!hex(merge)||!await this.driver.verifyParents(merge,pr.main,head).catch(()=>false))halt('merge_unverified');
    try{this.patch(id,{stage:'merged',mergeCommitSha:merge,mergedAt:new Date().toISOString()});}catch{halt('merge_unverified');}
    this.notify(n,'merged');
  }
}
