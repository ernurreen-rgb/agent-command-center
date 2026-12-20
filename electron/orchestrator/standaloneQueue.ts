import crypto from 'node:crypto';
import { activeLease, CLAIM_MS, OFFER_MS, WORK_MS, WAKE_DELAYS, type StandaloneLease } from './standalone';
import type { DotsBridgeServer } from './dotsBridge';
import { projectNameFromPath } from './dotsBridge';
import type { StateStore } from './store';
import { isPrivateStreamLine } from './streamPrivacy';
import type { Mission } from './types';

const digest = (...values: string[]) => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
const absent = {ok:false, error:'Task not available.'};
const time = () => new Date().toISOString();

// Preserve the original request digest for pre-existing standalone tasks.
const contentId = (title:string,prompt:string,project:string,rounds:number) =>
  rounds === 3 ? digest(title,prompt,project) : digest(title,prompt,project,String(rounds));
export class StandaloneQueue {
  constructor(private readonly store: StateStore, private readonly bridge: DotsBridgeServer,
    private readonly closing: () => boolean, private readonly occupied: () => boolean,
    private readonly changed: () => void, private readonly clean: (text:string) => string, private readonly terminal: (m:Mission) => void) {}

  used(worker: string) { return this.store.getMissions().some(m => m.standalone?.worker === worker) || this.store.spentWorker(worker); }
  busy() { return this.store.getMissions().some(m => activeLease(m.standalone)); }
  visible(m: Mission, owner?: string) {
    return !m.dotsWorkerOnly || (!!owner && m.standalone?.owner === owner && this.bridge.validOwner(owner));
  }

  private allowed(m: Mission) {
    const s = m.standalone!, cfg = this.store.getSettings();
    return !this.store.spentWorker(s.worker) && !this.closing() && cfg.remoteControl?.paused === false && cfg.agents.dots.enabled &&
      cfg.projectPath === m.projectPath && Date.now() < s.deadline &&
      this.bridge.validOwner(s.owner) && this.bridge.retainsWorkerLease(s.worker);
  }

  private save(m: Mission) {
    m.updatedAt = time();
    this.store.commitStandalone(m); // throws on I/O failure: no claim, dispatch, or ACK
    this.changed();
  }

  stop(m: Mission, reason: string) {
    if (!activeLease(m.standalone)) return;
    const next = structuredClone(m);
    next.standalone!.phase = 'aborted'; next.standalone!.reason = reason; next.status = 'aborted';
    const run=next.runs[0];
    if (run) {run.status='aborted';run.errorText=reason;run.finishedAt=time();}
    this.save(next); this.terminal(next);
  }

  tick() {
    if (this.closing()) return;
    for (const m of this.store.getMissions()) {
      const s = m.standalone;
      if (!s || !activeLease(s)) continue;
      if (!this.allowed(m)) {
        this.stop(m, Date.now() >= s.deadline ? 'Task deadline elapsed; not retried.' : 'Permission or project changed; not retried.');
      } else if (s.phase === 'pending' && !this.bridge.waitingForStaticTunnel() && s.wakeAttempts <= WAKE_DELAYS.length && s.nextWake <= Date.now()) {
        const n = structuredClone(m), lease = n.standalone!;
        lease.nextWake = Date.now() + (WAKE_DELAYS[lease.wakeAttempts] ?? CLAIM_MS);
        lease.wakeAttempts++;
        this.save(n);
        void this.bridge.wakeWorker(lease.worker, () => {
          const latest = this.store.getMission(n.id);
          return !!latest && latest.standalone?.phase === 'pending' && this.allowed(latest);
        });
      }
    }
  }

  previous(owner: string, title: string, prompt: string, project: string, key: string, rounds = 3) {
    if (!this.bridge.validOwner(owner)) return absent;
    const content = contentId(title,prompt,project,rounds), request = digest(owner,key || content);
    const prior = this.store.getMissions().find(m => m.standalone?.request === request);
    if (prior) return prior.standalone?.content === content ? this.summary(prior) : {ok:false,error:'Request id already used with different input.'};
    if (this.store.spentRequest(request)) return {ok:false,error:'Request unavailable in the durable ledger.'};
  }

  enqueue(owner: string, invited: string, title: string, prompt: string, project: string, key: string, review: Pick<Mission, 'maxReviewRounds' | 'acceptanceCriteria'> = {maxReviewRounds:3}) {
    if (!this.bridge.validOwner(owner)) return absent;
    const rounds = review.maxReviewRounds ?? 3;
    const content = contentId(title,prompt,project,rounds), request = digest(owner,key || content);
    const existing = this.previous(owner,title,prompt,project,key,rounds);
    if (existing) return existing;
    this.tick();
    if (this.busy() || this.occupied()) return {ok:false,error:'Dots is busy. Retry with the same request_id.', retry_after_ms:2000};
    const worker = this.bridge.inviteWorker();
    if (!worker || worker !== invited) return {ok:false,error:'Connect exactly one unused, desktop-approved Dots /mcp/worker OAuth grant. A shared connection cannot run this task.'};
    const id = 'm_' + crypto.randomUUID(), taskId = 'dot_' + crypto.randomUUID(), at = time();
    const lease: StandaloneLease = {taskId,owner,worker,request,content,phase:'pending',deadline:Date.now()+CLAIM_MS,wakeAttempts:0,nextWake:0};
    const m: Mission = {...review,id,title,projectPath:project,chiefAgent:'dots',workspaceMode:'direct',missionMode:'chief',
      status:'running',remoteSource:'duet',dotsWorkerOnly:true,standalone:lease,createdAt:at,updatedAt:at,
      sessions:{},approvals:[],reports:[],messages:[],runs:[{id:'run_'+crypto.randomUUID(),missionId:id,
        agent:'dots',isChief:false,taskTitle:title,prompt,cwd:project,status:'running',startedAt:at,
        sessionId:taskId,outputText:'',streamLines:[],publicProgress:[]}],directives:[{id:'dir_'+crypto.randomUUID(),missionId:id,
        createdAt:at,text:prompt,chiefAgent:'dots',targetAgent:'dots',source:'duet',isDirect:true,workspaceMode:'direct'}]};
    // No callback/await between exact consent checks and the atomic on-disk enqueue.
    if (!this.allowed(m)) return absent;
    this.save(m);
    this.tick();
    return this.summary(m);
  }

