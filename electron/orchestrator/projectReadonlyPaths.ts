import { constants, type Dirent, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { isAbsoluteLocalSyntax, onLocalVolume } from './localVolume';
import { isUnlinkedRegular } from './localAudit';
import { missionWorktreeLocation } from './worktreeLocation';
import { scratchBaseSpelling } from './privateScratch';

export class PublicError extends Error {}
export function reject(message: string): never {
  throw new PublicError(message);
}
// Windows path keys are case-insensitive and normalized (separators, dot segments, trailing
// separators, Unicode NFC). A key match is only a prefilter: NTFS case rules differ from
// JavaScript's (e.g. U+212A KELVIN SIGN lowercases to "k" but is a distinct NTFS name) and a
// directory may be case-sensitive, so every grant and containment decision is confirmed by the
// real file identity (see sameId) instead of by string equality.
export function key(p: string) {
  if (process.platform !== 'win32') return p;
  let s = path.win32.normalize(p.normalize('NFC'));
  if (s.length > path.win32.parse(s).root.length) s = s.replace(/\\+$/, '');
  return s.toLowerCase();
}
/** Exact file identity. bigint: NTFS file IDs exceed 2^53 and lose precision as numbers. */
export interface FileId {
  dev: bigint;
  ino: bigint;
  birth?: bigint;
}
export const sameId = (a?: FileId, b?: FileId) =>
  !!a && !!b && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino &&
  (a.birth === undefined || b.birth === undefined || a.birth === b.birth);
async function fileId(p: string): Promise<FileId> {
  const s = await fs.lstat(p, { bigint: true });
  return { dev: s.dev, ino: s.ino, birth: s.birthtimeNs };
}
/** A verified directory: the resolved path plus the identity it had when it was approved. */
export interface RootRef {
  dir: string;
  id?: FileId;
}
export const LINKS_REFUSED = 'Links are not shared.';
export const MOUNTS_REFUSED = 'Mounted folders are not shared.';
export const CHANGED = 'Path changed during verification.';
/** Entries a walk skips (hidden) instead of failing the whole operation. */
export const isHiddenEntryError = (e: unknown) =>
  e instanceof PublicError && (e.message === LINKS_REFUSED || e.message === MOUNTS_REFUSED);
const winDevice = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:[.]|$)/i;
const parts = (s: string) => s.replace(/\\/g, '/').split('/');
const privateDirs = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.gcloud',
  '.docker',
  '.codex',
  '.claude',
  '.local',
  '.config',
  '.npm',
  'secrets',
  'credentials',
  'appdata',
  '.password-store',
  '$recycle.bin',
]);
const deniedNames = new Set([
  'kubeconfig',
  '_netrc',
  'dots-bridge-state.json',
  'active-bridge.json',
  'authorized_keys',
  'known_hosts',
  'duet-log.md',
  'agents.md',
  'claude.md',
  'memory.md',
  'duet-audit.jsonl',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  '.boto',
  '.s3cfg',
  '.vault-token',
  '.kubeconfig',
  '.dockercfg',
  '.eslintcache',
  '.ds_store',
]);
const publicDot =
  /^\.(?:github|gitignore|gitattributes|gitmodules|editorconfig|prettierignore|prettierrc(?:\.(?:json|yaml|yml|toml|js|cjs|mjs|ts))?|eslintignore|eslintrc(?:\.(?:json|yaml|yml|js|cjs))?|dockerignore|babelrc(?:\.(?:json|js|cjs))?|tool-versions|node-version|nvmrc)$/i;
const keyType = /\.(?:env|pem|key|p12|pfx|jks|kubeconfig|keystore|kdbx|ppk|ovpn|secrets?|tokens?|creds?|credentials)$/i;
const noisy = new Set([
  'node_modules',
  'dist',
  'dist-electron',
  'release',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  'out',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  'target',
]);
const binary =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|avif|pdf|zip|tar|gz|bz2|xz|7z|rar|exe|dll|so(?:\.\d+)*|dylib|node|wasm|bin|dat|db|sqlite3?|mp3|mp4|wav|webm|ogg|woff2?|ttf|eot|otf|class|jar|pyc|asar|lnk)$/i;
export const isBinaryName = (p: string) => binary.test(p);

