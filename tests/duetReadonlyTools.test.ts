import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import {
  resolveAllowedProjectRoot,
  rootLabel,
  type ProjectRoot,
} from '../electron/orchestrator/projectReadonlyPaths';
import {
  ProjectCheckRunner,
  readProjectFile,
  listProjectFiles,
  searchProject,
  globFilter,
  clipBytes,
} from '../electron/orchestrator/projectReadonlyTools';
import { RecordTail } from '../electron/orchestrator/projectReadonlyChecks';
import { appendLocalAudit } from '../electron/orchestrator/localAudit';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import { DotsBridgeServer } from '../electron/orchestrator/dotsBridge';
import { DEFAULT_DUET_SYSTEM_PROMPT } from '../electron/orchestrator/cloudPrompts';
import { isLegacyDefaultPrompt, LEGACY_DEFAULT_PROMPT_SHA256 } from '../electron/orchestrator/cloudMcp';
import { READONLY_PROJECT_TOOLS, getCloudControlToolDefs } from '../electron/orchestrator/remoteControl';

let temp: string, dir: string, root: ProjectRoot;
// Only inert synthetic data. No credentials, real Drive or host worktrees.
const synthetic = 'whsec_' + 'a'.repeat(32);
const put = (rel: string, text: string | Buffer) => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const git = (cwd: string, ...arg: string[]) =>
  execFileSync('git', arg, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
function setupGit(cwd = dir) {
  git(cwd, 'init', '-b', 'main');
  git(cwd, 'config', 'user.name', 'Fixture');
  git(cwd, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'ordinary line\nsecond\n');
  git(cwd, 'add', 'note.txt');
  git(cwd, 'commit', '-m', 'fixture ' + synthetic);
}
const ctx = () => ({
  projectPath: dir,
  approvedRoots: [dir],
  missions: [{ id: 'm1', projectPath: dir, workspaceMode: 'direct' }],
});
beforeEach(() => {
  temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'acc-readonly-'));
  dir = path.join(temp, 'project');
  fs.mkdirSync(dir);
  root = resolveAllowedProjectRoot(ctx(), {});
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));

describe('explicit root grants and paths', () => {
  it('requires owner consent even for active, registered and remote-created missions', () => {
    expect(() => resolveAllowedProjectRoot({ ...ctx(), approvedRoots: [] }, {})).toThrow('approved');
    expect(() => resolveAllowedProjectRoot(ctx(), { project_path: temp })).toThrow('approved');
    expect(() =>
      resolveAllowedProjectRoot({ ...ctx(), privateTrees: [path.join(dir, 'state')] }, {})
    ).toThrow('approved');
    expect(() => resolveAllowedProjectRoot(ctx(), { mission_id: 'missing' })).toThrow('Mission not found.');
    expect(() =>
      resolveAllowedProjectRoot(
        { ...ctx(), missions: [{ id: 'm2', projectPath: temp, workspaceMode: 'direct' }] },
        { mission_id: 'm2' }
      )
    ).toThrow('approved');
    expect(resolveAllowedProjectRoot(ctx(), { project_path: root.label }).dir).toBe(dir);
    expect(resolveAllowedProjectRoot(ctx(), { project_path: dir, mission_id: 'm1' }).missionId).toBe('m1');
    expect(root.label).toMatch(/^project:[a-f0-9]{24}$/);
  });
  it('selects only explicitly approved mission working folders; absent worktree falls back to the approved project', () => {
    const wt = path.join(temp, 'linked');
    fs.mkdirSync(wt);
    const c = {
      ...ctx(),
      approvedRoots: [wt, dir],
      missions: [{ id: 'm2', projectPath: dir, worktreePath: wt, workspaceMode: 'worktree' }],
    };
    expect(resolveAllowedProjectRoot(c, {}).dir).toBe(wt);
    expect(() => resolveAllowedProjectRoot(c, { mission_id: 'm2', project_path: temp })).toThrow();
    fs.rmdirSync(wt);
    expect(resolveAllowedProjectRoot(c, {}).dir).toBe(dir);
  });
  it.each([
    '',
    '..',
    'a/../../ordinary.txt',
    '\\\\fixture.invalid\\share\\file',
    'file.txt:stream',
    'CON',
    'sub/prn.txt',
    'LPT9',
    'one\0two',
  ])('denies a non-project path %j', async (p) => {
    await expect(readProjectFile(root, { path: p })).rejects.toThrow();
  });
  it('ignores outside junctions and hardlinked files in all three file operations', async () => {
    const outside = path.join(temp, 'other');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'note.txt'), 'ordinary needle');
    fs.symlinkSync(outside, path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.linkSync(path.join(outside, 'note.txt'), path.join(dir, 'copy.txt'));
    for (const file of [path.join(outside, 'note.txt'), 'link/note.txt', 'copy.txt'])
      await expect(readProjectFile(root, { path: file })).rejects.toThrow();
    expect((await listProjectFiles(root, {})).files).toEqual([]);
    expect((await searchProject(root, { query: 'needle' })).count).toBe(0);
  });
  it('never follows a local link to a sensitive entry, including via directory links on Windows', async () => {
    put('.env.local', 'ordinary');
    if (process.platform === 'win32') {
      fs.mkdirSync(path.join(dir, '.secret-dir'));
      fs.symlinkSync(path.join(dir, '.secret-dir'), path.join(dir, 'alias'), 'junction');
      put('.secret-dir/note.txt', 'ordinary');
      await expect(readProjectFile(root, { path: 'alias/note.txt' })).rejects.toThrow();
    } else {
      fs.symlinkSync('.env.local', path.join(dir, 'alias'));
      await expect(readProjectFile(root, { path: 'alias' })).rejects.toThrow();
    }
  });
});