  private summary(m: Mission) {
    return {ok:true,agent:'dots',mission_id:m.id,task_id:m.standalone!.taskId,project_path:m.projectPath,
      project_name:projectNameFromPath(m.projectPath),queued:activeLease(m.standalone),state:m.standalone!.phase};
  }

  worker(worker:string, name:string, args:Record<string,unknown>) {
    const empty = {ok:true,agent:'dots',count:0,tasks:[]};
    if (name === 'get_connection_status') return {connected:true,agent:'dots',worker_only:true};
    const m = this.store.getMissions().find(m => m.standalone?.worker === worker);
    if (!m) return name === 'get_pending_tasks' ? empty : absent;
    const s = m.standalone!;
    if (name !== 'get_pending_tasks' && args.task_id !== s.taskId) return absent;
    if (name === 'get_pending_tasks' && s.phase !== 'pending' && s.phase !== 'offered') return empty;
    if (name === 'reply_to_task' && (s.phase === 'completed' || s.phase === 'failed')) {
      // A lost ACK may be recovered, never an additional write, output disclosure or new work.
      const receipt = digest(String(args.status ?? 'completed'), String(args.response ?? '').trim());
      return receipt === s.receipt && this.bridge.validOwner(s.owner)
        ? {ok:true,task_id:s.taskId,delivered:true} : absent;
    }
    if (!activeLease(s) || !this.allowed(m)) {
      if (activeLease(s)) this.stop(m, 'Worker lease expired or permissions changed.');
      return name === 'get_pending_tasks' ? empty : absent;
    }
    const next = structuredClone(m), lease = next.standalone!;
    if (name === 'get_pending_tasks') {
      if (s.phase === 'pending') {
        lease.phase = 'offered';
        lease.deadline = Math.min(s.deadline, Date.now() + OFFER_MS);
        this.save(next);
      }
      const current = this.store.getMission(m.id);
      if (!current || current.standalone?.phase !== 'offered' || !this.allowed(current)) return empty;
      return {...empty,count:1,tasks:[{task_id:s.taskId,mission_id:m.id,from:'duet',title:m.title,
        prompt:m.directives[0].text,project_path:m.projectPath,project_name:projectNameFromPath(m.projectPath),
        created_at:m.createdAt,status:'offered',acknowledge_before:current.standalone.deadline}]};
    }
    if (name === 'claim_task') {
      const attempt = args.attempt_id;
      if (typeof attempt !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(attempt)) return absent;
      if (s.phase === 'claimed' && s.attempt === attempt) return {ok:true,task_id:s.taskId,claimed:true};
      if (s.phase !== 'offered') return absent;
      lease.phase = 'claimed'; lease.attempt = attempt; lease.deadline = Date.now() + WORK_MS;
      this.save(next);
      return {ok:true,task_id:s.taskId,claimed:true};
    }
    if (s.phase !== 'claimed') return absent;
    const terminal = name === 'reply_to_task';
    if (!terminal && name !== 'report_task_progress') return absent;
    const raw = terminal ? args.response : args.message;
    if (typeof raw !== 'string' || !raw.trim() || raw.length > (terminal ? 100_000 : 2000)) return {ok:false,error:'Invalid message.'};
    if (terminal && args.status !== undefined && args.status !== 'completed' && args.status !== 'failed') return {ok:false,error:'Invalid status.'};
    const run=next.runs[0];
    if (!terminal && ((run.publicProgress?.length ?? 0) >= 200 || isPrivateStreamLine(raw))) return {ok:false,error:'Only bounded public progress is accepted.'};
    const status = args.status === 'failed' ? 'failed' : 'completed';
    const body=this.clean(raw.trim());
    if (terminal) {
      (next.messages ??= []).push({id:'msg_'+crypto.randomUUID(),missionId:m.id,createdAt:time(),from:'dots',to:'duet',
        kind:'direct_reply',title:'Результат',body,status});
      run.status=status;run.finishedAt=time();run.outputText=body;
      lease.phase = status; lease.receipt = digest(status,raw.trim()); next.status = status;
    } else { (run.publicProgress ??= []).push({at:time(),text:body}); }
    this.save(next);
    if (terminal) this.terminal(next);
    return {ok:true,task_id:s.taskId,...(terminal?{delivered:true}:{})};
  }
}
