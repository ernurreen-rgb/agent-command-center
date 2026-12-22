import { describe, it, expect, vi } from 'vitest';
import { createPrStatusReader } from '../electron/orchestrator/prStatus';
import { availability, observedAgentStatus, runSignals, STALE_ERROR_WINDOW_MS } from '../electron/orchestrator/agentAvailability';
import type { AgentAuthQuota, AgentRunLog, Mission } from '../electron/orchestrator/types';

const repo = 'ernurreen-rgb/sample', head = '1'.repeat(40);
const args = { repo, pr_number: 8 };
const metadata = (nameWithOwner = repo) => ({ data: { repository: { nameWithOwner, pullRequest: {
  headRefOid: head, mergeable: 'UNKNOWN', reviewDecision: null,
} } } });
const sample = (id: number) => ({ id, name: 'Build', status: 'completed', conclusion: 'success' });
describe('read-only PR snapshot', () => {
  it('reads a fixed query, then only latest runs for its exact head; projects safe fields', async () => {
    const secret = 'fixture-credential';
    const read = vi.fn()
      .mockResolvedValueOnce(metadata())
      .mockResolvedValueOnce({total_count: 1, check_runs: [{...sample(45), name: 'Build token=' + secret,
        output: {text: secret}, details_url: 'https://example.invalid/?token=' + secret}]});
    const result = await createPrStatusReader(read)(args);
    expect(result).toMatchObject({ok:true, head_sha:head, mergeable:'UNKNOWN', review_state:null, truncated:false,
      check_runs:[{name:'Build token=[REDACTED]', status:'completed', conclusion:'success', url:'https://github.com/' + repo + '/runs/45'}]});
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(read.mock.calls[0][0]).toEqual(['graphql', '-f', expect.stringMatching(/^query=query\(/), '-f', 'name=sample', '-F', 'number=8']);
    expect(read.mock.calls[1][0]).toEqual(['--method','GET','repos/' + repo + '/commits/' + head + '/check-runs?filter=latest&per_page=100&page=1','--jq', expect.any(String)]);
  });

  it.each([{repo:'elsewhere/sample'}, {repo:'ernurreen-rgb/'}, {repo:'ernurreen-rgb/a/b'},
    {repo:'https://github.com/' + repo}, {pr_number:'8'}, {pr_number:0}, {pr_number:1.2}, {operation:'write'}])(
    'rejects invalid input before consulting the reader: %j', async patch => {
      const read = vi.fn();
      expect(await createPrStatusReader(read)({...args,...patch})).toMatchObject({ok:false});
      expect(read).not.toHaveBeenCalled();
    });
  it('does not follow a renamed/transferred repo, or expose provider diagnostics', async () => {
    const read = vi.fn().mockResolvedValueOnce(metadata('other/sample')).mockRejectedValueOnce(Error('private diagnostic'));
    const get = createPrStatusReader(read);
    const error = await get(args);
    expect(error.ok).toBe(false);
    expect(await get(args)).toEqual(error);
    expect(JSON.stringify(error)).not.toContain('private diagnostic');
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('reports incomplete large suites and bounds pagination', async () => {
    const read = vi.fn().mockResolvedValueOnce(metadata()).mockImplementation(async ([,,endpoint]) => {
      const page = Number(endpoint.split('page=').at(-1));
      return {total_count:301, check_runs:Array.from({length:100}, (_,i) => sample((page-1)*100+i+1))};
    });
    const r = await createPrStatusReader(read)(args);
    expect(r.check_runs).toHaveLength(300);
    expect(r.truncated).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);
  });
  it('does not mistake a missing/inaccessible checks result for green CI', async () => {
    const read = vi.fn().mockResolvedValueOnce(metadata()).mockResolvedValueOnce({});
    expect(await createPrStatusReader(read)(args)).toMatchObject({ok:false});
  });
});

const t = '2026-01-02T00:00:00.000Z', later = '2026-01-03T00:00:00.000Z', now = Date.parse(t);
const auth: AgentAuthQuota = {agent:'codex', checkedAt:t, loggedIn:true, quotas:[]};
const run = (status: string, finishedAt: string, errorText?: string) => ({agent:'codex',status,finishedAt,errorText}) as AgentRunLog;
describe('observed agent availability', () => {
  it.each([['insufficient credits','out_of_credit'], ['usage limit reached','usage_limit']])('recognizes %s, keeps diagnostics private', (msg, kind) => {
    const r = availability(true,true,'error',auth,{failure:run('failed',t,msg + ' secret=private resets at ' + later)},now);
    expect(r).toEqual({state:kind,last_error:kind,last_error_at:t,reset_at:later});
  });
  it('a successful run clears a previous operational block but not the last-error history', () => {
    const signals = runSignals([{runs:[run('completed',later),run('failed',t,'insufficient credit')]} as Mission]);
    const a = availability(true,true,'idle',auth,signals.get('codex'),now);
    expect(a).toMatchObject({state:'available',last_error:'out_of_credit',last_error_at:t,reset_at:null});
  });
  it('uses all exhausted windows, ignores expired ones and never guesses a missing reset', () => {
    const empty = (resetsAt?:string) => ({group:'all',label:'window',percentRemaining:0,resetsAt});
    const state = (...quotas: AgentAuthQuota['quotas']) => availability(true,true,'idle',{...auth,quotas},undefined,now);
    expect(state(empty(t))).toMatchObject({state:'available',reset_at:null});
    expect(state(empty(t),empty(later))).toMatchObject({state:'usage_limit',reset_at:later});
    expect(state(empty(),empty(later))).toMatchObject({state:'usage_limit',reset_at:null});
  });
  it('distinguishes disabled, disconnected, busy and unknown agents', () => {
    expect(availability(false,true,'idle',auth).state).toBe('disabled');
    expect(availability(true,false,'idle',auth).state).toBe('offline');
    expect(availability(true,true,'working',auth).state).toBe('busy');
    expect(availability(true,true,'idle',{...auth,loggedIn:null}).state).toBe('unknown');
    expect(availability(true,true,'idle',{...auth,loggedIn:false,error:'not logged in'})).toMatchObject({state:'unauthenticated',last_error_at:t,last_error:'authentication_error'});
  });
});

describe('verified recovery', () => {
  it('merges public delivery receipts with runs and never uses a private or unsuccessful delivery',()=>{
    const future='2026-01-04T00:00:00.000Z', publicRun={...run('failed',t),agent:'duet'};
    const delivered={outcome:'delivered',at:later,httpStatus:200};
    const signals=runSignals([
      {runs:[publicRun],webhookDeliveries:[delivered,{...delivered,at:future,outcome:'unknown'},{...delivered,at:future,httpStatus:429}]},
      {dotsWorkerOnly:true,runs:[{...run('completed',future),agent:'dots'}],webhookDeliveries:[{...delivered,at:future}]},
    ] as Mission[]);
    expect(signals.get('duet')).toEqual({failure:publicRun,success:later});
    expect(signals.get('dots')).toBeUndefined();
  });

  it('clears an earlier probe error using newer evidence, including when login status is unknown',()=>{
    const signal={success:later};
    const failedAuth={...auth,loggedIn:null,error:'synthetic provider error'};
    expect(observedAgentStatus(true,true,'error',failedAuth,signal,Date.parse(later),t)).toMatchObject({
      liveState:'idle',availability:{state:'available',last_error:'run_error',last_error_at:t}});
    expect(availability(true,true,'idle',failedAuth,{success:t},now).state).toBe('error');
    expect(availability(true,true,'idle',{...failedAuth,loggedIn:false},signal,Date.parse(later)).state).toBe('unauthenticated');
  });

  it.each(['insufficient credits','usage limit reached'])('preserves active %s with a future reset and normalizes once expired',msg=>{
    const signal={failure:run('failed',t,msg+' resets at '+later)};
    expect(observedAgentStatus(true,true,'error',auth,signal,now+STALE_ERROR_WINDOW_MS)).toMatchObject({liveState:'error',
      availability:{reset_at:later,state:msg.startsWith('usage')?'usage_limit':'out_of_credit'}});
    expect(observedAgentStatus(true,true,'error',auth,signal,Date.parse(later))).toMatchObject({
      liveState:'idle',availability:{state:'available',reset_at:null,last_error_at:t}});
  });

  it('does not expire an explicit authentication failure or a still exhausted quota window',()=>{
    const at=now+STALE_ERROR_WINDOW_MS;
    expect(availability(true,true,'error',auth,{failure:run('failed',t,'insufficient credits')},at))
      .toMatchObject({state:'out_of_credit',reset_at:null});
    expect(availability(true,true,'error',{...auth,error:'authentication failed'},undefined,at)).toMatchObject({
      state:'error',last_error:'authentication_error'});
    expect(availability(true,true,'error',{...auth,quotas:[{group:'all',label:'window',percentRemaining:0,resetsAt:later}]},
      {failure:run('failed',t)},at)).toMatchObject({state:'usage_limit',reset_at:later});
  });
});
