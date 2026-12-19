import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  checkedTarget,
  inside,
  isHiddenEntryError,
  linkedGitDirs,
  validateRelative,
  key,
  localTempDir,
  openRegular,
  readPinnedDir,
  reject,
  sameId,
  skipped,
  type FileId,
  type ProjectRoot,
  type RootRef,
} from './projectReadonlyPaths';
import { publicText, safeError, type Args, type Clean } from './projectReadonlyTools';
import { redactSecrets } from './driveSync';
import { isUnlinkedRegular } from './localAudit';
import { systemGit } from './systemGit';
import { restrictToOwner, scratchBaseSpelling } from './privateScratch';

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
  dirs: Set<string>;
}
function ready(j: Job) {
  if (j.signal.aborted) reject('Check cancelled.');
}
function tick(j: Job) {
  ready(j);
  if (++j.entries > 30_000) reject('Repository exceeds the bounded Git view.');
}
async function fileBytes(p: string, cap: number, id?: FileId) {
  const { file, stat } = await openRegular(p, id);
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
async function makeScratchParent(dst: string, j: Job) {
  const d = path.dirname(dst);
  if (!j.dirs.has(d)) {
    await fs.mkdir(d, { recursive: true, mode: 0o700 });
    j.dirs.add(d);
  }
}
// `id` is the identity verified by checkedTarget: the copy reads that very file.
async function copyOne(src: string, dst: string, j: Job, id: FileId) {
  ready(j);
  const { file, stat } = await openRegular(src, id);
  try {
    if (stat.size > Math.min(fileLimit, budgetLimit - j.bytes))
      reject('Repository exceeds the bounded Git view.');
    j.bytes += stat.size;
    await makeScratchParent(dst, j);
    const out = await fs.open(dst, 'wx', stat.mode & 0o100 ? 0o700 : 0o600);
    try {
      const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(1, stat.size)));
      for (let offset = 0; offset < stat.size; ) {
        ready(j);
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
        if (!bytesRead) reject('Repository changed during snapshot.');
        for (let at = 0; at < bytesRead; ) {
          const { bytesWritten } = await out.write(buffer, at, bytesRead - at, offset + at);
          if (!bytesWritten) reject('Temporary Git view could not be written.');
          at += bytesWritten;
        }
        offset += bytesRead;
      }
      const after = await file.stat();
      if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs)
        reject('Repository changed during snapshot.');
    } finally {
      await out.close();
    }
  } finally {
    await file.close();
  }
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
// Resolve (link-free, same device, no mount point, pinned base) right before the copy.
async function copyFrom(base: RootRef, rel: string, dst: string, j: Job) {
  const t = await checkedTarget(base, rel);
  if (!isUnlinkedRegular(t.stat)) reject('Unsupported linked Git metadata.');
  await copyOne(t.path, dst, j, t.id);
}
async function copyIfPresent(base: RootRef, rel: string, dst: string, j: Job) {
  try {
    await copyFrom(base, rel, dst, j);
  } catch (e) {
    if (!missing(e)) throw e;
  }
}
async function walkMetadata(
  git: RootRef,
  top: 'refs' | 'objects',
  dst: string,
  j: Job,
  rel = '',
  depth = 0
) {
  if (depth > 48) reject('Repository exceeds the bounded Git view.');
  const here = rel ? top + '/' + rel : top;
  const { entries } = await readPinnedDir(git, here, () => {
    tick(j);
    return true;
  });
  for (const e of entries) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (
      top === 'refs'
        ? !/^(?:heads|tags|remotes)(?:\x2f[a-z0-9_.-]+)*$/i.test(r) ||
          r.split('/').some((s) => s === '.' || s === '..')
        : !/^(?:[0-9a-f]{2}(?:\x2f[0-9a-f]{38})?|pack(?:\x2fpack-[0-9a-f]{40}\.(?:pack|idx))?)$/.test(r)
    )
      continue;
    if (e.isSymbolicLink()) reject('Unsupported linked Git metadata.');
    if (e.isDirectory()) await walkMetadata(git, top, dst, j, r, depth + 1);
    else if (e.isFile()) await copyFrom(git, top + '/' + r, path.join(dst, top, r), j);
    else reject('Unsupported linked Git metadata.');
  }
}
async function gitDirs(root: ProjectRoot): Promise<{ admin: RootRef; common: RootRef }> {
  const own = await checkedTarget(root, '.git');
  if (own.stat.isDirectory()) {
    const ref = { dir: own.path, id: own.id };
    return { admin: ref, common: ref };
  }
  const { admin, common, parent } = await linkedGitDirs(root.dir, root.approved);
  // Same device / no mount point between the approved parent and its Git directories.
  const [a, c] = await Promise.all(
    [admin, common].map((p) => checkedTarget(parent, path.relative(parent, p)))
  );
  if (!a.stat.isDirectory() || !c.stat.isDirectory()) reject('Unsupported Git worktree.');
  return { admin: { dir: a.path, id: a.id }, common: { dir: c.path, id: c.id } };
}
// Only inert metadata enters this private disposable view. Git never reads the live
// repo's config, alternates, includes, filters or hooks. The working files are staged
// selectively below, after obtaining the scratch index's path set.
async function snapshotData(root: ProjectRoot, tmp: string, j: Job, index: boolean) {
  const { admin, common } = await gitDirs(root),
    wt = path.join(tmp, 'work'),
    git = path.join(tmp, 'repository');
  for (const dir of [wt, git, path.join(git, 'refs'), path.join(git, 'objects'), path.join(tmp, 'empty')])
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await copyFrom(admin, 'HEAD', path.join(git, 'HEAD'), j);
  for (const f of ['packed-refs', 'shallow']) await copyIfPresent(common, f, path.join(git, f), j);
  if (index) await copyIfPresent(admin, 'index', path.join(git, 'index'), j);
  await walkMetadata(common, 'refs', git, j);
  await walkMetadata(common, 'objects', git, j);
  return { wt, git };
}
const trackedKey = key;
async function addTracked(root: RootRef, dst: string, j: Job, rel: string) {
  tick(j);
  try {
    const entry = await checkedTarget(root, rel);
    if (isUnlinkedRegular(entry.stat)) await copyOne(entry.path, path.join(dst, rel), j, entry.id);
    else j.hidden.add(rel);
  } catch (e) {
    if (missing(e)) return;
    if (isHiddenEntryError(e)) {
      j.hidden.add(rel);
      return;
    }
    throw e;
  }
}
async function snapshotWork(
  root: ProjectRoot,
  dst: string,
  j: Job,
  tracked: Set<string>,
  withUntracked: boolean
) {
  const attrs = new Set<string>(['.gitattributes']);
  const trackedCanonical = new Set([...tracked].map(trackedKey));
  for (const r of tracked) {
    await addTracked(root, dst, j, r);
    let d = path.posix.dirname(r);
    while (d !== '.') {
      attrs.add(d + '/.gitattributes');
      d = path.posix.dirname(d);
    }
  }
  for (const r of attrs) if (!tracked.has(r)) await addTracked(root, dst, j, r);
  if (!withUntracked) return;
  const attrsCanonical = new Set([...attrs].map(trackedKey));
  const visit = async (rel: string, depth: number) => {
    if (depth > 48) reject('Repository exceeds the bounded Git view.');
    // The directory is pinned while it is listed (see readPinnedDir), and every entry is
    // re-verified from the approved root right before it is used, so a folder swapped for a
    // junction, link or mount between the check and the use contributes no outside names.
    let entries;
    try {
      ({ entries } = await readPinnedDir(root, rel || '.', () => {
        tick(j);
        return true;
      }));
    } catch (e) {
      if (!rel || !(isHiddenEntryError(e) || missing(e))) throw e;
      j.hidden.add(rel);
      return;
    }
    for (const e of entries) {
      const r = rel ? rel + '/' + e.name : e.name,
        name = e.name.toLowerCase();
      if (r.length > 2048 || e.name.includes('\\') || skipped(r)) continue;
      if (e.isSymbolicLink()) {
        j.hidden.add(r);
        continue;
      }
      if (!e.isDirectory() && (!e.isFile() || trackedCanonical.has(trackedKey(r)))) continue;
      let entry;
      try {
        entry = await checkedTarget(root, r);
      } catch (err) {
        if (missing(err)) continue;
        if (isHiddenEntryError(err)) {
          j.hidden.add(r);
          continue;
        }
        throw err;
      }
      if (entry.stat.isDirectory()) {
        await visit(r, depth + 1);
        continue;
      }
      if (trackedCanonical.has(trackedKey(r))) continue;
      if (!isUnlinkedRegular(entry.stat)) {
        j.hidden.add(r);
        continue;
      }
      if (name === '.gitignore' || name === '.gitattributes') {
        if (!attrsCanonical.has(trackedKey(r))) await copyOne(entry.path, path.join(dst, r), j, entry.id);
      } else {
        // Porcelain only needs untracked names, not their contents or size, for these entries.
        const file = path.join(dst, r);
        await makeScratchParent(file, j);
        await fs.writeFile(file, '', { flag: 'wx', mode: 0o600 });
      }
    }
  };
  await visit('', 0);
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
    const fallback = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* closed */
      }
    };
    killer.once('error', fallback);
    killer.once('close', (code) => {
      if (code !== 0 && child.exitCode === null) fallback();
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
  exe: string,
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
const SCRATCH_REFUSED = 'Project contains the temporary directory.';
const SCRATCH_INSECURE = 'Private scratch directory could not be secured.';
async function privateScratchBase(shared: readonly string[]): Promise<string> {
  const wanted = path.resolve(scratchBaseSpelling());
  if (shared.some((r) => inside(r, wanted))) reject(SCRATCH_REFUSED);
  await fs.mkdir(wanted, { recursive: true, mode: 0o700 });
  // Link-free on a verified local volume (an 8.3 spelling of the profile is tolerated).
  const base = (await localTempDir(wanted)).path;
  if (shared.some((r) => inside(r, base))) reject(SCRATCH_REFUSED);
  // By identity too: a shared root that is another spelling of the scratch directory or of one of
  // its ancestors (8.3 alias, case twin, Linux bind mount) would expose the scratch data.
  const ancestors: FileId[] = [];
  for (let p = base; ; p = path.dirname(p)) {
    const id = await fs.lstat(p, { bigint: true }).then(
      (s) => ({ dev: s.dev, ino: s.ino }),
      () => undefined
    );
    if (id) ancestors.push(id);
    if (path.dirname(p) === p) break;
  }
  // Whatever folder the shared spelling physically reaches (links followed, 8.3 expanded) counts;
  // localPath() would refuse such spellings outright and so must not be used to skip them. Only a
  // root that does not exist is known to expose nothing; any other failure refuses.
  for (const r of shared) {
    const st = await fs.stat(r, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return undefined;
      return reject(SCRATCH_REFUSED);
    });
    if (st && ancestors.some((a) => sameId(a, { dev: st.dev, ino: st.ino }))) reject(SCRATCH_REFUSED);
  }
  try {
    await restrictToOwner(base, 'base');
  } catch {
    reject(SCRATCH_INSECURE);
  }
  return base;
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
  requires_local_approval?: true;
  error?: string;
}
export class ProjectCheckRunner {
  private jobs = new Map<string, { controller: AbortController; finished: Promise<void> }>();
  constructor(
    private readonly options: {
      timeoutMs?: number;
      tailBytes?: number;
      onGitSpawn?: (pid: number) => void;
      /** Observes the private per-run scratch directory (tests). */
      onScratch?: (dir: string) => void;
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
    if (check === 'typecheck' || check === 'test' || check === 'build') {
      // Preflight only. A package script and its hooks are project code, not read-only
      // operations. There is no verified isolated runner provisioned on the desktop.
      try {
        const manifest = await checkedTarget(root, 'package.json');
        const { data } = await fileBytes(manifest.path, 512 * 1024, manifest.id);
        const { scripts } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
        if (!scripts || typeof scripts[check] !== 'string' || !scripts[check].trim())
          return refuse('The requested package script is not declared.');
        return { ...refuse(deniedScripts), requires_local_approval: true };
      } catch {
        return refuse('No readable local package manifest declares this script.');
      }
    }
    const k = key(root.dir);
    if (this.jobs.has(k)) return { ...refuse('A check is already running for this project.'), busy: true };
    if (this.jobs.size >= 2) return { ...refuse('Check capacity reached.'), busy: true };
    const ctl = new AbortController();
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.jobs.set(k, { controller: ctl, finished });
    const j: Job = { signal: ctl.signal, bytes: 0, entries: 0, hidden: new Set(), dirs: new Set() };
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
      // Scratch data must never be reachable through any shared root, not only this one, and
      // lives in a per-user owner-only directory, never in a possibly shared %TEMP%.
      const scratch = await privateScratchBase([root.dir, ...root.approved]);
      tmp = await fs.mkdtemp(path.join(scratch, 'git-'));
      try {
        await restrictToOwner(tmp, 'run'); // verified before any project data is copied in
      } catch {
        reject(SCRATCH_INSECURE);
      }
      this.options.onScratch?.(tmp);
      const verifiedTemp = await localTempDir().then(
        (t) => [t.path],
        () => []
      );
      const exe = await systemGit(root, [scratch, ...verifiedTemp]);
      const view = await snapshotData(root, tmp, j, check !== 'git_log'),
        temp = tmp;
      const run = (args: string[], sep: string, f: (s: string) => void) =>
        gitRun(
          exe,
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
        publicText(s, clean) === s &&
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
      if (check !== 'git_log') {
        let incomplete = false;
        const tracked = new Set<string>();
        const byKey = new Set<string>();
        const code = await run(['ls-files', '--cached', '-z'], '\x00', (raw) => {
          if (tracked.size >= 30_000) {
            incomplete = true;
            return;
          }
          try {
            const rel = validateRelative(raw, false),
              k = trackedKey(rel);
            if (rel !== raw || byKey.has(k)) return;
            tracked.add(rel);
            byKey.add(k);
          } catch {
            /* a nonpublic path is not copied */
          }
        });
        if (code !== 0 || incomplete || tail.truncated)
          reject('Git index could not be verified within the local view.');
        await snapshotWork(root, view.wt, j, tracked, check === 'git_status');
      }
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
