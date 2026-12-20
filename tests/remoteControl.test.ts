import { describe, expect, it } from 'vitest';
import {
  buildFeedEntries,
  capPreset,
  effectivePresetForMission,
  getCloudControlToolDefs,
  isCloudControlTool,
  READONLY_PROJECT_TOOLS,
  PAUSE_GATED_READONLY_TOOLS,
  matchApprovalOption,
  summarizeMissions,
} from '../electron/orchestrator/remoteControl';
import type { Mission } from '../electron/orchestrator/types';

const base: Mission = {
  id: 'm1',
  title: 'Mission',
  projectPath: '/p',
  chiefAgent: 'claude',
  workspaceMode: 'direct',
  status: 'running',
  createdAt: '2026-12-18T00:00:00Z',
  updatedAt: '2026-12-18T00:00:09Z',
  sessions: {},
  directives: [
    { id: 'd1', missionId: 'm1', createdAt: '2026-12-18T00:00:01Z', text: 'do it', chiefAgent: 'claude', workspaceMode: 'direct' },
  ],
  reports: [],
  approvals: [
    {
      id: 'a1',
      missionId: 'm1',
      createdAt: '2026-12-18T00:00:03Z',
      author: 'claude',
      title: 'Ok?',
      description: '',
      options: ['Одобрить', 'Отклонить'],
      status: 'pending',
    },
  ],
  messages: [],
  runs: [
    {
      id: 'r1',
      missionId: 'm1',
      agent: 'codex',
      isChief: false,
      taskTitle: 'review',
      prompt: '',
      cwd: '/p',
      status: 'completed',
      startedAt: '2026-12-18T00:00:02Z',
      finishedAt: '2026-12-18T00:00:05Z',
      outputText: 'LGTM ' + 'x'.repeat(50),
      streamLines: [],
    },
  ],
};

describe('permission cap for cloud-originated runs', () => {
  it('never raises the preset and caps autonomous', () => {
    expect(capPreset('autonomous', 'standard')).toBe('standard');
    expect(capPreset('safe', 'standard')).toBe('safe');
    expect(capPreset('standard', 'autonomous')).toBe('standard');
  });

  it('applies only to missions marked remote', () => {
    expect(effectivePresetForMission({ remoteSource: 'duet' }, 'autonomous', 'standard')).toBe('standard');
    expect(effectivePresetForMission({}, 'autonomous', 'standard')).toBe('autonomous');
    expect(effectivePresetForMission(undefined, 'autonomous', 'safe')).toBe('autonomous');
  });
});

describe('cloud control tools', () => {
  it('exposes every tool with a schema', () => {
    const defs = getCloudControlToolDefs('Claude Duet');
    expect(defs).toHaveLength(13);
    expect([...PAUSE_GATED_READONLY_TOOLS]).toEqual([...READONLY_PROJECT_TOOLS]);
    for (const d of defs) {
      expect(isCloudControlTool(d.name)).toBe(true);
      expect(d.inputSchema.type).toBe('object');
    }
    expect(isCloudControlTool('delegate_to_local_agent')).toBe(false);
  });

  it('summarizes missions with pending approval counts', () => {
    const [s] = summarizeMissions([base, { ...base, id: 'm2', archived: true }], false, 20);
    expect(s).toMatchObject({ mission_id: 'm1', pending_approvals: 1 });
    expect(summarizeMissions([base, { ...base, id: 'm2', archived: true }], true, 20)).toHaveLength(2);
  });

  it('builds a feed filtered by time and limited by size', () => {
    const all = buildFeedEntries(base, {});
    expect(all.entries.map((e) => e.kind)).toEqual(['directive', 'approval', 'run']);
    expect(all.entries.find((e) => e.kind === 'run')?.text).not.toContain('LGTM');
    expect(buildFeedEntries(base, { includeRunOutput: true }).entries.find((e) => e.kind === 'run')?.text).toContain('LGTM');
    expect(buildFeedEntries(base, { since: '2026-12-18T00:00:04Z' }).entries.map((e) => e.kind)).toEqual(['run']);
  });

  it('matches approval options strictly', () => {
    expect(matchApprovalOption(['Одобрить', 'Отклонить'], 'одобрить')).toBe('Одобрить');
    expect(matchApprovalOption(['Одобрить', 'Отклонить'], 'Отк')).toBe('Отклонить');
    expect(matchApprovalOption(['Option A', 'Option B'], 'Option')).toBeNull();
    expect(matchApprovalOption(['Да'], '')).toBeNull();
  });
});
