import fs from 'node:fs';
import path from 'node:path';

/**
 * Policy for opening local paths that originate from agent output
 * (clickable links in reports/messages, the `open_in_browser` MCP tool).
 *
 * Agent output is untrusted: a prompt injection in repository files can make an
 * agent print or "open" a path to a script. `shell.openPath` launches files with
 * their default handler, which for .bat/.cmd/.exe/.js/.ps1/.lnk/... means
 * executing them. We therefore only hand files to the OS when their extension is
 * on an allowlist of document / media / source types that open in a viewer or
 * editor. Everything else is merely revealed in the file manager.
 */
const SAFE_OPEN_EXTENSIONS = new Set([
  // Web documents (rendered by the browser / Live Preview)
  '.html', '.htm', '.svg',
  // Text & data
  '.md', '.markdown', '.txt', '.log', '.json', '.jsonc', '.csv', '.tsv', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.sql', '.graphql', '.proto',
  // Styles & source code (no script-host associations by default on Windows)
  '.css', '.scss', '.sass', '.less', '.ts', '.tsx', '.jsx', '.vue', '.svelte',
  '.go', '.rs', '.java', '.kt', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.swift',
  // Images, PDF, audio/video
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif', '.pdf',
  '.mp3', '.wav', '.ogg', '.mp4', '.webm',
]);

export type OpenDecision =
  | { action: 'open'; path: string }
  | { action: 'reveal'; path: string; reason: string }
  | { action: 'deny'; reason: string };

const UNC_OR_DEVICE_RE = /^[\\/]{2}/;

/**
 * Walks the path component by component with lstat (which does not follow the last
 * component) and reports whether any symlink along the way points to a UNC/device path.
 * Only local components are touched, so this check itself never reaches the network.
 */
function hasSymlinkToNetwork(resolved: string): boolean {
  const { root } = path.parse(resolved);
  const parts = resolved.slice(root.length).split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false; // does not exist (yet) — nothing further to follow
    }
    if (st.isSymbolicLink()) {
      try {
        if (UNC_OR_DEVICE_RE.test(fs.readlinkSync(cur))) return true;
      } catch {
        return true; // unreadable link: fail closed
      }
    }
  }
  return false;
}

/**
 * UNC / device paths (\\server\share, //server/share, \\?\..., \\.\...) and paths that
 * reach one through a symlink. Touching them (even fs.existsSync) can trigger outbound
 * SMB/NTLM authentication, so callers must reject them before any other fs access.
 */
export function isNetworkPath(p: string): boolean {
  const raw = p.trim();
  if (UNC_OR_DEVICE_RE.test(raw)) return true;
  let resolved: string;
  try {
    resolved = path.resolve(raw);
  } catch {
    return true;
  }
  if (UNC_OR_DEVICE_RE.test(resolved)) return true;
  return hasSymlinkToNetwork(resolved);
}

/** NTFS alternate data stream syntax (`file.bat:stream.txt`) — extension checks can't be trusted. */
function hasAlternateDataStream(p: string): boolean {
  if (process.platform !== 'win32') return false;
  return p.replace(/^[a-zA-Z]:/, '').includes(':');
}

/** Real path (symlinks/junctions resolved); null if it cannot be determined — callers fail closed. */
function canonical(p: string): string | null {
  try {
    const resolved = fs.realpathSync.native(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    return null;
  }
}

/** True if `target` is `root` itself or located inside it (symlinks/junctions resolved). */
export function isPathInside(target: string, root: string): boolean {
  if (!target || !root) return false;
  const realRoot = canonical(root);
  const realTarget = canonical(target);
  if (!realRoot || !realTarget) return false;
  const rel = path.relative(realRoot, realTarget);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Directories and allowlisted file types may be handed to the OS default handler. */
export function isSafeToOpenDirectly(target: string): boolean {
  if (hasAlternateDataStream(target)) return false;
  try {
    if (fs.statSync(target).isDirectory()) return true;
  } catch {
    return false;
  }
  return SAFE_OPEN_EXTENSIONS.has(path.extname(target).toLowerCase());
}

/**
 * Decide how to handle a local path coming from agent output.
 * - network paths → deny
 * - missing → deny
 * - outside all allowed roots → reveal only
 * - inside roots: directory / allowlisted type → open, anything else → reveal only
 */
export function decideLocalOpen(target: string, allowedRoots: Array<string | undefined>): OpenDecision {
  if (!target.trim()) return { action: 'deny', reason: 'Пустой путь.' };
  if (isNetworkPath(target)) {
    return { action: 'deny', reason: 'Сетевые пути из ссылок агентов не открываются.' };
  }
  if (hasAlternateDataStream(target)) {
    return { action: 'deny', reason: 'Пути с потоками NTFS (file:stream) не открываются.' };
  }
  if (!fs.existsSync(target)) {
    return { action: 'deny', reason: `Файл не найден: ${target}` };
  }

  // Lexical check only for roots (they come from app settings, not agent output)
  const roots = allowedRoots.filter(
    (r): r is string => typeof r === 'string' && r.trim() !== '' && !UNC_OR_DEVICE_RE.test(r.trim())
  );
  if (!roots.some((root) => isPathInside(target, root))) {
    return { action: 'reveal', path: target, reason: 'outside-project' };
  }
  if (!isSafeToOpenDirectly(target)) {
    return { action: 'reveal', path: target, reason: 'unsafe-type' };
  }
  return { action: 'open', path: target };
}
