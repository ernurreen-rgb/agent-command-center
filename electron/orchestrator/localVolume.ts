import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Classify the OS mount/drive via LOCAL metadata, before lstat/open touches that volume.
// No project path or credential is supplied to an external process. Unknown mounts fail closed.
type Mount = { at: string; local: boolean };
let cache: { until: number; mounts: Mount[] } | undefined;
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
const unescape = (s: string) =>
  s.replace(/\\([0-7]{3})/g, (_, n: string) => String.fromCharCode(parseInt(n, 8)));
function table(): Mount[] {
  if (cache && Date.now() < cache.until) return cache.mounts;
  let mounts: Mount[] = [];
  try {
    if (process.platform === 'linux') {
      const text = fs.readFileSync('/proc/self/mountinfo', 'utf8');
      if (text.length > 2 * 1024 * 1024) return [];
      mounts = text
        .trim()
        .split('\n')
        .flatMap((line) => {
          const [left, right] = line.split(' - '),
            at = left.split(' ')[4];
          return at && right ? [{ at: unescape(at), local: localFs.has(right.split(' ')[0]) }] : [];
        });
    } else if (process.platform === 'darwin') {
      const text = execFileSync('/sbin/mount', [], {
        encoding: 'utf8',
        cwd: '/',
        env: { LC_ALL: 'C' },
        timeout: 1500,
        maxBuffer: 512 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      mounts = text
        .trim()
        .split('\n')
        .flatMap((line) => {
          const m = / on (\/.*?) \(([^, )]+)/.exec(line);
          return m ? [{ at: unescape(m[1]), local: localFs.has(m[2]) }] : [];
        });
    } else if (process.platform === 'win32') {
      const win = process.env.SystemRoot || 'C:\\Windows';
      if (!/^[a-z]:[\\/]/i.test(win)) return [];
      const system = path.join(win, 'System32');
      // DriveInfo.DriveType (GetDriveType) distinguishes a mapped share from a fixed local disk.
      const script =
        'foreach ($d in [IO.DriveInfo]::GetDrives()) { if ($d.DriveType -eq [IO.DriveType]::Fixed) { [Console]::WriteLine($d.Name) } }';
      const text = execFileSync(
        path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        {
          encoding: 'utf8',
          cwd: system,
          env: { SystemRoot: win, WINDIR: win, PATH: system },
          timeout: 3000,
          maxBuffer: 4096,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      mounts = text
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^[a-z]:\\$/.test(s))
        .map((at) => ({ at, local: true }));
    }
  } catch {
    return [];
  }
  mounts.sort((a, b) => b.at.length - a.at.length);
  cache = { until: Date.now() + 5000, mounts };
  return mounts;
}
export function onLocalVolume(target: string) {
  if (!path.isAbsolute(target) || /^[\\/]{2}/.test(target)) return false;
  const t = process.platform === 'win32' ? target.toLowerCase() : target;
  return (
    table().find((m) => m.at === t || t.startsWith(m.at.endsWith(path.sep) ? m.at : m.at + path.sep))
      ?.local === true
  );
}
