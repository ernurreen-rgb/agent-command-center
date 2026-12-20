import { Worker } from 'node:worker_threads';
import { prepareJsonPage } from '../electron/orchestrator/readonlyJsonDispatch';
import { parseAllDocuments } from 'yaml';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import {
  key,
  mountBetween,
  parseMountPoints,
  readPinnedDir,
  resolveAllowedProjectRoot,
  rootLabel,
  setMountPointsForTests,
  windowsShortNamePairs,
  type ProjectRoot,
} from '../electron/orchestrator/projectReadonlyPaths';
import {
  currentUserSid,
  isOwnerOnlyAcl,
  parseScratchAcl,
  scratchBaseSpelling,
} from '../electron/orchestrator/privateScratch';
import {
  ProjectCheckRunner,
  readProjectFile,
  listProjectFiles,
  searchProject,
  globFilter,
  clipBytes,
} from '../electron/orchestrator/projectReadonlyTools';
import { RecordTail } from '../electron/orchestrator/projectReadonlyChecks';
import { redactSecrets } from '../electron/orchestrator/driveSync';
import { gitCandidates } from '../electron/orchestrator/systemGit';
import { auditArgs } from '../electron/orchestrator/projectReadonlyAudit';
import { isAbsoluteLocalSyntax, parseWindowsVolumes } from '../electron/orchestrator/localVolume';
import {
  hasLongRun,
  publicText,
  redactAssignments,
  redactUriCredentials,
  withPrivatePaths,
} from '../electron/orchestrator/projectReadonlyText';
import { missionWorktreeLocation } from '../electron/orchestrator/worktreeLocation';
import { appendLocalAudit, isUnlinkedRegular } from '../electron/orchestrator/localAudit';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import { DotsBridgeServer, getMcpToolsForAgent, type DotsBridgeCallbacks } from '../electron/orchestrator/dotsBridge';
import { DEFAULT_DUET_SYSTEM_PROMPT } from '../electron/orchestrator/cloudPrompts';
import { isLegacyDefaultPrompt, LEGACY_DEFAULT_PROMPT_SHA256 } from '../electron/orchestrator/cloudMcp';
import { READONLY_PROJECT_TOOLS, getCloudControlToolDefs } from '../electron/orchestrator/remoteControl';

vi.mock('yaml', async (original) => {
  const yaml = await original<typeof import('yaml')>();
  return { ...yaml, parseAllDocuments: vi.fn(yaml.parseAllDocuments) };
});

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
      GIT_CONFIG_GLOBAL: path.join(temp, 'empty-gitconfig'),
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
const storedGrant = (p: string) => {
  const s = fs.lstatSync(p, { bigint: true });
  return { path: p, dev: String(s.dev), ino: String(s.ino), birth: String(s.birthtimeNs) };
};
const ctx = () => ({
  projectPath: dir,
  approvedRoots: [storedGrant(dir)],
  missions: [{ id: 'm1', projectPath: dir, workspaceMode: 'direct' }],
});
// The root policy deliberately refuses AppData, which holds the default Windows %TEMP% (also on
// CI runners). Place fixtures in the first base the real policy accepts instead of relying on
// the developer's TEMP setting; the policy itself is never relaxed for tests.
let fixtureBase = '',
  createdBase: string | undefined;
const removeIfEmpty = (p: string) => {
  try {
    fs.rmdirSync(p); // never recursive: a concurrent run may be using the same base
  } catch {
    /* not empty or already gone */
  }
};
beforeAll(async () => {
  const candidates = [
    () => process.env.ACC_TEST_TMPDIR,
    () => fs.realpathSync.native(os.tmpdir()),
    () => path.join(os.homedir(), 'acc-test-fixtures'),
  ];
  for (const candidate of candidates) {
    let base: string | undefined,
      probe: string | undefined,
      created = false;
    try {
      base = candidate();
      if (!base) continue;
      try {
        fs.mkdirSync(base);
        created = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; // may be another run's
      }
      // The accepted probe stays as this run's own suite directory, so a concurrent run sharing
      // the base never sees it empty.
      probe = fs.mkdtempSync(path.join(fs.realpathSync.native(base), 'acc-suite-'));
      await resolveAllowedProjectRoot({ projectPath: probe, approvedRoots: [storedGrant(probe)], missions: [] }, {});
      fixtureBase = probe;
      if (created) createdBase = base;
      return;
    } catch {
      /* try the next candidate */
    } finally {
      if (!fixtureBase) {
        if (probe) fs.rmSync(probe, { recursive: true, force: true });
        if (created && base) removeIfEmpty(base);
      }
    }
  }
  throw new Error('No fixture directory is accepted by the project root policy.');
});
afterAll(() => {
  if (fixtureBase) fs.rmSync(fixtureBase, { recursive: true, force: true, maxRetries: 3 });
  if (createdBase) removeIfEmpty(createdBase);
});
beforeEach(async () => {
  temp = fs.mkdtempSync(path.join(fixtureBase, 'acc-readonly-'));
  dir = path.join(temp, 'project');
  fs.mkdirSync(dir);
  root = await resolveAllowedProjectRoot(ctx(), {});
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));