describe('public source files, pagination, caps and search', () => {
  const names = [
    '.env',
    '.env.local',
    '.env.example',
    'sub/prod.env',
    'server.pem',
    'private.key',
    'cert.p12',
    'id_rsa',
    'id_ed25519',
    'credentials.json',
    'client_secret.json',
    'clientSecret.json',
    'service-account.json',
    'secrets.yaml',
    'api_token.txt',
    '.npmrc',
    '.git/config',
    '.ssh/config',
    'dots-bridge-state.json',
    'active-bridge.json',
    'oauth_tokens',
    'sub/credentials/file.md',
  ];
  it('applies the same secret policy to reads, listings and matches without hiding ordinary project code', async () => {
    for (const n of names) put(n, 'ordinary needle');
    put('electron/engine.ts', 'ordinary needle');
    put('src/view.tsx', 'ordinary needle');
    put('tests/main.test.ts', 'ordinary needle');
    for (const p of names) await expect(readProjectFile(root, { path: p })).rejects.toThrow();
    expect((await listProjectFiles(root, {})).files).toEqual([
      'electron/engine.ts',
      'src/view.tsx',
      'tests/main.test.ts',
    ]);
    expect((await searchProject(root, { query: 'NEEDLE' })).matches.map((m) => m.path)).toEqual([
      'electron/engine.ts',
      'src/view.tsx',
      'tests/main.test.ts',
    ]);
  });
  it('refuses binary, invalid UTF-8 and special files before returning content', async () => {
    put('image.png', 'ordinary');
    put('unnamed', Buffer.from([97, 0, 98]));
    put('control.txt', Buffer.alloc(60, 1));
    put('invalid.txt', Buffer.from([0xff]));
    for (const p of ['image.png', 'unnamed', 'control.txt', 'invalid.txt'])
      await expect(readProjectFile(root, { path: p })).rejects.toThrow();
    expect((await searchProject(root, { query: 'ordinary' })).count).toBe(0);
  });
  it('redacts complete source lines before clipping or searching; does not use raw matches as a secret oracle', async () => {
    put('note.txt', 'ordinary ' + synthetic + '\nsecond\n');
    expect((await readProjectFile(root, { path: 'note.txt' })).content).toBe('ordinary [REDACTED]\nsecond');
    expect((await searchProject(root, { query: 'ordinary' })).matches[0]).toEqual({
      path: 'note.txt',
      line: 1,
      text: 'ordinary [REDACTED]',
    });
    const hidden = await searchProject(root, { query: synthetic });
    expect(hidden.count).toBe(0);
    expect(hidden.query).toBe('[REDACTED]');
  });
  it('refuses multiline private fields before pagination and hides absolute workstation paths', async () => {
    put('value.txt', 'token: |\\n  synthetic-fixture-value\\n');
    await expect(readProjectFile(root, { path: 'value.txt', start_line: 2 })).rejects.toThrow(
      'Private multiline'
    );
    expect((await searchProject(root, { query: 'synthetic-fixture-value' })).count).toBe(0);
    put('location.txt', 'work ' + dir + '/example.txt');
    expect((await readProjectFile(root, { path: 'location.txt' })).content).not.toContain(dir);
  });
  it('paginates LF/CRLF with exact line numbers; returns no invented final line', async () => {
    put('note.txt', Array.from({ length: 2002 }, (_, i) => 'line ' + (i + 1)).join('\r\n') + '\r\n');
    expect(await readProjectFile(root, { path: 'note.txt', max_lines: 3000 })).toMatchObject({
      lines_returned: 2000,
      truncated: true,
      truncation_reason: 'max_lines',
    });
    expect(await readProjectFile(root, { path: 'note.txt', start_line: 2002 })).toMatchObject({
      content: 'line 2002',
      end_line: 2002,
      lines_returned: 1,
      truncated: false,
    });
    expect(await readProjectFile(root, { path: 'note.txt', start_line: 2003 })).toMatchObject({
      content: '',
      lines_returned: 0,
      end_line: 2002,
      truncated: false,
    });
  });
  it('enforces the UTF-8 byte limit without a split marker or broken codepoint', async () => {
    put('big.txt', '界'.repeat(75_000));
    const got = await readProjectFile(root, { path: 'big.txt' });
    expect(got.truncation_reason).toBe('max_bytes');
    expect(Buffer.byteLength(got.content)).toBeLessThanOrEqual(204800);
    expect(got.content).not.toContain('\ufffd');
    expect(clipBytes('safe [REDACTED]', 10)).toBe('safe ');
  });
  it('honors the scan limit without reading beyond it', async () => {
    const fd = fs.openSync(path.join(dir, 'large.txt'), 'w');
    try {
      const line = Buffer.alloc(64 * 1024, 65);
      line[line.length - 1] = 10;
      for (let i = 0; i < 161; i++) fs.writeSync(fd, line);
    } finally {
      fs.closeSync(fd);
    }
    expect(await readProjectFile(root, { path: 'large.txt', start_line: 159 })).toMatchObject({
      lines_returned: 2,
      truncated: true,
      truncation_reason: 'scan_limit',
    });
  });
  it('supports bounded globstar, braces, ?, basename, scoped paths, and excludes generated trees', async () => {
    for (const p of ['x.ts', 'src/a.ts', 'src/sub/b.js', 'src/sub/b.txt', 'node_modules/x.ts'])
      put(p, 'ordinary');
    expect((await listProjectFiles(root, { glob: '**/*.{ts,js}' })).files).toEqual([
      'src/a.ts',
      'src/sub/b.js',
      'x.ts',
    ]);
    expect((await listProjectFiles(root, { path: 'src', glob: '?.ts' })).files).toEqual(['src/a.ts']);
    expect(() => globFilter('{a,b,c,d,e}{a,b,c,d,e}')).toThrow();
    expect(await listProjectFiles(root, { max_results: 2 })).toMatchObject({ count: 2, truncated: true });
  });
  it('searches literally (no regex VM), caps matches/lines and skips oversized files', async () => {
    put('a.txt', 'one X.y\nTWO x.y\n' + 'q'.repeat(999) + 'x.y');
    put('large.txt', 'z'.repeat(2 * 1024 * 1024 + 1));
    expect(await searchProject(root, { query: 'x.y', max_results: 2 })).toMatchObject({
      count: 2,
      files_searched: 1,
      truncated: true,
    });
    const caseExact = await searchProject(root, { query: 'x.y', case_sensitive: true });
    expect(caseExact.count).toBe(2);
    expect(caseExact.matches[1].text.length).toBeLessThanOrEqual(400);
    await expect(searchProject(root, { query: 'ordinary', regex: true })).rejects.toThrow(
      'Regex is disabled'
    );
  });
});

