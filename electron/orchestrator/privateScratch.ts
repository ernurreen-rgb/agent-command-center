import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isAbsoluteLocalSyntax } from './localVolume';

// Scratch space for the read-only Git view holds copies of project metadata, so it lives in a
// per-user location with owner-only access, never in %TEMP%/TMPDIR (which may be a shared folder
// such as E:\Temp that other local accounts can read).
const run = promisify(execFile);
const envValue = (env: NodeJS.ProcessEnv, name: string) =>
  Object.entries(env).find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1];
const plainAbs = (p: string | undefined, platform: NodeJS.Platform): p is string =>
  !!p && isAbsoluteLocalSyntax(p, platform) && !p.split(/[\\/]/).includes('..');

export function scratchBaseSpelling(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = os.homedir()
): string {
  if (platform === 'win32') {
    const local = envValue(env, 'LOCALAPPDATA');
    const base = plainAbs(local, 'win32') ? local : path.win32.join(home, 'AppData', 'Local');
    return path.win32.join(base, 'AgentCommandCenter', 'readonly-scratch');
  }
  const state = env.XDG_STATE_HOME;
  const base = plainAbs(state, platform) ? state : path.posix.join(home, '.local', 'state');
  return path.posix.join(base, 'agent-command-center', 'readonly-scratch');
}

const system32 = () => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const toolOptions = () => ({
  encoding: 'utf8' as const,
  windowsHide: true,
  timeout: 15_000,
  maxBuffer: 64 * 1024,
  cwd: system32(),
  env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: system32() },
});
let sid: Promise<string> | undefined;
/** The SID of the account running ACC (language-independent, unlike account names). */
export function currentUserSid(): Promise<string> {
  sid ??= run(path.win32.join(system32(), 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], toolOptions()).then(
    ({ stdout }) => {
      const m = /"(S-1-5-[0-9]+(?:-[0-9]+)*)"\s*$/.exec(stdout.trim());
      if (!m) throw new Error('Current user SID unavailable.');
      return m[1];
    }
  );
  sid.catch(() => {
    sid = undefined;
  });
  return sid;
}

export async function windowsOwnerSid(dir: string): Promise<string> {
  // The system PowerShell can read the owner through .NET without loading Get-Acl's module.
  const options = toolOptions();
  const { stdout } = await run(
    path.win32.join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference = "Stop"; ' +
      '[IO.Directory]::GetAccessControl($env:ACC_ACL_PATH, ' +
      '[Security.AccessControl.AccessControlSections]::Owner).GetOwner([Security.Principal.SecurityIdentifier]).Value'],
    { ...options, env: { ...options.env, ACC_ACL_PATH: dir } }
  );
  return stdout.trim();
}
/**
 * Whether an SDDL trustee is `user`. SDDL abbreviates the local built-in Administrator (RID 500,
 * e.g. the CI runner account) as "LA" and the local Guest (RID 501) as "LG".
 */
export function sddlSidIs(trustee: string, user: string) {
  return trustee === user || (trustee === 'LA' && /-500$/.test(user)) || (trustee === 'LG' && /-501$/.test(user));
}
/**
 * A protected DACL ("D:P...") whose every entry names only `owner`, with full access for it that
 * containers and files beneath inherit (OI+CI), so nothing else is granted anywhere below.
 */
export function isOwnerOnlySddl(sddl: string, owner: string): boolean {
  const m = /^D:([A-Z]*)((?:\([^()]*\))+)$/.exec(sddl.trim());
  if (!m || !m[1].includes('P')) return false;
  const aces = m[2]
    .slice(1, -1)
    .split(')(')
    .map((ace) => ace.split(';'));
  return (
    aces.every((f) => f.length === 6 && (f[0] === 'A' || f[0] === 'D') && sddlSidIs(f[5], owner)) &&
    aces.some(
      (f) =>
        f[0] === 'A' &&
        !f[1].includes('IO') &&
        f[1].includes('OI') &&
        f[1].includes('CI') &&
        (f[2] === 'FA' || f[2].toLowerCase() === '0x1f01ff')
    )
  );
}
async function windowsOwnerOnly(icacls: string, dir: string, user: string) {
  const saved = path.join(dir, '.acl-' + randomBytes(8).toString('hex'));
  try {
    await run(icacls, [dir, '/save', saved, '/q'], toolOptions());
    const text = (await fs.readFile(saved)).toString('utf16le').replace(/^\uFEFF/, '');
    const sddl = text.split(/\r?\n/).find((line) => line.startsWith('D:'));
    return !!sddl && isOwnerOnlySddl(sddl, user);
  } finally {
    await fs.rm(saved, { force: true });
  }
}
let securing: Promise<unknown> = Promise.resolve();
/**
 * Makes `dir` private to the current account and verifies it: on Windows this user owns it and
 * its protected DACL names only this user (a pre-created folder is taken over, or the check
 * fails); on POSIX it is owned by this uid with mode 0700. `base` keeps an already private ACL
 * (concurrent checks share it); `run` (a fresh per-run directory) is always set explicitly.
 * Serialized, so concurrent checks never interleave ACL changes.
 */
export function restrictToOwner(dir: string, kind: 'base' | 'run' = 'base'): Promise<void> {
  const next = securing.then(() => secureDir(dir, kind));
  securing = next.catch(() => undefined);
  return next;
}
async function secureDir(dir: string, kind: 'base' | 'run'): Promise<void> {
  if (process.platform === 'win32') {
    const user = await currentUserSid();
    const icacls = path.win32.join(system32(), 'icacls.exe');
    // Drop explicit entries (/reset), then every inherited one (e.g. Authenticated Users on a
    // shared drive), and grant only this account, inherited by everything created beneath.
    // Rewriting the DACL needs WRITE_DAC, which only the owner (or a full-control grant) has.
    if (kind === 'run' || !(await windowsOwnerOnly(icacls, dir, user))) {
      if (kind === 'base') await run(icacls, [dir, '/reset', '/q'], toolOptions());
      await run(icacls, [dir, '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, '/q'], toolOptions());
    }
    // A folder another account created keeps its owner's implicit right to rewrite the DACL, so
    // ownership is taken too. Setting the owner, even to oneself, needs WRITE_OWNER, which the
    // full-control grant above provides; without it (a foreign folder) this fails and is refused.
    if (!(await windowsOwnerOnly(icacls, dir, user))) throw new Error('Scratch ACL is not owner-only.');
    if (await windowsOwnerSid(dir) !== user) {
      await run(icacls, [dir, '/setowner', `*${user}`, '/q'], toolOptions());
      if (await windowsOwnerSid(dir) !== user) throw new Error('Scratch directory is not owned by this user.');
    }
    return;
  }
  const uid = process.getuid?.();
  let st = await fs.lstat(dir);
  if (uid === undefined || !st.isDirectory() || st.isSymbolicLink() || st.uid !== uid)
    throw new Error('Scratch directory is not owned by this user.');
  if ((st.mode & 0o777) !== 0o700) {
    await fs.chmod(dir, 0o700);
    st = await fs.lstat(dir);
  }
  if ((st.mode & 0o777) !== 0o700 || st.uid !== uid) throw new Error('Scratch directory is not private.');
}
