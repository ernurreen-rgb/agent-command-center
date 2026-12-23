import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const refused = () => { throw new Error('Managed mission scratch is unavailable; existing files were not adopted.'); };
const failure = (e: unknown) => (e as NodeJS.ErrnoException)?.code;
const stat = (p: string) => fs.lstatSync(p, { bigint: true });
type Stat = ReturnType<typeof stat>;
const identity = (s: Stat) => s.dev + ':' + s.ino + ':' + s.birthtimeNs;
const same = (a: string, b: string) => path.relative(a, b) === '';
const below = (p: string, root: string) => {
  const rel = path.relative(root, p);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
};
const exists = (p: string) => { try { stat(p); return true; } catch (e) { if (failure(e) === 'ENOENT') return false; throw e; } };
const directories = (p: string) => {
  const chain = [p];
  while (path.dirname(chain[0]) !== chain[0]) chain.unshift(path.dirname(chain[0]));
  return chain;
};
const plainDir = (p: string) => {
  const st = stat(p);
  if (!st.isDirectory() || st.isSymbolicLink() || !st.ino) refused();
  return st;
};
const isRepo = (p: string) => exists(path.join(p, '.git')) ||
  (exists(path.join(p, 'HEAD')) && exists(path.join(p, 'objects')) && exists(path.join(p, 'refs')));
function mountGuard(p: string, root: string) {
  // A bind mount can have the same device as its parent. Check mount points, not just st_dev.
  if (process.platform === 'linux') {
    const mounted = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean)
      .map(row => row.split(' ')[4].replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8))));
    if (mounted.some(at => same(at, root) || below(at, p))) refused();
  }
}

// A disposable verification clone is normal; a linked worktree or a repository with
// attached external worktrees is not disposable. Inspect before even renaming the tree.
// Bound synchronous discovery: an unusually large/ambiguous tree is retained, not guessed at.
function gitRegistration(here: string, name: string, directory: boolean) {
  return (name.toLowerCase() === '.git' && !directory) ||
    (path.basename(here).toLowerCase() === '.git' && name.toLowerCase() === 'worktrees');
}

function assertDisposable(dir: string, root: string) {
  const device = plainDir(root).dev;
  const pending = [dir], visited = new Set<string>();
  let count = 0;
  while (pending.length) {
    const here = pending.pop()!;
    const st = plainDir(here), key = identity(st);
    if (st.dev !== device || visited.has(key) || !same(fs.realpathSync.native(here), here)) refused();
    visited.add(key);
    if (visited.size > 16_384) refused();
    const directory = fs.opendirSync(here);
    try {
      for (let item; (item = directory.readSync()) !== null;) {
        if (++count > 262_144) refused();
        if (gitRegistration(here, item.name, item.isDirectory())) refused();
        if (item.isDirectory() && !item.isSymbolicLink()) pending.push(path.join(here, item.name));
      }
    } finally { directory.closeSync(); }
  }
}

