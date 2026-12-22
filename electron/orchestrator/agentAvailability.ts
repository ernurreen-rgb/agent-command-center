import type { AgentAuthQuota, AgentId, AgentRunLog, LiveAgentState, Mission } from './types';

const iso = (t: unknown) => typeof t === 'string' && Number.isFinite(Date.parse(t)) ? new Date(t).toISOString() : null;
function diagnostic(text: string) {
  if (/insufficient[_ -]?(?:credit|quota)|(?:no|out of|low|exhausted) (?:available )?credits?|credit balance|billing (?:limit|quota)/i.test(text)) return 'out_of_credit';
  if (/rate[_ -]?limit|usage[_ -]?limit|quota.{0,20}(?:exceeded|exhausted|reached)|(?:limit|capacity).{0,10}reached|too many requests|\b429\b/i.test(text)) return 'usage_limit';
  if (/not logged in|authentication failed|invalid api key|requires authentication/i.test(text)) return 'authentication_error';
  return 'run_error';
}

export const STALE_ERROR_WINDOW_MS = 60 * 60_000;
export interface AgentSignal { failure?: AgentRunLog; success?: string }

export function noteSuccess(signal: AgentSignal, time: unknown) {
  const at = iso(time);
  if (at && at > (signal.success ?? '')) signal.success = at;
}

// Use only persisted public mission outcomes and verified bridge observations.
export function runSignals(missions: Mission[]) {
  const signals = new Map<AgentId, AgentSignal>();
  for (const m of missions) {
    if (m.dotsWorkerOnly || m.standalone) continue;
    for (const run of m.runs) {
      const at = iso(run.finishedAt);
      if (!at || (run.status !== 'failed' && run.status !== 'completed')) continue;
      const signal = signals.get(run.agent) ?? {};
      if (run.status === 'failed' && at >= (iso(signal.failure?.finishedAt) ?? '')) signal.failure = run;
      if (run.status === 'completed') noteSuccess(signal, at);
      signals.set(run.agent, signal);
    }
    for (const delivery of m.webhookDeliveries ?? []) {
      if (delivery.outcome !== 'delivered' ||
          (delivery.httpStatus !== undefined && !(delivery.httpStatus >= 200 && delivery.httpStatus < 300))) continue;
      const signal = signals.get('duet') ?? {};
      noteSuccess(signal, delivery.at);
      signals.set('duet', signal);
    }
  }
  return signals;
}

export function availability(enabled: boolean, installed: boolean, live: LiveAgentState['state'], auth: AgentAuthQuota,
  signal?: AgentSignal, now = Date.now(), errorAt?: string) {
  return observedAgentStatus(enabled, installed, live, auth, signal, now, errorAt).availability;
}

export function observedAgentStatus(enabled: boolean, installed: boolean, live: LiveAgentState['state'], auth: AgentAuthQuota,
  signal?: AgentSignal, now = Date.now(), errorAt?: string) {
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
  const liveErrorAt = live === 'error' ? iso(errorAt) : null;
  if (liveErrorAt && liveErrorAt > (at ?? '')) {
    at = liveErrorAt;
    error = 'run_error';
    errorText = '';
  }
  const success = iso(signal?.success);
  // Only strictly newer evidence can supersede a failure. A single clock tick is not enough.
  const recovered = !!at && !!success && success > at;
  const exhausted = auth.quotas.filter(q => q.percentRemaining === 0 && !(iso(q.resetsAt) && Date.parse(q.resetsAt!) <= now));
  const resets = exhausted.map(q => iso(q.resetsAt)).sort();
  // An exhausted window with an unknown reset still blocks recovery.
  let reset = resets.length && resets.every(Boolean) ? resets.at(-1)! : null;
  let limit = !recovered && (error === 'out_of_credit' || error === 'usage_limit');
  let limitExpired = false;
  if (limit && !exhausted.length) {
    const hint = /(?:resets?(?: at)?|try again at)[:\s]+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))/i.exec(errorText);
    reset = iso(hint?.[1]);
    if (reset && Date.parse(reset) <= now) { limit = false; reset = null; limitExpired = true; }
  }
  const reachable = enabled && installed && auth.loggedIn !== false;
  const stale = reachable && !recovered && !!at && now - Date.parse(at) >= STALE_ERROR_WINDOW_MS &&
    !exhausted.length && error === 'run_error';
  const liveState = live === 'error' && !exhausted.length && (recovered || stale || limitExpired) ? 'idle' : live;
  const stillError = !recovered && !stale && !limitExpired && (live === 'error' || Boolean(error));
  const state = !enabled ? 'disabled' : !installed ? 'offline' : auth.loggedIn === false ? 'unauthenticated' :
    exhausted.length ? 'usage_limit' : limit ? error : liveState === 'working' || liveState === 'waiting_approval' ? 'busy' :
    stillError ? 'error' : auth.loggedIn === null && !success && !stale && !limitExpired ? 'unknown' : 'available';
  return { liveState, availability: { state, last_error: error, last_error_at: at, reset_at: reset,
    ...(stale && state === 'available' ? {summary:`available (last error at ${at})`} : {}) } };
}