describe('read-only Git checks', () => {
  it.each([
    'install',
    'npm install',
    'ci',
    'start',
    'dev',
    'git push',
    'git commit',
    'git reset',
    'unknown',
    '__proto__',
    'toString',
  ])('rejects a non-allowlisted name %s', async (check) => {
    expect(await new ProjectCheckRunner().run(root, { check })).toMatchObject({
      ok: false,
      check: 'unknown',
      exit_code: null,
    });
  });
  it.each(['typecheck', 'test', 'build'])('never executes a project-controlled %s script', async (check) => {
    put(
      'package.json',
      JSON.stringify({ scripts: { [check]: 'echo fixture', ['pre' + check]: 'echo setup' } })
    );
    expect(await new ProjectCheckRunner().run(root, { check })).toMatchObject({
      ok: false,
      exit_code: null,
      error: expect.stringContaining('approved local run'),
    });
  });
  it('verifies status/log/diff and merge-base with ordinary tracked/untracked changes; source index is unchanged', async () => {
    setupGit();
    put('note.txt', 'ordinary line\nupdated\n');
    put('new.txt', 'new\n');
    put('.env', 'not for sharing');
    const idx = path.join(dir, '.git', 'index'),
      before = fs.readFileSync(idx),
      run = (check: string, base?: string) => new ProjectCheckRunner().run(root, { check, base });
    const status = await run('git status'),
      log = await run('git_log'),
      diff = await run('git_diff_stat', 'main');
    expect(status).toMatchObject({ ok: true, check: 'git_status', exit_code: 0 });
    expect(status.output).toContain(' M note.txt');
    expect(status.output).toContain('?? new.txt');
    expect(status.output).not.toContain('.env');
    expect(log).toMatchObject({ ok: true });
    expect(log.output).toContain('fixture [REDACTED]');
    expect(log.output).not.toContain(synthetic);
    expect(diff).toMatchObject({ ok: true, base_ref: 'main', merge_base: git(dir, 'rev-parse', 'HEAD') });
    expect(diff.output).toContain('note.txt | +1 -1');
    expect(await run('git_diff_stat')).toMatchObject({ ok: true, base_ref: 'main' });
    expect(fs.readFileSync(idx)).toEqual(before);
    expect(await run('git_diff_stat', '--not-a-ref')).toMatchObject({ ok: false, exit_code: null });
    expect(await run('git_diff_stat', 'absent-ref')).toMatchObject({ ok: false });
  });
  it('accepts a standard linked worktree only when both roots were explicitly shared', async () => {
    setupGit();
    const wt = path.join(temp, 'worktree');
    git(dir, 'worktree', 'add', '-b', 'topic', wt);
    const selected = { dir: wt, label: rootLabel(wt), approved: [wt] };
    expect(await new ProjectCheckRunner().run(selected, { check: 'git_log' })).toMatchObject({ ok: false });
    expect(
      await new ProjectCheckRunner().run({ ...selected, approved: [wt, dir] }, { check: 'git_status' })
    ).toMatchObject({ ok: true, output: expect.stringContaining('topic') });
  });
  it('uses one job per project, permits another approved project and releases the lock', async () => {
    setupGit();
    const other = path.join(temp, 'other');
    fs.mkdirSync(other);
    setupGit(other);
    const r = new ProjectCheckRunner();
    const first = r.run(root, { check: 'git_status' }),
      overlap = await r.run(root, { check: 'git_log' });
    const second = r.run({ dir: other, label: rootLabel(other), approved: [other] }, { check: 'git_status' });
    expect(overlap).toMatchObject({ ok: false, busy: true });
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    expect((await r.run(root, { check: 'git_log' })).ok).toBe(true);
  });
  it('times out without project code, cancels in-flight jobs, and never returns a success on cancellation', async () => {
    setupGit();
    const runner = new ProjectCheckRunner({ timeoutMs: 1 });
    for (let i = 0; i < 10; i++) put('a' + i + '.txt', 'ordinary');
    for (let i = 0; i < 2; i++)
      expect(await runner.run(root, { check: 'git_status' })).toMatchObject({ ok: false, timed_out: true });
    const normal = new ProjectCheckRunner();
    const pending = normal.run(root, { check: 'git_log' });
    normal.cancelAll();
    expect(await pending).toMatchObject({ ok: false, error: 'Check cancelled.' });
    expect((await normal.run(root, { check: 'git_log' })).ok).toBe(true);
  });
  it('terminates an actual spawned system Git on deadline, then releases its project lock', async () => {
    setupGit();
    let expire = () => {},
      pid = 0;
    const r = new ProjectCheckRunner({
      armTimeout(cb) {
        expire = cb;
        return () => {};
      },
      onGitSpawn(id) {
        pid = id;
        expire();
      },
    });
    const result = await r.run(root, { check: 'git_status' });
    expect(pid).toBeGreaterThan(0);
    expect(result).toMatchObject({ ok: false, timed_out: true });
    // close was awaited, not just kill() requested.
    expect(() => process.kill(pid, 0)).toThrow();
    expect((await r.run(root, { check: 'git_log' })).busy).toBeUndefined();
  });
  it('caps output while streaming, drops old complete records and preserves the tail', async () => {
    setupGit();
    for (let i = 0; i < 25; i++) put('note-' + String(i).padStart(2, '0') + '.txt', 'x');
    const r = await new ProjectCheckRunner({ tailBytes: 65 }).run(root, { check: 'git_status' });
    expect(r.ok).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.output).not.toContain('note-00');
    expect(r.output).toContain('note-24');
    expect(Buffer.byteLength(r.output)).toBeLessThanOrEqual(65);
    const t = new RecordTail(24);
    t.add('old');
    t.add('a'.repeat(40));
    t.add('[REDACTED]');
    expect(t.output).toBe('[REDACTED]');
  });
});