// Use unlink/rmdir rather than a recursive remover that may chmod shared Windows
// files on permission errors. Revalidate every parent after I/O yields. A junction
// is unlinked itself, never traversed. Read-only shared files remain untouched.
async function unlinkOwnedTree(dir: string, expected: string, checkRoot: () => void) {
  let steps = 0;
  type Pin = { dir: string; key: string };
  const device = plainDir(dir).dev;
  const check = (pins: Pin[]) => {
    for (const p of pins) if (identity(plainDir(p.dir)) !== p.key) refused();
  };
  const visit = async (here: string, pins: Pin[]): Promise<void> => {
    checkRoot(); check(pins);
    const names = await fs.promises.readdir(here);
    checkRoot();
    for (const name of names) {
      check(pins);
      const child = path.join(here, name);
      if (!same(path.dirname(child), here)) refused();
      const childStat = stat(child);
      if (gitRegistration(here, name, childStat.isDirectory())) refused();
      if (childStat.isDirectory() && !childStat.isSymbolicLink()) {
        if (childStat.dev !== device || !same(fs.realpathSync.native(child), child)) refused();
        await visit(child, [...pins, { dir: child, key: identity(childStat) }]);
        checkRoot();
      } else {
        try { fs.unlinkSync(child); }
        catch (err) {
          if (process.platform !== 'win32' || failure(err) !== 'EPERM' ||
            !childStat.isFile() || childStat.nlink !== 1n || (childStat.mode & 0o200n)) throw err;
          // Only on a proven private regular file, via its identity-checked descriptor.
          const fd = fs.openSync(child, 'r');
          try {
            const current = fs.fstatSync(fd, { bigint: true });
            if (identity(current) !== identity(childStat) || current.nlink !== 1n) refused();
            fs.fchmodSync(fd, Number((current.mode & 0o777n) | 0o200n));
          } finally { fs.closeSync(fd); }
          check(pins);
          if (identity(stat(child)) !== identity(childStat)) refused();
          fs.unlinkSync(child);
        }
      }
      if (++steps % 32 === 0) { await new Promise<void>(r => setImmediate(r)); checkRoot(); }
    }
    check(pins);
    fs.rmdirSync(here);
  };
  await visit(dir, [{ dir, key: expected }]);
}

export function missionScratchPath(dataDir: string, id: string): string {
  // Lowercase ASCII is deliberate: no drive/UNC/ADS, device names, dot suffixes or case aliases.
  if (typeof id !== 'string' || typeof dataDir !== 'string' || /[\x00-\x1f]/.test(dataDir) || !/^m_[a-z0-9][a-z0-9_-]{0,95}$/.test(id) || !path.isAbsolute(dataDir) ||
    dataDir.split(/[\\/]/).includes('..') || same(path.resolve(dataDir), path.parse(dataDir).root)) refused();
  const root = path.join(dataDir, 'scratch'), child = path.join(root, id);
  if (!same(path.dirname(child), root) || same(child, root)) refused();
  return child;
}

export type ScratchProtected = { projects: string[]; worktrees: string[] };
type Owned = {
  root: string; rootId: string; baseId: string; dir: string; id: string; users: number; retiring: boolean; retries: number;
  retry?: NodeJS.Timeout; exhausted?: boolean; protected: ScratchProtected;
};
export const scratchInstruction = (dir: string, cloud: boolean) =>
  'ACC temporary-file rule: on the ACC computer, use only this managed mission scratch directory ' +
  '(CC_SCRATCH_DIR for local CLI processes):\n' + dir + '\n' +
  'Put temporary copies, verification clones, scratch outputs and temporary logs there. Never create temporary directories or logs in the project parent or drive root. ' +
  'ACC cleans this scratch directory when the mission ends or stops, after its active runs settle. Keep requested deliverables in the project.' +
  (cloud ? ' On a separate cloud computer use its own private temporary directory; this host path does not grant remote access.' : '');

/** The manager only retires directories it created or received during an idle, orderly shutdown. It never infers ownership
 * from a plausible filename; stale or foreign folders are preserved for manual inspection. */
export class MissionScratch {
  private readonly owned = new Map<string, Owned>();
  private readonly purges = new Set<Promise<void>>();
  constructor(private data: string, private protectedPaths: () => ScratchProtected) { }

  private verifyLocation(id: string, entry?: Owned) {
    missionScratchPath(this.data, id);
    // Check the original spelling before canonicalising (e.g. Windows short temp paths).
    const baseId = directories(path.resolve(this.data)).map(p => identity(plainDir(p))).join('|');
    const base = fs.realpathSync.native(this.data), dir = missionScratchPath(base, id), root = path.dirname(dir);
    if (directories(base).some(isRepo)) refused();
    if (exists(root)) {
      plainDir(root);
      if (!same(root, fs.realpathSync.native(root)) || isRepo(root)) refused();
    }
    if (entry && (entry.baseId !== baseId || !same(entry.dir, dir) || identity(plainDir(root)) !== entry.rootId)) refused();
    return { dir, root, baseId };
  }

