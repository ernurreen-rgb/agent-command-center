import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  checkedTarget,
  inside,
  key,
  localPath,
  openRegular,
  reject,
  skipped,
  type ProjectRoot,
} from './projectReadonlyPaths';
import { publicText, safeError, type Args, type Clean } from './projectReadonlyTools';
import { redactSecrets } from './driveSync';

export const CHECK_NAMES = ['typecheck', 'test', 'build', 'git_status', 'git_log', 'git_diff_stat'] as const;
const aliases = new Map<string, string>([
  ['git status', 'git_status'],
  ['git log', 'git_log'],
  ['git log -n 20', 'git_log'],
  ['git diff --stat', 'git_diff_stat'],
]);
const fixedChecks = new Set<string>(CHECK_NAMES);
const defaultRefs = ['main', 'origin/main', 'master', 'origin/master', 'HEAD'];
const validRef = (s: unknown): s is string =>
  typeof s === 'string' &&
  /^[a-z0-9_./@~^][a-z0-9_./@~^-]{0,199}$/i.test(s) &&
  !s.includes('..') &&
  !s.includes('@{') &&
  !s.startsWith('/') &&
  !s.endsWith('/') &&
  !s.includes('//');
const hex = /^[a-f0-9]{40}$/;
const deniedScripts =
  'Project scripts require a separately approved local run; this read-only bridge never executes package code.';
const budgetLimit = 256 * 1024 * 1024,
  fileLimit = 64 * 1024 * 1024;
