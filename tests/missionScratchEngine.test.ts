import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import { StateStore } from '../electron/orchestrator/store';
import { ACCEPT } from '../electron/orchestrator/pipeline';
import * as cli from '../electron/orchestrator/cliDetect';
import * as runners from '../electron/orchestrator/runners';

// Tunnel discovery is unrelated to scratch ownership. Keep real Git and loopback;
// never let a host PATH scan or a missing tunnel executable set a test deadline.
vi.mock('node:child_process', async importOriginal => {
  const cp = await importOriginal<typeof import('node:child_process')>();
  const spawnSync = ((...args: Parameters<typeof cp.spawnSync>) => args[0] === 'where.exe' ?
    { status: 1, stdout: '', stderr: '' } : cp.spawnSync(...args)) as typeof cp.spawnSync;
  return { ...cp, spawnSync };
});
const done = (ok = true): runners.RunAgentResult => ({ ok, aborted: false, exitCode: ok ? 0 : 1, outputText: 'fixture result', usage: {} });
const wait = { timeout: 15_000 };
function barrier() { let release!: () => void; const pending = new Promise<void>(r => { release = r; }); return { pending, release }; }
type Opt = runners.RunAgentOptions;
describe('managed scratch through the public mission and local bridge entry points', () => {
  let fixture: string, state: string, project: string, worktree: string, refs: string, engine: OrchestratorEngine;
  let seen: Array<{ opts: Opt, exists: boolean, files: string[] }>;
  let run: (o: Opt) => Promise<runners.RunAgentResult>;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const scratch = (id: string) => path.join(state, 'scratch', id);
  const status = (id: string) => engine.getSnapshot().missions.find(m => m.id === id)?.status;
  const at = (id: string, s: string) => vi.waitFor(() => expect(status(id)).toBe(s), wait);
  function check(opts: Opt, id: string) {
    expect(opts.scratchDir).toBe(scratch(id)); expect(opts.prompt).toContain(scratch(id));
    for (const text of ['CC_SCRATCH_DIR', 'verification clones', 'project parent', 'drive root', 'when the mission ends or stops']) expect(opts.prompt).toContain(text);
  }
  async function bridge(o: Opt, route: string, body: object) {
    const url = new URL(route, o.bridgeUrl); expect(url.hostname).toBe('127.0.0.1');
    const r = await fetch(url, {
      method: 'POST', headers: { 'x-cc-token': o.bridgeToken, 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ missionId: o.missionId, ...body })
    });
    expect(r.status).toBe(200); return await r.json() as { ok: boolean };
  }
  beforeEach(async () => {
    fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-scratch-engine-')));
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(key, fixture);
    project = path.join(fixture, 'project'); state = path.join(fixture, 'data'); worktree = path.join(fixture, 'worktree');
    fs.mkdirSync(project); git('init', '-b', 'main'); git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@acc.invalid');
    fs.writeFileSync(path.join(project, 'kept'), 'fixture'); git('add', 'kept'); git('commit', '-m', 'synthetic');
    git('worktree', 'add', '-b', 'fixture-worktree', worktree); refs = git('show-ref', '--heads');
    const store = new StateStore(state), cfg = store.getSettings();
    store.updateSettings({
      projectPath: project, workspaceMode: 'direct', missionMode: 'chief',
      pipeline: { workerAgent: 'codex', reviewerAgent: 'claude' }, driveSync: { ...cfg.driveSync, enabled: false },
      dotsBridge: { ...cfg.dotsBridge, enabled: false, autoStartTunnel: false }, remoteControl: { ...cfg.remoteControl, wakeDuetOnEvents: false }
    });
    store.flushSync();
    engine = new OrchestratorEngine(state, fixture, { onNotify() { }, onStreamEvent() { }, onSnapshotChanged() { } });
    const seed = engine.getSnapshot(), installed = structuredClone(seed.cliStatuses);
    for (const agent of ['codex', 'claude', 'antigravity'] as const) installed[agent].installed = true;
    vi.spyOn(cli, 'detectAllClis').mockResolvedValue(installed);
    vi.spyOn(cli, 'checkAgyMcpStatus').mockResolvedValue(false);
    vi.spyOn(cli, 'discoverAllModels').mockResolvedValue(seed.availableModels); vi.spyOn(cli, 'probeAllAuthQuotas').mockResolvedValue(seed.authQuotas);
    seen = []; run = async () => done();
    vi.spyOn(runners, 'runCliAgent').mockImplementation(async o => {
      const exists = !!o.scratchDir && fs.existsSync(o.scratchDir);
      seen.push({ opts: o, exists, files: exists ? fs.readdirSync(o.scratchDir!) : [] });
      if (exists) fs.writeFileSync(path.join(o.scratchDir!, 'scratch-' + o.agent), 'synthetic');
      return run(o);
    });
    await engine.init();
  });
  afterEach(async () => {
    try {
      await engine?.shutdown();
      expect(git('show-ref', '--heads')).toBe(refs);
      expect(fs.readFileSync(path.join(project, 'kept'), 'utf8')).toBe('fixture');
      expect(fs.readFileSync(path.join(worktree, 'kept'), 'utf8')).toBe('fixture');
    } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(fixture, { recursive: true, force: true }); }
  });

  it('gives initial chief, ordinary worker, and resumed chief the path; recreates an empty directory on follow-up', async () => {
    let delegated = false, first = true;
    run = async o => {
      if (o.isChief && first) {
        first = false; o.onSessionId?.('fixture-session');
        delegated = (await bridge(o, '/api/delegate', { targetAgent: 'codex', taskTitle: 'fixture', prompt: 'verify fixture' })).ok;
      }
      return done();
    };
    const { missionId: id } = await engine.sendDirective({ text: 'chief fixture', chiefAgent: 'claude' });
    await at(id, 'completed'); expect(delegated).toBe(true); expect(fs.existsSync(scratch(id))).toBe(false);
    expect((await engine.sendDirective({ missionId: id, text: 'follow-up fixture' })).ok).toBe(true);
    await at(id, 'completed'); expect(fs.existsSync(scratch(id))).toBe(false);
    expect(seen.map(s => [s.opts.agent, s.exists, s.files])).toEqual([['claude', true, []], ['codex', true, ['scratch-claude']], ['claude', true, []]]);
    expect(seen[2].opts.sessionId).toBe('fixture-session'); for (const s of seen) check(s.opts, id);
  });

  it.each(['completed', 'failed', 'blocked'] as const)('cleans only the %s mission while a direct peer remains live', async terminal => {
    const gate = barrier();
    run = async o => {
      if (o.agent === 'antigravity') { await gate.pending; return done(); }
      if (terminal === 'blocked') await bridge(o, '/api/report', { author: o.agent, title: 'fixture', summary: 'blocked fixture', status: 'blocked' });
      return done(terminal !== 'failed');
    };
    const peer = (await engine.sendDirectMessage({ targetAgent: 'antigravity', text: 'direct fixture' })).missionId;
    try {
      await vi.waitFor(() => expect(seen.some(s => s.opts.missionId === peer)).toBe(true), wait);
      const { missionId: id } = await engine.sendDirective({ text: 'terminal fixture', chiefAgent: 'claude' });
      await at(id, terminal);
      expect(fs.existsSync(scratch(id))).toBe(false); expect(fs.existsSync(path.join(scratch(peer), 'scratch-antigravity'))).toBe(true);
      check(seen.find(s => s.opts.missionId === id)!.opts, id); check(seen.find(s => s.opts.missionId === peer)!.opts, peer);
    } finally { gate.release(); await at(peer, 'completed'); }
    expect(fs.existsSync(scratch(peer))).toBe(false);
  });

  it('gives pipeline worker and reviewer one scratch until final human acceptance', async () => {
    const { missionId: id } = await engine.sendDirective({ text: 'pipeline fixture', missionMode: 'pipeline' });
    const m = () => engine.getSnapshot().missions.find(x => x.id === id)!;
    await vi.waitFor(() => expect(m().pipeline?.stage).toBe('duet_acceptance'), wait);
    expect(seen.map(s => s.opts.agent)).toEqual(['codex', 'claude']); expect(seen[1].files).toEqual(['scratch-codex']);
    for (const s of seen) check(s.opts, id);
    expect(fs.existsSync(scratch(id))).toBe(true);
    expect(engine.resolveApproval(m().pipeline!.approvalId!, ACCEPT).ok).toBe(true);
    await at(id, 'completed'); expect(fs.existsSync(scratch(id))).toBe(false);
  });

  it.each(['abort', 'delete'] as const)('retains the directory after %s until both overlapping runs actually settle', async action => {
    const chief = barrier(), worker = barrier(), entered = barrier(); let workerRequest: Promise<unknown> | undefined;
    run = async o => {
      if (o.isChief) { workerRequest = bridge(o, '/api/delegate', { targetAgent: 'codex', taskTitle: 'fixture', prompt: 'fixture' }); await chief.pending; }
      else { entered.release(); await worker.pending; }
      return done();
    };
    const { missionId: id } = await engine.sendDirective({ text: 'concurrent fixture', chiefAgent: 'claude' });
    try {
      await entered.pending;
      if (action === 'delete') { expect(await engine.deleteMission(id, false)).toBe(true); expect(status(id)).toBeUndefined(); }
      else { engine.abortMission(id); expect(status(id)).toBe('aborted'); }
      expect(fs.existsSync(scratch(id))).toBe(true);
      worker.release(); await workerRequest; expect(fs.existsSync(scratch(id))).toBe(true);
      chief.release(); await vi.waitFor(() => expect(fs.existsSync(scratch(id))).toBe(false), wait);
    } finally { worker.release(); chief.release(); await workerRequest; }
  });
});
