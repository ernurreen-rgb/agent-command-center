import { constants, lstatSync, realpathSync, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { onLocalVolume } from './localVolume';
import { isNetworkPath } from './safeOpen';

export class PublicError extends Error {}
export function reject(message: string): never {
  throw new PublicError(message);
}
export const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
const winDevice = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:[.]|$)/i;
const relativeParts = (s: string) => s.replace(/\\/g, '/').split('/');
const deniedNames = new Set([
  'secrets',
  'credentials',
  'kubeconfig',
  '_netrc',
  'id',
  'dots-bridge-state.json',
  'active-bridge.json',
  'authorized_keys',
  'known_hosts',
  'duet-log.md',
  'agents.md',
  'claude.md',
  'memory.md',
  'duet-audit.jsonl',
]);
const keyType = /\.(?:env|pem|key|p12|pfx|jks|keystore|kdbx|ppk|ovpn|secrets?|tokens?|creds?|credentials)$/i;
export const noisy = new Set([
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
function badPart(s: string): boolean {
  return (
    !s ||
    s === '..' ||
    /[\x00-\x1f\x7f:<>"|?*]/.test(s) ||
    s.includes('\\') ||
    /[. ]$/.test(s) ||
    winDevice.test(s)
  );
}
export function isSensitivePath(rel: string): boolean {
  return relativeParts(rel).some((part) => {
    if (part === '.') return false;
    const s = part.toLowerCase();
    // Dot-directories can be agent/session, cloud-auth, etc. Do not enumerate them by default.
    if (badPart(part) || s.startsWith('.') || deniedNames.has(s) || s.startsWith('id_') || keyType.test(s))
      return true;
    const words = part
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    return (
      words.some((w) => /^(?:credentials?|secrets?|tokens?|passwords?|passwd)$/.test(w)) ||
      /(?:^|_)(?:private_key|api_key|access_key|service_account)(?:_|$)/.test(words.join('_'))
    );
  });
}
export const skipped = (p: string) =>
  isSensitivePath(p) || relativeParts(p).some((s) => noisy.has(s.toLowerCase()));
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
  const parts = relativeParts(value).filter((s) => s !== '.');
  if (parts.some(badPart) || (!parts.length && !allowDot)) reject('Invalid relative path.');
  const p = parts.join('/') || '.';
  if (skipped(p)) reject('Path is not available for sharing.');
  return p;
}
export function inside(root: string, target: string) {
  const rel = path.relative(key(root), key(target));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
// Check link-free components from the volume root *before* realpath or isNetworkPath can follow
// any intermediate link. Remote strings are matched against grants in memory before any I/O.
export function localPath(p: string): { path: string; stat: Stats } {
  if (!path.isAbsolute(p) || /^[\\/]{2}/.test(p) || p.includes('\0')) reject('Local path required.');
  const { root } = path.parse(p);
  const parts = p.slice(root.length).split(path.sep).filter(Boolean);
  if (parts.some(badPart)) reject('Local path required.');
  if (!onLocalVolume(root)) reject('A verified local volume is required.');
  let cur = root,
    stat = lstatSync(cur);
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!onLocalVolume(cur)) reject('A verified local volume is required.');
    stat = lstatSync(cur);
    if (stat.isSymbolicLink()) reject('Links are not shared.');
  }
  if (isNetworkPath(cur)) reject('Network paths are not shared.');
  const real = realpathSync.native(cur);
  if (key(real) !== key(cur)) reject('Links are not shared.');
  return { path: real, stat };
}
export function checkedTarget(root: string, rel: string) {
  const dest = path.resolve(root, rel);
  if (!inside(root, dest)) reject('Path outside project.');
  const result = localPath(dest);
  if (!inside(root, result.path)) reject('Path outside project.');
  return result;
}
export async function openRegular(p: string) {
  const before = localPath(p).stat;
  if (!before.isFile() || before.nlink !== 1) reject('Only regular unlinked files are shared.');
  const file = await fs.open(
    p,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
  );
  try {
    const st = await file.stat(),
      after = localPath(p).stat;
    if (!st.isFile() || st.nlink !== 1 || [before, after].some((s) => s.dev !== st.dev || s.ino !== st.ino))
      reject('File changed during verification.');
    return { file, stat: st };
  } catch (e) {
    await file.close();
    throw e;
  }
}

export interface RootMission {
  id: string;
  archived?: boolean;
  projectPath: string;
  worktreePath?: string;
  workspaceMode?: string;
}
export interface RootContext {
  projectPath: string;
  missions: RootMission[];
  approvedRoots: readonly string[];
  privateTrees?: readonly string[];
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
  return (
    typeof s === 'string' &&
    s.length > 0 &&
    s.length <= 4096 &&
    path.isAbsolute(s) &&
    !/^[\\/]{2}/.test(s) &&
    !s.includes('\0') &&
    !relativeParts(s).includes('..') &&
    path.parse(s).root !== path.resolve(s)
  );
}
export function resolveAllowedProjectRoot(ctx: RootContext, args: Record<string, unknown>): ProjectRoot {
  const mid = args.mission_id,
    requested = args.project_path;
  const m =
    mid === undefined ? ctx.missions.find((m) => !m.archived) : ctx.missions.find((m) => m.id === mid);
  if (mid !== undefined && !m) reject('Mission not found.');
  const grants = ctx.approvedRoots
    .filter(literalAbs)
    .map((p) => path.resolve(p))
    .filter((p) => {
      if ([os.homedir(), os.tmpdir()].some((s) => key(p) === key(path.resolve(s)))) return false;
      if (
        ctx.privateTrees
          ?.filter(literalAbs)
          .some((s) => inside(p, path.resolve(s)) || inside(path.resolve(s), p))
      )
        return false;
      const segments = relativeParts(p).map((s) => s.toLowerCase());
      return !segments.some((s) =>
        [
          '.ssh',
          '.aws',
          '.gnupg',
          '.kube',
          '.azure',
          '.gcloud',
          '.git',
          '.codex',
          '.claude',
          'credentials',
          'secrets',
        ].includes(s)
      );
    });
  const authorized = (s: unknown) => literalAbs(s) && grants.some((g) => key(g) === key(path.resolve(s)));
  let candidates: (string | undefined)[];
  if (requested !== undefined) {
    const r = grants.find(
      (g) => (literalAbs(requested) && key(path.resolve(requested)) === key(g)) || requested === rootLabel(g)
    );
    const registered =
      mid !== undefined && m
        ? [m.projectPath, m.worktreePath]
        : [ctx.projectPath, ...ctx.missions.flatMap((m) => [m.projectPath, m.worktreePath])];
    if (!r || !registered.some((p) => literalAbs(p) && key(path.resolve(p)) === key(r)))
      reject('Project not approved for sharing.');
    candidates = [r];
  } else {
    candidates = m
      ? [
          m.workspaceMode === 'worktree' ? m.worktreePath : undefined,
          m.projectPath,
          ...(mid === undefined ? [ctx.projectPath] : []),
        ]
      : [ctx.projectPath];
  }
  for (const p of candidates) {
    if (!authorized(p) || typeof p !== 'string') continue;
    try {
      const { path: dir, stat } = localPath(path.resolve(p));
      if (!stat.isDirectory()) continue;
      const owner = (mid !== undefined ? [m!] : ctx.missions).find((n) =>
        [n.projectPath, n.worktreePath].some((v) => literalAbs(v) && key(path.resolve(v)) === key(dir))
      );
      return { dir, label: rootLabel(dir), missionId: owner?.id, approved: grants };
    } catch {
      /* No existence probe for unregistered input; no OS path in errors. */
    }
  }
  reject('Project not approved for sharing or not available.');
}