  private protect(dir: string, root: string, known: ScratchProtected) {
    const current = this.protectedPaths();
    const projects = [...new Set([...known.projects, ...current.projects])];
    const worktrees = [...new Set([...known.worktrees, ...current.worktrees])];
    for (const p of new Set([...projects, ...worktrees])) {
      if (!p || !path.isAbsolute(p)) continue;
      // Native realpath also resolves Windows 8.3 aliases and registered links.
      const physical = exists(p) ? fs.realpathSync.native(p) : path.resolve(p);
      for (const candidate of [path.resolve(p), physical]) {
        if (below(candidate, dir) || same(candidate, root) || (worktrees.includes(p) && below(dir, candidate))) refused();
      }
    }
  }

  // Never adopt crash leftovers: an interrupted child may still be running. Only the
  // previous ACC instance can explicitly hand off an idle approval, in its app data
  // (outside the CLI scratch). The receipt contains identities, never filesystem paths.
  handoffIdle(id: string) {
    const entry = this.owned.get(id);
    if (!entry || entry.users || entry.retiring) return;
    try {
      const { dir, root } = this.verifyLocation(id, entry);
      this.protect(dir, root, entry.protected);
      if (entry.id !== identity(plainDir(dir)) || isRepo(dir)) refused();
      const file = path.join(path.dirname(root), '.scratch-handoff-' + id);
      fs.writeFileSync(file, [id, entry.baseId, entry.rootId, entry.id].join('\n'), { flag: 'wx', mode: 0o600 });
      this.owned.delete(id);
    } catch { /* An unproven handoff must not authorize a subsequent process. */ }
  }

