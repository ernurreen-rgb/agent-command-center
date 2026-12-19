import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DriveSync,
  isConflictCopy,
  parseInboxFile,
  projectSlug,
  redactSecrets,
  renderMissionFeed,
} from '../electron/orchestrator/driveSync';
import type { Mission } from '../electron/orchestrator/types';

function makeMission(overrides: Partial<Mission> = {}): Mission {
  const now = '2026-12-18T10:00:00.000Z';
  return {
    id: 'm_test1',
    title: 'Fix login',
    projectPath: '/work/qarqyn',
    chiefAgent: 'claude',
    workspaceMode: 'worktree',
    status: 'completed',
    createdAt: now,
    updatedAt: now,
    sessions: {},
    directives: [
      {
        id: 'dir_1',
        missionId: 'm_test1',
        createdAt: '2026-12-18T10:00:01.000Z',
        text: 'Fix the login page, token=abcdef1234567890',
        chiefAgent: 'claude',
        workspaceMode: 'worktree',
        source: 'duet',
      },
    ],
    reports: [],
    approvals: [
      {
        id: 'app_1',
        missionId: 'm_test1',
        createdAt: '2026-12-18T10:00:05.000Z',
        author: 'claude',
        title: 'Merge?',
        description: 'Ready to merge',
        options: ['Одобрить', 'Отклонить'],
        status: 'pending',
      },
    ],
    messages: [],
    runs: [
      {
        id: 'run_1',
        missionId: 'm_test1',
        agent: 'claude',
        isChief: true,
        taskTitle: 'Chief turn',
        prompt: 'p',
        cwd: '/work/qarqyn',
        status: 'completed',
        startedAt: '2026-12-18T10:00:02.000Z',
        finishedAt: '2026-12-18T10:00:04.000Z',
        outputText: 'Used key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA and ghp_abcdefghijklmnopqrstuvwxyz0123',
        streamLines: [],
      },
    ],
    ...overrides,
  };
}

describe('redactSecrets', () => {
  it('removes common credentials and tunnel hosts', () => {
    const input = [
      'ANTHROPIC_API_KEY=sk-ant-api03-xxxxxxxxxxxxxxxxxxxx',
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
      'password: hunter2hunter2',
      'acc_at_0123456789abcdef0123456789abcdef',
      'https://nonregeneratively-resealable-tarah.ngrok-free.dev/mcp/duet',
      'https://user:secretpass@github.com/org/repo.git',
    ].join('\n');
    const out = redactSecrets(input);
    expect(out).not.toContain('sk-ant-api03');
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect(out).not.toContain('hunter2hunter2');
    expect(out).not.toContain('acc_at_0123');
    expect(out).not.toContain('ngrok-free.dev');
    expect(out).not.toContain('secretpass');
    expect(out).toContain('[REDACTED]');
  });

  it('leaves auth prose and unclosed tag examples intact, but masks explicit credentials', () => {
    const prose = 'Use Basic auth and a Bearer token for <analysis> note. Basic authentication is documented.';
    expect(redactSecrets(prose)).toBe(prose);
    expect(redactSecrets('Bearer tok_valid')).toBe('Bearer [REDACTED]');
    expect(redactSecrets('Basic c2FmZTpwYXNz')).toBe('Basic [REDACTED]');
    expect(redactSecrets('Authorization: Basic YTpi')).toBe('Authorization: Basic [REDACTED]');
    expect(redactSecrets('<system-reminder>fixture-only</system-reminder> after')).toBe('[OMITTED] after');
  });

  it('keeps ordinary text', () => {
    expect(redactSecrets('Fix the login page in web/app')).toBe('Fix the login page in web/app');
  });
});

