import { prepareJsonPage, type JsonWorkerOptions } from './readonlyJsonDispatch';
import path from 'node:path';
import { redactSecrets } from './driveSync';
import {
  checkedTarget,
  openRegular,
  readPinnedDir,
  reject,
  skipped,
  isBinaryName,
  validateRelative,
  PublicError,
  type FileId,
  type ProjectRoot,
  type RootRef,
} from './projectReadonlyPaths';
import { clipBytes, publicText, rawLines, redactedLines, type Clean } from './projectReadonlyText';
import { isUnlinkedRegular } from './localAudit';
export { clipBytes, publicText, type Clean } from './projectReadonlyText';
export { resolveAllowedProjectRoot, isSensitivePath } from './projectReadonlyPaths';
export { ProjectCheckRunner } from './projectReadonlyChecks';

export type Args = Record<string, unknown>;
const acceptedArgs: Record<string, readonly string[]> = {
  read_project_file: ['path', 'start_line', 'max_lines'],
  list_project_files: ['path', 'glob', 'max_results'],
  search_project: ['query', 'path', 'glob', 'max_results', 'regex', 'case_sensitive'],
  run_project_check: ['check', 'base'],
};
export function validReadonlyArgs(name: string, a: Args) {
  const fields = acceptedArgs[name];
  return (
    !!fields && Object.keys(a).every((k) => k === 'mission_id' || k === 'project_path' || fields.includes(k))
  );
}
const KiB = 1024,
  MiB = 1024 * KiB;
export const FILE_LIMITS = {
  read: 10 * MiB,
  returned: 200 * KiB,
  searchFile: 2 * MiB,
  searchBytes: 32 * MiB,
  searchOutput: 100 * KiB,
  entries: 20_000,
  searchFiles: 5000,
  time: 15_000,
};
/**
 * A path is shared only if it needs no redaction: a masked name ("pwd=[REDACTED]") would still be
 * an oracle through glob filtering, result inclusion, or a direct read of a guessed name.
 */