export function badPathPart(s: string) {
  return (
    !s ||
    s === '..' ||
    /[\x00-\x1f\x7f:<>"|?*]/.test(s) ||
    s.includes('\\') ||
    /[. ]$/.test(s) ||
    winDevice.test(s)
  );
}
export function sensitiveFieldName(name: string) {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return (
    words.some((w) => /^(?:credentials?|secrets?|tokens?|passwords?|passwd)$/.test(w)) ||
    /(?:^|_)(?:private_key|api_key|access_key|service_account)(?:_|$)/.test(words.join('_'))
  );
}
export function isSensitivePath(rel: string) {
  return parts(rel).some((part) => {
    if (part === '.') return false;
    const s = part.toLowerCase();
    return (
      badPathPart(part) ||
      privateDirs.has(s) ||
      (s.startsWith('.') && !publicDot.test(s)) ||
      deniedNames.has(s) ||
      s.startsWith('.env') ||
      s.startsWith('id_') ||
      /secret|credential|token|private|kubeconfig/.test(s) ||
      /\.(?:env|pem|key)(?:\.|$)/.test(s) ||
      /^ssh_host_.+_key(?:\.|$)/.test(s) ||
      keyType.test(s) ||
      sensitiveFieldName(part)
    );
  });
}
// Content admission is stricter than name-only listing and Git checks.
const contentType = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|md|txt|css|html|json)$/i;
const containerFile = /^(?:(?:docker|container)file(?:[.-].*)?|.+\.(?:dockerfile|containerfile)(?:\..*)?)$/i;
export function isAllowedContent(rel:string):boolean {
  const name=parts(rel).at(-1) ?? '';
  return contentType.test(name) && !containerFile.test(name) && !isSensitivePath(rel);
}
export const skipped = (p: string) => isSensitivePath(p) || parts(p).some((s) => noisy.has(s.toLowerCase()));
export function validateRelative(value: unknown, allowDot = true): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 2048 ||
    path.win32.isAbsolute(value) ||
    path.posix.isAbsolute(value) ||
    /^[a-z]:/i.test(value) ||
    /[\0\r\n]/.test(value)
  )
    reject('Invalid relative path.');
  const fragments = parts(value).filter((s) => s !== '.');
  if (fragments.some(badPathPart) || (!fragments.length && !allowDot)) reject('Invalid relative path.');
  const p = fragments.join('/') || '.';
  if (skipped(p)) reject('Path is not available for sharing.');
  return p;
}
export function inside(root: string, target: string) {
  const rel = path.relative(key(root), key(target));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
// Reject mapped volumes and every link before following filesystem lookups. The untrusted
// request string is matched in memory before this function is called. `chain` holds the lstat
// of every component, from the volume root (index 0) to the target.
async function linkFreeWalk(p: string): Promise<{ path: string; stat: Stats; chain: Stats[] }> {
  const { root } = path.parse(p);
  const segments = p.slice(root.length).split(path.sep).filter(Boolean);
  if (!isAbsoluteLocalSyntax(p) || segments.some(badPathPart)) reject('Local path required.');
  if (!(await onLocalVolume(p)) || !(await onLocalVolume(root)))
    reject('A verified local volume is required.');
  let cur = root,
    stat = await fs.lstat(cur);
  const chain = [stat];
  if (stat.isSymbolicLink()) reject(LINKS_REFUSED);
  for (const part of segments) {
    cur = path.join(cur, part);
    if (!(await onLocalVolume(cur))) reject('A verified local volume is required.');
    stat = await fs.lstat(cur);
    chain.push(stat);
    if (stat.isSymbolicLink()) reject(LINKS_REFUSED);
  }
  return { path: cur, stat, chain };
}
export interface Resolved {
  path: string;
  stat: Stats;
  id: FileId;
}
export async function localPath(p: string): Promise<Resolved> {
  const walked = await linkFreeWalk(p);
  const real = await fs.realpath(walked.path);
  if (key(real) !== key(walked.path)) reject(LINKS_REFUSED);
  return { path: real, stat: walked.stat, id: await fileId(walked.path) };
}

// Linux bind mounts are neither links nor (on the same filesystem) a device change, and realpath
// keeps their spelling. The kernel mount table is the authority: no mount point may lie strictly
// between an approved root and anything read beneath it.
const unescapeMount = (s: string) =>
  s.replace(/\\([0-7]{3})/g, (_, n: string) => String.fromCharCode(parseInt(n, 8)));
export function parseMountPoints(mountinfo: string): string[] {
  return mountinfo.split('\n').flatMap((line) => {
    const at = line.split(' - ')[0]?.split(' ')[4];
    return at && at.startsWith('/') ? [unescapeMount(at)] : [];
  });
}
export function mountBetween(root: string, target: string, points: readonly string[]) {
  return points.some((m) => key(m) !== key(root) && inside(root, m) && inside(m, target));
}
let mountOverride: readonly string[] | undefined;
/** Test seam: pretend these are mount points (on any platform); undefined restores the OS view. */
export function setMountPointsForTests(points?: readonly string[]) {
  mountOverride = points;
}
// Read fresh for every resolution (no cache window in which a new bind mount goes unseen).
async function mountPoints(): Promise<readonly string[]> {
  if (mountOverride) return mountOverride;
  if (process.platform !== 'linux') return []; // Windows/macOS mounts change the device or realpath
  let text: string;
  try {
    text = await fs.readFile('/proc/self/mountinfo', 'utf8');
  } catch {
    reject('The local mount table could not be verified.');
  }
  if (text.length > 4 * 1024 * 1024) reject('The local mount table could not be verified.');
  return parseMountPoints(text);
}

/**
 * Resolves `rel` beneath an approved directory. The target must be link-free, inside the root by
 * real path, on the root's device all the way down, with no mount point between them, and (when
 * the root carries its approved identity) the root must still be that same directory.
 */
export async function checkedTarget(base: string | RootRef, rel: string): Promise<Resolved> {
  const root = path.resolve(typeof base === 'string' ? base : base.dir),
    pinned = typeof base === 'string' ? undefined : base.id;
  const dest = path.resolve(root, rel);
  if (!inside(root, dest)) reject('Path outside project.');
  const walked = await linkFreeWalk(dest);
  const real = await fs.realpath(walked.path);
  if (key(real) !== key(walked.path)) reject(LINKS_REFUSED);
  if (!inside(root, real)) reject('Path outside project.');
  const depth = root.slice(path.parse(root).root.length).split(path.sep).filter(Boolean).length;
  const below = walked.chain.slice(depth);
  if (!below.length || below.some((s) => s.dev !== below[0].dev)) reject(MOUNTS_REFUSED);
  if (mountBetween(root, real, await mountPoints())) reject(MOUNTS_REFUSED);
  const id = await fileId(walked.path);
  if (pinned) {
    const now = depth === walked.chain.length - 1 ? id : await fileId(root);
    if (!sameId(now, pinned)) reject(CHANGED);
  }
  return { path: real, stat: walked.stat, id };
}

/**
 * Lists a directory without letting it be swapped between the check and the read. The checked
 * directory is held open and must keep its identity; on Linux the entries are read through that
 * very handle (/proc/self/fd), elsewhere the path is re-verified before and after listing. Callers must
 * still re-verify each entry (checkedTarget) right before using it.
 */
export async function readPinnedDir(
  base: string | RootRef,
  rel: string,
  take: (entry: Dirent) => boolean
): Promise<Resolved & { entries: Dirent[] }> {
  const before = await checkedTarget(base, rel);
  if (!before.stat.isDirectory()) reject('Expected a project directory.');
  const handle = await fs.open(
    before.path,
    constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0)
  );
  try {
    const held = await handle.stat({ bigint: true });
    if (!held.isDirectory() || !sameId(held, before.id)) reject(CHANGED);
    let source = before.path;
    if (process.platform === 'linux') {
      const viaHandle = '/proc/self/fd/' + handle.fd;
      const st = await fs.stat(viaHandle, { bigint: true }).catch(() => undefined);
      if (st && sameId(st, held)) source = viaHandle;
    }
    const verifyPath = async () => {
      if (!sameId((await checkedTarget(base, rel)).id, held)) reject(CHANGED);
    };
    const entries: Dirent[] = [];
    if (source === before.path) await verifyPath();
    const dir = await fs.opendir(source);
    try {
      if (source === before.path) await verifyPath();
      for (let e = await dir.read(); e; e = await dir.read()) {
        if (!take(e)) break;
        entries.push(e);
      }
    } finally {
      await dir.close();
    }
    await verifyPath();
    return { ...before, entries };
  } finally {
    await handle.close();
  }
}
const shortName = /^[^\s.~]{1,6}~[1-9]\d*(?:\.[^\s.]{1,3})?$/;
// Windows may spell %TEMP% with 8.3 short names (C:\Users\RUNNER~1\AppData\Local\Temp), which
// realpath expands although nothing is a link. Returns the [short, long] prefixes that differ when
// `long` is `short` with only 8.3-shaped segments expanded (same drive and depth), otherwise null.
export function windowsShortNamePairs(short: string, long: string): Array<[string, string]> | null {
  const w = path.win32;
  if (!isAbsoluteLocalSyntax(short, 'win32') || !isAbsoluteLocalSyntax(long, 'win32')) return null;
  const a = w.parse(short).root,
    b = w.parse(long).root;
  if (a.toLowerCase() !== b.toLowerCase()) return null;
  const from = short.slice(a.length).split(/[\\/]/).filter(Boolean),
    to = long.slice(b.length).split(/[\\/]/).filter(Boolean);
  if (from.length !== to.length || [...from, ...to].some(badPathPart)) return null;
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < from.length; i++) {
    if (from[i].toLowerCase() === to[i].toLowerCase()) continue;
    if (!shortName.test(from[i]) || from[i].split('.')[0].length > 8) return null;
    pairs.push([w.join(a, ...from.slice(0, i + 1)), w.join(b, ...to.slice(0, i + 1))]);
  }
  return pairs;
}
// Only the OS temp directory (scratch space for Git checks, never a shared root) may be spelled
// with 8.3 names: both spellings must be link-free and each expanded prefix the same directory.
export async function localTempDir(raw = os.tmpdir()): Promise<{ path: string; stat: Stats }> {
  const dir = path.resolve(
    process.platform === 'darwin' ? raw.replace(/^\/var\//, '/private/var/') : raw
  );
  try {
    return await localPath(dir);
  } catch (err) {
    if (process.platform !== 'win32') throw err;
  }
  await linkFreeWalk(dir);
  const long = await fs.realpath(dir),
    pairs = windowsShortNamePairs(dir, long);
  if (!pairs?.length) reject('Links are not shared.');
  for (const [a, b] of pairs) {
    const [x, y] = await Promise.all([fs.lstat(a, { bigint: true }), fs.lstat(b, { bigint: true })]);
    if (x.isSymbolicLink() || y.isSymbolicLink() || x.ino === 0n || x.dev !== y.dev || x.ino !== y.ino)
      reject('Links are not shared.');
  }
  return localPath(long);
}
/**
 * Opens a verified regular file. `expected` is the identity the caller checked (checkedTarget):
 * the opened handle must be that very file, so nothing can be swapped in between check and use.
 */
export async function openRegular(p: string, expected?: FileId) {
  const before = await localPath(p);
  if (!isUnlinkedRegular(before.stat)) reject('Only regular unlinked files are shared.');
  if (expected && !sameId(before.id, expected)) reject('File changed during verification.');
  const file = await fs.open(
    p,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
  );
  try {
    const [st, held, after] = await Promise.all([file.stat(), file.stat({ bigint: true }), localPath(p)]);
    if (
      !isUnlinkedRegular(st) ||
      !isUnlinkedRegular(after.stat) ||
      [before.id, after.id, expected ?? before.id].some((id) => !sameId(id, held))
    )
      reject('File changed during verification.');
    return { file, stat: st };
  } catch (e) {
    await file.close();
    throw e;
  }
}

async function adminText(target: Resolved, cap = 4096) {
  const { file, stat } = await openRegular(target.path, target.id);
  try {
    if (stat.size > cap) reject('Unsupported linked Git metadata.');
    const b = Buffer.alloc(cap + 1);
    const { bytesRead } = await file.read(b, 0, b.length, 0);
    if (bytesRead !== stat.size || (await file.stat()).ctimeMs !== stat.ctimeMs)
      reject('Linked Git metadata changed.');
    return new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, bytesRead)).trim();
  } finally {
    await file.close();
  }
}
export async function linkedGitDirs(wt: RootRef, parents: readonly (string | RootRef)[], branch?: string) {
  const own = await checkedTarget(wt, '.git'),
    pointer = await adminText(own);
  if (!pointer.startsWith('gitdir: ')) reject('Unsupported Git worktree.');
  const hint = pointer.slice(8);
  if (!hint || /^[\\/]{2}/.test(hint) || /[\0\r\n]/.test(hint)) reject('Unsupported Git worktree.');
  const admin = path.resolve(wt.dir, hint),
    common = path.dirname(path.dirname(admin));
  const approvedParent = async () => {
    // The pointer's repository must be an approved parent's .git by identity, not only by a
    // case-insensitive spelling (a case-sensitive folder may hold "Repo" and "repo").
    const candidates = parents.filter((g) => key(path.join(typeof g === 'string' ? g : g.dir, '.git')) === key(common));
    if (!candidates.length) return undefined; // no filesystem lookup of an unrelated pointer
    const real = await localPath(common).catch(() => undefined);
    if (!real?.stat.isDirectory()) return undefined;
    for (const g of candidates) {
      const theirs = await checkedTarget(g, '.git').catch(() => undefined);
      if (theirs && sameId(theirs.id, real.id)) return { base: g, common: { dir: theirs.path, id: theirs.id } };
    }
    return undefined;
  };
  const parent =
    key(path.basename(path.dirname(admin))) === 'worktrees' &&
    key(path.basename(common)) === '.git' &&
    /^[a-z0-9._-]{1,150}$/i.test(path.basename(admin))
      ? await approvedParent()
      : undefined;
  if (!parent) reject('Worktree and its parent repository must both be approved.');
  const adminRel = path.join('.git', path.relative(common, admin));
  const adminTarget = await checkedTarget(parent.base, adminRel);
  if (!adminTarget.stat.isDirectory()) reject('Unsupported Git worktree.');
  const adminRef = { dir: adminTarget.path, id: adminTarget.id };
  const pointerTarget = async (name: string) => {
    const target = await checkedTarget(parent.base, path.join(adminRel, name));
    if (!sameId((await checkedTarget(parent.base, adminRel)).id, adminRef.id) ||
        !sameId((await checkedTarget(parent.base, '.git')).id, parent.common.id)) reject(CHANGED);
    return target;
  };
  const back = await adminText(await pointerTarget('gitdir'));
  const comp = await adminText(await pointerTarget('commondir'), 256);
  if (key(path.resolve(admin, back)) !== key(own.path) || key(path.resolve(admin, comp)) !== key(common))
    reject('Unsupported Git worktree.');
  const [backId, compId] = await Promise.all(
    [path.resolve(admin, back), path.resolve(admin, comp)].map((p) =>
      localPath(p).then(
        (r) => r.id,
        () => undefined
      )
    )
  );
  if (!sameId(backId, own.id) || !sameId(compId, parent.common.id)) reject('Unsupported Git worktree.');
  if (branch && (await adminText(await pointerTarget('HEAD'))) !== 'ref: refs/heads/' + branch)
    reject('Worktree does not match the registered mission branch.');
  return { admin: adminRef, common: parent.common };
}

