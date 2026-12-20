import type { AgentAuthQuota, AgentId, AgentRunLog, LiveAgentState, Mission } from './types';

const iso = (t: unknown) => typeof t === 'string' && Number.isFinite(Date.parse(t)) ? new Date(t).toISOString() : null;
function diagnostic(text: string) {
  if (/insufficient[_ -]?(?:credit|quota)|(?:no|out of|low|exhausted) (?:available )?credits?|credit balance|billing (?:limit|quota)/i.test(text)) return 'out_of_credit';
  if (/rate[_ -]?limit|usage[_ -]?limit|quota.{0,20}(?:exceeded|exhausted|reached)|(?:limit|capacity).{0,10}reached|too many requests|\b429\b/i.test(text)) return 'usage_limit';
  if (/not logged in|authentication failed|invalid api key|requires authentication/i.test(text)) return 'authentication_error';
  return 'run_error';
}

// Runs are already persisted by the engine. Do not probe a provider, read credential
// files, or export provider output when a remote client asks for team status.
export function runSignals(missions: Mission[]) {
  const signals = new Map<AgentId, { failure?: AgentRunLog; success?: string }>();
  for (const m of missions) for (const run of m.runs) {
    const at = iso(run.finishedAt);
    if (!at || (run.status !== 'failed' && run.status !== 'completed')) continue;
    const signal = signals.get(run.agent) ?? {};
    if (run.status === 'failed' && at >= (iso(signal.failure?.finishedAt) ?? '')) signal.failure = run;
    if (run.status === 'completed' && at >= (signal.success ?? '')) signal.success = at;
    signals.set(run.agent, signal);
  }
  return signals;
}

export function availability(enabled: boolean, installed: boolean, live: LiveAgentState['state'], auth: AgentAuthQuota,
  signal?: { failure?: AgentRunLog; success?: string }, now = Date.now()) {
  const failure = signal?.failure;
  let at = iso(failure?.finishedAt);
  let errorText = [failure?.errorText?.slice(0, 4096), failure?.outputText?.slice(0, 4096)].filter(Boolean).join('\n');
  let error = failure ? diagnostic(errorText) : null;
  const probeAt = iso(auth.checkedAt);
  if (auth.error && probeAt && probeAt >= (at ?? '')) {
    errorText = auth.error;
    error = diagnostic(errorText);
    at = probeAt;
  }
  const exhausted = auth.quotas.filter(q => q.percentRemaining === 0 && !(iso(q.resetsAt) && Date.parse(q.resetsAt!) <= now));
  const resets = exhausted.map(q => iso(q.resetsAt)).sort();
  // All exhausted windows must recover; a missing reset makes full recovery unknown.
  let reset = resets.length && resets.every(Boolean) ? resets.at(-1)! : null;
  const activeError = !!at && (!signal?.success || signal.success <= at);
  let limit = activeError && (error === 'out_of_credit' || error === 'usage_limit');
  if (limit && !exhausted.length) {
    const hint = /(?:resets?(?: at)?|try again at)[:\s]+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))/i.exec(errorText);
    reset = iso(hint?.[1]);
    if (reset && Date.parse(reset) <= now) { limit = false; reset = null; }
  }
  const state = !enabled ? 'disabled' : !installed ? 'offline' : auth.loggedIn === false ? 'unauthenticated' :
    exhausted.length ? 'usage_limit' : limit ? error : live === 'working' || live === 'waiting_approval' ? 'busy' :
    live === 'error' || auth.error ? 'error' : auth.loggedIn === null ? 'unknown' : 'available';
  return { state, last_error: error, last_error_at: at, reset_at: reset };
}