export const publicName = (rel: string, clean: Clean) => publicText(rel, clean) === rel;
export function safeError(e: unknown) {
  return e instanceof PublicError ? e.message : 'Project data unavailable.';
}
function numberArg(v: unknown, def: number, max: number) {
  if (v === undefined) return def;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) reject('Expected a positive integer.');
  return Math.min(max, v);
}
function booleanArg(v: unknown) {
  if (v !== undefined && typeof v !== 'boolean') reject('Expected a boolean.');
  return v === true;
}
const noop = () => {};
const unavailable = 'Path is not available for sharing.';
export class FileUnavailable extends PublicError {
  readonly localReason: string;
  constructor(cause: unknown) {
    super(unavailable);
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    this.localReason = cause instanceof PublicError ? cause.message :
      typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code) ? code : 'Read failed.';
  }
}
// `id` is the identity checkedTarget verified: the read uses that very file (no swap in between).
async function readBounded(p: string, id: FileId, cap: number, whole = false, guard = noop) {
  guard();
  const { file, stat } = await openRegular(p, id);
  try {
    if (whole && stat.size > cap) reject('Text file exceeds scan limit.');
    const chunks: Buffer[] = [];
    let n = 0;
    while (n < Math.min(stat.size, cap)) {
      guard();
      const b = Buffer.allocUnsafe(Math.min(64 * KiB, cap - n, stat.size - n));
      const { bytesRead } = await file.read(b, 0, b.length, n);
      if (!bytesRead) break;
      const buf = b.subarray(0, bytesRead);
      if (!n) {
        const sample = buf.subarray(0, 8192);
        if (
          sample.includes(0) ||
          sample.reduce((sum, c) => sum + Number(c < 9 || (c >= 14 && c <= 31)), 0) > sample.length * 0.1
        )
          reject('Binary files are not shared.');
      }
      if (buf.includes(0)) reject('Binary files are not shared.');
      chunks.push(buf);
      n += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      reject('File changed during verification.');
    let b = Buffer.concat(chunks, n);
    const partial = n < stat.size;
    if (partial) {
      const last = b.lastIndexOf(10);
      b = b.subarray(0, last + 1);
    } // do not expose a partial line
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(b);
    } catch {
      reject('Only UTF-8 text is shared.');
    }
    return { text, size: stat.size, partial };
  } finally {
    await file.close();
  }
}
export async function readProjectFile(root: ProjectRoot, args: Args, clean: Clean = redactSecrets, guard = noop, jsonWorker?: JsonWorkerOptions) {
  const start = numberArg(args.start_line, 1, Number.MAX_SAFE_INTEGER), max = numberArg(args.max_lines, 2000, 2000);
  // Validation, lookup, file type, encoding and races must be indistinguishable to the caller.
  const { rel, text, size, partial } = await (async () => {
    try {
      guard();
      const rel = validateRelative(args.path, false);
      if (isBinaryName(rel)) reject('Binary files are not shared.');
      if (!publicName(rel, clean)) reject(unavailable);
      const target = await checkedTarget(root, rel);
      guard();
      return { rel, ...(await readBounded(target.path, target.id, FILE_LIMITS.read, false, guard)) };
    } catch (e) { throw new FileUnavailable(e); }
  })();
  guard();
  const out: string[] = [];
  let n = 0,
    bytes = 0,
    reason: 'max_lines' | 'max_bytes' | 'scan_limit' | 'invalid_json' | 'structured_withheld' | undefined;
  const view = await prepareJsonPage(text, rel, partial, clean, guard, jsonWorker);
  for (const line of redactedLines(text, clean, rel, partial, view.mask, view.blocks)) {
    if ((view.cooperative || text.length >= 64 * KiB) && n && (n & 255) === 0) { await new Promise<void>(r => setImmediate(r)); guard(); }
    if (line.withheldReason) {
      reason = line.withheldReason;
      if (++n < start) continue;
      if (line.text) out.push(line.text);
      break;
    }
    if (++n < start) continue;
    if (out.length === max) {
      reason = 'max_lines';
      break;
    }
    if (line.tooLong) {
      if (bytes + 10 <= FILE_LIMITS.returned) out.push('[OMITTED]');
      reason = 'max_bytes';
      break;
    }
    const safe = line.text,
      sep = out.length ? 1 : 0,
      remaining = FILE_LIMITS.returned - bytes - sep;
    if (Buffer.byteLength(safe) > remaining) {
      if (remaining >= 0) out.push(clipBytes(safe, remaining));
      reason = 'max_bytes';
      break;
    }
    out.push(safe);
    bytes += sep + Buffer.byteLength(safe);
  }
  view.check();
  if (!reason && partial) reason = 'scan_limit';
  return {
    ok: true as const,
    project_path: root.label,
    path: publicText(rel, clean),
    start_line: start,
    end_line: start - 1 + out.length,
    lines_returned: out.length,
    size_bytes: size,
    truncated: !!reason,
    ...(reason ? { truncation_reason: reason } : {}),
    content: out.join('\n'),
  };
}

