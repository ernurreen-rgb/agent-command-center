import { execFile } from 'node:child_process';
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

interface ScratchAcl {
  owner: string;
  protected: boolean;
  aces: { sid: string; type: number; flags: number; mask: number }[];
}
/** Compare kernel-provided full SIDs, never abbreviations, account names or RID suffixes. */
export function isOwnerOnlyAcl(acl: ScratchAcl, user: string): boolean {
  return /^S-1-\d+(?:-\d+)+$/.test(user) && acl.protected === true && Array.isArray(acl.aces) &&
    acl.aces.length > 0 && acl.aces.every(a =>
      a.sid === user && (a.type === 0 || a.type === 1)) &&
    acl.aces.some(a => a.type === 0 && (a.flags & 15) === 3 && a.mask === 0x1f01ff);
}
// Use only .NET and a small ASCII wire format. The restricted process environment deliberately
// has no user profile or PowerShell module path. Never autoload a module to inspect permissions.
export function parseScratchAcl(stdout: string): ScratchAcl {
  const [owner, protection, ...rows] = stdout.trim().split(/\r?\n/);
  const fullSid = /^S-1-\d+(?:-\d+)+$/;
  if (!fullSid.test(owner) || !['0','1'].includes(protection)) throw new Error('Invalid Windows ACL header.');
  const aces = rows.map(row => {
    const fields = row.split('|');
    if (fields.length !== 4 || !fullSid.test(fields[0]) || !fields.slice(1).every(f => /^-?\d+$/.test(f)))
      throw new Error('Invalid Windows ACL entry.');
    return { sid: fields[0], type: Number(fields[1]), flags: Number(fields[2]), mask: Number(fields[3]) };
  });
  return { owner, protected: protection === '1', aces };
}
async function windowsAcl(dir: string): Promise<ScratchAcl> {
  const options = toolOptions();
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$acl = [IO.Directory]::GetAccessControl($env:ACC_ACL_PATH)',
    '$raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)',
    '[Console]::WriteLine($raw.Owner.Value)',
    '[Console]::WriteLine([int]($acl.AreAccessRulesProtected))',
    'foreach ($a in $raw.DiscretionaryAcl) {',
    "  [Console]::WriteLine(('{0}|{1}|{2}|{3}' -f $a.SecurityIdentifier.Value, [int]$a.AceType, [int]$a.AceFlags, $a.AccessMask))",
    '}',
  ].join('\n');
  const { stdout } = await run(path.win32.join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
    { ...options, env: { ...options.env, ACC_ACL_PATH: dir } });
  return parseScratchAcl(stdout);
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
    let acl = kind === 'run' ? undefined : await windowsAcl(dir);
    if (!acl || !isOwnerOnlyAcl(acl, user)) {
      if (kind === 'base') await run(icacls, [dir, '/reset', '/q'], toolOptions());
      await run(icacls, [dir, '/inheritance:r', '/grant:r', `*${user}:(OI)(CI)F`, '/q'], toolOptions());
      acl = await windowsAcl(dir);
    }
    // A folder another account created keeps its owner's implicit right to rewrite the DACL, so
    // ownership is taken too. Setting the owner, even to oneself, needs WRITE_OWNER, which the
    // full-control grant above provides; without it (a foreign folder) this fails and is refused.
    if (!isOwnerOnlyAcl(acl, user)) throw new Error('Scratch ACL is not owner-only.');
    if (acl.owner !== user) {
      await run(icacls, [dir, '/setowner', `*${user}`, '/q'], toolOptions());
      acl = await windowsAcl(dir);
      if (acl.owner !== user || !isOwnerOnlyAcl(acl, user)) throw new Error('Scratch directory is not owned by this user.');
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