  private recover(id: string): Owned | undefined {
    const { dir, root, baseId } = this.verifyLocation(id);
    const file = path.join(path.dirname(root), '.scratch-handoff-' + id);
    if (!exists(file)) return;
    const rootId = identity(plainDir(root)), leafId = identity(plainDir(dir));
    const proof = [id, baseId, rootId, leafId].join('\n');
    const before = stat(file);
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(Buffer.byteLength(proof)) ||
      !same(file, fs.realpathSync.native(file))) refused();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (identity(fs.fstatSync(fd, { bigint: true })) !== identity(before)) refused();
      const bytes = Buffer.alloc(Buffer.byteLength(proof));
      if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || bytes.toString() !== proof) refused();
    } finally { fs.closeSync(fd); }
    const known = this.protectedPaths();
    this.protect(dir, root, known);
    if (!same(dir, fs.realpathSync.native(dir)) || isRepo(dir) || identity(stat(file)) !== identity(before)) refused();
    // Consume before handing out a new lease: a second or crashed instance cannot replay it.
    fs.unlinkSync(file);
    const entry = { dir, root, baseId, rootId, id: leafId, protected: known, users: 0, retiring: false, retries: 0 };
    this.owned.set(id, entry);
    return entry;
  }

  acquire(id: string) {
    let entry = this.owned.get(id) ?? this.recover(id);
    const { dir, root, baseId } = this.verifyLocation(id, entry);
    const known = entry?.protected ?? this.protectedPaths();
    this.protect(dir, root, known);
    mountGuard(dir, root);
    if (!exists(root)) fs.mkdirSync(root, { mode: 0o700 });
    const rootId = identity(plainDir(root));
    if (!same(root, fs.realpathSync.native(root)) || isRepo(root)) refused();
    if (entry && entry.retiring && !entry.users) {
      // If Windows still holds the old directory, never silently hand its contents to a new turn.
      if (!this.retire(id, entry)) refused();
      entry = undefined;
    }
    if (!entry) {
      fs.mkdirSync(dir, { mode: 0o700 }); // exclusive; never adopt an existing directory
      entry = { dir, root, baseId, protected: known, rootId, id: identity(plainDir(dir)), users: 0, retiring: false, retries: 0 };
      this.owned.set(id, entry);
    }
    if (entry.rootId !== rootId || entry.id !== identity(plainDir(dir)) || !same(dir, fs.realpathSync.native(dir)) || isRepo(dir)) refused();
    clearTimeout(entry.retry); entry.retry = undefined; entry.retiring = false; entry.retries = 0; entry.users++;
    const held = entry; let released = false;
    return {
      dir, release: () => {
        if (released) return;
        released = true; held.users--;
        if (held.retiring && !held.users) this.retire(id, held);
      }
    };
  }

  finish(id: string) {
    let entry = this.owned.get(id);
    if (!entry) { try { entry = this.recover(id); } catch { return; } }
    if (!entry) return;
    // Keep protections through a deleteMission that removes its store row while a child drains.
    const current = this.protectedPaths();
    entry.protected = {
      projects: [...new Set([...entry.protected.projects, ...current.projects])],
      worktrees: [...new Set([...entry.protected.worktrees, ...current.worktrees])]
    };
    entry.retiring = true;
    if (!entry.users && !entry.retry) this.retire(id, entry);
  }

  private retire(id: string, entry: Owned): boolean {
    if (this.owned.get(id) !== entry || !entry.retiring || entry.users || entry.exhausted) return false;
    try {
      const { dir, root } = this.verifyLocation(id, entry);
      this.protect(dir, root, entry.protected);
      if (entry.id !== identity(plainDir(dir)) || !same(dir, fs.realpathSync.native(dir)) || isRepo(dir)) refused();
      mountGuard(dir, root);
      assertDisposable(dir, root);
      this.verifyLocation(id, entry);
      if (identity(plainDir(dir)) !== entry.id) refused();
      // Atomic detach on the same volume. No asynchronous remover or retry ever uses
      // scratch/<mission> once the folder can be handed to a subsequent turn.
      const retired = path.join(root, '.retired-' + id + '-' + randomUUID());
      if (exists(retired)) refused();
      fs.renameSync(dir, retired);
      clearTimeout(entry.retry); this.owned.delete(id);
      const purge = this.purge(id, entry, retired).catch(() => {
        console.warn('[ACC scratch] Kept an unverified or busy retired directory for ' + id + '.');
      });
      this.purges.add(purge); void purge.finally(() => this.purges.delete(purge));
      return true;
    } catch (e) {
      if (['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(failure(e) ?? '') && entry.retries < 3 && !entry.retry) {
        entry.retries++;
        entry.retry = setTimeout(() => { entry.retry = undefined; this.retire(id, entry); }, 100 * entry.retries);
        entry.retry.unref();
      } else if (!entry.retry) {
        entry.exhausted = true;
        // Do not put paths, provider output, or OS error details in diagnostics.
        console.warn('[ACC scratch] Kept an unverified or busy directory for ' + id + '.');
      }
      return false;
    }
  }

  private async purge(id: string, entry: Owned, retired: string) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const checkRoot = () => {
          this.verifyLocation(id, entry);
          if (!same(path.dirname(retired), entry.root) || identity(plainDir(retired)) !== entry.id ||
            !same(retired, fs.realpathSync.native(retired)) || isRepo(retired)) refused();
          this.protect(retired, entry.root, entry.protected);
        };
        checkRoot();
        mountGuard(retired, entry.root);
        if (attempt) assertDisposable(retired, entry.root);
        await unlinkOwnedTree(retired, entry.id, checkRoot);
        return;
      } catch (e) {
        if (attempt === 3 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(failure(e) ?? '')) throw e;
        await new Promise<void>(r => setTimeout(r, 100 * (attempt + 1)));
      }
    }
  }

  async settled() { await Promise.allSettled([...this.purges]); }
}
