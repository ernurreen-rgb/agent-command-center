import type { AgentId } from './types';

interface Waiter {
  mission: string;
  dependent: boolean;
  start(): void;
  cancel(): void;
}

/** One seat per agent; a seat remains occupied until its runner actually settles (even after Stop). */
export class AgentLanes {
  private owners = new Map<AgentId,{mission:string;chief:boolean}>();
  private waiting = new Map<AgentId,Waiter[]>();
  length(agent: AgentId) { return this.waiting.get(agent)?.length ?? 0; }
  busy(agent: AgentId) { return this.owners.has(agent); }

  private reaches(from:string, target:string, seen=new Set<string>()):boolean {
    if (from===target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const [agent,list] of this.waiting) {
      const owner=this.owners.get(agent);
      if (owner?.chief && list.some(q=>q.mission===from && q.dependent) && this.reaches(owner.mission,target,seen)) return true;
    }
    return false;
  }

  run<T>(agent:AgentId, mission:string, dependent:boolean, task:()=>Promise<T>, chief=false):Promise<T> {
    const owner=this.owners.get(agent);
    if (owner?.chief && dependent && this.reaches(owner.mission,mission))
      return Promise.reject(new Error('Agent queue dependency cycle.'));
    return new Promise<T>((resolve,reject)=>{
      const start=()=>{
        this.owners.set(agent,{mission,chief});
        const finish=()=>{
          this.owners.delete(agent);
          const q=this.waiting.get(agent);
          const next=q?.shift();
          if (!q?.length) this.waiting.delete(agent);
          next?.start();
        };
        const invoke=async()=>{try {resolve(await task());} catch(e) {reject(e);} finally {finish();}};
        void invoke();
      };
      if (!owner) return start();
      const q=this.waiting.get(agent) ?? [];
      this.waiting.set(agent,q);
      q.push({mission,dependent,start,cancel:()=>reject(new Error('Queued run cancelled.'))});
    });
  }
  cancel(mission:string) {
    for (const [a,q] of this.waiting) {
      for (const item of q.filter(x=>x.mission===mission)) item.cancel();
      const keep=q.filter(x=>x.mission!==mission);
      if (keep.length) this.waiting.set(a,keep); else this.waiting.delete(a);
    }
  }
}

/** Only the CLI adapter calls this on provider error envelopes. Never classify a worker reply or transcript. */
export function isProviderLimit(error:unknown):boolean {
  if (!error || typeof error!=='object' || Array.isArray(error)) return false;
  const e=error as Record<string,unknown>;
  const codes=['insufficient_quota','insufficient_credits','out_of_credits','usage_limit_reached','usage_limit_exceeded','quota_exceeded'];
  const code=e.code ?? e.type;
  if (typeof code==='string') return codes.includes(code);
  // Codex also emits turn.failed with just error.message. Require a provider-style exhaustion prefix.
  return typeof e.message==='string' &&
    /^(?:(?:you(?:'ve| have)? (?:hit|reached|exceeded) (?:your |the )?usage limit)|(?:usage (?:limit|quota)|credit balance) (?:reached|exceeded|exhausted|is too low)|insufficient (?:credits|quota))(?=[.:!\s]|$)/i.test(e.message);
}