describe('authenticated Duet bridge, actual engine and synthetic local audit destinations', () => {
  it('advertises 21 unique tools and migrates only the exact old default', () => {
    const old = DEFAULT_DUET_SYSTEM_PROMPT.split('\n')
      .filter((l) => !READONLY_PROJECT_TOOLS.some((n) => l.startsWith('- \x60' + n + '\x60')))
      .join('\n');
    expect(createHash('sha256').update(old.trim()).digest('hex')).toBe(
      'b2a8bd96dfe394c89a851029f45ad35151ea40197101fbd686094d78c52ec590'
    );
    expect(LEGACY_DEFAULT_PROMPT_SHA256.duet).toContain(
      '3c924851f168a08bf46a8290dced25e937ab8965d1e768cef936a415f74ff2fe'
    );
    expect(isLegacyDefaultPrompt('duet', old)).toBe(true);
    expect(isLegacyDefaultPrompt('duet', old + '\ncustom')).toBe(false);
    expect(getCloudControlToolDefs('Duet')).toHaveLength(13);
  });
  it('audits all paused and successful RPCs, input refusals and denied npm execution, without raw arguments or result content', async () => {
    setupGit();
    const app = path.join(temp, 'acc'),
      drive = path.join(temp, 'synthetic-drive');
    fs.mkdirSync(app);
    const engine = new OrchestratorEngine(app, process.cwd(), {
      onNotify() {},
      onSnapshotChanged() {},
      onStreamEvent() {},
    });
    const bridge = (engine as unknown as { dotsBridge: DotsBridgeServer }).dotsBridge;
    try {
      const cfg = engine.getSnapshot().settings;
      engine.updateSettings({
        projectPath: dir,
        driveSync: { ...cfg.driveSync, enabled: true, rootPath: drive },
        remoteControl: {
          ...cfg.remoteControl,
          readonlyProjectRoots: [dir],
          paused: true,
          wakeDuetOnEvents: false,
        },
      });
      const m = engine.createMission({ projectPath: dir, workspaceMode: 'direct' });
      const port = await bridge.startServer(0),
        key = bridge.generateDuetApiKey();
      const call = async (name: string, arguments_: Record<string, unknown>) => {
        const res = await fetch('http://127.0.0.1:' + port + '/mcp/duet', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + key,
            Connection: 'close',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name, arguments: { ...arguments_, mission_id: m.id } },
          }),
        });
        expect(res.status).toBe(200);
        return JSON.parse((await res.json()).result.content[0].text);
      };
      const a = [{ path: 'note.txt' }, {}, { query: 'ordinary' }, { check: 'git_log' }];
      const outcomes: Record<string, unknown>[] = [];
      for (const [i, n] of READONLY_PROJECT_TOOLS.entries()) {
        const r = await call(n, a[i]);
        expect(r).toMatchObject({ ok: false, paused: true });
        outcomes.push(r);
      }
      engine.updateSettings({
        remoteControl: { ...engine.getSnapshot().settings.remoteControl, paused: false },
      });
      for (const [i, n] of READONLY_PROJECT_TOOLS.entries()) {
        const r = await call(n, a[i]);
        expect(r).toMatchObject({ ok: true, project_path: root.label });
        outcomes.push(r);
      }
      outcomes.push(
        await call('read_project_file', { path: '.env' }),
        await call('search_project', { query: synthetic }),
        await call('run_project_check', { check: 'test' })
      );
      expect(outcomes.at(-1)?.ok).toBe(false);
      const checks = engine as unknown as { projectChecks: ProjectCheckRunner };
      for (let i = 0; i < 80; i++) put('p/' + i + '.txt', 'ordinary');
      const held = checks.projectChecks.run(root, { check: 'git_status' });
      const busy = await call('run_project_check', { check: 'git_log' });
      expect(busy.busy).toBe(true);
      outcomes.push(busy);
      await held;
      checks.projectChecks = new ProjectCheckRunner({ timeoutMs: 1 });
      const expired = await call('run_project_check', { check: 'git_status' });
      expect(expired.timed_out).toBe(true);
      outcomes.push(expired);
      const md = fs.readFileSync(
        path.join(drive, 'remote-log', new Date().toISOString().slice(0, 7) + '.md'),
        'utf8'
      );
      const file = fs.readFileSync(path.join(drive, 'logs', m.id, 'duet-audit.jsonl'), 'utf8'),
        rows = file
          .trim()
          .split('\n')
          .map((s) => JSON.parse(s));
      expect(rows.length).toBe(outcomes.length);
      rows.forEach((row, i) => {
        expect(row).toMatchObject({
          mission_id: m.id,
          source: 'duet',
          ok: outcomes[i].ok,
          result_bytes: Buffer.byteLength(JSON.stringify(outcomes[i])),
          duration_ms: expect.any(Number),
        });
        expect(md).toContain(row.tool);
      });
      expect(rows[5].args.mission_id).toBe('[withheld]');
      expect(rows[9].args.query).toBe('[withheld]');
      for (const t of [key, synthetic, dir, 'ordinary line', '.env']) {
        expect(file).not.toContain(t);
        expect(md).not.toContain(t);
      }
      engine.updateSettings({
        remoteControl: { ...engine.getSnapshot().settings.remoteControl, readonlyProjectRoots: [] },
      });
      expect(await call('list_project_files', {})).toMatchObject({ ok: false });
      // Simulate a missing writable sink using a plain file in place of its configured directory.
      engine.updateSettings({
        remoteControl: { ...engine.getSnapshot().settings.remoteControl, readonlyProjectRoots: [dir] },
      });
      const badLogs = path.join(temp, 'not-a-directory');
      fs.writeFileSync(badLogs, 'unchanged');
      engine.updateSettings({
        driveSync: { ...engine.getSnapshot().settings.driveSync, agentLogsPath: badLogs },
      });
      const denied = await call('read_project_file', { path: 'note.txt' });
      expect(denied).toMatchObject({ ok: false, audit_failed: true });
      expect(denied.content).toBeUndefined();
      const correction = JSON.parse(
        fs
          .readFileSync(path.join(app, 'readonly-audit', 'duet-audit.jsonl'), 'utf8')
          .trim()
          .split('\\n')
          .at(-1)!
      );
      expect(correction).toMatchObject({
        outcome: 'audit_failed',
        ok: false,
        result_bytes: Buffer.byteLength(JSON.stringify(denied)),
      });
      expect(fs.readFileSync(badLogs, 'utf8')).toBe('unchanged');
    } finally {
      await engine.shutdown();
    }
  }, 20_000);
  it('never appends through a linked audit directory', async () => {
    const d = path.join(temp, 'audit'),
      other = path.join(temp, 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(other, d, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(appendLocalAudit(d, 'events.jsonl', 'ordinary')).rejects.toThrow();
    expect(fs.readdirSync(other)).toEqual([]);
  });
});