export interface RootMission {
  id: string;
  archived?: boolean;
  projectPath: string;
  worktreePath?: string;
  worktreeBranch?: string;
  workspaceMode?: string;
}
export interface StoredRootGrant { path: string; dev: string; ino: string; birth: string }
/** Desktop-only explicit approval. Never enroll path-only preferences during load or lookup. */
export async function captureRootGrant(p: string): Promise<StoredRootGrant> {
  if (!literalAbs(p)) reject('Select a local project folder.');
  const real = await localPath(p), { dev, ino, birth } = real.id;
  if (!real.stat.isDirectory() || !ino || !birth) reject('Cannot identify the selected folder.');
  return { path: path.resolve(p), dev: String(dev), ino: String(ino), birth: String(birth) };
}
export interface RootContext {
  projectPath: string;
  missions: RootMission[];
  approvedRoots: readonly StoredRootGrant[];
  privateTrees?: readonly string[];
  homeDir?: string;
}
export interface ProjectRoot extends RootRef {
  dir: string;
  label: string;
  missionId?: string;
  approved: readonly string[];
  approvedRefs?: readonly RootRef[];
}
/** Same approved directory by identity (when both carry one) and by label. */
export const sameRoot = (a: ProjectRoot, b: ProjectRoot) =>
  a.label === b.label && (!a.id || !b.id || sameId(a.id, b.id));
