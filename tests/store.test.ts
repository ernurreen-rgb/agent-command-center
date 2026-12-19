import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore, normalizeProjectKey } from '../electron/orchestrator/store';
import {
  DEFAULT_DOTS_SYSTEM_PROMPT,
  DEFAULT_DUET_SYSTEM_PROMPT,
} from '../electron/orchestrator/dotsBridge';

describe('StateStore persistence and recovery', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-store-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('hydrates default settings including Dots and Duet systemPrompts on fresh init', () => {
    const store = new StateStore(tmpDir);
    const settings = store.getSettings();
    expect(settings.chiefAgent).toBe('claude');
    expect(settings.dotsBridge.port).toBe(47821);
    expect(settings.dotsBridge.systemPrompt).toBe(DEFAULT_DOTS_SYSTEM_PROMPT);
    expect(settings.dotsBridge.duetSystemPrompt).toBe(DEFAULT_DUET_SYSTEM_PROMPT);
    expect(settings.agents.duet.enabled).toBe(false);
  });

  it('migrates old missions as chief even when the default changes, and merges saved roles independently', () => {
    const file = path.join(tmpDir, 'command-center-state.json');
    const legacy = { id: 'old', status: 'idle', runs: [], approvals: [] };
    fs.writeFileSync(file, JSON.stringify({ version: 1, settings: {}, missions: [legacy] }));
    const store = new StateStore(tmpDir);
    expect(store.getSettings()).toMatchObject({ missionMode: 'chief', pipeline: { workerAgent: 'dots', reviewerAgent: 'antigravity' } });
    expect(store.getMission('old')?.missionMode).toBe('chief');
    store.updateSettings({ missionMode: 'pipeline', pipeline: { workerAgent: 'codex', reviewerAgent: 'claude' } });
    store.flushSync();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete saved.settings.pipeline.reviewerAgent;
    fs.writeFileSync(file, JSON.stringify(saved));
    const restored = new StateStore(tmpDir);
    expect(restored.getSettings()).toMatchObject({ missionMode: 'pipeline', pipeline: { workerAgent: 'codex', reviewerAgent: 'antigravity' } });
    expect(restored.getMission('old')?.missionMode).toBe('chief');
    fs.copyFileSync(file, file + '.bak');
    fs.writeFileSync(file, 'corrupt');
    expect(new StateStore(tmpDir).getSettings().pipeline).toEqual(restored.getSettings().pipeline);
  });

  it('recovers cleanly from corrupt JSON state file without throwing', () => {
    fs.writeFileSync(path.join(tmpDir, 'command-center-state.json'), '{not valid json', 'utf8');
    const store = new StateStore(tmpDir);
    expect(store.getMissions()).toEqual([]);
    expect(store.getSettings().theme).toBe('light');
  });

  it('recovers stuck running missions and pending approvals on reload', () => {
    const store1 = new StateStore(tmpDir);
    store1.upsertMission({
      id: 'm_stuck',
      title: 'Stuck mission',
      projectPath: tmpDir,
      chiefAgent: 'claude',
      workspaceMode: 'direct',
      status: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessions: {},
      directives: [],
      reports: [],
      approvals: [
        {
          id: 'app_1',
          missionId: 'm_stuck',
          createdAt: new Date().toISOString(),
          author: 'claude',
          title: 'Wait',
          description: 'Pending approval',
          options: ['Да', 'Нет'],
          status: 'pending',
        },
      ],
      runs: [
        {
          id: 'run_1',
          missionId: 'm_stuck',
          agent: 'claude',
          isChief: true,
          taskTitle: 'Running task',
          prompt: 'hello',
          cwd: tmpDir,
          status: 'running',
          startedAt: new Date().toISOString(),
          outputText: '',
          streamLines: [],
        },
      ],
    });
    store1.flushSync();

    const store2 = new StateStore(tmpDir);
    const reloaded = store2.getMission('m_stuck');
    expect(reloaded?.status).toBe('idle');
    expect(reloaded?.approvals[0].status).toBe('cancelled');
    expect(reloaded?.runs[0].status).toBe('aborted');
  });

  it('normalizes project keys consistently', () => {
    const a = normalizeProjectKey(path.join(tmpDir, 'sub', ''));
    const b = normalizeProjectKey(path.join(tmpDir, 'sub'));
    expect(a).toBe(b);
  });
});
