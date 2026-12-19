import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunLogger, resolveAgentLogsDir } from '../electron/orchestrator/runLogger';
import { StateStore } from '../electron/orchestrator/store';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import { DotsBridgeServer } from '../electron/orchestrator/dotsBridge';
import { redactSecrets } from '../electron/orchestrator/driveSync';
import * as runners from '../electron/orchestrator/runners';
import * as cli from '../electron/orchestrator/cliDetect';
import type { AgentRunLog } from '../electron/orchestrator/types';

describe('live public run logs', () => {
  let tmp: string, root: string, e: OrchestratorEngine;
  const secret = 'whsec_' + 's'.repeat(32);
  const result = {
    ok: true,
    exitCode: 0,
    aborted: false,
    outputText: 'finished ' + secret,
    usage: { totalTokens: 7 },
  };
  function rows(id: string, run: string) {
    const file = fs.readFileSync(path.join(root, id, run + '.jsonl'), 'utf8');
    expect(file).not.toContain(secret);
    return file
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
  }
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-live-'));
    root = path.join(tmp, 'logs');
    e = new OrchestratorEngine(tmp, process.cwd(), {
      onNotify() {},
      onSnapshotChanged() {},
      onStreamEvent() {},
    });
    const settings = e.getSnapshot().settings;
    e.updateSettings({
      workspaceMode: 'direct',
      missionMode: 'chief',
      projectPath: tmp,
      driveSync: { ...settings.driveSync, enabled: false, agentLogsPath: root },
      remoteControl: { ...settings.remoteControl, wakeDuetOnEvents: false },
    });
    vi.spyOn(e, 'getMissionDiff').mockResolvedValue({
      isGitRepo: false,
      worktreePath: '',
      changedFiles: [],
      diff: '',
      canMerge: false,
    });
    vi.spyOn(cli, 'probeAllAuthQuotas').mockResolvedValue(e.getSnapshot().authQuotas);
    for (const agent of ['codex', 'claude'] as const) e.getSnapshot().cliStatuses[agent].installed = true;
  });
  afterEach(async () => {
    await e.shutdown();
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each(['chief', 'direct'] as const)(
    'writes %s start, session and events before resolution, even past the UI cap',
    async (mode) => {
      let settle!: (r: runners.RunAgentResult) => void;
      vi.spyOn(runners, 'runCliAgent').mockImplementation(async (o) => {
        o.onSessionId?.('fixture-session');
        o.onStreamLine('[tool:Read] config/settings.ts (' + secret + ')');
        o.onStreamLine('[progress] Checking the fixture ' + secret);
        o.onStreamLine('[stderr] Error: credential refused ' + secret);
        o.onStreamLine('[thought] private-fixture-marker');
        // An unrecognized diagnostic is omitted, not interpreted as output.
        o.onStreamLine('[debug] diagnostic-only');
        for (let i = 0; i < 1502; i++) o.onStreamLine('[say] progress ' + i + ' ' + secret);
        return new Promise((r) => {
          settle = r;
        });
      });
      const text = 'Public assignment ' + secret;
      const r =
        mode === 'chief'
          ? await e.sendDirective({ text, chiefAgent: 'codex' })
          : await e.sendDirectMessage({ text, targetAgent: 'codex' });
      expect(r.ok).toBe(true);
      const m = e.getSnapshot().missions[0],
        run = m.runs[0];
      await e.flushRunLogs();
      let lines = rows(m.id, run.id);
      expect(lines.slice(0, 3).map((x) => x.type)).toEqual(['run_started', 'session', 'event']);
      expect(lines[0]).toMatchObject({
        status: 'running',
        prompt: 'Public assignment [REDACTED]',
        is_chief: mode === 'chief',
      });
      expect(lines[1].session_id).toBe('fixture-session');
      expect(lines.slice(2, 5)).toMatchObject([
        { kind: 'tool_call', text: '[tool:Read] config/settings.ts ([REDACTED])' },
        { kind: 'output', text: '[progress] Checking the fixture [REDACTED]' },
        { kind: 'stderr', text: '[stderr] Error: credential refused [REDACTED]' },
      ]);
      expect(lines.at(-1).seq).toBe(1505);
      expect(JSON.stringify(lines)).not.toContain('private-fixture-marker');
      expect(run.streamLines.length).toBe(1500);
      expect(JSON.stringify(lines)).not.toContain('diagnostic-only');
      settle(result);
      await vi.waitFor(() => expect(run.status).toBe('completed'));
      await e.flushRunLogs();
      lines = rows(m.id, run.id);
      expect(lines.at(-1)).toMatchObject({
        type: 'run_finished',
        status: 'completed',
        output: 'finished [REDACTED]',
        total_events: 1505,
        usage: { totalTokens: 7 },
      });
      for (const x of lines) expect(Date.parse(x.timestamp)).toBeGreaterThan(0);
    }
  );
  it('never calls mkdir on existing ancestors (Windows restricted-ancestor fixture)', async () => {
    fs.mkdirSync(root, { recursive: true });
    const mkdir = fsp.mkdir.bind(fsp);
    const spy = vi.spyOn(fsp, 'mkdir').mockImplementation(async (...args: Parameters<typeof mkdir>) => {
      if (fs.existsSync(args[0])) throw Object.assign(new Error('ancestor already exists, access denied'), { code: 'EACCES' });
      return mkdir(...args);
    });
    const log = new RunLogger();
    log.configure({ rootPath: tmp });
    log.start({ id: 'run_fixture', missionId: 'm_fixture', agent: 'codex', startedAt: new Date().toISOString() } as AgentRunLog, 'fixture');
    await log.shutdown();
    expect(spy.mock.calls.map(c => c[0])).toEqual([path.join(root, 'm_fixture')]);
    expect(log.lastError).toBeUndefined();
    expect(rows('m_fixture', 'run_fixture').map(r => r.type)).toEqual(['run_started', 'run_finished']);
  });

  it('logs a rejected delegate and a redacted error without failing the engine', async () => {
    const m = e.createMission({
      title: 'example',
      chiefAgent: 'claude',
      projectPath: tmp,
      workspaceMode: 'direct',
      missionMode: 'chief',
    });
    vi.spyOn(runners, 'runCliAgent').mockRejectedValue(new Error('operation failed ' + secret));
    const r = await (e as any).handleDelegate({
      missionId: m.id,
      targetAgent: 'codex',
      taskTitle: 'check',
      prompt: 'task ' + secret,
    });
    expect(r.ok).toBe(false);
    await e.flushRunLogs();
    expect(rows(m.id, m.runs[0].id).at(-1)).toMatchObject({
      status: 'failed',
      error: 'operation failed [REDACTED]',
    });
  });
  it('logs a cloud task ID and closes an aborted run exactly once', async () => {
    const m = e.createMission({
      title: 'cloud',
      chiefAgent: 'dots',
      workspaceMode: 'direct',
      projectPath: tmp,
      missionMode: 'chief',
    });
    let settle!: () => void;
    vi.spyOn(DotsBridgeServer.prototype, 'dispatchTask').mockImplementation((params) => {
      params.onProgress?.('[progress] Started the fixture');
      return {
        taskId: 'dot_fixture',
        promise: new Promise((r) => {
          settle = () => r({ ok: false, aborted: true, outputText: '' });
        }),
        abort: () => settle(),
        dismiss() {},
      };
    });
    const pending = (e as any).executeChiefTurn(m.id, {
      id: 'd',
      text: 'test cloud',
      chiefAgent: 'dots',
      createdAt: new Date().toISOString(),
    });
    await e.flushRunLogs();
    expect(rows(m.id, m.runs[0].id)[1]).toMatchObject({ type: 'session', task_id: 'dot_fixture' });
    expect(rows(m.id, m.runs[0].id)[2]).toMatchObject({ type: 'event', seq: 1 });
    e.abortMission(m.id);
    await pending;
    await vi.waitFor(() => expect(m.runs[0].status).toBe('aborted'));
    await e.flushRunLogs();
    expect(rows(m.id, m.runs[0].id).at(-1)).toMatchObject({
      type: 'run_finished',
      status: 'aborted',
      task_id: 'dot_fixture',
    });
  });

  it('selects an explicit directory or root/logs; defaults and legacy state are enabled, unconfigured is a no-op', () => {
    const initial = new StateStore(tmp).getSettings().driveSync;
    expect(initial.agentLogsEnabled).toBe(true);
    expect(resolveAgentLogsDir({ rootPath: '' })).toBeNull();
    expect(resolveAgentLogsDir({ rootPath: tmp })).toBe(root);
    expect(resolveAgentLogsDir({ rootPath: tmp, agentLogsPath: path.join(tmp, 'custom') })).toBe(
      path.join(tmp, 'custom')
    );
    for (const p of ['relative', String.raw`\\server\share`, '//server/share'])
      expect(resolveAgentLogsDir({ rootPath: tmp, agentLogsPath: p })).toBeNull();
    const legacyDir = path.join(tmp, 'legacy');
    const state = new StateStore(legacyDir);
    state.flushSync();
    const statePath = path.join(legacyDir, fs.readdirSync(legacyDir).find((x) => x.endsWith('.json'))!);
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    delete saved.settings.driveSync.agentLogsEnabled;
    fs.writeFileSync(statePath, JSON.stringify(saved));
    expect(new StateStore(legacyDir).getSettings().driveSync.agentLogsEnabled).toBe(true);
  });
  it('rejects an invalid ID and an existing file, preserves the destination and reports errors', async () => {
    const log = new RunLogger();
    log.configure({ rootPath: tmp });
    const run = {
      missionId: '.',
      id: 'run',
      agent: 'codex',
      startedAt: new Date().toISOString(),
    } as AgentRunLog;
    log.start(run, 'example');
    log.finish({ ...run, status: 'failed', outputText: '' });
    await log.flush();
    expect(log.lastError).toBeTruthy();
    fs.mkdirSync(path.join(root, 'm'), { recursive: true });
    fs.writeFileSync(path.join(root, 'm', 'run.jsonl'), 'unchanged');
    run.missionId = 'm';
    log.start(run, 'second');
    await log.shutdown();
    expect(fs.readFileSync(path.join(root, 'm', 'run.jsonl'), 'utf8')).toBe('unchanged');
  });
  it('disabled logging creates no directory; separator-bearing IDs remain within the root', async () => {
    const log = new RunLogger();
    const run = {
      missionId: 'group/sub',
      id: 'task/run',
      agent: 'codex',
      startedAt: new Date().toISOString(),
    } as AgentRunLog;
    log.configure({ rootPath: tmp, agentLogsEnabled: false });
    log.start(run, 'text');
    await log.flush();
    expect(fs.existsSync(root)).toBe(false);
    log.configure({ rootPath: tmp });
    log.start(run, 'text');
    await log.shutdown();
    expect(fs.existsSync(path.join(root, 'group_sub', 'task_run.jsonl'))).toBe(true);
  });
  it('masks the supported header, query, JWT, webhook, OAuth code and tunnel formats', () => {
    for (const s of [
      secret,
      'code_' + '1'.repeat(24),
      'eyJabcdefghijk.abcdefghijk.abcdefghijk',
      'X-API-Key: fixturevalue',
      'x-cc-token=fixturevalue',
      'https://example.test/?key=fixturevalue',
      'fixture.pinggy-free.link',
    ])
      expect(redactSecrets(s)).not.toContain(s);
  });
});