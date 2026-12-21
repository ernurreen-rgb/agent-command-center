import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import { StateStore } from '../electron/orchestrator/store';
import { ACCEPT, REJECT, REQUEST_FIXES } from '../electron/orchestrator/pipeline';
import type { AgentId, Mission, PipelineRoles, WorktreeDiffInfo } from '../electron/orchestrator/types';
import * as prSync from '../electron/orchestrator/prAutoSync';
import * as cli from '../electron/orchestrator/cliDetect';
import * as runners from '../electron/orchestrator/runners';
import * as worktrees from '../electron/orchestrator/worktree';

const success = (outputText: string): runners.RunAgentResult => ({
  ok: true, aborted: false, outputText, exitCode: 0, usage: {},
});
const localRoles: PipelineRoles = { workerAgent: 'codex', reviewerAgent: 'claude' };

// A stage can include several sequential git.exe launches on Windows.
const stageWait = { timeout: 15_000 };
const eventWait = { timeout: 5_000 };

describe('mission pipeline (public engine entry points, actual Git, MCP and local HTTP)', { timeout: 45_000 }, () => {
  let dir: string, state: string, project: string, base: string, duetKey: string;
  let engine: OrchestratorEngine;
  let hook: http.Server | undefined;
  const cliRun = vi.spyOn(runners, 'runCliAgent');
  const stages: string[] = [];
  const desktopDecision = vi.fn(async () => true);
  function newEngine() {
    return new OrchestratorEngine(state, dir, {
      onSnapshotChanged: (snapshot) => { const stage = snapshot.missions[0]?.pipeline?.stage; if (stage) stages.push(stage); },
      onStreamEvent: () => {}, onNotify: () => {}, onConfirmDotsConnection: async () => true,
      onConfirmRemoteRun: desktopDecision,
    });
  }
  const mission = (id: string) => engine.getSnapshot().missions.find((m) => m.id === id)!;
  async function finishAt(id: string, stage: NonNullable<Mission['pipeline']>['stage']) {
    await vi.waitFor(() => expect(mission(id).pipeline?.stage).toBe(stage), stageWait);
    return mission(id);
  }
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-pipeline-'));
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    state = path.join(dir, 'state'); project = path.join(dir, 'project');
    fs.mkdirSync(project);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' });
    git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'test@acc.local');
    fs.writeFileSync(path.join(project, 'sample'), 'baseline\n');
    git('add', 'sample'); git('commit', '-m', 'fixture');
    stages.length = 0;
    desktopDecision.mockReset().mockResolvedValue(true);
    const store = new StateStore(state);
    const defaults = store.getSettings();
    store.updateSettings({
      projectPath: project, missionMode: 'pipeline', workspaceMode: 'direct',
      agents: { ...defaults.agents, dots: { ...defaults.agents.dots, enabled: true } },
      dotsBridge: { ...defaults.dotsBridge, enabled: true, requireOAuth: true, autoStartTunnel: false },
    });
    store.flushSync();
    engine = newEngine();
    const seed = engine.getSnapshot();
    const installed = structuredClone(seed.cliStatuses);
    for (const a of ['claude', 'codex', 'antigravity'] as const) installed[a].installed = true;
    vi.spyOn(cli, 'detectAllClis').mockImplementation(async () => structuredClone(installed));
    vi.spyOn(cli, 'checkAgyMcpStatus').mockResolvedValue(false);
    vi.spyOn(cli, 'discoverAllModels').mockResolvedValue(seed.availableModels);
    vi.spyOn(cli, 'probeAllAuthQuotas').mockResolvedValue(seed.authQuotas);
    cliRun.mockReset().mockImplementation(async (opts) => success('answer from ' + opts.agent));
    await engine.init(); // Resolves only after the MCP bridge is listening.
    const dotsStatus = engine.getSnapshot().dotsStatus;
    expect(dotsStatus.running).toBe(true);
    base = dotsStatus.localUrl;
    duetKey = engine.generateDuetApiKey().apiKey;
  });
  afterEach(async () => {
    try {
      engine?.shutdown();
      const server = hook;
      hook = undefined;
      if (server?.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => err ? reject(err) : resolve());
          server.closeAllConnections();
        });
      }
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function postLocal(route: string, payload: string | URLSearchParams, key?: string) {
    const requestBody = payload.toString();
    return new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
      const req = http.request(new URL(route, base), {
        method: 'POST',
        // A close header on the next request alone doesn't prevent reusing an idle OAuth socket.
        agent: false,
        headers: {
          Connection: 'close',
          'Content-Type': typeof payload === 'string' ? 'application/json' : 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(requestBody),
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
        },
      }, (res) => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk: string) => { body += chunk; });
        res.once('end', () => resolve({ status: res.statusCode ?? 0, body, location: res.headers.location }));
        res.once('error', reject);
      });
      req.once('error', reject);
      req.end(requestBody);
    });
  }

  async function rpc(agent: AgentId | 'worker', key: string, method: string, params: object) {
    const res = await postLocal(agent === 'duet' ? '/mcp/duet' : agent === 'worker' ? '/mcp/worker' : '/mcp',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), key);
    expect(res.status).toBe(200);
    const json = JSON.parse(res.body); expect(json.error).toBeUndefined();
    return json.result;
  }
  async function tool(agent: 'dots' | 'duet' | 'worker', key: string, name: string, args: object = {}) {
    return JSON.parse((await rpc(agent, key, 'tools/call', { name, arguments: args })).content[0].text);
  }
  // Exercise normal client registration + desktop consent + PKCE. All HTTP stays on loopback.
  async function connectDots(worker = false) {
    const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const reg = await postLocal('/oauth/register',
      JSON.stringify({ client_name: 'ChatGPT Test', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }));
    expect(reg.status).toBe(201);
    const { client_id } = JSON.parse(reg.body);
    const verifier = crypto.randomBytes(32).toString('base64url');
    const auth = await postLocal('/oauth/authorize', new URLSearchParams({
      client_id, redirect_uri: redirect, state: 'fixture', decision: 'approve', ...(worker ? {resource:base+'/mcp/worker'} : {}),
      code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    }));
    expect(auth.status).toBe(302);
    // Read the redirect without following it outside the fixture.
    const location = new URL(auth.location!);
    expect(location.searchParams.get('state')).toBe('fixture');
    const code = location.searchParams.get('code')!;
    expect(code).toBeTruthy();
    const token = await postLocal('/oauth/token', new URLSearchParams({
      grant_type: 'authorization_code', code_verifier: verifier, code, client_id, redirect_uri: redirect,
    }));
    expect(token.status).toBe(200);
    return JSON.parse(token.body).access_token;
  }
  async function receiver() {
    const events: Array<Record<string, any>> = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
      const event = JSON.parse(Buffer.concat(chunks).toString());
      res.setHeader('Connection', 'close');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(event.type === 'verification' ? { challenge: event.challenge } : { ok: true }), () => {
        if (event.type !== 'verification') events.push(event);
      });
    });
    hook = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    return { events, url: 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/hook' };
  }

  it.each([false,true])('records reviewer evidence only for the clean unchanged reviewed commit (dirty=%s)',async changed=>{
    const head=execFileSync('git',['rev-parse','HEAD'],{cwd:project,encoding:'utf8'}).trim();
    execFileSync('git',['remote','add','origin','https://github.com/ernurreen-rgb/agent-command-center.git'],{cwd:project});
    engine.updateSettings({prBoard:{enabled:true},pipeline:localRoles});
    cliRun.mockResolvedValueOnce(success('work')).mockImplementationOnce(async args=>{
      expect(args.prompt).toContain('ACC_REVIEW:');
      if(changed)fs.appendFileSync(path.join(project,'sample'),'during review');
      return success('fixture review\nACC_REVIEW: {"verdict":"changes_requested","openFindings":2}');
    });
    const {missionId}=await engine.sendDirective({text:'Review local fixture'});
    const m=await finishAt(missionId,'duet_acceptance');
    if(changed)expect(m.reports.at(-1)?.prReview).toBeUndefined();
    else expect(m.reports.at(-1)?.prReview).toEqual({repo:'ernurreen-rgb/agent-command-center',head,branch:'main',verdict:'changes_requested',openFindings:2});
    expect(m.status).toBe('waiting_approval'); // a PR verdict never answers the acceptance card.
  });
  it('passes acceptance criteria and the PR-board verdict format to the same reviewer', async () => {
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/ernurreen-rgb/agent-command-center.git'], { cwd: project });
    engine.updateSettings({ prBoard: { enabled: true }, pipeline: localRoles });
    const criteria = 'A synthetic report must include the approved sample.';
    cliRun.mockResolvedValueOnce(success('fixture work')).mockResolvedValueOnce(
      success('fixture review\nACC_REVIEW: {"verdict":"approved","openFindings":0}'),
    );
    const { missionId } = await engine.sendDirective({ text: 'Review local fixture', acceptanceCriteria: criteria });
    const m = await finishAt(missionId, 'duet_acceptance');
    const reviewer = cliRun.mock.calls[1][0].prompt;
    expect(reviewer).toContain(criteria);
    expect(reviewer).toContain('ACC_REVIEW:');
    expect(m.reports.at(-1)?.prReview).toMatchObject({ verdict: 'approved', openFindings: 0 });
    expect(m.status).toBe('waiting_approval');
  });

  it.each(['delegate_to_local_agent', 'start_mission'] as const)(
    '%s queues just one authenticated Dots worker, streams public progress and notifies Duet', async (name) => {
      const dots = await connectDots(true);
      const { events, url } = await receiver();
      const settings = engine.getSnapshot().settings;
      engine.updateSettings({ workspaceMode: 'worktree',
        remoteControl: { ...settings.remoteControl, requireDesktopConfirm: true },
        dotsBridge: { ...settings.dotsBridge, duetWebhookUrl: url } });
      engine.updateProjectContext(project, { memory: 'fixture-private-project-memory' });
      const other = engine.createMission({ title: 'unrelated local work', chiefAgent: 'codex' });
      const args = name === 'start_mission' ? { chief_agent: 'dots', title: 'Fixture' } : { target_agent: 'dots', task_title: 'Fixture' };
      const sub = await rpc('worker', dots, 'events/subscribe', { name: 'app.message.created', arguments: { channel: 'default' },
        delivery: { url, secret: 'whsec_' + crypto.randomBytes(32).toString('base64') } });
      expect(sub.id).toBeTruthy();
      await rpc('duet', duetKey, 'events/subscribe', {name:'app.message.created',delivery:{url,secret:'fixture-owner-secret'}});
      const started = await tool('duet', duetKey, name, { ...args, prompt: 'Summarize the sample' });
      expect(started).toMatchObject({ ok: true, agent: 'dots', queued: true, project_path: project });
      const id = started.mission_id, m = mission(id);
      expect(id).not.toBe(other.id);
      expect(mission(other.id).directives).toHaveLength(0);
      expect(m).toMatchObject({ dotsWorkerOnly: true, missionMode: 'chief', chiefAgent: 'dots', remoteSource: 'duet', workspaceMode: 'direct' });
      expect(m.worktreePath).toBeUndefined();
      expect(m.runs.map(r => [r.agent,r.isChief])).toEqual([['dots',false]]);
      expect(desktopDecision).toHaveBeenCalledWith(expect.objectContaining({ sourceAgent:'duet', action:name }));
      const hints=()=>events.filter(e=>e.data?.channel==='default');
      // A slow receiver may see the initial hint and up to two bounded retries before it first polls.
      // Exercise the retry deliberately on one route; generic hints are not additional tasks.
      const minimum=name==='delegate_to_local_agent'?2:1;
      await vi.waitFor(()=>expect(hints().length).toBeGreaterThanOrEqual(minimum),stageWait);
      const tasks=(await tool('worker',dots,'get_pending_tasks')).tasks;
      expect(tasks).toHaveLength(1);
      const [task]=tasks;
      expect(task).toMatchObject({ mission_id:id, from:'duet', title:'Fixture', prompt:'Summarize the sample' });
      const checkHints=()=>{
        expect(hints().length).toBeGreaterThanOrEqual(minimum); expect(hints().length).toBeLessThanOrEqual(3);
        for(const hint of hints()) {expect(JSON.stringify(hint)).not.toContain(task.prompt);expect(hint.data.task_id).toBeUndefined();}
      };
      checkHints();
      expect((await tool('worker', dots, 'claim_task',{task_id:task.task_id,attempt_id:'execution'})).claimed).toBe(true);
      expect((await tool('worker', dots, 'report_task_progress', { task_id:task.task_id, message:'Sample checked' })).ok).toBe(true);
      const feed = () => tool('duet', duetKey, 'get_mission_feed', { mission_id:id });
      expect((await feed()).entries).toContainEqual(expect.objectContaining({ text:'[progress dots] Sample checked' }));
      const failed = name === 'delegate_to_local_agent';
      await tool('worker', dots, 'reply_to_task', { task_id:task.task_id, response:'Synthetic result', status:failed?'failed':'completed' });
      await vi.waitFor(() => expect(mission(id).status).toBe(failed?'failed':'completed'), eventWait);
      expect((await feed()).entries.some((e: { text: string }) => e.text.includes('[dots → duet') && e.text.includes('Synthetic result'))).toBe(true);
      const terminal=()=>events.filter(e=>e.data?.event==='mission_'+mission(id).status);
      await vi.waitFor(()=>expect(terminal()).toHaveLength(1),eventWait);
      checkHints();
      expect(events).toHaveLength(hints().length+1);
      expect(terminal()[0].data).toMatchObject({event:'mission_'+mission(id).status,mission_id:id,remote_source:'duet'});
      expect((await tool('worker',dots,'reply_to_task',{ task_id:task.task_id,response:'Second receipt' })).ok).toBe(false);
      expect(cliRun).not.toHaveBeenCalled();
    });

  it('reserves the Dots worker role and refuses unsupported selectors or an unscoped caller', async () => {
    const dots = await connectDots(true);
    const cfg = engine.getSnapshot().settings;
    engine.updateSettings({ dotsBridge:{ ...cfg.dotsBridge,requireOAuth:false } });
    const args = { chief_agent:'dots',prompt:'Read the fixture' };
    expect((await tool('duet','','start_mission',args)).ok).toBe(false);
    expect((await tool('dots',await connectDots(),'start_mission',args)).ok).toBe(false);
    expect((await tool('duet',duetKey,'start_mission',{ ...args, dots_model:'example' })).ok).toBe(false);
    expect((await tool('duet',duetKey,'start_mission',{ ...args, mission_mode:'pipeline' })).ok).toBe(false);
    expect((await tool('duet',duetKey,'start_mission',{ ...args, project_path:dir })).ok).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(0);
    expect((await tool('duet',duetKey,'start_mission',args)).ok).toBe(false); // no anonymous bridge for standalone
    engine.updateSettings({dotsBridge:{...cfg.dotsBridge,requireOAuth:true}});
    const { mission_id } = await tool('duet',duetKey,'start_mission',args);
    const [t] = (await tool('worker',dots,'get_pending_tasks')).tasks;
    for (const [name, params] of [
      ['delegate_to_local_agent',{ target_agent:'codex', task_title:'Fixture', prompt:'fixture' }],
      ['answer_approval',{ approval_id:'fixture', option:'yes' }], ['read_memory',{}],
      ['start_mission',{ chief_agent:'claude', prompt:'fixture' }],
    ] as const) expect((await tool('worker',dots,name,params)).ok).toBe(false);
    expect((await postLocal('/mcp', JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_pending_tasks'}}))).status).toBe(401);
    expect((await tool('duet',duetKey,'start_mission',args)).mission_id).toBe(mission_id); // identical retry
    expect((await tool('duet',duetKey,'start_mission',{...args,request_id:'distinct'})).ok).toBe(false);
    expect((await tool('duet',duetKey,'stop_mission',{ mission_id })).ok).toBe(true);
    expect((await tool('worker',dots,'reply_to_task',{ task_id:t.task_id,response:'late result' })).ok).toBe(false);
    expect(mission(mission_id).status).toBe('aborted');
    expect((await tool('duet',duetKey,'send_directive',{ mission_id,text:'follow-up' })).ok).toBe(false);
    expect(cliRun).not.toHaveBeenCalled();
  });

  it('keeps local target routing and the audit trail without passing a bridge credential into tasks or feed', async () => {
    const dots = await connectDots(true), cfg = engine.getSnapshot().settings;
    const mirror = path.join(dir, 'synthetic-mirror');
    engine.updateSettings({ driveSync:{ ...cfg.driveSync,enabled:true,rootPath:mirror } });
    const m = engine.createMission({ title:'Existing local mission', chiefAgent:'claude', missionMode:'chief' });
    const receipt = await tool('duet',duetKey,'delegate_to_local_agent',{
      target_agent:'dots', task_title:'Fixture', prompt:'Synthetic token: '+duetKey });
    const [t] = (await tool('worker',dots,'get_pending_tasks')).tasks;
    expect((await tool('worker',dots,'claim_task',{task_id:t.task_id,attempt_id:'execution'})).claimed).toBe(true);
    expect(t.prompt).toContain('[REDACTED]'); expect(t.prompt).not.toContain(duetKey);
    await tool('worker',dots,'reply_to_task',{ task_id:t.task_id,response:'Result '+duetKey });
    await vi.waitFor(() => expect(mission(receipt.mission_id).status).toBe('completed'),eventWait);
    const feed = await tool('duet',duetKey,'get_mission_feed',{ mission_id:receipt.mission_id,include_run_output:true });
    expect(JSON.stringify(feed)).not.toContain(duetKey);
    await vi.waitFor(() => {
      const logs = path.join(mirror,'remote-log');
      const log = fs.readFileSync(path.join(logs,fs.readdirSync(logs)[0]),'utf8');
      expect(log).toContain('Claude Duet · delegate_to_local_agent · Duet → Dots');
      expect(log).not.toContain(duetKey);
    },eventWait);
    const local = await tool('dots',await connectDots(),'delegate_to_local_agent',{ target_agent:'codex',task_title:'Fixture',prompt:'Review sample' });
    expect(local).toMatchObject({ ok:true,agent:'codex' });
    expect(cliRun.mock.calls.map(([o]) => [o.agent,o.missionId])).toEqual([['codex',m.id]]);
    expect(mission(receipt.mission_id).runs).toHaveLength(1);
  });

  it('checks pause, connection, desktop denial and a pause while confirmation is open before enqueueing', async () => {
    const rc = engine.getSnapshot().settings.remoteControl;
    const start = () => tool('duet',duetKey,'delegate_to_local_agent',{ target_agent:'dots', task_title:'Fixture', prompt:'Read fixture' });
    expect((await start()).ok).toBe(false); // no connected Dots identity
    await connectDots(true);
    engine.updateSettings({ remoteControl:{ ...rc,paused:true,requireDesktopConfirm:true } });
    expect((await start()).ok).toBe(false);
    expect(desktopDecision).not.toHaveBeenCalled();
    engine.updateSettings({ remoteControl:{ ...rc,paused:false,requireDesktopConfirm:true } });
    desktopDecision.mockResolvedValueOnce(false);
    expect((await start()).ok).toBe(false);
    let allow!: () => void;
    desktopDecision.mockImplementationOnce(() => new Promise<boolean>(resolve => { allow = () => resolve(true); }));
    const pending = start();
    await vi.waitFor(() => expect(allow).toBeTypeOf('function'),eventWait);
    engine.updateSettings({ remoteControl:{ ...rc,paused:true,requireDesktopConfirm:true } });
    allow();
    expect((await pending).ok).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(0);
    expect(cliRun).not.toHaveBeenCalled();
  });

  it('uses real Dots task/reply, full worker output, mission diff, and an independently actionable Duet webhook approval', async () => {
    const dots = await connectDots();
    const { url, events } = await receiver();
    const settings = engine.getSnapshot().settings;
    engine.updateSettings({ dotsBridge: { ...settings.dotsBridge, duetWebhookUrl: url } });
    engine.updateProjectContext(project, { instructions: 'synthetic project instructions' });
    const full = 'worker-output '.repeat(1100) + 'END-OF-WORKER';
    const review = 'Нужно подтвердить проверку документации.';
    cliRun.mockResolvedValue(success(review));
    const request = await engine.sendDirective({ text: 'Проверь образец', workspaceMode: 'worktree',
      attachments: [{ id: 'att', name: 'fixture.png', path: path.join(dir, 'fixture.png'), mimeType: 'image/png' }] });
    expect(request.ok).toBe(true);
    const m = mission(request.missionId);
    const [task] = (await tool('dots', dots, 'get_pending_tasks')).tasks;
    expect(task).toMatchObject({ from: 'user', mission_id: m.id, project_path: project, workspace_path: m.worktreePath });
    expect(task.prompt).toContain('synthetic project instructions'); expect(task.prompt).toContain('fixture.png');
    fs.appendFileSync(path.join(m.worktreePath!, 'sample'), 'mission-only\n');
    await tool('dots', dots, 'reply_to_task', { task_id: task.task_id, response: full });
    await finishAt(m.id, 'duet_acceptance');
    const reviewer = cliRun.mock.calls[0][0];
    expect(reviewer).toMatchObject({ agent: 'antigravity', cwd: m.worktreePath, permissionPreset: 'safe' });
    expect(reviewer.prompt).toContain(full); expect(reviewer.prompt).toContain('+mission-only');
    expect(reviewer.prompt).toContain('Проверь образец'); expect(reviewer.attachments).toHaveLength(1);
    expect(m.runs.map((r) => [r.agent, r.status])).toEqual([['dots', 'completed'], ['antigravity', 'completed']]);
    expect(m.reports.at(-1)).toMatchObject({ author: 'antigravity', summary: review, status: 'needs_approval', filesChanged: ['sample'] });
    const [gate] = (await tool('duet', duetKey, 'get_approvals')).approvals;
    expect(gate.description).toContain(review); expect(gate.description).toContain(m.worktreeBranch);
    expect(gate.description).toContain('+mission-only'); expect(gate.description).toContain('Проверь образец');
    await vi.waitFor(() => expect(events).toHaveLength(1), eventWait);
    expect(events[0]).toMatchObject({ approval_id: gate.approval_id, mission_id: m.id, event: 'approval_needed' });
    expect(m.status).toBe('waiting_approval'); expect((await tool('dots', dots, 'get_approvals')).approvals).toEqual([]);
    const decide = (option: string) => tool('duet', duetKey, 'answer_approval', { approval_id: gate.approval_id, option });
    expect((await decide('не выбрано')).ok).toBe(false);
    expect((await decide(ACCEPT)).ok).toBe(true);
    expect((await decide(REJECT)).ok).toBe(false);
    expect(m.approvals[0]).toMatchObject({ status: 'resolved', decidedBy: 'duet', selectedOption: ACCEPT });
    expect(m.status).toBe('completed');
    expect([...new Set(stages)]).toEqual(['ready', 'worker', 'reviewer', 'duet_acceptance', 'completed']);
  });

  it('passes criteria from MCP, counts actual reviewer rounds, stops once at the cap and notifies Duet', async () => {
    const {url,events} = await receiver();
    engine.updateSettings({pipeline:localRoles, dotsBridge:{...engine.getSnapshot().settings.dotsBridge,duetWebhookUrl:url}});
    const criteria = 'Synthetic result must contain the word violet.';
    const res = await tool('duet',duetKey,'start_mission',{prompt:'Write a sample',mission_mode:'pipeline',
      chief_agent:'codex',acceptanceCriteria:criteria,maxReviewRounds:2});
    expect(res.ok).toBe(true);
    const m = await finishAt(res.mission_id,'duet_acceptance');
    expect(m).toMatchObject({acceptanceCriteria:criteria,maxReviewRounds:2,pipeline:{reviewRound:1}});
    expect(cliRun.mock.calls[1][0].prompt).toContain('только по следующим критериям');
    expect(cliRun.mock.calls[1][0].prompt).toContain(criteria);
    const first = m.pipeline!.approvalId!;
    expect(first).toBeTruthy();
    const decide=(approval_id:string)=>tool('duet',duetKey,'answer_approval',{approval_id,option:REQUEST_FIXES,comment:'Add violet'});
    expect((await decide(first)).ok).toBe(true);
    expect((await decide(first)).ok).toBe(false);
    await finishAt(m.id,'duet_acceptance');
    expect(m.pipeline!.reviewRound).toBe(2);
    expect(cliRun.mock.calls[2][0].prompt).toContain('Add violet');
    expect(cliRun.mock.calls[3][0].prompt).toContain(criteria);
    const last=m.pipeline!.approvalId!; expect(last).not.toBe(first);
    expect((await decide(last)).ok).toBe(true);
    expect(m).toMatchObject({status:'failed',pipeline:{stage:'failed',reviewRound:2}});
    expect(m.pipeline!.detail).toContain('Лимит раундов');
    expect((await decide(last)).ok).toBe(false);
    expect(cliRun).toHaveBeenCalledTimes(4);
    await vi.waitFor(()=>expect(events.filter(e=>e.event==='mission_finished')).toHaveLength(1),eventWait);
  });

  it('reloads two open acceptance cards, advances once below the saved budget, then stops and notifies at the saved cap',async()=>{
    const {url,events}=await receiver();
    engine.updateSettings({pipeline:localRoles,dotsBridge:{...engine.getSnapshot().settings.dotsBridge,duetWebhookUrl:url}});
    const criteria='Fixture: preserve the approved budget on restart.';
    const request=await tool('duet',duetKey,'start_mission',{prompt:'Review fixture',mission_mode:'pipeline',maxReviewRounds:2,acceptanceCriteria:criteria});
    expect(request.ok).toBe(true);const id=request.mission_id;
    for(const round of [1,2]){
      const open=await finishAt(id,'duet_acceptance'),card=open.pipeline!.approvalId!;
      expect(open.approvals.at(-1)).toMatchObject({id:card,kind:'pipeline_acceptance',status:'pending'});
      await engine.shutdown();engine=newEngine();await engine.init();base=engine.getSnapshot().dotsStatus.localUrl;
      const restored=mission(id);
      expect(restored).toMatchObject({acceptanceCriteria:criteria,maxReviewRounds:2,status:'waiting_approval',pipeline:{approvalId:card,reviewRound:round,stage:'duet_acceptance'}});
      expect(restored.approvals.filter(a=>a.status==='pending').map(a=>a.id)).toEqual([card]);
      expect(cliRun).toHaveBeenCalledTimes(round*2);
      const decided=await tool('duet',duetKey,'answer_approval',{approval_id:card,option:REQUEST_FIXES});
      expect(decided.ok).toBe(true);
      expect((await tool('duet',duetKey,'answer_approval',{approval_id:card,option:REQUEST_FIXES})).ok).toBe(false);
    }
    expect(mission(id)).toMatchObject({status:'failed',maxReviewRounds:2,pipeline:{stage:'failed',reviewRound:2}});
    expect(mission(id).pipeline!.detail).toContain('Лимит раундов');
    expect(mission(id).approvals.filter(a=>a.status==='pending')).toHaveLength(0);
    await vi.waitFor(()=>expect(events.filter(e=>e.event==='mission_finished'&&e.mission_id===id)).toHaveLength(1),stageWait);
    expect(cliRun.mock.calls.map(([r])=>r.agent)).toEqual(['codex','claude','codex','claude']);
  });
  it.each([REQUEST_FIXES,ACCEPT])('refuses %s from Dots and non-dedicated credentials without mutating an open card',async option=>{
    const dots=await connectDots(),generic='acc_at_'+crypto.randomBytes(16).toString('hex');
    // Existing general/legacy grants can authenticate to a route, but are not a dedicated Duet decision grant.
    (engine as any).dotsBridge.state.tokens.push({agent:'any',role:'general',resource:base+'/mcp/duet',accessToken:generic,refreshToken:'fixture-only',expiresAt:Date.now()+120_000});
    engine.updateSettings({pipeline:localRoles});
    const {missionId}=await engine.sendDirective({text:'local acceptance fixture'}),m=await finishAt(missionId,'duet_acceptance');
    const id=m.pipeline!.approvalId!,before=structuredClone({card:m.approvals.at(-1),pipeline:m.pipeline,runs:m.runs.length,status:m.status});
    const args={approval_id:id,option,comment:'test'};
    for(const attempt of [()=>tool('dots',dots,'answer_approval',args),()=>tool('duet',generic,'answer_approval',args),
      ()=>engine.resolveApproval(id,option,'fixture','dots')]){
      expect(await attempt()).toMatchObject({ok:false});
      expect({card:m.approvals.at(-1),pipeline:m.pipeline,runs:m.runs.length,status:m.status}).toEqual(before);
      expect(cliRun).toHaveBeenCalledTimes(2);
    }
  });
  it('defaults to three reviews and accepts on the final allowed round without scheduling a fix', async () => {
    engine.updateSettings({pipeline:localRoles});
    const m=engine.createMission({acceptanceCriteria:'Fixture'});
    expect(m.maxReviewRounds).toBe(3);
    await engine.sendDirective({missionId:m.id,text:'Fixture'});
    for (let round=1;round<=3;round++) {
      await finishAt(m.id,'duet_acceptance');
      expect(m.pipeline!.reviewRound).toBe(round);
      expect(engine.resolveApproval(m.pipeline!.approvalId!,round===3?ACCEPT:REQUEST_FIXES)).toEqual({ok:true});
    }
    expect(m.status).toBe('completed'); expect(cliRun).toHaveBeenCalledTimes(6);
  });

  it('rejects invalid review settings before consent, mission creation or execution',async()=>{
    for (const args of [{maxReviewRounds:0},{maxReviewRounds:1.5},{maxReviewRounds:101},{acceptanceCriteria:'a'.repeat(8001)}])
      expect((await tool('duet',duetKey,'start_mission',{prompt:'fixture',...args})).ok).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(0);
    expect(desktopDecision).not.toHaveBeenCalled(); expect(cliRun).not.toHaveBeenCalled();
  });

  it('defaults sync off, ignores unowned worktrees and sends one conflict task and Duet wake per head pair',async()=>{
    const dots=await connectDots();
    const {url,events}=await receiver(), cfg=engine.getSnapshot().settings;
    const m=engine.createMission();
    m.worktreeBranch='cc/mission-'+m.id.replace(/[^a-zA-Z0-9]/g,'').slice(0,8).toLowerCase();
    const head='1'.repeat(40),main='2'.repeat(40);
    const identity=vi.spyOn(prSync,'verifiedMissionBranch').mockResolvedValue({branch:m.worktreeBranch,localHead:head});
    const origin=vi.spyOn(prSync,'isAccProject').mockResolvedValue(true);
    vi.spyOn(prSync,'readOpenAccPr').mockResolvedValue({number:12,branch:m.worktreeBranch,head});
    const merge=vi.spyOn(prSync,'syncOpenBranch').mockResolvedValue({kind:'conflict',main,head});
    try {
      expect(cfg.prAutoSync).toBe(false);await engine.checkMissionPullRequests();expect(origin).not.toHaveBeenCalled();
      engine.updateSettings({prAutoSync:true,dotsBridge:{...cfg.dotsBridge,duetWebhookUrl:url}});
      await engine.checkMissionPullRequests();expect(merge).not.toHaveBeenCalled();
      m.worktreeOwned=true;await engine.checkMissionPullRequests();await engine.checkMissionPullRequests();
      const pending=(await tool('dots',dots,'get_pending_tasks')).tasks;
      expect(pending).toHaveLength(1);expect(pending[0].prompt).toContain('PR #12');
      expect(m.reports.filter(r=>r.title.includes('PR #12'))).toHaveLength(1);
      expect(m.prSyncConflict?.dispatched).toBe(true);
      await vi.waitFor(()=>expect(events.filter(e=>e.event==='pr_sync_conflict')).toHaveLength(1),eventWait);
    } finally {identity.mockRestore();origin.mockRestore();vi.mocked(prSync.readOpenAccPr).mockRestore();merge.mockRestore();}
  });

  it('keeps configured roles for the mission, accepts without a live Duet even after restart, and does not drain on rejection', async () => {
    engine.updateSettings({ pipeline: localRoles });
    const m = engine.createMission();
    engine.updateSettings({ pipeline: { workerAgent: 'antigravity', reviewerAgent: 'codex' } });
    await engine.sendDirective({ missionId: m.id, text: 'локальная проверка' });
    await finishAt(m.id, 'duet_acceptance');
    expect(cliRun.mock.calls.map(([o]) => o.agent)).toEqual(['codex', 'claude']);
    expect(m.messages!.map((msg) => msg.title).join(' ')).toContain('Этап 2/3');
    const id = m.pipeline!.approvalId!;
    await engine.enqueueMessage({ missionId: m.id, target: 'chief', text: 'не запускать при отказе' });
    engine.shutdown(); engine = newEngine();
    const restored = mission(m.id);
    expect(restored.status).toBe('waiting_approval');
    expect(engine.resolveApproval(id, REJECT, 'Нужна доработка')).toEqual({ ok: true });
    expect(restored).toMatchObject({ status: 'failed', pipeline: { stage: 'failed' } });
    expect(restored.approvals[0]).toMatchObject({ decidedBy: 'user', selectedOption: REJECT });
    expect(restored.queue).toHaveLength(1);
    expect(engine.resolveApproval(id, ACCEPT)).toEqual({ ok: false });
  });

  it.each([[ACCEPT,'completed'],[REJECT,'failed']] as const)('notifies once on desktop pipeline decision %s',async(option,status)=>{
    engine.updateSettings({pipeline:localRoles});
    const {url,events}=await receiver();
    engine.updateSettings({dotsBridge:{...engine.getSnapshot().settings.dotsBridge,duetWebhookUrl:url}});
    const {missionId}=await engine.sendDirective({text:'fixture decision'});
    const m=await finishAt(missionId,'duet_acceptance');
    await vi.waitFor(()=>expect(events).toHaveLength(1),eventWait);
    expect(engine.resolveApproval(m.pipeline!.approvalId!,option).ok).toBe(true);
    await vi.waitFor(()=>expect(events).toHaveLength(2),eventWait);
    expect(events[1]).toMatchObject({event:'mission_'+status,mission_id:m.id,status});
  });

  it('delivers a Duet subscription notice without also firing a Routine; acknowledging it never decides acceptance', async () => {
    const { events, url } = await receiver();
    const settings = engine.getSnapshot().settings;
    engine.updateSettings({ pipeline: localRoles, dotsBridge: { ...settings.dotsBridge, duetWebhookUrl: url } });
    await rpc('duet', duetKey, 'events/subscribe', { name: 'app.message.created', arguments: { channel: 'duet' },
      delivery: { url, secret: 'whsec_' + crypto.randomBytes(32).toString('base64') } });
    const { missionId } = await engine.sendDirective({ text: 'проверка подписки' });
    const m = await finishAt(missionId, 'duet_acceptance');
    await vi.waitFor(() => expect(events).toHaveLength(1), eventWait);
    expect(events[0].data.prompt).toContain(m.pipeline!.approvalId);
    const [notice] = (await tool('duet', duetKey, 'get_pending_tasks')).tasks;
    await tool('duet', duetKey, 'reply_to_task', { task_id: notice.task_id, response: 'получено' });
    expect(m.status).toBe('waiting_approval');
    engine.abortMission(m.id);
    expect(m.pipeline?.stage).toBe('aborted'); expect(m.approvals[0].status).toBe('cancelled');
    expect(engine.resolveApproval(m.approvals[0].id, ACCEPT).ok).toBe(false);
  });

  it('honors the remote pause before dispatch and lists the active pipeline stage using existing tools', async () => {
    const settings = engine.getSnapshot().settings;
    engine.updateSettings({ pipeline: localRoles, remoteControl: { ...settings.remoteControl, paused: true } });
    const start = () => tool('duet', duetKey, 'start_mission', { prompt: 'обычное ревью', project_path: project, mission_mode: 'pipeline' });
    expect((await start()).ok).toBe(false); expect(cliRun).not.toHaveBeenCalled();
    engine.updateSettings({ remoteControl: { ...settings.remoteControl, paused: false } });
    const res = await start(); expect(res.ok).toBe(true);
    await finishAt(res.mission_id, 'duet_acceptance');
    expect((await tool('duet', duetKey, 'list_missions')).missions[0]).toMatchObject({
      mission_id: res.mission_id, mission_mode: 'pipeline', pipeline_stage: 'duet_acceptance', remote_source: 'duet',
    });
  });

  it.each(['worker', 'reviewer'] as const)('stops on %s failure, including a thrown runner error', async (phase) => {
    engine.updateSettings({ pipeline: localRoles });
    if (phase === 'reviewer') cliRun.mockResolvedValueOnce(success('готово'));
    cliRun.mockRejectedValueOnce(new Error('fixture runner error'));
    const notice=vi.spyOn((engine as any).dotsBridge, 'fireDuetWake').mockResolvedValue({ok:true});
    const { missionId } = await engine.sendDirective({ text: 'fixture' });
    const m = await finishAt(missionId, 'failed');
    expect(notice.mock.calls.filter(c=>(c[1] as {event:string})?.event==='mission_failed')).toHaveLength(1);
    expect(m.runs).toHaveLength(phase === 'worker' ? 1 : 2);
    expect(m.runs.at(-1)).toMatchObject({ status: 'failed', errorText: 'fixture runner error' });
    expect(m.approvals).toEqual([]); expect(m.reports.at(-1)?.status).toBe('blocked');
  });

  it.each(['worker', 'reviewer'] as const)('does not advance a stopped %s even if a late response succeeds', async (phase) => {
    engine.updateSettings({ pipeline: localRoles });
    if (phase === 'reviewer') cliRun.mockResolvedValueOnce(success('готово'));
    let release!: (r: runners.RunAgentResult) => void;
    cliRun.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const { missionId } = await engine.sendDirective({ text: 'fixture' });
    await finishAt(missionId, phase);
    expect((await engine.sendDirectMessage({ missionId, targetAgent: 'claude', text: 'direct' })).ok).toBe(false);
    expect((await engine.sendDirective({ missionId, text: 'overlap' })).ok).toBe(false);
    const notice = vi.spyOn((engine as any).dotsBridge,'fireDuetWake').mockResolvedValue({ok:true});
    const active = mission(missionId).runs.at(-1)!;
    if (phase === 'reviewer') engine.abortRun(active.id);
    else engine.abortMission(missionId);
    expect((await engine.sendDirective({ missionId, text: 'не перекрывать старый процесс' })).ok).toBe(false);
    release(success('late'));
    const m = mission(missionId);
    await vi.waitFor(() => expect(m.runs.at(-1)?.status).toBe('aborted'), eventWait);
    expect(notice.mock.calls.filter(c=>(c[1] as {event:string})?.event==='mission_aborted')).toHaveLength(1);
    expect(m.pipeline?.stage).toBe('aborted'); expect(m.approvals).toHaveLength(0);
  });

  it.each(['worker', 'reviewer'] as const)('does not advance after shutdown while the %s diff is pending', async (phase) => {
    engine.updateSettings({ pipeline: localRoles });
    const diff: WorktreeDiffInfo = { isGitRepo: true, worktreePath: project, changedFiles: [], diff: '', canMerge: false };
    let release!: (value: WorktreeDiffInfo) => void;
    const pending = new Promise<WorktreeDiffInfo>((resolve) => { release = resolve; });
    const getDiff = vi.spyOn(engine, 'getMissionDiff').mockReturnValue(pending);
    if (phase === 'reviewer') getDiff.mockResolvedValueOnce(diff);
    const expectedAgents = phase === 'worker' ? ['codex'] : ['codex', 'claude'];

    const { missionId } = await engine.sendDirective({ text: 'проверка остановки' });
    await vi.waitFor(() => expect(getDiff).toHaveBeenCalledTimes(expectedAgents.length), eventWait);
    const m = mission(missionId);
    expect(m.status).toBe('running');
    expect(m.runs.map(({ agent, status }) => [agent, status])).toEqual(expectedAgents.map((agent) => [agent, 'completed']));

    engine.shutdown();
    release(diff);
    // Let the continuation awaiting this exact diff finish before checking for a late dispatch.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cliRun.mock.calls.map(([opts]) => opts.agent)).toEqual(expectedAgents);
    expect(m.runs.map((run) => run.agent)).toEqual(expectedAgents);
    expect(m).toMatchObject({ status: 'aborted', pipeline: { stage: 'aborted' }, approvals: [] });
    expect(m.reports.some((report) => report.status === 'needs_approval')).toBe(false);
    expect((await engine.sendDirective({ missionId, text: 'поздняя директива' })).ok).toBe(false);
    expect(m.status).toBe('aborted');
  });

  async function expectCleanDelete(id: string, beforeAwait?: () => void) {
    const cleanup = vi.spyOn(worktrees, 'removeMissionWorktree');
    try {
      const deletion = engine.deleteMission(id,true);
      beforeAwait?.();
      const ok = await deletion;
      const detail = await cleanup.mock.results.at(-1)?.value;
      expect(ok, detail?.message ?? 'Deletion did not reach worktree cleanup.').toBe(true);
    } finally { cleanup.mockRestore(); }
  }

  function holdWorktree() {
    const create = worktrees.createMissionWorktree;
    let release!: () => void, created!: (path: string) => void;
    const gate = new Promise<void>(r => { release = r; });
    const ready = new Promise<string>(r => { created = r; });
    const spy = vi.spyOn(worktrees, 'createMissionWorktree').mockImplementationOnce(async (...args) => {
      const wt = await create(...args);
      created(wt.worktreePath);
      await gate;
      return wt;
    });
    return { ready, release: () => { release(); spy.mockRestore(); } };
  }

  it('acknowledges Stop during chief preparation and never dispatches the stopped directive', async () => {
    const prep = holdWorktree();
    const launch = engine.sendDirective({text:'fixture',chiefAgent:'codex',missionMode:'chief',workspaceMode:'worktree'});
    const [m] = engine.getSnapshot().missions;
    try {
      await prep.ready;
      expect(m.status).toBe('running');
      expect(await tool('duet',duetKey,'stop_mission',{mission_id:m.id})).toMatchObject({ok:true,status:'aborted'});
      expect((await engine.sendDirective({missionId:m.id,text:'overlap'})).ok).toBe(false);
    } finally { prep.release(); }
    expect(await launch).toMatchObject({ok:false,missionId:m.id});
    expect(m).toMatchObject({status:'aborted',directives:[],runs:[],worktreeOwned:true});
    expect(cliRun).not.toHaveBeenCalled();
  });

  it.each(['chief','pipeline'] as const)('persists the owned %s worktree on withdrawn approval and cleans only that checkout', async mode => {
    engine.updateSettings({pipeline:localRoles});
    const prep = holdWorktree();
    let approved = true;
    const launch = engine.sendDirective({text:'fixture',chiefAgent:'codex',missionMode:mode,workspaceMode:'worktree',
      source:'duet',current:()=>approved});
    let worktree: string;
    try { worktree = await prep.ready; approved = false; } finally { prep.release(); }
    expect((await launch).ok).toBe(false);
    const [m] = engine.getSnapshot().missions;
    const reloaded = new StateStore(state).getMission(m.id);
    expect(reloaded).toMatchObject({status:'aborted',worktreePath:worktree,worktreeOwned:true});
    expect(cliRun).not.toHaveBeenCalled();
    const unrelated = path.join(dir,'unrelated');
    execFileSync('git',['worktree','add','-b','other-tree',unrelated],{cwd:project,stdio:'pipe'});
    fs.writeFileSync(path.join(unrelated,'draft'),'keep');
    fs.writeFileSync(path.join(worktree,'draft'),'keep too');
    expect(await engine.deleteMission(m.id,true)).toBe(false);
    expect(fs.readFileSync(path.join(worktree,'draft'),'utf8')).toBe('keep too');
    expect(mission(m.id).worktreePath).toBe(worktree);
    fs.unlinkSync(path.join(worktree,'draft')); // synthetic owner removed its draft
    await expectCleanDelete(m.id);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(execFileSync('git',['branch','--list',m.worktreeBranch!],{cwd:project,encoding:'utf8'}).trim()).toBe('');
    expect(fs.readFileSync(path.join(unrelated,'draft'),'utf8')).toBe('keep');
  });

  it('waits for pending chief preparation when deleting a mission', async () => {
    const prep = holdWorktree();
    const launch = engine.sendDirective({text:'fixture',chiefAgent:'codex',missionMode:'chief',workspaceMode:'worktree'});
    const [m] = engine.getSnapshot().missions;
    let worktree: string;
    try {
      worktree = await prep.ready;
      await expectCleanDelete(m.id,prep.release);
    } finally { prep.release(); }
    expect((await launch).ok).toBe(false);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(0);
    expect(cliRun).not.toHaveBeenCalled();
  });

  it.each(['Stop', 'Delete', 'Shutdown'] as const)('cleans a direct worktree on %s during preparation without dispatch', async action => {
    const prep = holdWorktree();
    const launch = engine.sendDirectMessage({targetAgent:'codex', text:'direct fixture', workspaceMode:'worktree'});
    const [m] = engine.getSnapshot().missions;
    let checkout: string;
    let finish: Promise<boolean | void> | undefined;
    try {
      checkout = await prep.ready;
      expect(m.status).toBe('running');
      expect((await engine.sendDirectMessage({missionId:m.id, targetAgent:'claude', text:'overlap'})).ok).toBe(false);
      expect((await engine.sendDirective({missionId:m.id,text:'overlap'})).ok).toBe(false);
      if (action === 'Delete') finish = engine.deleteMission(m.id,true);
      else if (action === 'Shutdown') finish = engine.shutdown();
      else engine.abortMission(m.id);
    } finally { prep.release(); }
    expect(await launch).toMatchObject({ok:false,missionId:m.id});
    if (action === 'Delete') expect(await finish).toBe(true);
    else await finish;
    expect(fs.existsSync(checkout)).toBe(false);
    expect(cliRun).not.toHaveBeenCalled();
    const saved = new StateStore(state).getMission(m.id);
    if (action === 'Delete') expect(engine.getSnapshot().missions).toHaveLength(0);
    else {
      expect(saved).toMatchObject({status:'aborted',directives:[],runs:[]});
      expect(saved?.worktreePath).toBeUndefined();
    }
    if (action === 'Shutdown') {
      expect((await engine.sendDirectMessage({targetAgent:'codex',text:'late'})).ok).toBe(false);
    }
  });

  it('retains changes in the stopped direct checkout rather than removing it', async () => {
    const prep = holdWorktree();
    const launch = engine.sendDirectMessage({targetAgent:'codex',text:'direct fixture',workspaceMode:'worktree'});
    const [m] = engine.getSnapshot().missions;
    let draft: string;
    try {
      draft = path.join(await prep.ready, 'draft.txt');
      fs.writeFileSync(draft, 'keep');
      engine.abortMission(m.id);
    } finally { prep.release(); }
    expect((await launch).ok).toBe(false);
    expect(fs.readFileSync(draft,'utf8')).toBe('keep');
    expect(new StateStore(state).getMission(m.id)).toMatchObject({status:'aborted',worktreeOwned:true});
    expect(cliRun).not.toHaveBeenCalled();
  });

  it.each(['legacy','missing'] as const)('deletes only the mission record for a %s worktree when requested', async status => {
    const prep = holdWorktree();
    const launch = engine.sendDirectMessage({targetAgent:'codex',text:'direct fixture',workspaceMode:'worktree'});
    const [m] = engine.getSnapshot().missions;
    let checkout: string;
    try { checkout = await prep.ready; } finally { prep.release(); }
    expect((await launch).ok).toBe(true);
    await vi.waitFor(() => expect(m.status).not.toBe('running'), stageWait);
    const branch = m.worktreeBranch!;
    if (status === 'legacy') {
      m.worktreeOwned = undefined;
      fs.writeFileSync(path.join(checkout,'draft'),'keep');
    } else execFileSync('git',['worktree','remove',checkout],{cwd:project,stdio:'pipe'});
    expect(await engine.deleteMission(m.id,true)).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(1);
    expect(await engine.deleteMission(m.id,false)).toBe(true);
    expect(engine.getSnapshot().missions).toHaveLength(0);
    expect(execFileSync('git',['branch','--list',branch],{cwd:project,encoding:'utf8'})).toContain(branch);
    if (status === 'legacy') expect(fs.readFileSync(path.join(checkout,'draft'),'utf8')).toBe('keep');
  });

  it('does not dispatch a worker after shutdown during initial worktree setup', async () => {
    engine.updateSettings({ pipeline: localRoles });
    // sendDirective reserves the mission synchronously, then yields for the real git worktree.
    const start = engine.sendDirective({ text: 'проверка подготовки', workspaceMode: 'worktree' });
    const [m] = engine.getSnapshot().missions;
    expect(m.status).toBe('running');
    engine.shutdown();
    expect(await start).toMatchObject({ ok: false, missionId: m.id });
    expect(cliRun).not.toHaveBeenCalled();
    expect(m).toMatchObject({ status: 'aborted', pipeline: { stage: 'aborted' }, runs: [], approvals: [] });
  });

  it('flags a changed working tree rather than presenting an old verdict as a review of the final diff', async () => {
    engine.updateSettings({ pipeline: localRoles });
    cliRun.mockResolvedValueOnce(success('done')).mockImplementationOnce(async () => {
      fs.appendFileSync(path.join(project, 'sample'), 'changed while reviewing\n');
      return success('reviewed previous snapshot');
    });
    const { missionId } = await engine.sendDirective({ text: 'review fixture' });
    const m = await finishAt(missionId, 'duet_acceptance');
    expect(m.reports.at(-1)?.risks[0]).toContain('изменилось');
    expect(m.approvals[0].description).toContain('+changed while reviewing');
    expect(m.status).toBe('waiting_approval');
  });

  it('records an aborted runner and refuses an empty reviewer verdict without opening acceptance', async () => {
    engine.updateSettings({ pipeline: localRoles });
    cliRun.mockResolvedValueOnce({ ...success(''), ok: false, aborted: true, errorText: 'stopped' });
    const one = await engine.sendDirective({ text: 'interruption' });
    expect((await finishAt(one.missionId, 'aborted')).runs).toHaveLength(1);
    cliRun.mockResolvedValueOnce(success('done')).mockResolvedValueOnce(success('   '));
    const two = await engine.sendDirective({ text: 'missing review' });
    expect((await finishAt(two.missionId, 'failed')).pipeline?.detail).toContain('вердикт');
    expect(mission(two.missionId).approvals).toHaveLength(0);
  });

  it('rejects unavailable, identical and reserved roles without starting any runner', async () => {
    const missing = await engine.sendDirective({ text: 'без подключения Dots' });
    expect(missing).toMatchObject({ ok: false }); expect(missing.error).toContain('Исполнитель');
    for (const roles of [{ workerAgent: 'codex', reviewerAgent: 'codex' }, { workerAgent: 'duet', reviewerAgent: 'codex' },
        { workerAgent: 'codex', reviewerAgent: 'unknown' }] as PipelineRoles[]) {
      engine.updateSettings({ pipeline: roles });
      expect((await engine.sendDirective({ text: 'invalid' })).ok).toBe(false);
    }
    expect(cliRun).not.toHaveBeenCalled();
  });
});
