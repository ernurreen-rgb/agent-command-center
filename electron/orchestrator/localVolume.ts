import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

type Mount = { at: string; kind: 'local' | 'removable' | 'other' };
const run = promisify(execFile);
const localFs = new Set([
  'ext2',
  'ext3',
  'ext4',
  'xfs',
  'btrfs',
  'zfs',
  'f2fs',
  'tmpfs',
  'ramfs',
  'overlay',
  'aufs',
  'apfs',
  'hfs',
  'hfsplus',
  'msdos',
  'vfat',
  'exfat',
  'ntfs',
  'ntfs3',
  'ufs',
  'jfs',
  'reiserfs',
  'bcachefs',
]);
let cache: { until: number; mounts: Mount[] } | undefined;
let pending: Promise<Mount[]> | undefined;
const unescapeMount = (s: string) =>
  s.replace(/\\([0-7]{3})/g, (_, n: string) => String.fromCharCode(parseInt(n, 8)));

export function parseWindowsVolumes(text: string): Mount[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const m = /^([a-z]:\\)\|(Fixed|Ram|Removable|Network|CDRom|Unknown|NoRootDirectory)$/i.exec(line.trim());
    if (!m) return [];
    const k = m[2].toLowerCase();
    return [
      {
        at: m[1].toLowerCase(),
        kind: k === 'fixed' || k === 'ram' ? 'local' : k === 'removable' ? 'removable' : 'other',
      },
    ];
  });
}

async function discover(): Promise<Mount[]> {
  try {
    if (process.platform === 'linux') {
      // The kernel mount table is consulted, not stat of an unknown network mount.
      const text = await fs.readFile('/proc/self/mountinfo', 'utf8');
      if (text.length > 2 * 1024 * 1024) return [];
      return text
        .trim()
        .split('\n')
        .flatMap((line) => {
          const [left, right] = line.split(' - '),
            at = left.split(' ')[4];
          return at && right
            ? [{ at: unescapeMount(at), kind: localFs.has(right.split(' ')[0]) ? 'local' : 'other' }]
            : [];
        });
    }
    if (process.platform === 'darwin') {
      const { stdout } = await run('/sbin/mount', [], {
        encoding: 'utf8',
        cwd: '/',
        env: { LC_ALL: 'C' },
        timeout: 3000,
        maxBuffer: 512 * 1024,
      });
      return stdout
        .trim()
        .split('\n')
        .flatMap((line) => {
          const m = / on (\/.*?) \(([^, )]+)/.exec(line);
          return m ? [{ at: unescapeMount(m[1]), kind: localFs.has(m[2]) ? 'local' : 'other' }] : [];
        });
    }
    if (process.platform === 'win32') {
      const win = process.env.SystemRoot || 'C:\\Windows';
      if (!/^[a-z]:[\\/]/i.test(win)) return [];
      const system = path.win32.join(win, 'System32');
      // Only the OS volume table: never interpolate a request, inspect the target path,
      // or infer a drive type from a drive letter, cwd, temp path, or an old table.
      const script =
        "foreach ($d in [IO.DriveInfo]::GetDrives()) { [Console]::WriteLine($d.Name + '|' + $d.DriveType) }";
      const exe = path.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const deadline = performance.now() + 18_000;
      // The first probe pays for cold CLR startup (same 15 s as the Windows ACL
      // probe). A timeout may be retried once on the now-warm host; never restart
      // a permanent failure or let a delayed callback reset the wall-time budget.
      for (const ceiling of [15_000, 3_000]) {
        const timeout = Math.min(ceiling, Math.floor(deadline - performance.now()));
        if (timeout < 1) break;
        try {
          const { stdout } = await run(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
            encoding: 'utf8', cwd: system, env: { SystemRoot: win, WINDIR: win, PATH: system },
            timeout, maxBuffer: 8192, windowsHide: true,
          });
          if (performance.now() > deadline) return [];
          const mounts = parseWindowsVolumes(stdout);
          // Reject partial/malformed or contradictory inventories as a whole.
          if (mounts.length !== stdout.trim().split(/\r?\n/).length ||
              new Set(mounts.map(m => m.at)).size !== mounts.length) return [];
          return mounts;
        } catch (error) {
          const e = error as { killed?: boolean; code?: string | number };
          // execFile supplies killed=true for its own timeout; buffer overflow
          // carries a separate string error code. Discard even plausible partial stdout.
          if (e?.code !== 'ETIMEDOUT' && !(e?.killed === true && (e.code == null || typeof e.code === 'number'))) break;
        }
      }
      return [];
    }
  } catch {
    /* an unknown volume is not treated as local */
  }
  return [];
}

async function table(): Promise<Mount[]> {
  if (cache && performance.now() < cache.until) return cache.mounts;
  cache = undefined; // An expired positive result is never a fallback on failure.
  if (pending) return pending;
  pending = discover()
    .then((result) => {
      const mounts = result.sort((a, b) => b.at.length - a.at.length);
      // On Windows an empty/failed probe is not evidence about the next caller's
      // drive. Concurrent callers still share one bounded probe. Non-Windows
      // platforms retain their existing short negative-cache behavior.
      if (mounts.length || process.platform !== 'win32') {
        cache = { mounts, until: performance.now() + (mounts.length ? 15_000 : 1000) };
      }
      return mounts;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending;
}
export function isAbsoluteLocalSyntax(target: string, platform = process.platform) {
  if (/^[\\/]{2}/.test(target) || target.includes('\0')) return false;
  if (platform === 'win32') return /^[a-z]:[\\/]/i.test(target) && !target.slice(2).includes(':');
  return path.posix.isAbsolute(target);
}
export async function onLocalVolume(target: string, sink: 'project' | 'audit' = 'project') {
  if (!isAbsoluteLocalSyntax(target)) return false;
  const windows = process.platform === 'win32';
  const t = windows ? target.toLowerCase() : target;
  const sep = windows ? path.win32.sep : path.posix.sep;
  const m = (await table()).find(
    ({ at }) => at === t || t.startsWith(at.endsWith(sep) ? at : at + sep)
  );
  return m?.kind === 'local' || (sink === 'audit' && m?.kind === 'removable');
}