describe('inbox parsing and helpers', () => {
  it('reads front matter project and author', () => {
    const e = parseInboxFile('/x/a.md', '---\nproject: global\nauthor: codex\n---\nUse pnpm.\n', 'claude', new Date('2026-12-18T00:00:00Z'));
    expect(e).toMatchObject({ project: 'global', author: 'codex', text: 'Use pnpm.' });
  });

  it('falls back to folder author and skips empty files', () => {
    expect(parseInboxFile('/x/a.md', 'Tabs not spaces', 'duet', new Date())).toMatchObject({ author: 'duet', project: '' });
    expect(parseInboxFile('/x/b.md', '---\nproject: global\n---\n   \n', 'duet', new Date())).toBeNull();
  });

  it('detects Drive conflict copies and makes stable slugs', () => {
    expect(isConflictCopy('MEMORY (1).md')).toBe(true);
    expect(isConflictCopy('status.md')).toBe(false);
    expect(projectSlug('C:\\Users\\me\\Qarqyn')).toBe(projectSlug('c:\\users\\me\\qarqyn'));
    expect(projectSlug('C:\\Users\\me\\Qarqyn')).toMatch(/^qarqyn-[0-9a-f]{6}$/);
  });

  it('renders a redacted full feed in time order', () => {
    const feed = renderMissionFeed(makeMission(), true);
    expect(feed).not.toContain('abcdef1234567890');
    expect(feed).not.toContain('sk-ant-api03');
    expect(feed).not.toContain('ghp_abcdef');
    expect(feed.indexOf('задание от duet')).toBeLessThan(feed.indexOf('запуск claude'));
    expect(feed.indexOf('запуск claude')).toBeLessThan(feed.indexOf('запрос решения'));
    expect(renderMissionFeed(makeMission(), false)).not.toContain('запуск claude');
  });
});

describe('DriveSync on disk', () => {
  let root: string;

  beforeEach(() => {
    root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-drive-')), 'ACC');
  });

  afterEach(() => {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  });

  it('creates the layout, mirrors missions and status, and processes the inbox', async () => {
    const sync = new DriveSync({ rootPath: root, fullJournal: true });
    await sync.ensureLayout();
    for (const p of ['README.md', 'MEMORY.md', 'projects', 'missions', 'remote-log', 'inbox/duet', 'inbox/_processed']) {
      expect(fs.existsSync(path.join(root, p))).toBe(true);
    }

    await sync.sync({ missions: [makeMission()], liveAgents: {}, remotePaused: false });
    const status = JSON.parse(fs.readFileSync(path.join(root, 'status.json'), 'utf8'));
    expect(status.pendingApprovals).toHaveLength(1);
    expect(status.pendingApprovals[0].approvalId).toBe('app_1');
    expect(fs.readFileSync(path.join(root, 'missions/m_test1/feed.md'), 'utf8')).not.toContain('sk-ant');

    const inboxFile = path.join(root, 'inbox', 'duet', 'fact.md');
    fs.writeFileSync(inboxFile, '---\nproject: global\n---\nThe user prefers Kazakh replies.\n');
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(inboxFile, old, old);
    const entries = await sync.readInbox();
    expect(entries).toHaveLength(1);
    await sync.appendGlobalMemory(entries[0]);
    await sync.markProcessed(entries[0]);
    expect(fs.existsSync(inboxFile)).toBe(false);
    expect(fs.readdirSync(path.join(root, 'inbox', '_processed'))).toContain('duet__fact.md');
    expect(sync.readGlobalMemorySync()).toContain('The user prefers Kazakh replies.');

    fs.writeFileSync(path.join(root, 'MEMORY (1).md'), 'x');
    expect(await sync.scanConflicts()).toContain('MEMORY (1).md');

    await sync.logRemote('Claude Duet · start_mission · token=abcdef1234567890');
    const log = fs.readdirSync(path.join(root, 'remote-log'));
    expect(log).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, 'remote-log', log[0]), 'utf8')).not.toContain('abcdef1234567890');
  });

  it('refuses a relative folder path', async () => {
    await expect(new DriveSync({ rootPath: 'ACC', fullJournal: true }).ensureLayout()).rejects.toThrow();
  });
});