function segment(s: string, p: string) {
  let i = 0,
    j = 0,
    star = -1,
    mark = 0;
  while (i < s.length) {
    if (j < p.length && (p[j] === '?' || p[j] === s[i])) {
      i++;
      j++;
    } else if (p[j] === '*') {
      star = j++;
      mark = i;
    } else if (star >= 0) {
      j = star + 1;
      i = ++mark;
    } else return false;
  }
  while (p[j] === '*') j++;
  return j === p.length;
}
// Globstar matches whole path components, including zero components. Braces are enumerated
// with explicit expansion limits; untrusted text is never compiled to a JavaScript RegExp.
export function globFilter(value: unknown): (s: string) => boolean {
  if (value === undefined) return () => true;
  if (typeof value !== 'string' || !value.length || value.length > 180 || /[\x00-\x1f]/.test(value))
    reject('Invalid glob.');
  let patterns = [value.replace(/\\/g, '/')];
  while (patterns.some((p) => /[{}]/.test(p))) {
    const next: string[] = [];
    for (const p of patterns) {
      if (!/[{}]/.test(p)) {
        next.push(p);
        continue;
      }
      const g = /\{([^{}]+)\}/.exec(p);
      if (!g || p.indexOf('{') !== g.index || p.slice(0, g.index).includes('}')) reject('Invalid glob.');
      const alts = g[1].split(',');
      if (alts.length < 2 || alts.some((a) => !a || a.includes('/'))) reject('Invalid glob.');
      for (const a of alts) next.push(p.slice(0, g.index) + a + p.slice(g.index + g[0].length));
      if (next.length > 16) reject('Glob has too many alternatives.');
    }
    if (next.length > 16) reject('Glob has too many alternatives.');
    patterns = next;
  }
  const compiled = patterns.map((p) => p.split('/'));
  if (compiled.some((ps) => ps.length > 24 || ps.some((p) => !p || p === '..'))) reject('Invalid glob.');
  return (rel) =>
    compiled.some((ps) => {
      const ss = rel.split('/');
      if (ps.length === 1) return segment(ss[ss.length - 1], ps[0]);
      let row = Array<boolean>(ss.length + 1).fill(false);
      row[0] = true;
      for (const part of ps) {
        const next = Array<boolean>(row.length).fill(false);
        next[0] = part === '**' && row[0];
        for (let i = 1; i < row.length; i++)
          next[i] = part === '**' ? row[i] || next[i - 1] : row[i - 1] && segment(ss[i - 1], part);
        row = next;
      }
      return row[ss.length];
    });
}