export const rootLabel = (p: string) =>
  'project:' + createHash('sha256').update(key(p)).digest('hex').slice(0, 24);
function literalAbs(s: unknown): s is string {
  if (
    typeof s !== 'string' ||
    s.length > 4096 ||
    !isAbsoluteLocalSyntax(s) ||
    !path.isAbsolute(s) ||
    parts(s).includes('..')
  )
    return false;
  const r = path.resolve(s),
    root = path.parse(r).root;
  return r !== root && !r.slice(root.length).split(path.sep).some(badPathPart);
}

export async function resolveAllowedProjectRoot(
  ctx: RootContext,
  args: Record<string, unknown>
): Promise<ProjectRoot> {
  const mid = args.mission_id,
    requested = args.project_path,
    home = path.resolve(ctx.homeDir ?? os.homedir());
  const mission =
    mid === undefined ? ctx.missions.find((m) => !m.archived) : ctx.missions.find((m) => m.id === mid);
  if (mid !== undefined && !mission) reject('Mission not found.');
  const normalized = (p: unknown) => (literalAbs(p) ? path.resolve(p) : undefined);
  const privateTrees = (ctx.privateTrees ?? []).filter(literalAbs).map((p) => path.resolve(p));
  const privateWorktreeHome = path.join(home, '.agent-command-center');
  // Both the raw and the verified (8.3-expanded) spelling of the OS temp directory, and the
  // private Git scratch location: no shared root may contain either.
  const tempDirs = [path.resolve(os.tmpdir()), path.resolve(scratchBaseSpelling())];
  const verifiedTemp = await localTempDir().then(
    (t) => t.path,
    () => undefined
  );
  if (verifiedTemp) tempDirs.push(verifiedTemp);
  const safeRoot = (p: string, managed = false) => {
    if (inside(p, home) || tempDirs.some((t) => inside(p, t))) return false;
    if (privateTrees.some((s) => inside(p, s) || inside(s, p))) return false;
    if (
      (!managed && (inside(p, privateWorktreeHome) || inside(privateWorktreeHome, p))) ||
      parts(p).some((s) => privateDirs.has(s.toLowerCase()))
    )
      return false;
    if (process.platform === 'win32') {
      const systemDirs = [
        process.env.SystemRoot,
        process.env.ProgramW6432,
        process.env.ProgramFiles,
        process.env['ProgramFiles(x86)'],
      ]
        .filter(literalAbs)
        .map((p) => path.resolve(p));
      if (systemDirs.some((s) => inside(p, s) || inside(s, p))) return false;
    } else if (['/etc', '/proc', '/dev', '/sys', '/usr', '/boot'].some((s) => inside(s, p))) return false;
    return true;
  };
  // Compare with the identity saved by a desktop consent action, not the current occupant of
  // the stored path. Legacy path-only records and incomplete identities grant nothing.
  const grantRefs: RootRef[] = [];
  for (const g of Array.isArray(ctx.approvedRoots) ? ctx.approvedRoots : []) {
    if (!g || !literalAbs(g.path)) continue;
    const p = path.resolve(g.path);
    if (!(safeRoot(p) || (inside(privateWorktreeHome, p) && safeRoot(p, true)))) continue;
    const real = await localPath(p).catch(() => undefined);
    if (real?.stat.isDirectory() && real.id.ino && real.id.birth && g.dev === String(real.id.dev) &&
        g.ino === String(real.id.ino) && g.birth === String(real.id.birth))
      grantRefs.push({ dir: p, id: real.id });
  }
  const grants = grantRefs.map((g) => g.dir);
  const explicit = (p: string) => grants.some((s) => key(s) === key(p));
  const granted = (p: string, id: FileId) => grantRefs.some((g) =>
    key(g.dir) === key(p) && sameId(g.id, id) && g.id!.birth === id.birth);
  const rows = mid !== undefined ? [mission!] : ctx.missions;
  const wx = (p: string) =>
    rows.filter(
      (row) => row.workspaceMode === 'worktree' && key(normalized(row.worktreePath) ?? '') === key(p)
    );
  type Choice = { dir?: string; owner?: RootMission };
  let choices: Choice[];
  if (requested !== undefined) {
    const input = normalized(requested);
    const same = (p: string) => (input && key(input) === key(p)) || requested === rootLabel(p);
    const registered: Choice[] = rows.flatMap((row) => [
      { dir: normalized(row.projectPath), owner: row },
      { dir: normalized(row.worktreePath), owner: row },
    ]);
    if (mid === undefined) registered.push({ dir: normalized(ctx.projectPath), owner: undefined });
    choices = registered.filter((c) => c.dir && same(c.dir));
  } else {
    choices = mission
      ? [
          {
            dir: mission.workspaceMode === 'worktree' ? normalized(mission.worktreePath) : undefined,
            owner: mission,
          },
          { dir: normalized(mission.projectPath), owner: mission },
          ...(mid === undefined ? [{ dir: normalized(ctx.projectPath) }] : []),
        ]
      : [{ dir: normalized(ctx.projectPath) }];
  }
  for (const c of choices) {
    const dir = c.dir;
    if (!dir) continue;
    // Resolved only once a spelling matched a grant (no probe of an arbitrary registered path),
    // and never with a raw filesystem error.
    let selected: Resolved | null | undefined;
    const resolved = async () =>
      selected === undefined
        ? (selected = await localPath(dir).then(
            (r) => (r.stat.isDirectory() ? r : null),
            () => null
          ))
        : selected;
    const directMatch = explicit(dir) ? await resolved() : null;
    const direct = !!directMatch && granted(dir, directMatch.id);
    // A designated worktree may inherit access only from its explicitly shared parent, at the
    // exact ACC-managed location, with reciprocal Git pointers and the assigned mission branch.
    let inherited = false;
    const owner = c.owner ?? rows.find((m) => key(normalized(m.projectPath) ?? '') === key(dir));
    if (!direct || inside(privateWorktreeHome, dir)) {
      for (const row of owner ? [owner] : wx(dir)) {
        const parent = normalized(row.projectPath);
        if (
          !parent ||
          !explicit(parent) ||
          !safeRoot(dir, true) ||
          key(dir) === key(parent) ||
          row.workspaceMode !== 'worktree' ||
          key(normalized(row.worktreePath) ?? '') !== key(dir) ||
          !/^m_[a-f0-9]{12}$/i.test(row.id)
        )
          continue;
        const parentReal = await localPath(parent).catch(() => undefined);
        if (!parentReal || !granted(parent, parentReal.id)) continue;
        const expected = missionWorktreeLocation(parent, row.id, home);
        if (
          (key(dir) !== key(expected.managed) && !(direct && key(dir) === key(expected.legacy))) ||
          row.worktreeBranch !== expected.branch
        )
          continue;
        // The registered folder must be the managed location itself, not a case twin of it.
        const location = key(dir) === key(expected.managed) ? expected.managed : expected.legacy;
        const [here, there] = await Promise.all([resolved(), localPath(location).catch(() => undefined)]);
        if (!here || !there || !sameId(here.id, there.id)) continue;
        try {
          await linkedGitDirs({ dir: here.path, id: here.id }, [{ dir: parentReal.path, id: parentReal.id }], expected.branch);
          inherited = true;
          break;
        } catch {
          /* fall back to the separately approved parent if the worktree is not valid */
        }
      }
    }
    if ((!direct && !inherited) || (!inherited && !safeRoot(dir))) continue;
    const chosen = await resolved();
    if (!chosen) continue;
    // Re-verify right before handing the root out: still the same directory that was checked.
    const now = await localPath(dir).catch(() => undefined);
    if (!now || !sameId(now.id, chosen.id) || key(now.path) !== key(chosen.path)) continue;
    return {
      dir: chosen.path,
      label: rootLabel(chosen.path),
      missionId: owner?.id,
      approved: grants,
      approvedRefs: grantRefs,
      id: chosen.id,
    };
  }
  reject('Project not approved for sharing or not available.');
}