describe('explicit root grants and paths', () => {
  it('requires owner consent even for active, registered and remote-created missions', async () => {
    await expect(resolveAllowedProjectRoot({ ...ctx(), approvedRoots: [] }, {})).rejects.toThrow('approved');
    await expect(resolveAllowedProjectRoot(ctx(), { project_path: temp })).rejects.toThrow('approved');
    await expect(
      resolveAllowedProjectRoot({ ...ctx(), privateTrees: [path.join(dir, 'state')] }, {})
    ).rejects.toThrow('approved');
    await expect(resolveAllowedProjectRoot(ctx(), { mission_id: 'missing' })).rejects.toThrow(
      'Mission not found.'
    );
    await expect(
      resolveAllowedProjectRoot(
        { ...ctx(), missions: [{ id: 'm2', projectPath: temp, workspaceMode: 'direct' }] },
        { mission_id: 'm2' }
      )
    ).rejects.toThrow('approved');
    expect((await resolveAllowedProjectRoot(ctx(), { project_path: root.label })).dir).toBe(dir);
    expect((await resolveAllowedProjectRoot(ctx(), { project_path: dir, mission_id: 'm1' })).missionId).toBe(
      'm1'
    );
    expect(root.label).toMatch(/^project:[a-f0-9]{24}$/);
  });
  it('selects a separately approved mission worktree and falls back if it disappears', async () => {
    const wt = path.join(temp, 'linked');
    fs.mkdirSync(wt);
    const c = {
      ...ctx(),
      approvedRoots: [storedGrant(wt), storedGrant(dir)],
      missions: [{ id: 'm2', projectPath: dir, worktreePath: wt, workspaceMode: 'worktree' }],
    };
    expect((await resolveAllowedProjectRoot(c, {})).dir).toBe(wt);
    await expect(resolveAllowedProjectRoot(c, { mission_id: 'm2', project_path: temp })).rejects.toThrow();
    fs.rmdirSync(wt);
    expect((await resolveAllowedProjectRoot(c, {})).dir).toBe(dir);
  });
  it('inherits only a real managed worktree of a shared parent, and only with the assigned branch', async () => {
    setupGit();
    const home = path.join(temp, 'home');
    fs.mkdirSync(home);
    const id = 'm_a123456789ab',
      { managed, branch } = missionWorktreeLocation(dir, id, home);
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    git(dir, 'worktree', 'add', '-b', branch, managed);
    const selected = {
      id,
      projectPath: dir,
      worktreePath: managed,
      worktreeBranch: branch,
      workspaceMode: 'worktree',
    };
    const c = { ...ctx(), homeDir: home, missions: [selected] };
    const resolved = await resolveAllowedProjectRoot(c, {});
    expect(resolved).toMatchObject({ dir: managed, missionId: id, approved: [dir] });
    expect(
      (await resolveAllowedProjectRoot(c, { project_path: rootLabel(managed), mission_id: id })).dir
    ).toBe(managed);
    expect((await new ProjectCheckRunner().run(resolved, { check: 'git_status' })).ok).toBe(true);
    await expect(
      resolveAllowedProjectRoot({ ...c, approvedRoots: [] }, { project_path: managed })
    ).rejects.toThrow('approved');
    await expect(
      resolveAllowedProjectRoot(
        { ...c, missions: [{ ...selected, worktreeBranch: 'other' }] },
        { project_path: managed }
      )
    ).rejects.toThrow('approved');
    const other = path.join(temp, 'ordinary-unshared');
    fs.mkdirSync(other);
    await expect(
      resolveAllowedProjectRoot(
        { ...c, missions: [{ ...selected, worktreePath: other }] },
        { project_path: other }
      )
    ).rejects.toThrow('approved');
    await expect(
      resolveAllowedProjectRoot(
        { ...c, missions: [...c.missions, { id: 'different', projectPath: other }] },
        { mission_id: 'different', project_path: managed }
      )
    ).rejects.toThrow('approved');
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
  it('redacts physical multiline records without mangling source regex and API routes', async () => {
    const rel = 'electron/drive-sync.ts';
    put(
      rel,
      [
        "const route = '/mcp/duet';",
        "const other = ['/api/status','/v1/claude_code/routines'];",
        'const example = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----/;',
        'const markup = /<system-reminder\\b[^>]*>[\\s\\S]*?<\\/system-reminder\\s*>/;',
        '-----BEGIN PRIVATE KEY-----',
        'synthetic-key-block',
        '-----END PRIVATE KEY-----',
        '<system-reminder>',
        'synthetic-private-stream',
        '</system-reminder>',
        'token: |',
        '  synthetic-yaml-value',
        'const horizon = true;',
      ].join('\r\n')
    );
    const read = await readProjectFile(root, { path: rel });
    expect(read).toMatchObject({ start_line: 1, end_line: 13, lines_returned: 13, truncated: false });
    for (const term of [
      '/mcp/duet',
      '/api/status',
      '/v1/claude_code/routines',
      'const example =',
      'const markup =',
      '[REDACTED PRIVATE KEY]',
      '[OMITTED]',
      'const horizon',
    ])
      expect(read.content).toContain(term);
    for (const term of ['synthetic-key-block', 'synthetic-private-stream', 'synthetic-yaml-value']) {
      expect(read.content).not.toContain(term);
      expect((await searchProject(root, { query: term })).count).toBe(0);
    }
    expect((await readProjectFile(root, { path: rel, start_line: 6, max_lines: 1 })).content).toBe('');
    expect((await searchProject(root, { query: '/mcp/duet' })).matches[0].line).toBe(1);
    expect((await searchProject(root, { query: 'const horizon' })).matches[0].line).toBe(13);
    put('location.txt', 'work ' + dir + '/example.txt');
    expect(
      (await readProjectFile(root, { path: 'location.txt' }, withPrivatePaths(redactSecrets, [dir]))).content
    ).toBe('work [LOCAL PATH]/example.txt');
  });
  it('shares common public source dotfiles and .github workflows, but not instruction or auth files', async () => {
    for (const name of ['.gitignore', '.editorconfig', '.prettierrc.json', '.github/workflows/ci.yml'])
      put(name, 'ordinary config\n');
    for (const name of [
      '.unknown.txt',
      '.npmrc',
      '.env.example',
      '.github/.env',
      'AGENTS.md',
      'CLAUDE.md',
      'MEMORY.md',
      '.docker/config.json',
    ])
      put(name, 'ordinary private');
    expect((await listProjectFiles(root, {})).files).toEqual([
      '.editorconfig',
      '.github/workflows/ci.yml',
      '.gitignore',
      '.prettierrc.json',
    ]);
    expect((await readProjectFile(root, { path: '.github/workflows/ci.yml' })).content).toBe(
      'ordinary config'
    );
    expect((await searchProject(root, { query: 'ordinary', glob: '**/*.yml' })).matches[0].path).toBe(
      '.github/workflows/ci.yml'
    );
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
  it('uses untracked names but not their data in status, and does not enumerate them for diff', async () => {
    setupGit();
    put('note.txt', 'new text\n');
    put('untouched.bin', '');
    fs.truncateSync(path.join(dir, 'untouched.bin'), 64 * 1024 * 1024 + 1);
    put('.gitignore', 'ignored.dat\n');
    put('ignored.dat', '');
    fs.truncateSync(path.join(dir, 'ignored.dat'), 64 * 1024 * 1024 + 1);
    const status = await new ProjectCheckRunner().run(root, { check: 'git_status' });
    expect(status).toMatchObject({ ok: true, output: expect.stringContaining('?? untouched.bin') });
    expect(status.output).not.toContain('ignored.dat');
    const diff = await new ProjectCheckRunner().run(root, { check: 'git_diff_stat', base: 'main' });
    expect(diff).toMatchObject({ ok: true, output: expect.stringContaining('note.txt') });
    expect(diff.output).not.toContain('untouched.bin');
  });
  it('refuses absent or undeclared npm scripts without printing the manifest definition', async () => {
    const r = new ProjectCheckRunner();
    expect(await r.run(root, { check: 'test' })).toMatchObject({
      ok: false,
      exit_code: null,
      error: expect.stringContaining('manifest'),
    });
    put('package.json', JSON.stringify({ scripts: { build: 'echo fixture' } }));
    expect(await r.run(root, { check: 'test' })).toMatchObject({
      ok: false,
      exit_code: null,
      error: expect.stringContaining('not declared'),
    });
    const preflight = await r.run(root, { check: 'build' });
    expect(preflight).toMatchObject({
      ok: false,
      exit_code: null,
      requires_local_approval: true,
      output: '',
    });
    expect(JSON.stringify(preflight)).not.toContain('echo fixture');
  });
  it('accepts a standard linked worktree only when both roots were explicitly shared', async () => {
    setupGit();
    const wt = path.join(temp, 'worktree');
    git(dir, 'worktree', 'add', '-b', 'topic', wt);
    const selected = { dir: wt, label: rootLabel(wt), approved: [wt] };
    expect(await new ProjectCheckRunner().run(selected, { check: 'git_log' })).toMatchObject({ ok: false });
    expect(
      await new ProjectCheckRunner().run({ ...selected, approved: [wt, dir], approvedRefs: [root] }, { check: 'git_status' })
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
  it.runIf(process.platform === 'win32')(
    'runs Git checks when %TEMP% is spelled with 8.3 names, but never through a junction',
    async (t) => {
      setupGit();
      const long = path.join(temp, 'AccLongNameTempDirectory'),
        junction = path.join(temp, 'temp-junction');
      fs.mkdirSync(long);
      const short = execFileSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${long}") do @echo %~sI"`], {
        encoding: 'utf8',
        windowsHide: true,
        windowsVerbatimArguments: true,
      }).trim();
      if (short.toLowerCase() === long.toLowerCase()) t.skip(); // 8.3 names disabled on this volume
      fs.symlinkSync(long, junction, 'junction');
      const withTemp = async (tempDir: string) => {
        vi.stubEnv('TEMP', tempDir);
        vi.stubEnv('TMP', tempDir);
        try {
          expect(os.tmpdir()).toBe(tempDir);
          return await new ProjectCheckRunner().run(root, { check: 'git_status' });
        } finally {
          vi.unstubAllEnvs();
        }
      };
      expect(await withTemp(short)).toMatchObject({ ok: true, check: 'git_status', exit_code: 0 });
      // The scratch view lives in the private per-user directory, not in %TEMP%: a junctioned
      // %TEMP% neither blocks the check nor receives anything.
      expect(await withTemp(junction)).toMatchObject({ ok: true, check: 'git_status', exit_code: 0 });
      expect(fs.readdirSync(long)).toEqual([]);
      // The expanded spelling still counts for root approval: no directory containing %TEMP%.
      const approvesLong = { projectPath: long, approvedRoots: [storedGrant(long)], missions: [] };
      fs.mkdirSync(path.join(long, 'tmp'));
      vi.stubEnv('TEMP', path.join(short, 'tmp'));
      vi.stubEnv('TMP', path.join(short, 'tmp'));
      try {
        await expect(resolveAllowedProjectRoot(approvesLong, {})).rejects.toThrow('approved');
      } finally {
        vi.unstubAllEnvs();
      }
      expect((await resolveAllowedProjectRoot(approvesLong, {})).dir).toBe(long);
    }
  );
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

describe('security hardening from the PR #4 review', () => {
  const win = process.platform === 'win32';
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const linkType = win ? 'junction' : 'dir';
  // Independent Windows oracle: ask for rules with full identities through the managed API,
  // not the production raw ACE reader or a localized SDDL shorthand.
  const aclOf = (p: string) => {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '$acl=[IO.Directory]::GetAccessControl($env:ACC_ACL_PATH)',
      '[Console]::WriteLine([int]($acl.AreAccessRulesProtected))',
      'foreach ($r in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {',
      "  [Console]::WriteLine(('{0}|{1}|{2}|{3}' -f $r.IdentityReference.Value,$r.AccessControlType,[int]$r.FileSystemRights,[int]$r.InheritanceFlags))",
      '}',
    ].join('\n');
    const env = {...process.env, ACC_ACL_PATH:p} as NodeJS.ProcessEnv;
    delete env.PSModulePath;
    const [protectedBit,...rules] = execFileSync(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
      {env,encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/);
    return {protected:protectedBit==='1',rules:rules.map(row => {
      const [sid,action,mask,flags]=row.split('|');
      return {sid,allow:action==='Allow',mask:Number(mask),flags:Number(flags)};
    })};
  };
  const expectWindowsRules = (acl: ReturnType<typeof aclOf>, user: string) => {
    expect(acl.protected).toBe(true);
    expect(acl.rules.length).toBeGreaterThan(0);
    expect(acl.rules.every(r => r.sid === user)).toBe(true);
    expect(acl.rules.some(r => r.allow && r.mask === 0x1f01ff && r.flags === 3)).toBe(true);
  };
  // Owner SID of a folder (the owner may always rewrite its DACL, whatever the DACL says). Plain
  // .NET, no module autoload: CI runners may hand Windows PowerShell a PowerShell 7 PSModulePath.
  const ownerOf = (p: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ACC_ACL_PATH: p };
    delete env.PSModulePath;
    return execFileSync(
      path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[System.IO.Directory]::GetAccessControl($env:ACC_ACL_PATH, [System.Security.AccessControl.AccessControlSections]::Owner).GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
      ],
      { encoding: 'utf8', windowsHide: true, env }
    ).trim();
  };
  const within =(parent: string, child: string) => {
    const r = path.relative(parent, child);
    return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
  };
  const missions = (approved: string, twin: string) => ({
    projectPath: approved,
    approvedRoots: [storedGrant(approved)],
    missions: [
      { id: 'm1', projectPath: approved, workspaceMode: 'direct' },
      { id: 'm2', projectPath: twin, workspaceMode: 'direct' },
    ],
  });
  async function expectOnlyApproved(approved: string, twin: string) {
    fs.writeFileSync(path.join(approved, 'note.txt'), 'approved\n');
    fs.writeFileSync(path.join(twin, 'note.txt'), 'twin-only-data\n');
    const c = missions(approved, twin);
    const ok = await resolveAllowedProjectRoot(c, { mission_id: 'm1' });
    expect(ok.dir).toBe(approved);
    expect((await readProjectFile(ok, { path: 'note.txt' })).content).toBe('approved');
    // A remote-created mission on the twin, or the twin as the desktop project, is not the grant.
    await expect(resolveAllowedProjectRoot(c, { mission_id: 'm2' })).rejects.toThrow('approved');
    await expect(
      resolveAllowedProjectRoot({ ...c, projectPath: twin, missions: [] }, {})
    ).rejects.toThrow('approved');
    const byPath = await resolveAllowedProjectRoot(c, { project_path: twin }).catch(() => undefined);
    expect(byPath?.dir).not.toBe(twin);
  }

  it('1: grants a folder by real identity, never a twin whose name differs only by letter case', async (t) => {
    // NTFS keeps "key" and "\u212Aey" (KELVIN SIGN) apart, yet JavaScript lowercases both to "key";
    // elsewhere letter case alone distinguishes "Proj" and "proj".
    const approved = path.join(temp, win ? 'key' : 'Proj'),
      twin = path.join(temp, win ? '\u212Aey' : 'proj');
    fs.mkdirSync(approved);
    try {
      fs.mkdirSync(twin);
    } catch {
      t.skip(); // a case-insensitive non-Windows volume cannot hold the twin
    }
    if (fs.statSync(twin, { bigint: true }).ino === fs.statSync(approved, { bigint: true }).ino) t.skip();
    if (win) expect(key(twin)).toBe(key(approved)); // the collision the identity check must catch
    await expectOnlyApproved(approved, twin);
  });
  it.runIf(process.platform === 'win32')(
    '1: keeps "Proj" and "proj" apart in a case-sensitive Windows folder',
    async (t) => {
      const cs = path.join(temp, 'case-sensitive');
      fs.mkdirSync(cs);
      try {
        execFileSync(path.join(system32, 'fsutil.exe'), ['file', 'setCaseSensitiveInfo', cs, 'enable'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch {
        t.skip(); // needs administrator rights on this host
      }
      fs.mkdirSync(path.join(cs, 'Proj'));
      fs.mkdirSync(path.join(cs, 'proj'));
      await expectOnlyApproved(path.join(cs, 'Proj'), path.join(cs, 'proj'));
    }
  );
  it.runIf(process.platform === 'win32')(
    '1: an inherited mission worktree must be the managed folder itself, not its case twin',
    async () => {
      setupGit();
      const home = path.join(temp, 'key'),
        twinHome = path.join(temp, '\u212Aey');
      fs.mkdirSync(home);
      fs.mkdirSync(twinHome);
      const id = 'm_b123456789ab',
        { managed, branch } = missionWorktreeLocation(dir, id, home);
      const twin = path.join(twinHome, path.relative(home, managed));
      expect(key(twin)).toBe(key(managed));
      fs.mkdirSync(path.dirname(twin), { recursive: true });
      git(dir, 'worktree', 'add', '-b', branch, twin); // a real, reciprocal worktree of the repo
      const mission = { id, projectPath: dir, worktreePath: twin, worktreeBranch: branch, workspaceMode: 'worktree' };
      const c = { ...ctx(), homeDir: home, missions: [mission] };
      const chosen = await resolveAllowedProjectRoot(c, { mission_id: id }).catch(() => undefined);
      expect(chosen?.dir).not.toBe(twin);
      expect(chosen?.dir ?? dir).toBe(dir); // falls back to the approved parent only
    }
  );
  it.runIf(process.platform === 'win32')('1: normalizes Windows path keys before comparing', () => {
    expect(key('E:/Proj/./src/')).toBe(key('e:\\PROJ\\src'));
    expect(key('E:\\caf\u00e9')).toBe(key('E:\\cafe\u0301'));
    expect(key('E:\\')).toBe('e:\\');
  });

  it('2: reads the kernel mount table and refuses a path that crosses a mount point below the root', () => {
    const info = [
      '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
      '40 22 8:1 /home/u/.ssh /srv/proj/keys rw,relatime shared:1 - ext4 /dev/sda1 rw',
      '41 22 0:5 / /srv/proj/with\\040space rw - tmpfs tmpfs rw',
    ].join('\n');
    expect(parseMountPoints(info)).toEqual(['/', '/srv/proj/keys', '/srv/proj/with space']);
    const points = [path.dirname(dir), path.join(dir, 'keys'), path.join(dir, 'with space')];
    expect(mountBetween(dir, path.join(dir, 'keys', 'id_rsa'), points)).toBe(true);
    expect(mountBetween(dir, path.join(dir, 'with space', 'a.txt'), points)).toBe(true);
    expect(mountBetween(dir, path.join(dir, 'src', 'a.ts'), points)).toBe(false);
    expect(mountBetween(path.join(dir, 'keys'), path.join(dir, 'keys', 'x'), points)).toBe(false);
  });
  it('2: never reads, lists, searches or reports Git status through a bind-mounted folder or file', async () => {
    setupGit();
    put('mnt/inner.txt', 'mounted needle\n');
    put('bound.txt', 'bound needle\n');
    put('plain.txt', 'plain needle\n');
    // The root itself may sit inside a mount; only mount points below it are refused.
    setMountPointsForTests([path.join(dir, 'mnt'), path.join(dir, 'bound.txt'), path.dirname(dir)]);
    try {
      for (const p of ['mnt/inner.txt', 'bound.txt'])
        await expect(readProjectFile(root, { path: p })).rejects.toThrow('Path is not available for sharing.');
      expect((await readProjectFile(root, { path: 'plain.txt' })).content).toBe('plain needle');
      expect((await listProjectFiles(root, {})).files).toEqual(['note.txt', 'plain.txt']);
      expect((await searchProject(root, { query: 'needle' })).matches.map((m) => m.path)).toEqual([
        'plain.txt',
      ]);
      const status = await new ProjectCheckRunner().run(root, { check: 'git_status' });
      expect(status).toMatchObject({ ok: true });
      expect(status.output).toContain('?? plain.txt');
      expect(status.output).not.toMatch(/mnt|bound/);
    } finally {
      setMountPointsForTests(undefined);
    }
  });
  it('2: refuses a folder below the root that is on another device', async () => {
    put('other-device/inner.txt', 'ordinary needle\n');
    put('plain.txt', 'ordinary needle\n');
    const target = path.join(dir, 'other-device'),
      lstat = fsp.lstat.bind(fsp);
    const spy = vi.spyOn(fsp, 'lstat').mockImplementation((async (p: fs.PathLike, o?: fs.StatOptions) => {
      const s = await lstat(p, o as never);
      if (path.resolve(String(p)) !== target) return s;
      const dev = typeof s.dev === 'bigint' ? s.dev + 1n : s.dev + 1;
      return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { dev });
    }) as never);
    try {
      await expect(readProjectFile(root, { path: 'other-device/inner.txt' })).rejects.toThrow(
        'Path is not available for sharing.'
      );
      expect((await listProjectFiles(root, {})).files).toEqual(['plain.txt']);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not open linked worktree pointers across a mount boundary', async () => {
    setupGit();
    const home = path.join(temp, 'home');
    const id = 'm_0123456789ab';
    const { managed, branch } = missionWorktreeLocation(dir, id, home);
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    git(dir, 'worktree', 'add', '-b', branch, managed);
    const own = path.join(managed, '.git');
    const admin = fs.readFileSync(own, 'utf8').trim().slice('gitdir: '.length);
    const mission = { id, projectPath: dir, worktreePath: managed, worktreeBranch: branch, workspaceMode: 'worktree' };
    const context = { ...ctx(), homeDir: home, missions: [mission] };
    const args = { mission_id: id, project_path: rootLabel(managed) };
    const worktree = await resolveAllowedProjectRoot(context, args);
    for (const [mount, pointer] of [
      [own, own],
      [path.join(dir, '.git'), path.join(admin, 'gitdir')],
      [path.dirname(admin), path.join(admin, 'gitdir')],
      [path.join(admin, 'commondir'), path.join(admin, 'commondir')],
      [path.join(admin, 'HEAD'), path.join(admin, 'HEAD')],
    ]) {
      const open = vi.spyOn(fsp, 'open');
      setMountPointsForTests([path.normalize(mount)]);
      try {
        await expect(resolveAllowedProjectRoot(context, args)).rejects.toThrow('not approved');
        if (pointer !== path.join(admin, 'HEAD')) {
          expect(await new ProjectCheckRunner().run(worktree, { check: 'git_log' })).toMatchObject({ ok: false, output: '' });
        }
        expect(open.mock.calls.map(([p]) => path.resolve(String(p)))).not.toContain(path.normalize(pointer));
      } finally {
        setMountPointsForTests(undefined);
        open.mockRestore();
      }
    }
  });

  it('3: builds the Git view in a per-user, owner-only directory, never in the shared %TEMP%', async () => {
    setupGit();
    const seen: Array<{ dir: string; acl?: ReturnType<typeof aclOf>; owner?: string; mode?: number }> = [];
    const result = await new ProjectCheckRunner({
      onScratch(d) {
        seen.push(win ? { dir: d, acl: aclOf(d), owner: ownerOf(d) } : { dir: d, mode: fs.statSync(d).mode & 0o777 });
      },
    }).run(root, { check: 'git_status' });
    expect(result, String(result.error)).toMatchObject({ ok: true });
    expect(seen).toHaveLength(1);
    const base = fs.realpathSync.native(scratchBaseSpelling());
    expect(path.dirname(seen[0].dir)).toBe(base);
    expect(within(fs.realpathSync.native(os.tmpdir()), seen[0].dir)).toBe(false);
    expect(fs.existsSync(seen[0].dir)).toBe(false); // removed after the run
    if (win) {
      const user = await currentUserSid();
      // Protected (nothing inherited from a shared parent), only this account, inherited below.
      expectWindowsRules(aclOf(base), user);
      expect(ownerOf(base)).toBe(user);
      expect(seen[0].owner).toBe(user);
      expectWindowsRules(seen[0].acl!, user);
    } else {
      expect(fs.statSync(base).mode & 0o777).toBe(0o700);
      expect(seen[0].mode).toBe(0o700);
    }
  });
  it('3: tightens a loosely shared scratch base and refuses one inside a shared root', async () => {
    setupGit();
    const local = path.join(temp, 'per-user');
    fs.mkdirSync(local);
    vi.stubEnv(win ? 'LOCALAPPDATA' : 'XDG_STATE_HOME', local);
    try {
      const base = scratchBaseSpelling();
      expect(within(local, base)).toBe(true);
      fs.mkdirSync(base, { recursive: true, mode: 0o755 });
      if (win)
        execFileSync(path.join(system32, 'icacls.exe'), [base, '/grant', '*S-1-1-0:(OI)(CI)R', '/q'], {
          windowsHide: true,
        });
      else fs.chmodSync(base, 0o755);
      const tightened = await new ProjectCheckRunner().run(root, { check: 'git_log' });
      expect(tightened, String(tightened.error)).toMatchObject({ ok: true });
      if (win) {
        expectWindowsRules(aclOf(base), await currentUserSid());
        expect(ownerOf(base)).toBe(await currentUserSid());
      } else expect(fs.statSync(base).mode & 0o777).toBe(0o700);
      const shares = { ...root, approved: [...root.approved, local] };
      expect(await new ProjectCheckRunner().run(shares, { check: 'git_log' })).toMatchObject({
        ok: false,
        error: 'Project contains the temporary directory.',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.runIf(process.platform === 'win32')(
    '3: refuses a shared root that is another spelling (8.3 alias) of the scratch directory',
    async (t) => {
      setupGit();
      const local = path.join(temp, 'PerUserLongNameDirectory');
      fs.mkdirSync(local);
      const short = execFileSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${local}") do @echo %~sI"`], {
        encoding: 'utf8',
        windowsHide: true,
        windowsVerbatimArguments: true,
      }).trim();
      if (short.toLowerCase() === local.toLowerCase()) t.skip(); // 8.3 names disabled on this volume
      vi.stubEnv('LOCALAPPDATA', local);
      try {
        // Lexically different, physically the same folder that holds the scratch view.
        const aliased = { ...root, approved: [...root.approved, short] };
        expect(await new ProjectCheckRunner().run(aliased, { check: 'git_log' })).toMatchObject({
          ok: false,
          error: 'Project contains the temporary directory.',
        });
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it('4: redacts credential fields and URL userinfo in reads and matches without mangling code', async () => {
    const secrets = ['Pa55-quoted', 'Pa55-inline', 'Pa55-nested', 'Pa55-url', 'Pa55-pwd', 'Pa55-auth', 'Pa55-block'];
    put(
      'src/settings.ts',
      [
        'const route = "/mcp/duet";',
        '"credentials": "Pa55-quoted",',
        'const credentials = {"user":"u","pass":"Pa55-inline"};',
        "export const config = { credentials: 'Pa55-nested', region: \"eu\" };",
        'DATABASE_URL=postgres://admin:Pa55-url@db.internal/prod',
        'pwd: Pa55-pwd',
        '{"auths": {"registry": {"auth": "Pa55-auth"}}}',
        'credentials: {',
        '  "client_id": "Pa55-block"',
        '}',
        'if (token === expected) return author;',
        'const after = "https://example.com/docs";',
      ].join('\n')
    );
    const read = await readProjectFile(root, { path: 'src/settings.ts' });
    for (const secret of secrets) expect(read.content).not.toContain(secret);
    for (const kept of [
      'const route = "/mcp/duet";',
      '"credentials": [REDACTED],',
      'region: "eu"',
      'postgres://[REDACTED]@db.internal/prod',
      'pwd: [REDACTED]',
      'if (token === expected) return author;',
      'const after = "https://example.com/docs";',
    ])
      expect(read.content).toContain(kept);
    expect(read.lines_returned).toBe(12);
    expect((await searchProject(root, { query: 'Pa55' })).count).toBe(0);
    expect((await searchProject(root, { query: 'credentials' })).count).toBeGreaterThan(0);
    expect(redactAssignments('a == b; f = x => y; std::string; token === t; s != "pwd"')).toBe(
      'a == b; f = x => y; std::string; token === t; s != "pwd"'
    );
    expect(redactAssignments('auth=Pa55-x, pwd = "a b" ; "credentials":["k","v"] end')).toBe(
      'auth=[REDACTED], pwd = [REDACTED] ; "credentials":[REDACTED] end'
    );
    expect(redactUriCredentials('redis://:Pa55@cache:6379 git+https://u:Pa55@host/x https://example.com')).toBe(
      'redis://[REDACTED]@cache:6379 git+https://[REDACTED]@host/x https://example.com'
    );
  });
  it('4: redacts credentials in Git log commit subjects and in Git status lines', async () => {
    setupGit();
    put('note.txt', 'changed\n');
    git(dir, 'commit', '-q', '-am', 'rotate credentials=Pa55-subject pwd: Pa55-pwd via postgres://svc:Pa55-url@db');
    put('pwd=Pa55-name.txt', 'x');
    put('untracked.txt', 'x');
    const log = await new ProjectCheckRunner().run(root, { check: 'git_log' }),
      status = await new ProjectCheckRunner().run(root, { check: 'git_status' });
    expect(log, String(log.error)).toMatchObject({ ok: true });
    expect(status, String(status.error)).toMatchObject({ ok: true });
    for (const out of [log.output, status.output]) expect(out).not.toContain('Pa55');
    expect(log.output).toContain('[OMITTED]');
    expect(log.output).toContain('fixture [REDACTED]');
    expect(status.output).not.toContain('pwd=');
    expect(status.output).toContain('?? untracked.txt');
  });
  it('4: never shares a file whose name needs redaction (no glob, inclusion or read oracle)', async () => {
    put('pwd=Pa55-name.txt', 'ordinary needle\n');
    put('dir-token=Pa55-dir/inner.txt', 'ordinary needle\n');
    put('plain.txt', 'ordinary needle\n');
    for (const glob of [undefined, 'pwd=P*', 'pwd=Q*', '**/inner.txt']) {
      const args = glob === undefined ? {} : { glob };
      expect((await listProjectFiles(root, args)).files).toEqual(glob === undefined ? ['plain.txt'] : []);
      expect((await searchProject(root, { ...args, query: 'needle' })).matches.map((m) => m.path)).toEqual(
        glob === undefined ? ['plain.txt'] : []
      );
    }
    await expect(readProjectFile(root, { path: 'pwd=Pa55-name.txt' })).rejects.toThrow('not available');
    await expect(readProjectFile(root, { path: 'pwd=Wrong-guess.txt' })).rejects.toThrow('not available');
  });
  it('gives the same scoped list and search error for unavailable and missing directories', async () => {
    put('pwd=sample-present/inner.txt', 'ordinary needle\n');
    put('secrets/inner.txt', 'ordinary needle\n');
    put('public/inside.txt', 'ordinary needle\n');
    const lstat = vi.spyOn(fsp, 'lstat');
    try {
      for (const scope of ['pwd=sample-present', 'pwd=sample-absent', 'secrets', 'missing']) {
        await expect(listProjectFiles(root, { path: scope })).rejects.toThrow('Path is not available for sharing.');
        await expect(searchProject(root, { path: scope, query: 'needle' })).rejects.toThrow('Path is not available for sharing.');
      }
      expect(lstat.mock.calls.map(([p]) => path.resolve(String(p)))).not.toContain(path.join(dir, 'pwd=sample-present'));
      expect((await listProjectFiles(root, { path: 'public' })).files).toEqual(['public/inside.txt']);
      expect((await searchProject(root, { path: 'public', query: 'needle' })).count).toBe(1);
    } finally {
      lstat.mockRestore();
    }
  });
  it('masks whole YAML values while retaining public siblings and physical line numbers', async () => {
    put('config.yaml', [
      'passphrase: first fixture-private phrase, punctuation; and spaces',
      '  fixture-private plain continuation',
      'items:',
      '  - "pass\\u0077ord": "fixture-private quoted',
      '      fixture-private continuation"',
      "  - pwd: 'fixture-private single quote '' and",
      "      fixture-private rest'",
      '  - password: !opaque >-',
      '      fixture-private folded',
      '      fixture-private body',
      '  - {token: fixture-private flow words, label: visible}',
      'saved: &shared fixture-private stored value',
      'credentials: { nested: *shared }',
      'end: visible',
      'connection: "https://user:fixture-private\\',
      '  suffix@example.invalid/x?token=fixture-private"',
    ].join('\r\n'));
    const read = await readProjectFile(root, { path: 'config.yaml' });
    expect(read.content).not.toContain('fixture-private');
    expect(read.content).toContain('label: visible');
    expect((await searchProject(root, { query: 'fixture-private' })).count).toBe(0);
    expect((await searchProject(root, { query: 'end: visible' })).matches[0].line).toBe(14);
  });
  it('masks URI userinfo and query credentials beyond the old authority length cap', async () => {
    const userinfo = 'hidden-fixture%2F'.repeat(320) + "raw'@tail-fixture";
    const token = "query-fixture%2B'".repeat(350);
    const uri = `git+https://${userinfo}@example.invalid/path?x=1&access%5Ftoken=${token}&sig=signed-fixture`;
    put('links.txt', uri + '\n');
    expect(redactUriCredentials(uri)).toBe('git+https://[REDACTED]@example.invalid/path?x=1&access%5Ftoken=[REDACTED]&sig=[REDACTED]');
    const read = await readProjectFile(root, { path: 'links.txt' });
    expect(read.content).toContain('@example.invalid/path?x=1');
    expect(read.content).not.toContain('fixture');
    expect((await searchProject(root, { query: 'fixture' })).count).toBe(0);
  });
  it('4: withholds a multi-line credential value that opens in the middle of a line', async () => {
    put(
      'src/config.ts',
      [
        'export const config = { region: "eu", credentials: {',
        '    "client_id": "Pa55-inline-block",',
        '    "client_email": "svc@example.invalid"',
        '  },',
        '  retries: 3 };',
        "const msg = { pwd: 'Pa55-open-quote",
        "Pa55-continued' };",
        'const after = 1;',
      ].join('\n')
    );
    const read = await readProjectFile(root, { path: 'src/config.ts' });
    expect(read.content).not.toMatch(/Pa55|client_id|svc@/);
    expect(read.content).toContain('credentials: [REDACTED]');
    expect(read.content).toContain('const after = 1;');
    expect(read.lines_returned).toBe(8);
    expect((await searchProject(root, { query: 'client' })).count).toBe(0);
  });
  it('4: omits blob-like runs that would stall the shared redaction patterns', () => {
    const started = Date.now();
    expect(publicText('token'.repeat(20_000))).toBe('[OMITTED]');
    expect(publicText('const id = "' + 'a'.repeat(1000) + '";')).toContain('a'.repeat(1000));
    expect(hasLongRun('x'.repeat(1025))).toBe(true);
    expect(hasLongRun(('x'.repeat(1000) + ' ').repeat(100))).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  describe('5: no swap between check and use', () => {
    let outside: string,
      parked: string,
      sub: string,
      swapped = false;
    beforeEach(() => {
      swapped = false;
      outside = path.join(temp, 'outside');
      parked = path.join(temp, 'parked');
      sub = path.join(dir, 'sub');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'outside-only-name.txt'), 'outside needle\n');
      fs.writeFileSync(path.join(outside, 'note.txt'), 'outside data\n');
      put('sub/inside.txt', 'inside needle\n');
      put('sub/note.txt', 'inside data\n');
    });
    const swapIn = () => {
      fs.renameSync(sub, parked);
      fs.symlinkSync(outside, sub, linkType);
      swapped = true;
    };
    const swapBack = () => {
      if (!swapped) return;
      fs.unlinkSync(sub);
      fs.renameSync(parked, sub);
      swapped = false;
    };
    // Runs `swap` once, right before the first fs.<method> call on `target`.
    function before(method: 'open' | 'opendir', target: string, swap: 'in' | 'in-and-back') {
      const real = (fsp[method] as (...a: unknown[]) => Promise<unknown>).bind(fsp);
      let done = false;
      return vi.spyOn(fsp, method).mockImplementation((async (...a: unknown[]) => {
        if (done || path.resolve(String(a[0])) !== target) return real(...a);
        done = true;
        swapIn();
        try {
          return await real(...a);
        } finally {
          if (swap === 'in-and-back') swapBack();
        }
      }) as never);
    }
    it('refuses a folder swapped for a link right before its handle is opened', async () => {
      setupGit();
      let spy = before('open', sub, 'in');
      try {
        const status = await new ProjectCheckRunner().run(root, { check: 'git_status' });
        expect(status).toMatchObject({ ok: false, output: '' });
      } finally {
        spy.mockRestore();
        swapBack();
      }
      spy = before('open', sub, 'in');
      try {
        expect(JSON.stringify(await listProjectFiles(root, {}))).not.toContain('outside');
      } finally {
        spy.mockRestore();
        swapBack();
      }
    });
    it.runIf(win)('rechecks the directory identity before consuming a Windows listing', async () => {
      const openDir = fsp.opendir.bind(fsp);
      const read = vi.fn();
      const open = vi.spyOn(fsp, 'opendir').mockImplementation(async (p, options) => {
        if (path.resolve(String(p)) !== sub) return openDir(p, options);
        swapIn();
        const listing = await openDir(p, options);
        const readEntry = listing.read.bind(listing);
        vi.spyOn(listing, 'read').mockImplementation((() => {
          read();
          return readEntry();
        }) as typeof listing.read);
        return listing;
      });
      try {
        await expect(readPinnedDir(root, 'sub', () => true)).rejects.toThrow('Links are not shared.');
        expect(read).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
        swapBack();
      }
    });
    it('never reports outside names in Git status when the folder is swapped after its check', async () => {
      setupGit();
      let spy = before('opendir', sub, 'in');
      try {
        const status = await new ProjectCheckRunner().run(root, { check: 'git_status' });
        expect(status).toMatchObject({ ok: true });
        expect(status.output).not.toContain('outside');
      } finally {
        spy.mockRestore();
        swapBack();
      }
      spy = before('opendir', sub, 'in');
      try {
        const listed = await listProjectFiles(root, {});
        expect(JSON.stringify(listed)).not.toContain('outside');
      } finally {
        spy.mockRestore();
        swapBack();
      }
    });
    it('lists no outside names when the folder is swapped during the listing and swapped back', async () => {
      setupGit();
      let spy = before('opendir', sub, 'in-and-back');
      try {
        const status = await new ProjectCheckRunner().run(root, { check: 'git_status' });
        expect(status).toMatchObject({ ok: true });
        expect(status.output).not.toContain('outside');
      } finally {
        spy.mockRestore();
      }
      spy = before('opendir', sub, 'in-and-back');
      try {
        expect(JSON.stringify(await listProjectFiles(root, {}))).not.toContain('outside');
      } finally {
        spy.mockRestore();
      }
      spy = before('opendir', sub, 'in-and-back');
      try {
        expect(JSON.stringify(await searchProject(root, { query: 'needle' }))).not.toContain('outside');
      } finally {
        spy.mockRestore();
      }
    });
    it('reads only the very file that was checked', async () => {
      const spy = before('open', path.join(sub, 'note.txt'), 'in-and-back');
      try {
        await expect(readProjectFile(root, { path: 'sub/note.txt' })).rejects.toThrow(
          'Path is not available for sharing.'
        );
      } finally {
        spy.mockRestore();
      }
      expect((await readProjectFile(root, { path: 'sub/note.txt' })).content).toBe('inside data');
    });
    it('keeps the approved root pinned for the whole request', async () => {
      setupGit();
      fs.renameSync(dir, dir + '-old');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'note.txt'), 'replacement\n');
      await expect(readProjectFile(root, { path: 'note.txt' })).rejects.toThrow(
        'Path is not available for sharing.'
      );
      await expect(listProjectFiles(root, {})).rejects.toThrow('Path changed during verification.');
      expect(await new ProjectCheckRunner().run(root, { check: 'git_status' })).toMatchObject({ ok: false });
    });
  });
});

describe('authenticated Duet bridge, actual engine and synthetic local audit destinations', () => {
  it('advertises 22 unique Duet tools and migrates only exact defaults from either parent', () => {
    const withoutReadonly = (prompt: string) => prompt.split('\n')
      .filter((l) => !READONLY_PROJECT_TOOLS.some((n) => l.startsWith('- \x60' + n + '\x60')))
      .join('\n');
    const readonlyParent = DEFAULT_DUET_SYSTEM_PROMPT.split('\n')
      .filter((l) => !l.startsWith('   - \x60get_pr_status('))
      .map((l) => l.startsWith('   - \x60get_team_status()')
        ? '   - \x60get_team_status()\x60 — проверить локальную команду' : l)
      .join('\n');
    const previous = [
      [withoutReadonly(readonlyParent), 'b2a8bd96dfe394c89a851029f45ad35151ea40197101fbd686094d78c52ec590'],
      [readonlyParent, 'bfca3069bda10a6341f72f85c606ed3f60cbf9270472d82f55e5212af61af3ea'],
      [withoutReadonly(DEFAULT_DUET_SYSTEM_PROMPT), '23cff8f106f232ec33edd53019a8bb7b580858a40f5ad98666dbbcc51be50aaf'],
    ];
    for (const [old, digest] of previous) {
      expect(createHash('sha256').update(old.trim()).digest('hex')).toBe(digest);
      expect(isLegacyDefaultPrompt('duet', old)).toBe(true);
      expect(isLegacyDefaultPrompt('duet', old + '\ncustom')).toBe(false);
    }
    expect(LEGACY_DEFAULT_PROMPT_SHA256.duet).toContain(
      '3c924851f168a08bf46a8290dced25e937ab8965d1e768cef936a415f74ff2fe'
    );
    expect(getCloudControlToolDefs('Duet')).toHaveLength(13);
    const duetNames = new Set(getMcpToolsForAgent('duet').map(t => t.name));
    expect(duetNames.size).toBe(22);
    expect(duetNames.has('get_pr_status')).toBe(true);
    for (const name of READONLY_PROJECT_TOOLS) expect(duetNames.has(name)).toBe(true);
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
      expect(await engine.approveReadonlyProject(dir)).toEqual({ ok: true });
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
      expect(rows[5].args.mission_id).toBe(m.id);
      expect(rows[6].args.query).toBe('ordinary');
      expect(rows[9].args.query).toBe('[REDACTED]');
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
      expect(await engine.approveReadonlyProject(dir)).toEqual({ ok: true });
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
          .split('\n')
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

describe('PR 4 consent and disclosure regressions', () => {
  it('1: masks semantic env entries, mapped and block secrets before paginating or searching YAML', async () => {
    put('manifest.yml', [
      'kind: Secret', 'stringData: { note: sample-private-one }', 'data: { alpha: sample-private-two }',
      '---', 'env:', '  - name: APP_PASSWORD', '    value: |', '      sample-private-three',
      '      sample-private-four', '  - "API_TOKEN=words sample-private-five"',
      '  - {name: API_SECRET, value: {inner: sample-private-six}}', '  - PUBLIC_LABEL=visible',
    ].join('\n'));
    expect((await readProjectFile(root, {path:'manifest.yml'})).content).not.toContain('sample-private');
    expect((await readProjectFile(root, {path:'manifest.yml',start_line:8,max_lines:2})).content).not.toContain('sample-private');
    expect((await searchProject(root,{query:'sample-private'})).matches).toEqual([]);
    expect((await searchProject(root,{query:'PUBLIC_LABEL=visible'})).matches[0].line).toBe(12);
    put('configuration.txt', ['export API_TOKEN="sample-private', 'still sample-private" trailing words',
      'PUBLIC_NAME=visible'].join('\n'));
    const env = await readProjectFile(root, {path:'configuration.txt'});
    expect(env.content).toContain('PUBLIC_NAME=visible');
    expect(env.content).not.toMatch(/sample-private|trailing words/);
    expect((await searchProject(root, {query:'sample-private'})).count).toBe(0);
  });
  it('classifies compact and multiline JSON by value and role before paging or searching', async () => {
    const rows = [
      '{',
      '  "env": [{"name":"APP_PASSWORD","value":"fixture-hidden-a"},',
      '          {"key":"SERVICE_TOKEN","value":{"nested":"fixture-hidden-b"}},',
      '          {"name":"PUBLIC_LABEL","value":"visible-sibling"}],',
      '  "items":[{"kind":"Secret","stringData":{"note":"fixture-hidden-c"},',
      '            "binaryData":{"other":"fixture-hidden-d"},"label":"visible-manifest"}],',
      '  "headers":{"Authorization":"fixture-hidden-e","label":"visible-header"},',
      '  "APP_\\u0054OKEN":"fixture-hidden-f",',
      '  "list":["APP_PASSWORD=fixture-hidden-g","PUBLIC_LABEL=visible-end"]',
      '}',
    ];
    put('settings.JSON', rows.join('\r\n'));
    const path = 'settings.JSON';
    const whole = await readProjectFile(root, { path });
    expect(whole.content).not.toContain('fixture-hidden');
    expect(whole.content).toContain('[REDACTED]');
    expect(whole.lines_returned).toBe(rows.length);
    expect((await readProjectFile(root, { path, start_line: 3, max_lines: 1 })).content).not.toContain('fixture-hidden');
    expect((await searchProject(root, { query: 'fixture-hidden' })).matches).toEqual([]);
    for (const [line, term] of [[4, 'visible-sibling'], [6, 'visible-manifest'], [7, 'visible-header'], [9, 'visible-end']] as const) {
      expect(whole.content.split('\n')[line - 1]).toContain(term);
      expect((await searchProject(root, { query: term })).matches).toMatchObject([{ path, line }]);
    }
  });
  it.each([
    ['line-start Python', 'config.py', 'API_TOKEN = r"""', '"""'],
    ['typed Python', 'config.py', 'api_key: str = """', '"""'],
    ['Python mapping', 'config.py', 'settings["api_key"] = """', '"""'],
    ['mid-line Python', 'config.py', "configure(3, password='''", "'''"],
    ['TOML basic', 'settings.toml', '"api_key" = """', '"""'],
    ['TOML literal', 'settings.toml', "api_key = '''", "'''"],
    ['exported environment example', 'example.txt', 'export APP_PASSWORD="""', '"""'],
  ])('withholds a complete triple-quoted %s field before paging and searching', async (_, path, open, close) => {
    const other = close === '"""' ? "'''" : '"""';
    const rows = [open + 'fixture-private-1', 'fixture-private-2 ' + close[0] + ' ' + other,
      'fixture-private-3 ' + close.slice(0, 2), 'fixture-private-4' + close, 'public_end = 42'];
    put(path, rows.join('\r\n'));
    const whole = await readProjectFile(root, {path});
    expect(whole.lines_returned).toBe(rows.length);
    expect(whole.content).not.toContain('fixture-private');
    expect(whole.content.split('\n')[4]).toBe(rows[4]);
    expect((await readProjectFile(root, {path, start_line:2, max_lines:2})).content).toBe('\n');
    expect((await searchProject(root, {query:'fixture-private'})).count).toBe(0);
    expect((await searchProject(root, {query:'public_end'})).matches).toMatchObject([{path,line:5}]);
  });
  describe.each([['LF', '\n'], ['CRLF', '\r\n']])('Python logical assignments (%s)', (_, newline) => {
    it.each([
      ['parenthesized literals', ['KEY = (', '    "fixture-private-first"', '    "fixture-private-last")']],
      ['inline opening literal', ['API_TOKEN = ("fixture-private-first"', '             "fixture-private-last")']],
      ['square bracket continuation', ['KEY = [', '    "fixture-private-first",', '    "fixture-private-last"]']],
      ['inline after public string', ['label = "token=public #"; KEY = (', '    "fixture-private-first"', '    "fixture-private-last")']],
      ['nested expression and comment', ['obj.api_key = (  # )', '  ("fixture-private-)")', '  "fixture-private-last")']],
      ['annotated triple', ['KEY: Final[str] = """fixture-private-first', 'fixture-private-middle', 'fixture-private-last"""']],
      ['typed parenthesized', ['KEY: typing.Optional[str] = (', '    "fixture-private-first"', "    'fixture-private-last')"]],
      ['multiline annotation', ['KEY: Annotated[', '    str, "label"', '] = (', '    "fixture-private-last")']],
      ['parenthesized triple', ['cfg["api_key"] = (r"""fixture-private-first', ') fixture-private-middle', 'fixture-private-last"""', '    "fixture-private-tail")']],
      ['explicitly joined literals', ['API_TOKEN = "fixture-private-first" \\', '  "fixture-private-middle" \\', '  "fixture-private-last"']],
    ] as [string, string[]][])('withholds %s across read, page and search', async (_, secret) => {
      const path = 'config.py', tail = 'public_end = 42';
      put(path, ['public_start = 1', ...secret, tail].join(newline));
      const whole = await readProjectFile(root, {path});
      expect(whole.content.split('\n')).toEqual(['public_start = 1', '[REDACTED]', ...secret.slice(1).map(() => ''), tail]);
      for (let i = 1; i < secret.length; i++)
        expect((await readProjectFile(root, {path, start_line:2+i, max_lines:1})).content).toBe('');
      expect((await searchProject(root, {glob:path, query:'fixture-private'})).matches).toEqual([]);
      expect((await searchProject(root, {glob:path, query:tail})).matches).toMatchObject([{path,line:secret.length+2}]);
    });
  });
  describe.each([['LF', '\n'], ['CRLF', '\r\n']])('Python dictionary fields (%s)', (_, newline) => {
    it('classifies a mid-line literal key as one field and keeps both public neighbours', async () => {
      const path = 'catalog.py';
      const rows = [
        'catalog = {"before": "public-before", "api_key": (  # grouped value',
        '    "fake-placeholder-first"',
        '    "fake-placeholder-middle"',
        '), "after": "public-after",',
        "   'service-token':",
        "      (('fake-placeholder-final',),),",
        '   "last": "public-last"}',
      ];
      put(path, rows.join(newline));
      const whole = await readProjectFile(root, {path});
      expect(whole.lines_returned).toBe(rows.length);
      expect(whole.content).toContain('[REDACTED]');
      expect(whole.content).not.toContain('fake-placeholder');
      for (let i = 0; i < rows.length; i++) {
        const page = await readProjectFile(root, {path, start_line:i + 1, max_lines:1});
        expect(page.content).toBe(whole.content.split('\n')[i]);
      }
      expect((await searchProject(root, {glob:path, query:'fake-placeholder'})).matches).toEqual([]);
      for (const [line, term] of [[1, 'public-before'], [4, 'public-after'], [7, 'public-last']] as const) {
        expect(whole.content.split('\n')[line-1]).toContain(term);
        expect((await searchProject(root,{glob:path,query:term})).matches).toMatchObject([{path,line}]);
      }
    });
    it('withholds the rest when a grouped field has no trustworthy boundary', async () => {
      const path = 'catalog.py';
      for (const boundary of ['# unfinished', ']']) {
        put(path, ['row = {"before": 0, "api_key": (', '   "fake-placeholder-one"', boundary,
          '   "fake-placeholder-two"'].join(newline));
        expect((await readProjectFile(root,{path})).content).not.toContain('fake-placeholder');
        expect((await readProjectFile(root,{path,start_line:4,max_lines:1})).content).toBe('');
        expect((await searchProject(root,{query:'fake-placeholder'})).matches).toEqual([]);
      }
    });
  });
  it('applies the shared private-block filter even when a Python assignment masks its opener', async () => {
    const path = 'config.py';
    put(path, ['API_TOKEN = "-----BEGIN PRIVATE KEY-----"', 'fixture-private-record',
      '-----END PRIVATE KEY-----', 'public_end = 42'].join('\r\n'));
    expect((await readProjectFile(root,{path})).content).toBe('[REDACTED]\n\n\npublic_end = 42');
    expect((await readProjectFile(root,{path,start_line:2,max_lines:1})).content).toBe('');
    expect((await searchProject(root,{glob:path,query:'fixture-private-record'})).matches).toEqual([]);
  });
  it('keeps an ambiguous or unclosed Python credential expression withheld to EOF', async () => {
    const path = 'config.py';
    for (const end of [']', '# no closing delimiter']) {
      put(path, ['API_TOKEN = (', '"fixture-private-first"', end, 'fixture-private-last'].join('\r\n'));
      expect((await readProjectFile(root,{path})).content).toBe('[REDACTED]\n\n\n');
      expect((await readProjectFile(root,{path,start_line:4,max_lines:1})).content).toBe('');
      expect((await searchProject(root,{glob:path,query:'fixture-private'})).count).toBe(0);
    }
  });
  // Inert documentation samples only. Check the public interfaces with the fixed classifier:
  // same physical lines under paging, no private match, and a positively public neighbour.
  it.each([
    ['call', 'sample.py', ['Client(', '    api_key=', '    "fake-placeholder"),']],
    ['default', 'sample.py', ['def f(password=', '      "fake-placeholder"):', '    pass']],
    ['conditional', 'sample.py', ['Client(api_key=x if condition else', '    "fake-placeholder")']],
    ['implicit call strings', 'sample.py', ['Client(', '    api_key="first"', '            "fake-placeholder",', '    enabled=True)']],
    ['Kotlin', 'sample.kt', ['val apiKey =', '"fake-placeholder"']],
    ['properties continuation', 'sample.properties', ['api_key = initial\\', 'fake-placeholder']],
    ['empty properties field', 'sample.properties', ['api_key =', 'fake-placeholder']],
    ['escaped literal', 'sample.txt', [String.raw`\"password\": \"fake-placeholder\"`]],
    ['escaped subscript', 'sample.txt', [String.raw`os.environ[\"OPENAI_API_KEY\"] = \"fake-placeholder\"`]],
    ['walrus', 'sample.py', ['if (password := "fake-placeholder"):', '    pass']],
    ['Go declaration', 'sample.go', ['password := "fake-placeholder"']],
    ['verbatim', 'sample.cs', ['var password = @"first', 'fake-placeholder";']],
    ['interpolation', 'sample.cs', ['var apiKey = $"fake-placeholder";']],
    ['formatted', 'sample.txt', ['var apiKey = f"fake-placeholder";']],
    ['prefixed triple', 'sample.kt', ['val apiKey = """first', 'fake-placeholder', '"""']],
    ['comment brackets', 'sample.toml', ['api_key = [ # ]', '"fake-placeholder",', ']']],
    ['comment and literal brackets', 'sample.jsonc', ['{ "api_key": [ // ]', '  "`]`", "fake-placeholder"', '] }']],
    ['backtick bracket', 'sample.js', ['const password = [`text', ']`,', '"fake-placeholder"', '];']],
    ['trailing operator', 'sample.js', ['const password = "first" +', '"fake-placeholder";']],
    ['leading operator', 'sample.js', ['const password = "first"', '// public comment', ' + "fake-placeholder";']],
    ['delayed dictionary colon', 'sample.py', ['entry = {"api_key"', '    :', '    "fake-placeholder",', '    "visible": 2}']],
    ['environment backtick', 'sample.txt', ['API_TOKEN=`start', 'fake-placeholder', '`']],
    ['here document', 'sample.sh', ['API_TOKEN=$(cat <<EOF', 'fake-placeholder', 'EOF', ')']],
    ['Gradle', 'build.gradle', ["password 'fake-placeholder'"]],
    ['Docker', 'Dockerfile', ['ENV API_TOKEN fake-placeholder']],
    ['unquoted directive scalar', 'Dockerfile', ['ENV API_TOKEN first,fake-placeholder']],
    ['properties scalar', 'sample.properties', ['app.password = publicword,fake-placeholder']],
  ] as [string,string,string[]][])('withholds logical field (%s) consistently', async (_,path,rows) => {
    const tail='public_boundary = 42';
    put(path,[...rows,tail].join('\r\n'));
    const whole=await readProjectFile(root,{path});
    expect(whole.content).not.toContain('fake-placeholder');
    expect(whole.content.split('\n').at(-1)).toBe(tail);
    const index=rows.findIndex(r=>r.includes('fake-placeholder'))+1;
    expect((await readProjectFile(root,{path,start_line:index,max_lines:1})).content).toBe(whole.content.split('\n')[index-1]);
    expect((await searchProject(root,{query:'fake-placeholder'})).matches).toEqual([]);
    expect((await searchProject(root,{query:tail})).matches).toMatchObject([{path,line:rows.length+1}]);
  });
  it.each(['toml','ini'])('keeps every value in private %s sections out of all three views',async ext=>{
    const path='sample.'+ext, rows=['[public]', 'label = "public-before"', '[credentials]', 'entry = "fake-placeholder-a"',
      '[auth]', 'another = "fake-placeholder-b"', '[secrets]', 'example = """', '[public]', 'fake-placeholder-c', '"""',
      '[public.again]', 'label = "public-after"'];
    put(path,rows.join('\n'));
    const all=await readProjectFile(root,{path});
    expect(all.content).not.toContain('fake-placeholder');
    for (const [index,line] of rows.entries()) if (line.includes('fake-placeholder'))
      expect((await readProjectFile(root,{path,start_line:index+1,max_lines:1})).content).toBe('');
    expect((await searchProject(root,{query:'fake-placeholder'})).matches).toEqual([]);
    for (const term of ['public-before','public-after']) expect(all.content).toContain(term);
  });
  it('treats decoded notebook source as a unit; leaves public cells and metadata alone',async()=>{
    const path='sample.ipynb';
    put(path,JSON.stringify({cells:[{source:['settings["api_key"] = (\n','"fake-placeholder")\n'],label:'public-neighbour'},
      {source:['print("public-cell")']}],nbformat:4},null,2));
    const whole=await readProjectFile(root,{path});
    expect(whole.content).not.toContain('fake-placeholder');
    expect(whole.content).toContain('public-neighbour');
    expect(whole.content).toContain('public-cell');
    expect((await readProjectFile(root,{path,start_line:6,max_lines:2})).content).not.toContain('fake-placeholder');
    expect((await searchProject(root,{query:'fake-placeholder'})).matches).toEqual([]);
  });
  it('uses the same source policy inside the shipped notebook worker and for encoded JSON records',async()=>{
    const path='large.ipynb';
    put(path,JSON.stringify({pad:' '.repeat(70_000),cells:[
      {source:['pass','word = "fake-placeholder"']},{source:['print("public-cell")']}]},null,2));
    const result=await readProjectFile(root,{path});
    expect(result.content).not.toContain('fake-placeholder');
    expect(result.content).toContain('public-cell');
    put('sample.json',JSON.stringify({snippet:String.raw`\"password\": \"fake-placeholder\"`,label:'public-cell'}));
    expect((await readProjectFile(root,{path:'sample.json'})).content).not.toContain('fake-placeholder');
    expect((await searchProject(root,{query:'fake-placeholder'})).matches).toEqual([]);
  });
  it('yields between the first and last classified lines of a large source read and search',async()=>{
    const path='sample.js', rows=['public_first=1',...Array(6000).fill('const entry = "public-row";'),'public_last=1'];
    put(path,rows.join('\n'));
    let beats=0, first=-1, last=-1;
    let tick:NodeJS.Immediate;
    const pulse=()=>{beats++;tick=setImmediate(pulse);};
    const clean=(s:string)=>{if(s===rows[0])first=beats;if(s===rows.at(-1))last=beats;return s;};
    pulse();
    try {
      expect((await readProjectFile(root,{path,start_line:rows.length,max_lines:1},clean)).content).toBe(rows.at(-1));
      expect(first).toBeGreaterThanOrEqual(0); expect(last).toBeGreaterThan(first);
      first=last=-1;
      expect((await searchProject(root,{glob:path,query:'public_last'},clean)).count).toBe(1);
      expect(first).toBeGreaterThanOrEqual(0); expect(last).toBeGreaterThan(first);
    } finally {clearImmediate(tick!);}
  });
  it('counts only eligible, classified files and exposes no refused names or reasons',async()=>{
    put('ordinary.txt','public witness');
    const refused=['a.json','b.yaml','c.json','d.txt','e.json'];
    put(refused[0],'['.repeat(513)+'"public witness"'+']'.repeat(513));
    put(refused[1],'base: &base {label: public witness}\nitem: {<<: *base}');
    put(refused[2],'{"note": "public witness"');
    put(refused[3],'x'.repeat(2*1024*1024+1));
    put(refused[4],JSON.stringify(Array(9000).fill('public witness')));
    const missing={file:path.join(temp,'missing-worker.cjs'),privacy:()=>({values:[],paths:[]})};
    const reply=await searchProject(root,{query:'public witness'},redactSecrets,()=>{},missing);
    expect(reply).toMatchObject({count:1,files_searched:1,truncated:true,matches:[{path:'ordinary.txt',line:1}]});
    for (const name of [...refused,'structured_withheld','invalid_json','scan_limit','missing-worker'])
      expect(JSON.stringify(reply)).not.toContain(name);
  });
  it('keeps tracking adjacent triple strings and withholds unterminated input to EOF', async () => {
    const path = 'examples.py';
    put(path, ['configure(password="""fixture-private', 'fixture-private \\""" more',
      'fixture-private""", api_key=' + "'''fixture-private", 'fixture-private'].join('\n'));
    expect((await readProjectFile(root, {path})).content).not.toContain('fixture-private');
    expect((await searchProject(root, {query:'fixture-private'})).count).toBe(0);
  });
  it('masks only selected source spans, including duplicate and late JSON roles', async () => {
    const path = 'manifest.json';
    const rows = [
      '{"meta":{"value":[', '  7, null], "name":"API_TOKEN","name":"public"},',
      ' "manifest":{"data":{"a":false}, "kind":"Secret","label":"public"},',
      ' "credentials":true,"pwd":1e2,"password":null,"api\\u005fkey":"sample",',
      ' "list":["visible \\"quoted\\" text","APP_PASSWORD=fixture-private",1.00],',
      ' "last":"visible\\u0020ending"}',
    ];
    put(path, rows.join('\r\n'));
    expect((await readProjectFile(root,{path})).content).toBe([
      '{"meta":{"value":[REDACTED]', ', "name":"API_TOKEN","name":"public"},',
      ' "manifest":{"data":[REDACTED], "kind":"Secret","label":"public"},',
      ' "credentials":[REDACTED],"pwd":[REDACTED],"password":[REDACTED],"api\\u005fkey":[REDACTED],',
      ' "list":["visible \\"quoted\\" text",[REDACTED],1.00],', rows[5],
    ].join('\n'));
    expect((await searchProject(root,{query:'fixture-private'})).matches).toEqual([]);
  });
  it('classifies near-limit JSON for read and search without building a YAML syntax tree', async () => {
    const path = 'large.json', row = '  {"label":"' + 'public fixture '.repeat(36) + '","value":42},\n';
    const n = Math.floor((2 * 1024 * 1024 - 160) / Buffer.byteLength(row));
    const source = '[\n' + row.repeat(n) + '{"pwd":"fixture-private","label":"final-public"}\n]';
    expect(Buffer.byteLength(source)).toBeGreaterThan(2_090_000);
    put(path, source);
    // A deterministic parser-route regression rather than a wall-clock limit on shared CI.
    const yaml = vi.mocked(parseAllDocuments);
    put('control.yaml','label: ordinary');
    expect((await readProjectFile(root,{path:'control.yaml'})).content).toBe('label: ordinary');
    expect(yaml).not.toHaveBeenCalled(); // Even this small YAML document is parsed off-main.
    expect((await readProjectFile(root,{path,start_line:n+2,max_lines:1})).content)
      .toBe('{"pwd":[REDACTED],"label":"final-public"}');
    expect((await searchProject(root,{glob:path,query:'fixture-private'})).matches).toEqual([]);
    expect((await searchProject(root,{glob:path,query:'final-public'})).matches).toMatchObject([{path,line:n+2}]);
    expect(yaml).not.toHaveBeenCalled();
  });
  it('keeps the main event loop responsive *during* large Worker classifications for read and search', async () => {
    const file = 'inventory.json', opaque = 'fixture-local-marker', escaped = '\\u0066' + opaque.slice(1);
    const row = ' {"label":"public edition","page":12},\n';
    const tail = '{"note":"' + escaped + '","folder":' + JSON.stringify(dir) + ',"label":"public-tail"}\n]';
    const n = Math.floor((2 * 1024 * 1024 - Buffer.byteLength('[\n' + tail)) / Buffer.byteLength(row));
    const source = '[\n' + row.repeat(n) + tail;
    expect(Buffer.byteLength(source)).toBeGreaterThan(2_097_000);
    put(file, source);
    const worker = {
      file:path.resolve('tests/fixtures/readonly-json-clock.cjs'),
      privacy:() => ({values:[opaque],paths:[dir]}),
    };
    const clocks: BigInt64Array[] = [], ticks: bigint[] = [];
    const send = Worker.prototype.postMessage;
    const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function(this: Worker, msg, ...rest) {
      if (typeof msg?.text !== 'string') return send.call(this, msg, ...rest);
      expect(this.threadId).toBeGreaterThan(0);
      const clock = new BigInt64Array(new SharedArrayBuffer(2 * BigInt64Array.BYTES_PER_ELEMENT));
      clocks.push(clock);
      // Dispatch immediately: no deferral, artificial wait or extra work in the classification.
      return send.call(this, { ...msg, clock, tailToken:'"' + escaped + '"' }, ...rest);
    });
    const timer = setInterval(() => ticks.push(process.hrtime.bigint()), 1);
    try {
      const read = await readProjectFile(root,{path:file,start_line:n+2,max_lines:1},redactSecrets,()=>{},worker);
      expect(read.content).toBe('{"note":[REDACTED],"folder":[REDACTED],"label":"public-tail"}');
      const search = await searchProject(root,{glob:file,query:opaque},redactSecrets,()=>{},worker);
      expect(search.count).toBe(0);
      expect(search.truncated).toBe(true); // Opaque value and local path were withheld.
      expect(clocks).toHaveLength(2);
      for (const clock of clocks) {
        const start = Atomics.load(clock, 0), end = Atomics.load(clock, 1);
        expect(start).toBeGreaterThan(0n);
        expect(end).toBeGreaterThan(start);
        expect(ticks.some(tick => start < tick && tick < end)).toBe(true);
      }
    } finally { clearInterval(timer); spy.mockRestore(); }
  });
  it('bounds live JSON workers and releases their slots after cancellation without disclosing the file', async () => {
    const data = JSON.stringify('public '.repeat(12000)), send = Worker.prototype.postMessage;
    let entered = 0, cancel = false, ready!: () => void;
    const busy = new Promise<void>(r => { ready = r; });
    const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function(this: Worker, msg, ...rest) {
      if (typeof msg?.text !== 'string') return send.call(this,msg,...rest);
      if (++entered === 2) ready(); // Hold just the two test jobs at their real dispatch boundary.
    });
    const guard = () => { if (cancel) throw new Error('fixture revoked'); };
    const jobs = [1,2].map(() => prepareJsonPage(data,'items.json',false,redactSecrets,guard));
    const settled = Promise.allSettled(jobs);
    try {
      await busy;
      const denied = await prepareJsonPage(data,'items.json',false,redactSecrets,()=>{});
      expect(denied.mask).toEqual({reason:'structured_withheld'});
    } finally {
      cancel = true;
      await settled;
      spy.mockRestore();
    }
    expect((await settled).every(r => r.status === 'rejected')).toBe(true);
    expect((await prepareJsonPage(data,'items.json',false,redactSecrets,()=>{})).mask).toEqual({text:data});
  });
  it('withholds on worker failure, unsupported cleaners or policy rotation; never retries on main', async () => {
    const file='inventory.json', needle='public witness', data=JSON.stringify(Array(8000).fill(needle));
    put(file,data);
    const missing={file:path.join(temp,'missing-compiled-worker.cjs'),privacy:()=>({values:[],paths:[]})};
    const clean=(v:string)=>v;
    expect(await readProjectFile(root,{path:file},clean,()=>{},missing))
      .toMatchObject({content:'[OMITTED]',truncation_reason:'structured_withheld'});
    // Don't supply a filename in the request: the failed file must not be identified in the reply.
    const partial = await searchProject(root,{query:needle},clean,()=>{},missing);
    expect(partial).toMatchObject({count:0, matches:[], truncated:true});
    expect(JSON.stringify(partial)).not.toContain(file);
    expect(JSON.stringify(partial)).not.toContain('missing-compiled-worker');
    expect(JSON.stringify(partial)).not.toContain('structured_withheld');
    put('sibling.txt', needle);
    expect(await searchProject(root,{query:needle},clean,()=>{},missing))
      .toMatchObject({count:1, matches:[{path:'sibling.txt',line:1}], truncated:true});
    expect(await readProjectFile(root,{path:file},clean))
      .toMatchObject({content:'[OMITTED]',truncation_reason:'structured_withheld'});
    let revisions=0;
    await expect(prepareJsonPage(data,file,false,redactSecrets,()=>{},{
      file:path.resolve('dist-electron/bridge/readonlyJson.cjs'),
      privacy:()=>({values:[String(++revisions)],paths:[]}),
    })).rejects.toThrow('Sharing changed');
    put(file,data.slice(0,-1));
    expect(await readProjectFile(root,{path:file})).toMatchObject({truncation_reason:'invalid_json',content:'[OMITTED]'});
  });
  it.each([['pause','json'],['shutdown','json'],['pause','yaml'],['shutdown','yaml']] as const)(
    'stops on %s with an in-flight %s worker at /mcp/duet', async (mode, format) => {
    const filepath = 'inventory.' + format;
    put(filepath,format === 'json' ? JSON.stringify(Array(10000).fill('ordinary catalog row')) : 'label: ordinary catalog row');
    const engine=new OrchestratorEngine(path.join(temp,'local'),process.cwd(),{onNotify(){},onSnapshotChanged(){},onStreamEvent(){}});
    const bridge=(engine as unknown as {dotsBridge:DotsBridgeServer}).dotsBridge;
    let ready!: (w: Worker) => void;
    const reached = new Promise<Worker>(r => { ready = r; });
    const send = Worker.prototype.postMessage;
    const spy = vi.spyOn(Worker.prototype,'postMessage').mockImplementation(function(this: Worker,msg,...rest) {
      if (typeof msg?.text === 'string') ready(this); // Hold the shipped worker. Only cancellation can end it.
      else send.call(this,msg,...rest);
    });
    try {
      engine.updateSettings({projectPath:dir}); expect(await engine.approveReadonlyProject(dir)).toEqual({ok:true});
      const port=await bridge.startServer(0), key=bridge.generateDuetApiKey();
      const request=fetch('http://127.0.0.1:'+port+'/mcp/duet',{method:'POST',
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json',Connection:'close'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'read_project_file',arguments:{path:filepath}}})})
        .then(async r=>({status:r.status,body:await r.text()}),()=>({status:0,body:''}));
      const w=await reached;
      if (mode === 'shutdown') await engine.shutdown();
      else engine.updateSettings({remoteControl:{...engine.getSnapshot().settings.remoteControl!,paused:true}});
      const reply=await request;
      expect(reply.body).not.toContain('ordinary catalog row');
      if (mode === 'pause') {
        expect(reply.status).toBe(200);
        expect(JSON.parse(JSON.parse(reply.body).result.content[0].text)).toMatchObject({ok:false,paused:true});
      } else if (reply.status === 200) {
        expect(JSON.parse(JSON.parse(reply.body).result.content[0].text)).toMatchObject({ok:false});
      } else expect([0,401,503]).toContain(reply.status);
      expect(w.threadId).toBe(-1);
    } finally {spy.mockRestore();await engine.shutdown();}
  });
  it('distinguishes the structured byte limit from invalid JSON and the returned-text limit', async () => {
    const path = 'labels.json';
    put(path, JSON.stringify('界'.repeat(710000)));
    expect(await readProjectFile(root,{path})).toMatchObject({content:'[OMITTED]',truncated:true,truncation_reason:'scan_limit'});
    put(path, '');
    expect(await readProjectFile(root,{path})).toMatchObject({content:'',lines_returned:0,truncated:true,truncation_reason:'invalid_json'});
  });
  it('withholds malformed JSON even if the YAML parser would accept it', async () => {
    const path = 'example.json';
    put(path, '{\n"label": "ordinary-fixture",\n}');
    expect(await readProjectFile(root, {path})).toMatchObject({content:'[OMITTED]',truncated:true,truncation_reason:'invalid_json'});
    expect((await readProjectFile(root, {path, start_line: 2})).content).toBe('[OMITTED]');
    expect((await searchProject(root, {query:'ordinary-fixture'})).count).toBe(0);
  });
  it('delivers the masked JSON page and searches only public TOML lines via /mcp/duet', async () => {
    put('catalog.json', '{\r\n "password":{"value":"fixture-private"},"label":"visible-item"\r\n' + ' '.repeat(70_000) + '}');
    put('catalog.toml', "api_key = '''fixture-private\nfixture-private\n'''\nlabel = 'visible-item'");
    const engine = new OrchestratorEngine(path.join(temp, 'local'), process.cwd(),
      {onNotify(){}, onSnapshotChanged(){}, onStreamEvent(){}});
    const bridge = (engine as unknown as {dotsBridge:DotsBridgeServer}).dotsBridge;
    try {
      engine.updateSettings({projectPath:dir});
      expect(await engine.approveReadonlyProject(dir)).toEqual({ok:true});
      const port = await bridge.startServer(0), key = bridge.generateDuetApiKey();
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await fetch('http://127.0.0.1:' + port + '/mcp/duet', {method:'POST',
          headers:{Authorization:'Bearer ' + key, 'Content-Type':'application/json', Connection:'close'},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
        expect(res.status).toBe(200);
        return JSON.parse((await res.json()).result.content[0].text);
      };
      expect(await call('read_project_file',{path:'catalog.json',start_line:2,max_lines:1}))
        .toMatchObject({ok:true,content:' "password":[REDACTED],"label":"visible-item"',end_line:2});
      expect(await call('search_project',{query:'fixture-private'})).toMatchObject({ok:true,count:0});
      expect(await call('search_project',{glob:'*.toml',query:'visible-item'}))
        .toMatchObject({ok:true,matches:[{path:'catalog.toml',line:4}]});
    } finally { await engine.shutdown(); }
  });
  it('records the final HTTP 401 separately from a successful tool result at /mcp/duet', async () => {
    const app = path.join(temp, 'local'), drive = path.join(temp, 'synthetic-drive');
    const engine = new OrchestratorEngine(app, process.cwd(), {onNotify(){}, onSnapshotChanged(){}, onStreamEvent(){}});
    const bridge = (engine as unknown as {dotsBridge: DotsBridgeServer}).dotsBridge;
    try {
      engine.updateSettings({projectPath:dir, driveSync:{...engine.getSnapshot().settings.driveSync, enabled:true, rootPath:drive}});
      expect(await engine.approveReadonlyProject(dir)).toEqual({ok:true});
      const mission = engine.createMission({projectPath:dir,workspaceMode:'direct'});
      const port = await bridge.startServer(0), fixtureKey = bridge.generateDuetApiKey();
      const callbacks = (bridge as unknown as {callbacks:DotsBridgeCallbacks}).callbacks;
      const original = callbacks.onCloudControl!;
      // Rotate only after the genuine engine completed and journaled its read. The real
      // HTTP handler (not a mock response) must now reject the otherwise successful result.
      vi.spyOn(callbacks,'onCloudControl').mockImplementationOnce(async request => {
        const result = await original(request);
        expect(result).toMatchObject({ok:true, content:'synthetic-withheld-content'});
        engine.revokeDuetApiKey();
        return result;
      });
      put('note.txt','synthetic-withheld-content');
      const res = await fetch('http://127.0.0.1:'+port+'/mcp/duet', {method:'POST',
        headers:{'Content-Type':'application/json', Authorization:'Bearer '+fixtureKey, Connection:'close'},
        body:JSON.stringify({jsonrpc:'2.0',id:'synthetic-caller-id',method:'tools/call',
          params:{name:'read_project_file',arguments:{path:'note.txt',mission_id:mission.id}}})});
      const body = await res.text();
      expect(res.status).toBe(401);
      expect(JSON.parse(body)).toEqual({error:'unauthorized'});
      const shared = fs.readFileSync(path.join(drive,'remote-log',new Date().toISOString().slice(0,7)+'.md'),'utf8');
      const log = fs.readFileSync(path.join(drive,'logs',mission.id,'duet-audit.jsonl'),'utf8');
      const rows = log.trim().split('\n').map(line=>JSON.parse(line));
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({phase:'tool',ok:true,outcome:'ok',request_id:expect.any(String)});
      expect(rows[1]).toEqual({phase:'delivery',ok:false,outcome:'unauthorized',http_status:401,
        at:expect.any(String),mission_id:mission.id,request_id:rows[0].request_id,result_bytes:Buffer.byteLength(body)});
      expect(shared).toContain(JSON.stringify(rows[1]));
      for (const hidden of [fixtureKey,dir,'synthetic-caller-id','synthetic-withheld-content']) {
        expect(log).not.toContain(hidden);
        expect(shared).not.toContain(hidden);
      }
    } finally { await engine.shutdown(); }
  });
  it('2: masks the complete authorization value before assignment redaction and suppresses ambiguous Git prose', async () => {
    for (const line of ['note Authorization: Basic synthetic words', 'Proxy-Authorization=Bearer synthetic words']) {
      expect(publicText(line)).toContain('[REDACTED]');
      expect(publicText(line)).not.toContain('synthetic');
    }
    setupGit();
    for (const subject of ['Authorization: Bearer sample-private words', 'rotate token=sample-private extra-words', 'ordinary release note'])
      git(dir, 'commit','--allow-empty','-m',subject);
    const log = await new ProjectCheckRunner().run(root,{check:'git_log'});
    expect(log.ok).toBe(true);
    expect(log.output).toContain('ordinary release note');
    expect(log.output).toContain('[OMITTED]');
    expect(log.output).not.toMatch(/sample-private|extra-words/);
  });
  it('4: denies path-only grants and replacement directories across reload until explicit desktop approval',async () => {
    const app = path.join(temp,'local-state');
    const open = () => new OrchestratorEngine(app,process.cwd(),{onNotify(){},onSnapshotChanged(){},onStreamEvent(){}});
    let e = open();
    const access = () => resolveAllowedProjectRoot({projectPath:dir,missions:[],
      approvedRoots:e.getSnapshot().settings.remoteControl.readonlyProjectGrants ?? []},{});
    try {
      e.updateSettings({projectPath:dir,remoteControl:{...e.getSnapshot().settings.remoteControl,
        readonlyProjectRoots:[dir],readonlyProjectGrants:[storedGrant(dir)]}});
      await expect(access()).rejects.toThrow('not approved');
      expect(await e.approveReadonlyProject(dir)).toEqual({ok:true});
      expect((await access()).dir).toBe(dir);
      await e.shutdown();
      fs.renameSync(dir,dir+'-previous'); fs.mkdirSync(dir);
      e = open();
      await expect(access()).rejects.toThrow('not approved');
      expect(await e.approveReadonlyProject(dir)).toEqual({ok:true});
      expect((await access()).id?.ino).toBe(fs.statSync(dir,{bigint:true}).ino);
    } finally {await e.shutdown();}
  });
  it('5: gives identical public read refusals while keeping diagnostic categories only in the local journal',async () => {
    const app=path.join(temp,'desktop'),drive=path.join(temp,'synthetic-log');
    const engine=new OrchestratorEngine(app,process.cwd(),{onNotify(){},onSnapshotChanged(){},onStreamEvent(){}});
    const bridge=(engine as unknown as {dotsBridge:DotsBridgeServer}).dotsBridge;
    try {
      const settings=engine.getSnapshot().settings;
      engine.updateSettings({projectPath:dir,driveSync:{...settings.driveSync,enabled:true,rootPath:drive}});
      expect(await engine.approveReadonlyProject(dir)).toEqual({ok:true});
      put('opaque.txt',Buffer.from([0,1,0])); put('bad-text.txt',Buffer.from([255,254,255]));
      put('secrets/private.txt','ordinary');
      const port=await bridge.startServer(0), fixtureKey=bridge.generateDuetApiKey();
      for(const p of ['absent.txt','opaque.txt','bad-text.txt','secrets/private.txt','secrets/absent.txt']){
        const res=await fetch('http://127.0.0.1:'+port+'/mcp/duet',{method:'POST',
          headers:{'Content-Type':'application/json',Authorization:'Bearer '+fixtureKey,Connection:'close'},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'read_project_file',arguments:{path:p}}})});
        expect(res.status).toBe(200);
        expect(JSON.parse((await res.json()).result.content[0].text)).toEqual({ok:false,error:'Path is not available for sharing.'});
      }
      const local=fs.readFileSync(path.join(app,'readonly-audit','duet-audit.jsonl'),'utf8');
      const shared=fs.readFileSync(path.join(drive,'remote-log',new Date().toISOString().slice(0,7)+'.md'),'utf8');
      for(const code of ['ENOENT','Binary files are not shared.','Only UTF-8 text is shared.']) {
        expect(local).toContain(code);expect(shared).not.toContain(code);
      }
    } finally {await engine.shutdown();}
  });
  it.each(['pause','revoke','pause/resume','credential'] as const)('3: withholds in-flight failure metadata at /mcp/duet after %s',async change=>{
    const app=path.join(temp,'desktop');
    const engine=new OrchestratorEngine(app,process.cwd(),{onNotify(){},onSnapshotChanged(){},onStreamEvent(){}});
    const {dotsBridge:bridge,projectChecks}=engine as unknown as {dotsBridge:DotsBridgeServer;projectChecks:ProjectCheckRunner};
    let release!:()=>void, started!:()=>void;
    const entered=new Promise<void>(r=>started=r), hold=new Promise<void>(r=>release=r);
    const run=vi.spyOn(projectChecks,'run').mockImplementationOnce(async()=>{
      started();await hold;
      return {ok:false,check:'git_log',project_path:root.label,exit_code:1,duration_ms:1,truncated:false,output:'sample-private metadata',error:'fixture diagnostic'};
    });
    try {
      engine.updateSettings({projectPath:dir});
      expect(await engine.approveReadonlyProject(dir)).toEqual({ok:true});
      const port=await bridge.startServer(0),fixtureKey=bridge.generateDuetApiKey();
      const request=fetch('http://127.0.0.1:'+port+'/mcp/duet',{method:'POST',
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+fixtureKey,Connection:'close'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'run_project_check',arguments:{check:'git_log'}}})});
      await entered;
      const rc=engine.getSnapshot().settings.remoteControl;
      if(change==='credential') engine.revokeDuetApiKey();
      else if(change==='revoke') engine.updateSettings({remoteControl:{...rc,readonlyProjectRoots:[]}});
      else {
        engine.updateSettings({remoteControl:{...rc,paused:true}});
        if(change==='pause/resume') engine.updateSettings({remoteControl:{...rc,paused:false}});
      }
      release();const res=await request;
      if(change==='credential'){expect(res.status).toBe(401);expect(await res.json()).toEqual({error:'unauthorized'});}
      else {
        const data=JSON.parse((await res.json()).result.content[0].text);
        expect(data).toEqual(change==='pause' ? {ok:false,paused:true,error:expect.stringContaining('paused')} :
          {ok:false,error:'Project sharing changed before delivery.'});
      }
    } finally {release();run.mockRestore();await engine.shutdown();}
  });
  it('parses the module-free Windows ACL record format and rejects ambiguous or malformed trustees',()=>{
    const sid = 'S-1-5-21-10-20-30-500', row = sid+'|0|3|2032127';
    expect(isOwnerOnlyAcl(parseScratchAcl([sid,'1',row].join('\r\n')),sid)).toBe(true);
    expect(isOwnerOnlyAcl(parseScratchAcl([sid,'0',row].join('\n')),sid)).toBe(false);
    for(const bad of ['LA|0|3|2032127',sid+'|invalid|3|2032127'])
      expect(()=>parseScratchAcl([sid,'1',bad].join('\n'))).toThrow();
  });
  it('6: requires the full SID of the account; matching local or foreign RIDs and aliases are not identities',()=>{
    for(const rid of [500,501]){
      const user='S-1-5-21-10-20-30-'+rid;
      const ace={sid:user,type:0,mask:0x1f01ff,flags:3};
      const acl={owner:user,protected:true,aces:[ace]};
      expect(isOwnerOnlyAcl(acl,user)).toBe(true);
      for(const sid of ['S-1-5-21-40-50-60-'+rid,rid===500?'LA':'LG'])
        expect(isOwnerOnlyAcl({...acl,aces:[ace,{...ace,sid}]},user)).toBe(false);
    }
  });
});

describe('Windows compatibility without accessing a real Windows host', () => {
  it('accepts only same-drive, same-depth 8.3 expansions as temp-directory aliases', () => {
    const a = 'C:\\Users\\SAMPLE~1',
      b = 'C:\\Users\\SampleUser';
    expect(windowsShortNamePairs(a + '\\AppData\\Local\\Temp', b + '\\AppData\\Local\\Temp')).toEqual([
      [a, b],
    ]);
    expect(windowsShortNamePairs('C:\\PROGRA~1\\LONGNA~2', 'c:\\Program Files\\LongName')).toEqual([
      ['C:\\PROGRA~1', 'c:\\Program Files'],
      ['C:\\PROGRA~1\\LONGNA~2', 'c:\\Program Files\\LongName'],
    ]);
    expect(windowsShortNamePairs(b + '\\Temp', b.toLowerCase() + '\\temp')).toEqual([]);
    for (const [short, long] of [
      [a + '\\Temp', 'D:\\Users\\SampleUser\\Temp'], // other drive
      [a + '\\Temp', b + '\\AppData\\Temp'], // other depth
      [b + '\\Temp', b + '\\Other'], // a changed segment that is not an 8.3 name
      [a + '\\Temp', b + '\\Roaming'], // a changed segment after the 8.3 one
      ['C:\\Users\\LONGERNAME~1', b], // too long for an 8.3 name
      [a, '\\\\fixture.invalid\\share\\SampleUser'], // network target
      ['\\\\fixture.invalid\\SAMPLE~1', b],
      [a + '\\..\\Temp', b + '\\x\\Temp'],
      ['C:\\Users\\SAMPLE~1:stream', b],
    ])
      expect(windowsShortNamePairs(short, long)).toBe(null);
  });
  it('filters mapped/network/relative/target paths before looking for custom Windows Git', () => {
    const candidates = gitCandidates(
      'win32',
      {
        Path: 'E:\\SampleRepo;E:\\Git\\cmd;relative\\cmd;\\\\fixture.invalid\\share;C:relative;"F:\\Git Portable\\cmd"',
        ProgramFiles: 'D:\\Applications',
      },
      ['E:\\SampleRepo']
    );
    expect(candidates).toContain('E:\\Git\\cmd\\git.exe');
    expect(candidates).toContain('F:\\Git Portable\\cmd\\git.exe');
    expect(candidates).toContain('D:\\Applications\\Git\\cmd\\git.exe');
    expect(
      candidates.every(
        (s) => s.endsWith('\\git.exe') && !s.includes('SampleRepo') && !s.includes('fixture.invalid')
      )
    ).toBe(true);
    expect(isAbsoluteLocalSyntax('C:relative', 'win32')).toBe(false);
    expect(isAbsoluteLocalSyntax('C:\\folder\\file.txt:stream', 'win32')).toBe(false);
  });
  it('classifies fixed, removable and actually redirected drive types separately', () => {
    expect(parseWindowsVolumes('C:\\|Fixed\r\nE:\\|Network\r\nG:\\|Removable\r\nbad\r\n')).toEqual([
      { at: 'c:\\', kind: 'local' },
      { at: 'e:\\', kind: 'other' },
      { at: 'g:\\', kind: 'removable' },
    ]);
  });
  it('can append to a regular zero-link-count virtual file while preventing ordinary hardlink writes', async () => {
    const sink = path.join(temp, 'logs');
    fs.mkdirSync(sink);
    const target = path.join(sink, 'events.jsonl');
    fs.writeFileSync(target, 'initial\n');
    const realLstat = fsp.lstat.bind(fsp),
      realOpen = fsp.open.bind(fsp);
    const zero = (st: fs.Stats) => Object.assign(st, { nlink: 0 });
    const lstat = vi.spyOn(fsp, 'lstat').mockImplementation((async (p: fs.PathLike) => {
      const st = await realLstat(p);
      return p === target ? zero(st) : st;
    }) as typeof fsp.lstat);
    const open = vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (args[0] === target) {
        const stat = handle.stat.bind(handle);
        handle.stat = (async () => zero(await stat())) as typeof handle.stat;
      }
      return handle;
    });
    try {
      await appendLocalAudit(sink, 'events.jsonl', 'virtual fixture');
    } finally {
      lstat.mockRestore();
      open.mockRestore();
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('initial\nvirtual fixture\n');
    expect(isUnlinkedRegular({ isFile: () => true, nlink: 0 })).toBe(true);
    fs.linkSync(target, path.join(sink, 'hard.jsonl'));
    await expect(appendLocalAudit(sink, 'events.jsonl', 'should not append')).rejects.toThrow();
    expect(fs.readFileSync(target, 'utf8')).not.toContain('should not append');
  });
  it('records sanitized ordinary args without copying host paths or raw credential-shaped data', () => {
    const got = auditArgs(
      {
        project_path: 'E:\\Private\\project',
        mission_id: 'm_abcdef012345',
        glob: '**/*.ts',
        base: 'origin/main',
        path: 'src/file.ts',
        query: 'ordinary code',
      },
      redactSecrets,
      'm_abcdef012345',
      root.label
    );
    expect(got).toEqual({
      project_path: root.label,
      mission_id: 'm_abcdef012345',
      glob: '**/*.ts',
      base: 'origin/main',
      path: 'src/file.ts',
      query: 'ordinary code',
    });
    expect(auditArgs({ query: synthetic }, redactSecrets)).toEqual({ query: '[REDACTED]' });
    expect(
      auditArgs(
        { query: 'E:\\Private\\records', path: '.env', project_path: 'E:\\Private\\project' },
        redactSecrets
      )
    ).toEqual({ query: '[withheld]', path: '[withheld]', project_path: '[withheld]' });
  });
});

describe('PR 4 logical boundaries and complete search reporting', () => {
  it.each([
    ['mapping separator on a joined line', 'catalog.py', [
      "options = {           \"api_token\" \\", " : \"sample-placeholder\",", " \"label\": \"public-end\"}"]],
    ['explicitly joined key fragments', 'catalog.py', [
      "options = {           \"api_\" \\", " \"token\": \"sample-placeholder\",", " \"label\": \"public-end\"}"]],
    ['key with a multiline fragment', 'catalog.py', [
      "options = {           \"api_\" \"\"\"", "token\"\"\": \"sample-placeholder\",", " \"label\": \"public-end\"}"]],
    ['keyword after integer division', 'catalog.py', [
      "configure(18 // 2,", "    key=\"sample-placeholder\"", "        \"sample-placeholder\",", "    label=\"public-end\")"]],
    ['public neighbour after a literal slice', 'catalog.py', [
      "configure(items[\"key\":],", "    label=\"public-end\")"]],
    ['keyword after a literal slice', 'catalog.py', [
      "configure(items[\"key\":],", "    key=\"sample-placeholder\"", "        \"sample-placeholder\",", "    label=\"public-end\")"]],
    ['grouped subscript key', 'catalog.py', [
      "options[(\"\\u0061pi_\" \"token\")] = \"sample-placeholder\"", "options[(\"lab\" \"el\")] = \"public-end\""]],
    ['grouped mapping key', 'catalog.py', [
      "options = {((\"api_\" \"token\")): \"sample-placeholder\",", "  (\"lab\" \"el\"): \"public-end\"}"]],
    ['grouped key across records', 'catalog.py', [
      "options = {(", "  \"api_\" \"token\"", "): \"sample-placeholder\",", " (\"label\"): \"public-end\"}"]],
    ['INI continuation indentation form feed', 'catalog.ini', [
      "[credentials]", "note = title", "\f[display]", "\fsample-placeholder", "other = sample-placeholder", "[catalog]", "label = public-end"]],
    ['INI continuation indentation vertical tab', 'catalog.ini', [
      "[credentials]", "note = title", "\u000b[display]", "\u000bsample-placeholder", "other = sample-placeholder", "[catalog]", "label = public-end"]],
    ['INI continuation indentation NBSP', 'catalog.ini', [
      "[credentials]", "note = title", "\u00a0[display]", "\u00a0sample-placeholder", "other = sample-placeholder", "[catalog]", "label = public-end"]],
    ['INI continuation indentation NEL', 'catalog.ini', [
      "[credentials]", "note = title", "\u0085[display]", "\u0085sample-placeholder", "other = sample-placeholder", "[catalog]", "label = public-end"]],
    ...([['form feed', '\f'], ['vertical tab', '\v'], ['NBSP', '\u00a0']] as const).map(([name, indent]) =>
      ['quoted INI option in a public section with '+name, 'catalog.cfg', [
        '[labels]', 'api_key = "sample-placeholder"', indent+'sample-placeholder', 'label = public-end',
      ]] as [string,string,string[]]),
    ['continued ENV instruction', 'Dockerfile', [
      "ENV \\", "  APP_TOKEN sample-placeholder", "ENV LABEL=public-end"]],
    ['continued legacy ENV key', 'Dockerfile', [
      "ENV APP_TOKEN\\", " sample-placeholder", "ENV LABEL=public-end"]],
    ['continued modern ENV value', 'Dockerfile', [
      "ENV APP_TOKEN=example # note \\", "# documentation", " sample-placeholder", "ENV LABEL=public-end"]],
    ['an INI private section', 'catalog.ini', ['[credentials]', 'entry = heading',
      '  [public]', '  sample-placeholder', 'another = sample-placeholder', '[labels]', 'label = public-end']],
    ['an INI private option after a public section', 'catalog.cfg', ['[labels]', 'key_password: heading',
      '  [ordinary]', '', '  sample-placeholder', 'label = public-end']],
    ['legacy ENV argument text', 'Dockerfile', ['ENV APP_TOKEN heading # literal \\',
      '# documentation comment', 'another sample-placeholder \\', 'sample-placeholder', 'ENV LABEL public-end']],
    ['keyword fragments', 'catalog.py', ['configure(', '    key="sample-placeholder"',
      '        "sample-placeholder",', '    label="public-end")']],
    ['default fragments', 'catalog.py', ['def configure(', '    KEY: str = "first"',
      '        "sample-placeholder",', '    label="public-end"):', '    pass']],
    ['escaped and joined subscript spelling', 'catalog.py', [
      'cfg["\\x6b" "ey"] = ("sample-placeholder"', '   "sample-placeholder")',
      'cfg["\\u006cabel"] = "public-end"']],
    ['ambiguous key spelling', 'catalog.py', ['cfg["\\N{LATIN SMALL LETTER K}ey"] = "sample-placeholder"',
      'label = "public-end"']],
    ['implicit mapping key with a delayed separator', 'catalog.py', ['data = {"api_"',
      '    "key"', '    : "sample-placeholder"', '      "sample-placeholder",',
      '    "label": "public-end"}']],
    ['private no-value INI option', 'catalog.cfg', ['[credentials]', 'entry', '    [public]',
      '    sample-placeholder', 'another = sample-placeholder', '[labels]', 'label = public-end']],
    ['independent public call', 'catalog.js', ['const field = "api_key"', 'display("public-end")']],
    ['completed standalone literal', 'catalog.py', ['field = "api_key"', 'label = "public-end"']],
    ['set member rather than a mapping key', 'catalog.py', ['fields = {', '"api_key"', '}',
      'print("public-end")']],
    ['closed list rather than a delayed key', 'catalog.js', ['const fields = ["api_key"', '];',
      'display("public-end");']],
  ] as [string,string,string[]][])('preserves public boundaries across all views: %s', async (_, file, rows) => {
    put(file, rows.join('\r\n'));
    const lines = (await readProjectFile(root,{path:file})).content.split('\n');
    expect(lines).toHaveLength(rows.length);
    expect(lines.join('\n')).not.toContain('sample-placeholder');
    for (let i=0; i<rows.length; i++)
      expect((await readProjectFile(root,{path:file,start_line:i+1,max_lines:1})).content).toBe(lines[i]);
    expect((await searchProject(root,{glob:file,query:'sample-placeholder'})).matches).toEqual([]);
    expect((await searchProject(root,{glob:file,query:'public-end'})).matches)
      .toMatchObject([{path:file,line:rows.findIndex(row => row.includes('public-end'))+1}]);
    // Equality under substitution catches even a short prefix of a withheld value.
    if (rows.some(row=>row.includes('sample-placeholder'))) {
      put(file,rows.join('\r\n').replaceAll('sample-placeholder','OTHER_TEST_VALUE'));
      expect((await readProjectFile(root,{path:file})).content.split('\n')).toEqual(lines);
    }
  });

  describe('structured privacy guarantees (synthetic fixtures)', () => {
    const marker='fixtureCanaryViolet';
    const pem=['-----BEGIN PRIVATE KEY-----\n',marker+'\n','-----END PRIVATE KEY-----\n'];
    const book=(outputs:unknown[])=>JSON.stringify({cells:[{outputs}],label:'public-tail'},null,2);
    const end='label = public-tail';
    const cases: [string,string,string][] = [
      ...['"', '['].map((op):[string,string,string]=>['INI private section after option text '+op,
        'sample.ini',['[labels]','app_password = prose'+op,'[credentials]','detail = '+marker,
        '[labels2]',end].join('\n')]),
      ['YAML decoded colon field','sample.yaml','note: "api\\x5fkey: '+marker+'"\nlabel: public-tail'],
      ['YAML folded private log','sample.yaml','note: >-\n  [debug]\n  '+marker+'\nlabel: public-tail'],
      ['Docker ARG default','Dockerfile','ARG SESSION_TOKEN=word,'+marker+'\nENV LABEL=public-tail'],
      ['Docker joined ARG','build.dockerfile','ARG \\\n  SESSION_TOKEN='+marker+'\nENV LABEL=public-tail'],
      ['Docker parser escape','Dockerfile.fixture','# escape=\x60\nARG SESSION_\x60\n# comment\nTOKEN='+marker+'\nENV LABEL=public-tail'],
      ...['("tenant", "api_key")','("api_key", "tenant")','("api_key",)'].map((key):[string,string,string]=>
        ['Python mapping '+key,'catalog.py','entries = {\\\n '+key+': "'+marker+'", "label": "public-tail"}']),
      ...['("tenant", "api_key")','("api_key",)','"api_key", "tenant"','"api_key",'].map((key):[string,string,string]=>
        ['Python index '+key,'catalog.py','entries['+key+'] = "'+marker+'"\nlabel = "public-tail"']),
      ...['runtime.properties','sample.sh'].map((name):[string,string,string]=>['continued logical field '+name,
        name,['APP_PASSWORD=example://part#part\\',marker+'\\','third',end].join('\n')]),
      ['shell selected by shebang','sample-tool',['#!/usr/bin/env bash','APP_PASSphrase=https://local.invalid/x\\',
        marker,'echo public-tail'].join('\n')],
      ['Docker escape comment does not weaken the ordinary escape','Dockerfile.local',
        '# public comment\n# escape=\x60\nARG \\\nSESSION_TOKEN='+marker+'\nENV LABEL=public-tail'],
      ['notebook stream','example.ipynb',book([{output_type:'stream',text:pem}])],
      ['notebook MIME output','example.ipynb',book([{output_type:'display_data',data:{'text/plain':pem}}])],
      ['generic JSON PEM chunks','sample.json',JSON.stringify({pieces:pem,label:'public-tail'},null,2)],
      ['generic JSON private scalar fragments','sample.json',JSON.stringify({pieces:['api_','key: ',marker],label:'public-tail'},null,2)],
    ];
    it.each(cases)('%s: read, page and search agree',async(_,file,source)=>{
      put(file,source);
      const all=await readProjectFile(root,{path:file});
      expect(all.content).not.toContain(marker);
      expect(all.content).toContain('public-tail');
      const at=source.split('\n').findIndex(v=>v.includes(marker));
      expect(at).toBeGreaterThanOrEqual(0);
      expect((await readProjectFile(root,{path:file,start_line:at+1,max_lines:1})).content)
        .toEqual(all.content.split('\n')[at]);
      expect((await searchProject(root,{glob:file,query:marker})).matches).toEqual([]);
      expect((await searchProject(root,{glob:file,query:'public-tail'})).matches).toHaveLength(1);
    });
  });

  describe('fail-closed disclosure policy (inert examples)', () => {
    const fake='fixtureVioletUtterance', visible='public-indicator';
    const json=(record:unknown)=>JSON.stringify({title:visible,data:record},null,2);
    const notebook=(cell:unknown)=>JSON.stringify({metadata:{title:visible},cells:[cell]},null,2);
    const text=(...lines:string[])=>['# '+visible,...lines].join('\n');
    const begin=(kind='PRIVATE KEY')=>'-----BEGIN '+kind+'-----';
    const end=(kind='PRIVATE KEY')=>'-----END '+kind+'-----';
    const cases: [string,string,string][] = [
      ['typed member','sample.ts',text('private readonly api_key: string = "'+fake+'";')],
      ['typed parameter','sample.ts',text('function connect(api_key: string = "'+fake+'") {}')],
      ['wrapped value','sample.ts',text('const config = { api_key: wrap("'+fake+'") };')],
      ['private constructor','sample.ts',text('const config = new Secret("'+fake+'");')],
      ['default value','sample.ts',text('const api_key = env.X || "'+fake+'";')],
      ['null default','sample.ts',text('const config = { api_key: env.X ?? "'+fake+'" };')],
      ...['app.password = "doc", ','app_password: "doc", ','app password = doc, '].map((entry,i):[string,string,string]=>
        ['INI whole scalar '+i,'sample.ini',text(entry+fake)]),
      ['notebook multiline field','sample.ipynb',notebook({outputs:[{output_type:'stream',text:['session_key:\n','  '+fake+'\n']}]})],
      ['decoded JSON credential field','sample.json',json({text:'cred\\u0065ntials:\n  '+fake})],
      ['decoded YAML credential field','sample.yaml',text('note: "cred\\x65ntials: ('+fake+')"')],
      ['private YAML comment','sample.yaml',text('# credentials: ('+fake+')','title: public-title')],
      ...['APP_PASSWORD="doc\\','APP_PASSWORD=doc"part\\'].map((entry,i):[string,string,string]=>
        ['shell continued quote '+i,'sample.sh',text(entry,'continued',fake+'"')]),
      ['shell continued subshell','sample.sh',text('APP_PASSWORD=$(printf a\\','b','printf '+fake+')')],
      ['shell here-document','sample.sh',text("APP_PASSWORD=$(cat <<'DOCUMENT'",fake,'DOCUMENT',')')],
      ['Docker continued quote','Dockerfile',text('ENV APP_PASSWORD="intro\\','continued',fake+'"')],
      ['nested map assignment','sample.ts',text('cfg["credentials"]["value"] = "'+fake+'";')],
      ['nested Python assignment','sample.py',text('cfg["api_key"][0] = "'+fake+'"')],
      ['augmented key','sample.js',text('api_key += "'+fake+'";')],
      ['augmented subscript','sample.py',text('entries["api_key"] += "'+fake+'"')],
      ['operator on separate row','sample.ts',text('const api_key',' = "'+fake+'";')],
      ['mapping operator on separate row','sample.py',text('entries = {','   API_KEY','   : "'+fake+'"','}')],
      ['YAML key block','sample.yaml',text('parts:','  - "'+begin()+'\\n"','  - "'+fake+'\\n"','  - "'+end()+'"')],
      ['YAML split key label','sample.yaml',text('parts: ["api_", "key: ", "'+fake+'"]')],
      ['commented key block','sample.ts',text('// '+begin(),'// '+fake,'// '+end())],
      ['back-to-back key blocks','sample.txt',text(begin(),'example',end()+begin(),fake,end())],
      ['back-to-back private stream sections','sample.txt',text('<system-reminder>','example','</system-reminder><system-reminder>',fake,'</system-reminder>')],
      ['template key block','sample.ts',text('const doc = \x60'+begin(),fake,end()+'\x60;')],
      ...['PGP PRIVATE KEY BLOCK','OPENSSH PRIVATE KEY','ENCRYPTED PRIVATE KEY'].map((kind):[string,string,string]=>
        [kind,'sample.txt',text(begin(kind),fake,end(kind))]),
      ['unclosed private key block','sample.txt',text(begin(),fake)],
      ['notebook source octal key','sample.ipynb',notebook({source:["cfg = {'\\141pi_\\153ey': '"+fake+"'}\n"]})],
      ['notebook source compound key','sample.ipynb',notebook({source:["cfg = {'pass' 'word': '"+fake+"'}\n"]})],
      ['TOML literal before section','sample.toml',text("app_password = '''note''''",'[credentials]','# '+fake)],
      ['TOML decoded key','sample.toml',text('"api\\u005fkey" = "'+fake+'"')],
      ['TOML dotted private key','sample.toml',text('app."credentials".value = "'+fake+'"')],
      ['TOML quoted section','sample.toml',text('[credentials."prod]us"]','label = "'+fake+'"')],
      ['Docker ONBUILD ENV','Dockerfile-prod',text('ONBUILD ENV SESSION_TOKEN '+fake)],
      ['Docker ONBUILD ARG','Containerfile',text('ONBUILD ARG SESSION_TOKEN=a,'+fake)],
      ['Docker instruction value','Containerfile.prod',text('LABEL SESSION_TOKEN=a,'+fake)],
      ...['local APP_PASSWORD=a,','readonly APP_PASSWORD=a,','declare -x APP_PASSWORD=a,',
          'export FOO=1 APP_PASSWORD=a,','env APP_PASSWORD=a,'].map((entry,i):[string,string,string]=>
        ['shell secret assignment '+i,'sample.sh',text(entry+fake)]),
      ['Java whitespace separator','sample.properties',text('app.password '+fake)],
      ['Java decoded key','sample.properties',text('pass\\u0077ord = '+fake)],
      ['Java escaped underscore','sample.properties',text('api\\_key = '+fake)],
      ['raw unambiguous private field','sample.txt',text('private: <'+fake+'>')],
      ['JSON field includes PGP text','sample.json',json([begin('PGP PRIVATE KEY BLOCK'),fake,end('PGP PRIVATE KEY BLOCK')])],
      ['escaped PEM block','sample.txt',text(begin().replace('B','\\102'),fake,end())],
      ['continued shell document with synthetic text','sample.sh',text("APP_PASSWORD=$(cat <<'DOCUMENT' \\",
        ')',fake,'DOCUMENT')],
      ['INI continued private line','sample.ini',text('[sample]','field_password = opaque','  note = '+fake)],
      ['consecutive notebook outputs','sample.ipynb',notebook({outputs:[
        {output_type:'stream',text:[begin()+'\n']},{output_type:'display_data',data:{'text/plain':[fake+'\n',end()]}}
      ]})],
      ['array fragments separated by null','sample.json',json([begin().slice(0,13),null,begin().slice(13)+'\n',fake+'\n',end()])],
      ['credential continuation that resembles a field','sample.json',json(['connection_string=Server=db;\n','Database='+fake+'\n'])],
      ['Python computed dict key','sample.py',text('cfg = {"pass" + "word": "'+fake+'"}')],
      ['Python computed index','sample.py',text('cfg["pass" + "word"] = "'+fake+'"')],
      ['Python tuple with computed component','sample.py',text('cfg[("api_key",) + tail] = "'+fake+'"')],
      ['INI trailing section prose','sample.ini',text('[credentials] production','detail = '+fake)],
      ['INI indented section','sample.ini',text('[catalog]','title = label','  [credentials]','entry = '+fake)],
    ];
    it.each(cases)('%s never enters full read, paged read, or search',async(_,file,sample)=>{
      put(file,sample);
      const whole=await readProjectFile(root,{path:file});
      expect(whole.content.includes(fake)).toBe(false);
      expect(whole.content.includes(visible)).toBe(true);
      const line=sample.split('\n').findIndex(v=>v.includes(fake))+1;
      expect(line).toBeGreaterThan(0);
      const page=await readProjectFile(root,{path:file,start_line:line,max_lines:1});
      expect(page.content.includes(fake)).toBe(false);
      expect(page.content).toBe(whole.content.split('\n')[line-1]);
      expect((await searchProject(root,{glob:file,query:fake})).matches).toEqual([]);
      expect((await searchProject(root,{glob:file,query:visible})).matches).toHaveLength(1);
    });
    it.each([
      ['raw block with public suffix','sample.txt',[begin(),fake,end()]],
      ['shell continuation with public suffix','example.sh',['APP_PASSWORD="intro\\','continued',fake+'"']],
      ['INI section with public suffix','example.ini',['[credentials]', 'value='+fake, '[public]']],
      ['TOML triple literal with public suffix','example.toml',['password = '+ "'".repeat(3)+fake+"'".repeat(4)]],
    ] as [string,string,string[]][])('%s resumes only after a positive boundary',async(_,file,rows)=>{
      put(file,[...rows,'label = '+visible].join('\r\n'));
      const all=(await readProjectFile(root,{path:file})).content;
      expect(all.includes(fake)).toBe(false);
      expect(all.split('\n').at(-1)).toBe('label = '+visible);
      expect((await searchProject(root,{query:visible})).matches).toMatchObject([{path:file,line:rows.length+1}]);
    });
    it.each([
      'nested/.ENV.local','nested/runtime.env','nested/prefixcredentialsdownload.txt',
      'nested/PREFIXCREDENTIALINFO.txt','nested/cert.PEM','nested/signing.KEY','nested/id_ed25519',
      'nested/.npmrc','nested/.pypirc','nested/.netrc','nested/_netrc','nested/kubeconfig',
      'nested/context.KUBECONFIG','nested/.kube/config','nested/keyring.p12','nested/keyring.pfx',
      'nested/keyring.jks','nested/.aws/credentials','nested/.docker/config.json',
    ])('withholds known secret-kind path %s before content access',async file=>{
      put(file,fake);
      put('nested/ordinary-sample.ts',visible);
      await expect(readProjectFile(root,{path:file})).rejects.toThrow('Path is not available for sharing.');
      expect((await searchProject(root,{query:fake})).matches).toEqual([]);
      expect((await searchProject(root,{query:visible})).matches).toHaveLength(1);
    });
  });

  it.each(['directory','long line','withheld record','partially public record'] as const)(
    'reports a %s only through aggregate incompleteness', async kind => {
      put('ordinary.txt','public-end');
      expect(await searchProject(root,{query:'public-end'})).toMatchObject({count:1,files_searched:1,truncated:false});
      if (kind === 'directory') put('credentials/private-example.txt','sample-placeholder');
      if (kind === 'long line') put('oversize.txt','label '.repeat(90_000));
      if (kind === 'withheld record') put('catalog.txt','APP_TOKEN=sample-placeholder');
      if (kind === 'partially public record') put('catalog.json','{"label": 1,"password": "sample-placeholder"}');
      const reply = await searchProject(root,{query:'public-end'});
      expect(reply).toMatchObject({count:1,files_searched:kind==='partially public record'?2:1,
        matches:[{path:'ordinary.txt',line:1}],truncated:true});
      expect(JSON.stringify(reply)).not.toMatch(/credentials|private-example|oversize|catalog|sample-placeholder|reason/i);
    });

  it('keeps the main heartbeat running inside actual YAML lexing for read and search', async () => {
    const file='catalog.yaml', row='  - '+ 'ordinary catalog label '.repeat(8)+'\n';
    const n=Math.floor(1_870_000/row.length);
    const source='items:\n'+row.repeat(n)+'password: sample-placeholder\nlabel: public-end';
    put(file,source);
    const clocks:BigInt64Array[]=[], ticks:bigint[]=[];
    const worker={file:path.resolve('tests/fixtures/readonly-yaml-clock.cjs'),privacy:()=>({values:[],paths:[]})};
    const send=Worker.prototype.postMessage;
    const spy=vi.spyOn(Worker.prototype,'postMessage').mockImplementation(function(this:Worker,msg,...rest) {
      if (msg?.yaml!==true) return send.call(this,msg,...rest);
      expect(this.threadId).toBeGreaterThan(0);
      const clock=new BigInt64Array(new SharedArrayBuffer(16));
      clocks.push(clock);
      return send.call(this,{...msg,clock},...rest);
    });
    const timer=setInterval(()=>ticks.push(process.hrtime.bigint()),2);
    try {
      const page=await readProjectFile(root,{path:file,start_line:n+2,max_lines:2},redactSecrets,()=>{},worker);
      expect(page.content).not.toContain('sample-placeholder');
      expect(page.content).toContain('public-end');
      expect(await searchProject(root,{query:'public-end'},redactSecrets,()=>{},worker))
        .toMatchObject({count:1,matches:[{path:file,line:n+3}],truncated:true});
      expect(clocks).toHaveLength(2);
      for (const clock of clocks) {
        const first=Atomics.load(clock,0), last=Atomics.load(clock,1);
        expect(first).toBeGreaterThan(0n);
        expect(ticks.some(t=>first<t && t<last)).toBe(true);
      }
    } finally {spy.mockRestore();clearInterval(timer);}
  },30_000);

  it('applies worker privacy rules to decoded YAML scalars before reads, paging and search',async()=>{
    const file='catalog.yml', worker={file:path.resolve('dist-electron/bridge/readonlyJson.cjs'),
      privacy:()=>({values:['SAMPLE VALUE'],paths:['/sample/catalog']})};
    put(file,['label: >-', '  SAMPLE', '  VALUE', 'directory: "/sample/\\u0063atalog"', 'title: public-end'].join('\n'));
    const page=await readProjectFile(root,{path:file},redactSecrets,()=>{},worker);
    expect(page.content).toContain('public-end');
    expect(page.content).not.toMatch(/SAMPLE|VALUE|sample|0063/);
    const lines=page.content.split('\n');
    expect(lines).toHaveLength(5);
    for (let i=0;i<lines.length;i++)
      expect((await readProjectFile(root,{path:file,start_line:i+1,max_lines:1},redactSecrets,()=>{},worker)).content).toBe(lines[i]);
    for (const query of ['SAMPLE','VALUE','0063'])
      expect((await searchProject(root,{glob:file,query},redactSecrets,()=>{},worker)).count).toBe(0);
    expect((await searchProject(root,{glob:file,query:'public-end'},redactSecrets,()=>{},worker)).matches)
      .toMatchObject([{path:file,line:5}]);
  });

  it('never falls back to synchronous YAML on worker failure or policy change',async()=>{
    const file='table.yml';
    put(file,'label: ordinary');
    const missing={file:path.join(temp,'absent.cjs'),privacy:()=>({values:[],paths:[]})};
    expect(await readProjectFile(root,{path:file},redactSecrets,()=>{},missing))
      .toMatchObject({content:'[OMITTED]',truncation_reason:'structured_withheld'});
    expect(await searchProject(root,{query:'ordinary'},redactSecrets,()=>{},missing))
      .toMatchObject({files_searched:0,count:0,truncated:true});
    let revision=0;
    await expect(prepareJsonPage('label: ordinary',file,false,redactSecrets,()=>{},{
      file:path.resolve('dist-electron/bridge/readonlyJson.cjs'),privacy:()=>({paths:[],values:[String(++revision)]})
    })).rejects.toThrow('Sharing changed');
  });
});