interface WalkState {
  count: number;
  reportSkipped: boolean;
  truncated: boolean;
  end: number;
}
async function* walk(root: RootRef, rel: string, state: WalkState, clean: Clean, guard: () => void, depth = 0): AsyncGenerator<string> {
  guard();
  if (depth > 48 || Date.now() > state.end) {
    state.truncated = true;
    return;
  }
  // Pinned listing; each child is re-verified from the root (checkedTarget) before it is used.
  const { entries } = await readPinnedDir(root, rel, () => {
    guard();
    if (++state.count > FILE_LIMITS.entries || Date.now() > state.end) {
      state.truncated = true;
      return false;
    }
    return true;
  }).catch((error: unknown) => {
    if (depth === 0 && rel !== '.') reject(unavailable);
    throw error;
  });
  const children: string[] = [];
  for (const entry of entries) {
    const r = rel === '.' ? entry.name : rel + '/' + entry.name;
    if (entry.name.includes('\\') || r.length > 2048 || skipped(r) || !publicName(r, clean) || entry.isSymbolicLink() ||
        !(entry.isDirectory() || entry.isFile())) {
      if (state.reportSkipped) state.truncated = true;
      continue;
    }
    children.push(r);
  }
  children.sort();
  for (const r of children) {
    guard();
    if (Date.now() > state.end) {
      state.truncated = true;
      return;
    }
    try {
      const st = (await checkedTarget(root, r)).stat;
      if (st.isDirectory()) {
        if (state.count < FILE_LIMITS.entries) yield* walk(root, r, state, clean, guard, depth + 1);
        else state.truncated = true;
      } else if (isUnlinkedRegular(st)) yield r;
      else if (state.reportSkipped) state.truncated = true;
    } catch {
      state.truncated = true;
    }
  }
}
function scanArgs(a: Args, clean: Clean, reportSkipped = false) {
  const base = validateRelative(a.path === undefined ? '.' : a.path),
    match = globFilter(a.glob);
  if (!publicName(base, clean)) reject(unavailable);
  return {
    base,
    match,
    state: { count: 0, reportSkipped, truncated: false, end: Date.now() + FILE_LIMITS.time },
    relative: (r: string) => (base === '.' ? r : r.slice(base.length + 1)),
  };
}
export async function listProjectFiles(root: ProjectRoot, a: Args, clean: Clean = redactSecrets, guard = noop) {
  const { base, match, state, relative } = scanArgs(a, clean),
    max = numberArg(a.max_results, 500, 1000),
    files: string[] = [];
  for await (const r of walk(root, base, state, clean, guard)) {
    if (!match(relative(r))) continue;
    if (files.length >= max) {
      state.truncated = true;
      break;
    }
    files.push(publicText(r, clean));
  }
  return {
    ok: true as const,
    project_path: root.label,
    base_path: publicText(base, clean),
    ...(a.glob !== undefined ? { glob: publicText(String(a.glob), clean) } : {}),
    files: files.sort(),
    count: files.length,
    truncated: state.truncated,
  };
}
export async function searchProject(root: ProjectRoot, a: Args, clean: Clean = redactSecrets, guard = noop, jsonWorker?: JsonWorkerOptions) {
  const { base, match, state, relative } = scanArgs(a, clean, true),
    max = numberArg(a.max_results, 100, 200);
  if (typeof a.query !== 'string' || !a.query.trim() || a.query.length > 500 || /[\r\n\0]/.test(a.query))
    reject('Expected a nonempty single-line query (max 500 characters).');
  if (booleanArg(a.regex)) reject('Regex is disabled; use a literal query.');
  const cs = booleanArg(a.case_sensitive),
    query = a.query,
    needle = cs ? query : query.toLowerCase();
  const matches: { path: string; line: number; text: string }[] = [];
  let verifyLarge: (() => void) | undefined;
  let scanned = 0,
    searched = 0,
    bytes = 0,
    output = 2;
  outer: for await (const r of walk(root, base, state, clean, guard)) {
    if (!match(relative(r))) continue;
    if (isBinaryName(r)) { state.truncated = true; continue; }
    if (++scanned > FILE_LIMITS.searchFiles) {
      state.truncated = true;
      break;
    }
    let text: string;
    try {
      const { path: p, stat, id } = await checkedTarget(root, r);
      if (stat.size > FILE_LIMITS.searchFile) { state.truncated = true; continue; }
      if (bytes + stat.size > FILE_LIMITS.searchBytes) {
        state.truncated = true;
        break;
      }
      bytes += stat.size;
      text = (await readBounded(p, id, FILE_LIMITS.searchFile, true, guard)).text;
    } catch {
      guard();
      state.truncated = true;
      continue;
    }
    let n = 0;
    verifyLarge?.();
    const view = await prepareJsonPage(text, r, false, clean, guard, jsonWorker);
    if (view.mask && !verifyLarge) verifyLarge = view.check;
    // A refused/failed worker is an unsearched file, not a verified absence of matches.
    // Only report the aggregate flag; neither the filename nor the cause is public.
    if (view.mask && 'reason' in view.mask) {
      state.truncated = true;
      continue;
    }
    // The public boolean is aggregate only; never return skipped names, reasons or counts.
    // Compare aligned physical records as well as flags: a classified record may retain
    // a searchable public neighbour while part of its original content was withheld.
    const original = rawLines(text);
    let counted = false;
    if (!text.length) { searched++; counted = true; }
    for (const line of redactedLines(text, clean, r, false, view.mask, view.blocks)) {
      // Whole-document classifiers signal refusal before emitting any public lines.
      if (line.withheldReason) { if (counted) searched--; state.truncated = true; break; }
      const raw = original.next();
      if (!line.searchable || raw.done || line.text !== raw.value) state.truncated = true;
      if ((view.cooperative || text.length >= 64 * KiB) && n && (n & 255) === 0) { await new Promise<void>(r => setImmediate(r)); view.check(); }
      n++;
      if ((n & 255) === 0 && Date.now() > state.end) {
        state.truncated = true;
        break outer;
      }
      if (!line.searchable) continue;
      if (!counted) { searched++; counted = true; }
      const safe = line.text,
        i = (cs ? safe : safe.toLowerCase()).indexOf(needle);
      if (i < 0) continue;
      const from = Math.max(0, i - 100);
      const item = { path: publicText(r, clean), line: n, text: safe.slice(from, from + 400) };
      const cost = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (matches.length >= max || output + cost > FILE_LIMITS.searchOutput) {
        state.truncated = true;
        break outer;
      }
      output += cost;
      matches.push(item);
    }
  }
  verifyLarge?.();
  return {
    ok: true as const,
    project_path: root.label,
    query: publicText(query, clean),
    ...(a.glob !== undefined ? { glob: publicText(String(a.glob), clean) } : {}),
    matches,
    count: matches.length,
    files_searched: searched,
    truncated: state.truncated,
  };
}