interface Job {
  signal: AbortSignal;
  entries: number;
  bytes: number;
  hidden: Set<string>;
}
function ready(j: Job) {
  if (j.signal.aborted) reject('Check cancelled.');
}
function tick(j: Job) {
  ready(j);
  if (++j.entries > 30_000) reject('Repository exceeds the bounded Git view.');
}
async function fileBytes(p: string, cap: number) {
  const { file, stat } = await openRegular(p);
  try {
    if (stat.size > cap) reject('Repository exceeds the bounded Git view.');
    const data = Buffer.alloc(stat.size);
    for (let at = 0; at < data.length; ) {
      const { bytesRead } = await file.read(data, at, Math.min(65536, data.length - at), at);
      if (!bytesRead) reject('Repository changed during snapshot.');
      at += bytesRead;
    }
    const now = await file.stat();
    if (now.size !== stat.size || now.ctimeMs !== stat.ctimeMs) reject('Repository changed during snapshot.');
    return { data, mode: stat.mode };
  } finally {
    await file.close();
  }
}
async function copyOne(src: string, dst: string, j: Job) {
  ready(j);
  const { data, mode } = await fileBytes(src, Math.min(fileLimit, budgetLimit - j.bytes));
  ready(j);
  j.bytes += data.length;
  await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
  await fs.writeFile(dst, data, { flag: 'wx', mode: mode & 0o100 ? 0o700 : 0o600 });
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
async function copyIfPresent(a: string, b: string, j: Job) {
  try {
    await copyOne(a, b, j);
  } catch (e) {
    if (!missing(e)) throw e;
  }
}
async function walkCopy(
  src: string,
  dst: string,
  j: Job,
  kind: 'work' | 'refs' | 'objects',
  rel = '',
  depth = 0
) {
  if (depth > 48) reject('Repository exceeds the bounded Git view.');
  const directory = path.join(src, rel);
  if (!localPath(directory).stat.isDirectory()) reject('Unsupported repository layout.');
  const d = await fs.opendir(directory);
  for await (const e of d) {
    tick(j);
    const r = rel ? rel + '/' + e.name : e.name;
    if (r.length > 2048 || e.name.includes('\\') || e.name.includes(':')) continue;
    if (kind === 'work') {
      // These two files affect the meaning of status; this scratch repo has NO configured drivers.
      if (
        skipped(r) &&
        !(e.isFile() && ['.gitignore', '.gitattributes'].includes(e.name) && (!rel || !skipped(rel)))
      )
        continue;
    } else if (kind === 'refs') {
      if (
        !/^(?:heads|tags|remotes)(?:\/[a-z0-9_.-]+)*$/i.test(r) ||
        r.split('/').some((s) => s === '.' || s === '..')
      )
        continue;
    } else {
      if (!/^(?:[0-9a-f]{2}(?:\/[0-9a-f]{38})?|pack(?:\/pack-[0-9a-f]{40}\.(?:pack|idx))?)$/.test(r))
        continue;
    }
    if (e.isSymbolicLink()) {
      if (kind !== 'work') reject('Unsupported linked Git metadata.');
      j.hidden.add(r);
      continue;
    }
    const st = checkedTarget(src, r).stat;
    if (st.isDirectory()) {
      await walkCopy(src, dst, j, kind, r, depth + 1);
    } else if (st.isFile() && st.nlink === 1) {
      await copyOne(path.join(src, r), path.join(dst, r), j);
    } else if (kind !== 'work') reject('Unsupported linked Git metadata.');
    else j.hidden.add(r);
  }
}
async function gitDirs(root: ProjectRoot) {
  const own = path.join(root.dir, '.git'),
    target = localPath(own);
  if (target.stat.isDirectory()) return { admin: own, common: own };
  const pointer = (await fileBytes(own, 4096)).data.toString().trim();
  if (!pointer.startsWith('gitdir: ')) reject('Unsupported Git worktree.');
  const hint = pointer.slice(8);
  if (!hint || /^[\\/]{2}/.test(hint) || hint.includes('\0')) reject('Unsupported Git worktree.');
  const admin = path.resolve(root.dir, hint),
    common = path.dirname(path.dirname(admin));
  // Accept an indirect .git *only* below a second explicit owner grant, at the standard layout.
  if (
    path.basename(path.dirname(admin)) !== 'worktrees' ||
    path.basename(common) !== '.git' ||
    !root.approved.some((g) => key(path.join(g, '.git')) === key(common)) ||
    !/^[a-z0-9._-]{1,150}$/i.test(path.basename(admin))
  )
    reject('Worktree and its parent repository must both be approved.');
  localPath(admin);
  const back = (await fileBytes(path.join(admin, 'gitdir'), 4096)).data.toString().trim();
  if (
    key(path.resolve(admin, back)) !== key(own) ||
    path.resolve(admin, (await fileBytes(path.join(admin, 'commondir'), 256)).data.toString().trim()) !==
      common
  )
    reject('Unsupported Git worktree.');
  return { admin, common };
}
// Never execute Git in a project-supplied worktree or with its config, hooks, environment,
// alternates, includes, helpers or filters. Only inert data enters this private disposable view.
// Missing objects, linked metadata and large repositories fail closed; no lazy fetch.
async function snapshot(root: ProjectRoot, tmp: string, j: Job, work: boolean) {
  const { admin, common } = await gitDirs(root),
    wt = path.join(tmp, 'work'),
    git = path.join(tmp, 'repository');
  for (const dir of [wt, git, path.join(git, 'refs'), path.join(git, 'objects'), path.join(tmp, 'empty')])
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await copyOne(path.join(admin, 'HEAD'), path.join(git, 'HEAD'), j);
  for (const f of ['packed-refs', 'shallow']) await copyIfPresent(path.join(common, f), path.join(git, f), j);
  if (work) await copyIfPresent(path.join(admin, 'index'), path.join(git, 'index'), j);
  await walkCopy(path.join(common, 'refs'), path.join(git, 'refs'), j, 'refs');
  await walkCopy(path.join(common, 'objects'), path.join(git, 'objects'), j, 'objects');
  if (work) await walkCopy(root.dir, wt, j, 'work');
  return { wt, git };
}
function systemGit(): string {
  // Fixed system installation, never cwd, repository node_modules, env PATH or a batch file.
  const options =
    process.platform === 'win32'
      ? [
          path.join(
            process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files',
            'Git',
            'cmd',
            'git.exe'
          ),
        ]
      : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  const exe = options.find((p) => path.isAbsolute(p) && !/^[\\/]{2}/.test(p) && existsSync(p));
  if (!exe) reject('A supported system Git installation is required.');
  return exe;
}
const safeEnv = (tmp: string): NodeJS.ProcessEnv => ({
  ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot || 'C:\\Windows' } : {}),
  PATH: '',
  HOME: tmp,
  USERPROFILE: tmp,
  TMP: tmp,
  TEMP: tmp,
  TMPDIR: tmp,
  XDG_CONFIG_HOME: tmp,
  LANG: 'C',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(tmp, 'empty', 'no-config'),
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_NO_REPLACE_OBJECTS: '1',
  NO_COLOR: '1',
  npm_config_update_notifier: 'false',
});
function stop(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      shell: false,
      stdio: 'ignore',
      cwd: path.dirname(taskkill),
      env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: path.dirname(taskkill) },
    });
    killer.once('error', () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* closed */
      }
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* closed */
      }
    }
  }
}
// Keep complete, already-redacted records in a rolling tail; never decode or redact a raw tail
// which might begin halfway through a credential. Overlong records are dropped whole.
export class RecordTail {
  private rows: string[] = [];
  private offset = 0;
  private bytes = 0;
  truncated = false;
  constructor(private readonly limit = 65536) {}
  add(line: string) {
    const n = Buffer.byteLength(line) + 1;
    if (n > this.limit) {
      this.truncated = true;
      this.rows = [];
      this.offset = 0;
      this.bytes = 0;
      return;
    }
    while (this.bytes + n > this.limit) {
      this.truncated = true;
      this.bytes -= Buffer.byteLength(this.rows[this.offset++]) + 1;
    }
    if (this.offset > 512 && this.offset * 2 > this.rows.length) {
      this.rows = this.rows.slice(this.offset);
      this.offset = 0;
    }
    this.rows.push(line);
    this.bytes += n;
  }
  get output() {
    return this.rows.slice(this.offset).join('\n');
  }
}
async function gitRun(
  tmp: string,
  view: { wt: string; git: string },
  argv: string[],
  j: Job,
  sep: string,
  record: (s: string) => void,
  onSkip: () => void,
  onGitSpawn?: (pid: number) => void
) {
  ready(j);
  const exe = systemGit();
  const flags = [
    '--no-pager',
    '--git-dir=' + view.git,
    '--work-tree=' + view.wt,
    '-c',
    'core.hooksPath=' + path.join(tmp, 'empty'),
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'core.attributesFile=' + path.join(tmp, 'empty', 'no-attrs'),
    '-c',
    'core.quotePath=false',
    '-c',
    'log.showSignature=false',
    '-c',
    'diff.renames=false',
    '-c',
    'core.bigFileThreshold=4m',
    '-c',
    'core.packedGitLimit=32m',
    '-c',
    'pack.threads=1',
    '-c',
    'protocol.allow=never',
    '-c',
    'submodule.recurse=false',
  ];
  return await new Promise<number | null>((resolve, rejectError) => {
    const c = spawn(exe, [...flags, ...argv], {
      cwd: tmp,
      env: safeEnv(tmp),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const cancel = () => stop(c);
    j.signal.addEventListener('abort', cancel, { once: true });
    let pending = '',
      discard = false;
    const decoder = new StringDecoder('utf8');
    const consume = (chunk: string) => {
      for (let i = 0; i < chunk.length; ) {
        const pos = chunk.indexOf(sep, i),
          end = pos < 0 ? chunk.length : pos;
        if (!discard) {
          if (pending.length + end - i > 128 * 1024) {
            discard = true;
            pending = '';
            onSkip();
          } else pending += chunk.slice(i, end);
        }
        if (pos < 0) break;
        if (!discard && pending) record(pending);
        pending = '';
        discard = false;
        i = pos + sep.length;
      }
    };
    c.stdout.on('data', (b: Buffer) => consume(decoder.write(b)));
    c.once('error', () => {
      j.signal.removeEventListener('abort', cancel);
      rejectError(new Error('git unavailable'));
    });
    c.once('close', (code) => {
      j.signal.removeEventListener('abort', cancel);
      consume(decoder.end());
      if (pending && !discard) record(pending);
      resolve(code);
    });
    c.once('spawn', () => {
      if (c.pid) onGitSpawn?.(c.pid);
    });
    if (j.signal.aborted) cancel();
  });
}
export interface CheckResult {
  ok: boolean;
  check: string;
  project_path: string;
  exit_code: number | null;
  duration_ms: number;
  truncated: boolean;
  output: string;
  timed_out?: boolean;
  busy?: boolean;
  base_ref?: string;
  merge_base?: string;
  error?: string;
}
export class ProjectCheckRunner {
  private jobs = new Map<string, { controller: AbortController; finished: Promise<void> }>();
  constructor(
    private readonly options: {
      timeoutMs?: number;
      tailBytes?: number;
      onGitSpawn?: (pid: number) => void;
      armTimeout?: (expire: () => void) => () => void;
    } = {}
  ) {}
  async cancelAll(): Promise<void> {
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.all(jobs.map((job) => job.finished));
  }
  async run(root: ProjectRoot, a: Args, clean: Clean = redactSecrets): Promise<CheckResult> {
    const start = Date.now(),
      check = typeof a.check === 'string' ? aliases.get(a.check) || a.check : '';
    const result: CheckResult = {
      ok: false,
      check: fixedChecks.has(check) ? check : 'unknown',
      project_path: root.label,
      exit_code: null,
      duration_ms: 0,
      truncated: false,
      output: '',
    };
    const refuse = (error: string) => ({ ...result, error, duration_ms: Date.now() - start });
    if (!fixedChecks.has(check)) return refuse('Check is not on the allowlist.');
    if (a.base !== undefined && (check !== 'git_diff_stat' || !validRef(a.base)))
      return refuse('Invalid base ref.');
    if (check === 'typecheck' || check === 'test' || check === 'build') return refuse(deniedScripts);
    const k = key(root.dir);
    if (this.jobs.has(k)) return { ...refuse('A check is already running for this project.'), busy: true };
    if (this.jobs.size >= 2) return { ...refuse('Check capacity reached.'), busy: true };
    const ctl = new AbortController();
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.jobs.set(k, { controller: ctl, finished });
    const j: Job = { signal: ctl.signal, bytes: 0, entries: 0, hidden: new Set() };
    let timedOut = false,
      tmp: string | undefined;
    const expire = () => {
      timedOut = true;
      ctl.abort();
    };
    const clearDeadline =
      this.options.armTimeout?.(expire) ??
      (() => {
        const t = setTimeout(expire, this.options.timeoutMs ?? 600_000);
        return () => clearTimeout(t);
      })();
    const tail = new RecordTail(this.options.tailBytes);
    try {
      const tempRoot =
        process.platform === 'darwin' ? os.tmpdir().replace(/^\/var\//, '/private/var/') : os.tmpdir();
      const localTemp = localPath(path.resolve(tempRoot)).path;
      if (inside(root.dir, localTemp)) reject('Project contains the temporary directory.');
      tmp = await fs.mkdtemp(path.join(localTemp, 'acc-ro-git-'));
      const view = await snapshot(root, tmp, j, check !== 'git_log'),
        temp = tmp;
      const run = (args: string[], sep: string, f: (s: string) => void) =>
        gitRun(
          temp,
          view,
          args,
          j,
          sep,
          f,
          () => {
            tail.truncated = true;
          },
          this.options.onGitSpawn
        );
      const allowed = (s: string) =>
        s &&
        !path.isAbsolute(s) &&
        !path.win32.isAbsolute(s) &&
        !skipped(s) &&
        !s.split('/').some((_, i, parts) => j.hidden.has(parts.slice(0, i + 1).join('/')));
      const add = (s: string) => tail.add(publicText(s, clean));
      let verified = '';
      const headCode = await run(
        ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
        '\n',
        (s) => {
          verified = s.trim();
        }
      );
      if (headCode !== 0 || !hex.test(verified)) reject('Unborn, incomplete or unsupported Git history.');
      if (check === 'git_status') {
        result.exit_code = await run(
          [
            'status',
            '--porcelain=v1',
            '--branch',
            '--no-renames',
            '--untracked-files=all',
            '--ignore-submodules=all',
            '-z',
          ],
          '\0',
          (s) => {
            if (s.startsWith('## ') || allowed(s.slice(3))) add(s);
          }
        );
      } else if (check === 'git_log') {
        result.exit_code = await run(
          ['log', '-n', '20', '--no-notes', '--decorate=short', '--format=%h %s%d', '-z'],
          '\0',
          add
        );
      } else {
        let sha = '';
        for (const ref of a.base === undefined ? defaultRefs : [a.base as string]) {
          let found = '';
          const ec = await run(['merge-base', '--', ref, 'HEAD'], '\n', (v) => {
            found = v.trim();
          });
          if (ec === 0 && hex.test(found)) {
            sha = found;
            result.base_ref = publicText(ref, clean);
            result.merge_base = sha;
            break;
          }
        }
        if (!sha) reject('No local merge base found.');
        result.exit_code = await run(
          [
            'diff',
            '--numstat',
            '-z',
            '--no-textconv',
            '--no-ext-diff',
            '--no-renames',
            '--ignore-submodules=all',
            sha,
            '--',
          ],
          '\0',
          (s) => {
            const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(s);
            if (m && allowed(m[3])) add(m[3] + ' | +' + m[1] + ' -' + m[2]);
          }
        );
      }
      ready(j);
      result.ok = result.exit_code === 0;
      if (!result.ok) result.error = 'Git could not verify this local snapshot.';
      if (result.ok) result.output = tail.output;
    } catch (e) {
      result.error = safeError(e);
    } finally {
      try {
        if (tmp) await fs.rm(tmp, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        result.ok = false;
        result.output = '';
        result.error = 'Temporary Git view cleanup failed.';
      }
      clearDeadline();
      this.jobs.delete(k);
      done();
      result.truncated = tail.truncated;
      result.duration_ms = Date.now() - start;
      if (ctl.signal.aborted) {
        result.ok = false;
        result.output = '';
        result.timed_out = timedOut;
        result.error = timedOut ? 'Check timed out.' : 'Check cancelled.';
      }
    }
    return result;
  }
}
