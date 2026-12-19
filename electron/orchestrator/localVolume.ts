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
      const system = path.join(win, 'System32');
      // DriveType (GetDriveType) consumes volume metadata instead of touching a requested path.
      // No request/path interpolation, startup profile, or synchronous child process.
      const script =
        "foreach ($d in [IO.DriveInfo]::GetDrives()) { [Console]::WriteLine($d.Name + '|' + $d.DriveType) }";
      const { stdout } = await run(
        path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        {
          encoding: 'utf8',
          cwd: system,
          env: { SystemRoot: win, WINDIR: win, PATH: system },
          timeout: 8000,
          maxBuffer: 8192,
          windowsHide: true,
        }
      );
      return parseWindowsVolumes(stdout);
    }
  } catch {
    /* an unknown volume is not treated as local */
  }
  return [];
}

async function table(): Promise<Mount[]> {
  if (cache && Date.now() < cache.until) return cache.mounts;
  if (pending) return pending;
  pending = discover()
    .then((result) => {
      const mounts = result.sort((a, b) => b.at.length - a.at.length);
      cache = { mounts, until: Date.now() + (mounts.length ? 15_000 : 1000) };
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
  const t = process.platform === 'win32' ? target.toLowerCase() : target;
  const m = (await table()).find(
    ({ at }) => at === t || t.startsWith(at.endsWith(path.sep) ? at : at + path.sep)
  );
  return m?.kind === 'local' || (sink === 'audit' && m?.kind === 'removable');
}
