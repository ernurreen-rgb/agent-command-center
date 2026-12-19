import { constants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { isAbsoluteLocalSyntax, onLocalVolume } from './localVolume';
import { isUnlinkedRegular } from './localAudit';
import { missionWorktreeLocation } from './worktreeLocation';

export class PublicError extends Error {}
export function reject(message: string): never {
  throw new PublicError(message);
}
export const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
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
const keyType = /\.(?:env|pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn|secrets?|tokens?|creds?|credentials)$/i;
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
      keyType.test(s) ||
      sensitiveFieldName(part)
    );
  });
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
// request string is matched in memory before this function is called.
async function linkFreeWalk(p: string): Promise<{ path: string; stat: Stats }> {
  const { root } = path.parse(p);
  const segments = p.slice(root.length).split(path.sep).filter(Boolean);
  if (!isAbsoluteLocalSyntax(p) || segments.some(badPathPart)) reject('Local path required.');
  if (!(await onLocalVolume(p)) || !(await onLocalVolume(root)))
    reject('A verified local volume is required.');
  let cur = root,
    stat = await fs.lstat(cur);
  if (stat.isSymbolicLink()) reject('Links are not shared.');
  for (const part of segments) {
    cur = path.join(cur, part);
    if (!(await onLocalVolume(cur))) reject('A verified local volume is required.');
    stat = await fs.lstat(cur);
    if (stat.isSymbolicLink()) reject('Links are not shared.');
  }
  return { path: cur, stat };
}
export async function localPath(p: string): Promise<{ path: string; stat: Stats }> {
  const walked = await linkFreeWalk(p);
  const real = await fs.realpath(walked.path);
  if (key(real) !== key(walked.path)) reject('Links are not shared.');
  return { path: real, stat: walked.stat };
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
export async function checkedTarget(root: string, rel: string) {
  const dest = path.resolve(root, rel);
  if (!inside(root, dest)) reject('Path outside project.');
  const result = await localPath(dest);
  if (!inside(root, result.path)) reject('Path outside project.');
  return result;
}
export async function openRegular(p: string) {
  const before = (await localPath(p)).stat;
  if (!isUnlinkedRegular(before)) reject('Only regular unlinked files are shared.');
  const file = await fs.open(
    p,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
  );
  try {
    const st = await file.stat(),
      after = (await localPath(p)).stat;
    if (
      !isUnlinkedRegular(st) ||
      !isUnlinkedRegular(after) ||
      [before, after].some((s) => s.dev !== st.dev || s.ino !== st.ino)
    )
      reject('File changed during verification.');
    return { file, stat: st };
  } catch (e) {
    await file.close();
    throw e;
  }
}

async function adminText(p: string, cap = 4096) {
  const { file, stat } = await openRegular(p);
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
export async function linkedGitDirs(wt: string, parents: readonly string[], branch?: string) {
  const own = path.join(wt, '.git'),
    pointer = await adminText(own);
  if (!pointer.startsWith('gitdir: ')) reject('Unsupported Git worktree.');
  const hint = pointer.slice(8);
  if (!hint || /^[\\/]{2}/.test(hint) || /[\0\r\n]/.test(hint)) reject('Unsupported Git worktree.');
  const admin = path.resolve(wt, hint),
    common = path.dirname(path.dirname(admin));
  if (
    key(path.basename(path.dirname(admin))) !== 'worktrees' ||
    key(path.basename(common)) !== '.git' ||
    !parents.some((g) => key(path.join(g, '.git')) === key(common)) ||
    !/^[a-z0-9._-]{1,150}$/i.test(path.basename(admin))
  )
    reject('Worktree and its parent repository must both be approved.');
  const back = await adminText(path.join(admin, 'gitdir'));
  const comp = await adminText(path.join(admin, 'commondir'), 256);
  if (key(path.resolve(admin, back)) !== key(own) || key(path.resolve(admin, comp)) !== key(common))
    reject('Unsupported Git worktree.');
  if (branch && (await adminText(path.join(admin, 'HEAD'))) !== 'ref: refs/heads/' + branch)
    reject('Worktree does not match the registered mission branch.');
  return { admin, common };
}

export interface RootMission {
  id: string;
  archived?: boolean;
  projectPath: string;
  worktreePath?: string;
  worktreeBranch?: string;
  workspaceMode?: string;
}
export interface RootContext {
  projectPath: string;
  missions: RootMission[];
  approvedRoots: readonly string[];
  privateTrees?: readonly string[];
  homeDir?: string;
}
export interface ProjectRoot {
  dir: string;
  label: string;
  missionId?: string;
  approved: readonly string[];
}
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
  // Both the raw and the verified (8.3-expanded) spelling of the OS temp directory.
  const tempDirs = [path.resolve(os.tmpdir())];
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
  const grants = (Array.isArray(ctx.approvedRoots) ? ctx.approvedRoots : [])
    .filter(literalAbs)
    .map((p) => path.resolve(p))
    .filter((p) => safeRoot(p) || (inside(privateWorktreeHome, p) && safeRoot(p, true)));
  const explicit = (p: string) => grants.some((s) => key(s) === key(p));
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
    // A designated worktree may inherit access only from its explicitly shared parent, at the
    // exact ACC-managed location, with reciprocal Git pointers and the assigned mission branch.
    let inherited = false;
    const owner = c.owner ?? rows.find((m) => key(normalized(m.projectPath) ?? '') === key(dir));
    if (!explicit(dir) || inside(privateWorktreeHome, dir)) {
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
        const expected = missionWorktreeLocation(parent, row.id, home);
        if (
          (key(dir) !== key(expected.managed) && !(explicit(dir) && key(dir) === key(expected.legacy))) ||
          row.worktreeBranch !== expected.branch
        )
          continue;
        try {
          await linkedGitDirs(dir, [parent], expected.branch);
          inherited = true;
          break;
        } catch {
          /* fall back to the separately approved parent if the worktree is not valid */
        }
      }
    }
    if ((!explicit(dir) && !inherited) || (!inherited && !safeRoot(dir))) continue;
    try {
      const selected = await localPath(dir);
      if (!selected.stat.isDirectory()) continue;
      return { dir: selected.path, label: rootLabel(selected.path), missionId: owner?.id, approved: grants };
    } catch {
      /* No raw filesystem error or probe of an arbitrary remote path. */
    }
  }
  reject('Project not approved for sharing or not available.');
}
