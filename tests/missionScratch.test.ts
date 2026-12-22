import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MissionScratch, missionScratchPath, type ScratchProtected } from '../electron/orchestrator/missionScratch';
import { runCliAgent } from '../electron/orchestrator/runners';

vi.mock('node:child_process', async importOriginal => {
  const cp = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  return { ...cp, spawn: (...args: Parameters<typeof cp.spawn>) =>
    args[0] === '__synthetic_scratch_child__' ? new EventEmitter() : cp.spawn(...args) };
});

describe('mission scratch ownership and lifetime on a private fixture filesystem', () => {
  let fixture: string, data: string, external: string, manager: MissionScratch, registry: ScratchProtected;
  const id = 'm_abc', other = 'm_def';
  const file = (dir: string) => path.join(dir, 'fixture.txt');
  const marker = (dir: string) => fs.writeFileSync(file(dir), 'intact');
  const link = (target: string, name: string) => fs.symlinkSync(target, name, process.platform === 'win32' ? 'junction' : 'dir');
  beforeEach(() => {
    fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-scratch-unit-')));
    data = path.join(fixture, 'data'); external = path.join(fixture, 'external');
    fs.mkdirSync(data); fs.mkdirSync(external); marker(external);
    registry = { projects: [], worktrees: [] };
    manager = new MissionScratch(data, () => registry);
  });
  afterEach(async () => {
    vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
    await manager.settled();
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  it('resolves an exact direct child and rejects ambiguous, malformed and non-string IDs', () => {
    expect(missionScratchPath(data, id)).toBe(path.join(data, 'scratch', id));
    for (const bad of ['', '.', '..', 'm_../etc', 'm_a/child', 'm_a\\child', 'C:foo', 'm_a:x', 'm_a.', 'm_a ', 'M_ABC', 'm_abc\n', 'm_' + 'x'.repeat(97), null, undefined, {}]) {
      expect(() => manager.acquire(bad as string)).toThrow();
    }
    for (const base of ['relative', path.parse(data).root, data + path.sep + '..' + path.sep + 'outside']) {
      expect(() => missionScratchPath(base, id)).toThrow();
    }
    expect(fs.existsSync(path.join(data, 'scratch'))).toBe(false);
  });

  it('never adopts an existing folder, including an apparent mission from a previous process', () => {
    const a = manager.acquire(id); marker(a.dir); a.release();
    const next = new MissionScratch(data, () => registry);
    expect(() => next.acquire(id)).toThrow(); next.finish(id);
    expect(fs.readFileSync(file(a.dir), 'utf8')).toBe('intact');
  });

  it.each(['ancestor', 'root', 'mission'] as const)('refuses acquisition and cleanup with a redirected %s', async level => {
    const a = manager.acquire(id); a.release(); marker(a.dir);
    const source = level === 'ancestor' ? data : level === 'root' ? path.dirname(a.dir) : a.dir;
    const old = source + '.original'; fs.renameSync(source, old);
    link(external, source);
    expect(() => manager.acquire(id)).toThrow(); manager.finish(id); await manager.settled();
    expect(fs.lstatSync(source).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(file(external), 'utf8')).toBe('intact');
    const originalDir = path.join(old, path.relative(source, a.dir));
    expect(fs.readFileSync(file(originalDir), 'utf8')).toBe('intact');
  });

  it.each(['mission', 'root'] as const)('does not remove a new plain directory replacing its owned %s', async level => {
    const a = manager.acquire(id); a.release();
    const source = level === 'root' ? path.dirname(a.dir) : a.dir;
    fs.renameSync(source, source + '.moved'); fs.mkdirSync(a.dir, { recursive: true }); marker(a.dir);
    manager.finish(id); await manager.settled();
    expect(() => manager.acquire(id)).toThrow();
    expect(fs.existsSync(file(a.dir))).toBe(true);
  });

  it.each(['project', 'worktree', 'nested worktree', 'aliased project', 'git file', 'git dir', 'bare repository'] as const)(
    'retains a target newly protected as a %s', async kind => {
      const a = manager.acquire(id); marker(a.dir);
      if (kind === 'project') registry.projects = [a.dir];
      if (kind === 'worktree') registry.worktrees = [a.dir];
      if (kind === 'nested worktree') { const p = path.join(a.dir, 'registered'); fs.mkdirSync(p); registry.worktrees = [p]; }
      if (kind === 'aliased project') { const p = path.join(fixture, 'alias'); link(a.dir, p); registry.projects = [p]; }
      if (kind === 'git file') fs.writeFileSync(path.join(a.dir, '.git'), 'gitdir: fixture');
      if (kind === 'git dir') fs.mkdirSync(path.join(a.dir, '.git'));
      if (kind === 'bare repository') { fs.writeFileSync(path.join(a.dir, 'HEAD'), 'ref: refs/heads/fixture'); for (const d of ['objects', 'refs']) fs.mkdirSync(path.join(a.dir, d)); }
      manager.finish(id); registry = { projects: [], worktrees: [] }; a.release();
      await manager.settled();
      expect(fs.readFileSync(file(a.dir), 'utf8')).toBe('intact');
    });

  it.each(['gitfile', 'linked checkout', 'external worktree metadata'])('refuses nested Git administrative links (%s) without moving the tree', async kind => {
    const a = manager.acquire(id); const sub = path.join(a.dir, 'checkout'); fs.mkdirSync(sub); marker(sub);
    if (kind === 'external worktree metadata') { fs.mkdirSync(path.join(sub, '.git', 'worktrees'), { recursive: true }); }
    else if (kind === 'gitfile') fs.writeFileSync(path.join(sub, '.git'), 'gitdir: fixture');
    else link(external, path.join(sub, '.git'));
    a.release(); manager.finish(id); await manager.settled();
    expect(fs.existsSync(file(sub))).toBe(true); expect(fs.existsSync(file(external))).toBe(true);
  });

  it('a normal nested verification clone and log are disposable but other checkouts are preserved', async () => {
    const a = manager.acquire(id), sub = path.join(a.dir, 'verify', '.git'); fs.mkdirSync(sub, { recursive: true }); marker(sub);
    a.release(); manager.finish(id); await manager.settled(); expect(fs.existsSync(a.dir)).toBe(false);
    expect(fs.existsSync(file(external))).toBe(true);
  });

  it('hands off only a proven idle directory; a live lease or substitution cannot be adopted', async () => {
    const a = manager.acquire(id); marker(a.dir); manager.handoffIdle(id);
    const fresh = () => new MissionScratch(data, () => registry);
    expect(() => fresh().acquire(id)).toThrow(); a.release(); manager.handoffIdle(id);
    const resumed = fresh(), b = resumed.acquire(id); expect(fs.existsSync(file(b.dir))).toBe(true);
    expect(() => fresh().acquire(id)).toThrow(); b.release(); resumed.handoffIdle(id);
    fs.renameSync(b.dir, b.dir + '.old'); fs.mkdirSync(b.dir); marker(b.dir);
    expect(() => fresh().acquire(id)).toThrow(); fresh().finish(id);
    expect(fs.existsSync(file(b.dir))).toBe(true);
  });

  it('cleans an idle handoff at a terminal decision without launching another turn', async () => {
    const a = manager.acquire(id); a.release(); manager.handoffIdle(id);
    const next = new MissionScratch(data, () => registry); next.finish(id); await next.settled();
    expect(fs.existsSync(a.dir)).toBe(false);
  });

  it('refuses construction under a Git data ancestor, or a registered worktree', () => {
    fs.writeFileSync(path.join(fixture, '.git'), 'gitdir: elsewhere');
    expect(() => manager.acquire(id)).toThrow(); fs.unlinkSync(path.join(fixture, '.git'));
    registry.worktrees = [fixture]; expect(() => manager.acquire(id)).toThrow();
    expect(fs.existsSync(path.join(data, 'scratch'))).toBe(false);
  });

  it('waits for every lease, unlinks an inner junction rather than its target, and preserves siblings', async () => {
    const a = manager.acquire(id), b = manager.acquire(id), c = manager.acquire(other);
    marker(a.dir); marker(c.dir); link(external, path.join(a.dir, 'link'));
    manager.finish(id); a.release(); a.release(); expect(fs.existsSync(file(b.dir))).toBe(true);
    b.release(); await manager.settled();
    expect(fs.readdirSync(path.dirname(a.dir))).toEqual([other]);
    expect([c.dir, external].map(d => fs.readFileSync(file(d), 'utf8'))).toEqual(['intact', 'intact']); c.release();
  });

  it('keeps a reopened active turn alive until its own terminal notification', async () => {
    const a = manager.acquire(id); manager.finish(id); const b = manager.acquire(id); marker(b.dir);
    a.release(); b.release(); expect(fs.existsSync(file(b.dir))).toBe(true);
    manager.finish(id); await manager.settled(); expect(fs.existsSync(b.dir)).toBe(false);
  });

  it('an old asynchronous purge can never acquire the reopened mission pathname', async () => {
    const a = manager.acquire(id); marker(a.dir); a.release();
    const read = fs.promises.readdir.bind(fs.promises); let resume!: () => void;
    const pause = new Promise<void>(r => { resume = r; });
    const delayed = vi.spyOn(fs.promises, 'readdir').mockImplementationOnce(async (p) => { await pause; return read(p) as never; });
    try {
      manager.finish(id);
      expect(delayed.mock.calls[0][0]).not.toBe(a.dir);
      const b = manager.acquire(id); expect(fs.readdirSync(b.dir)).toEqual([]); marker(b.dir);
      resume(); await manager.settled(); expect(fs.existsSync(file(b.dir))).toBe(true); b.release();
    } finally { resume(); }
  });

  it.each(['retry', 'permanent'] as const)('bounds Windows busy failures and fails safely: %s', async mode => {
    const a = manager.acquire(id); marker(a.dir); a.release(); vi.useFakeTimers();
    const rename = fs.renameSync.bind(fs); let attempts = 0;
    const lock = vi.spyOn(fs, 'renameSync').mockImplementation((...args) => {
      attempts++; if (mode === 'permanent' || attempts === 1) throw Object.assign(Error('fixture busy'), { code: 'EBUSY' });
      return rename(...args);
    });
    manager.finish(id); expect(fs.existsSync(file(a.dir))).toBe(true);
    await vi.runAllTimersAsync(); await manager.settled();
    expect(attempts).toBe(mode === 'permanent' ? 4 : 2);
    expect(fs.existsSync(a.dir)).toBe(mode === 'permanent'); lock.mockRestore();
  });

  it.runIf(process.platform === 'linux')('rejects a same-device mount under the owned tree before detaching', async () => {
    const a = manager.acquire(id); marker(a.dir); a.release();
    const mounted = path.join(a.dir, 'mounted fixture');
    fs.mkdirSync(mounted);
    const read = fs.readFileSync.bind(fs);
    vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => file === '/proc/self/mountinfo'
      ? String(read(file, 'utf8')) + '0 0 0:0 / ' + mounted.replace(/ /g, '\\040') + ' rw - tmpfs mock rw\n'
      : read(file, options));
    manager.finish(id); await manager.settled();
    expect(fs.existsSync(file(a.dir))).toBe(true);
  });

  it('does not release the runner on an error before the real close boundary', async () => {
    let child!: import('node:child_process').ChildProcess;
    let returned = false;
    const pending = runCliAgent({ agent:'codex', cwd:fixture, prompt:'fixture', permissionPreset:'safe', isChief:false,
      cliStatus:{ id:'codex', name:'fixture', installed:true, executablePath:'__synthetic_scratch_child__' },
      missionId:id, mcpScriptPath:'unused', bridgeToken:'fixture', bridgeUrl:'http://127.0.0.1:1',
      onSpawned(p) { child=p; }, onStreamLine(){} }).then(r => {returned=true;return r;});
    child.emit('error', Error('synthetic process error'));
    await new Promise<void>(r=>setImmediate(r));
    expect(returned).toBe(false);
    child.emit('close', 1);
    expect(await pending).toMatchObject({ok:false,exitCode:-1,errorText:'synthetic process error'});
  });

  it.each([false, true])('sets only the trusted path in a real CLI child; queueReview=%s', async queueReview => {
    const a = manager.acquire(id);
    const script = path.join(fixture, 'fixture.cjs');
    vi.stubEnv('cc_sCrAtch_diR', 'untrusted-fixture'); vi.stubEnv('CC_PRIVATE_FIXTURE', 'local-only');
    const check = queueReview ? 'Object.keys(process.env).every(k=>!/^CC_/i.test(k))' :
      'process.env.CC_SCRATCH_DIR===' + JSON.stringify(a.dir) + ' && process.env.CC_PRIVATE_FIXTURE==="local-only"';
    fs.writeFileSync(script, 'process.stdin.resume();process.stdout.write((' + check + ')?"expected-scope":"wrong-scope");');
    const r = await runCliAgent({
      agent: 'codex', cwd: fixture, prompt: 'fixture', permissionPreset: 'safe', isChief: false,
      cliStatus: { id: 'codex', name: 'fixture', installed: true, executablePath: process.execPath, nodeScriptPath: script },
      missionId: id, scratchDir: a.dir, queueReview, mcpScriptPath: 'unused', bridgeToken: 'fixture', bridgeUrl: 'http://127.0.0.1:1', onStreamLine() { }
    });
    expect(r).toMatchObject({ ok: true, outputText: 'expected-scope' }); a.release();
  });
});
