import fs from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { redactSecrets } from './driveSync';
import { isPrivateStreamLine } from './streamPrivacy';
import {
  checkedTarget,
  openRegular,
  reject,
  skipped,
  isBinaryName,
  validateRelative,
  PublicError,
  type ProjectRoot,
} from './projectReadonlyPaths';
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
export type Clean = (s: string) => string;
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
export function publicText(raw: string, clean: Clean = redactSecrets): string {
  // Also redact incidental absolute workstation paths and terminal controls, including in Git subjects.
  return clean(stripVTControlCharacters(raw))
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\s"'<>]+/gi, '[LOCAL PATH]')
    .replace(/file:\/\/[^\s"'<>]+/gi, '[LOCAL PATH]')
    .replace(/(^|[\s"'(=])\/(?!\/)[a-z0-9_.~%-]+\/[^\s"'<>]*/gi, '$1[LOCAL PATH]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '');
}
export function clipBytes(s: string, cap: number): string {
  if (Buffer.byteLength(s) <= cap) return s;
  const raw = Buffer.from(s);
  let end = Math.max(0, cap);
  while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
  let prefix = raw.subarray(0, end).toString();
  // A clipped marker is not a useful result. It must never become an apparent partial secret.
  prefix = prefix.replace(/\[(?:R(?:E(?:D(?:A(?:C(?:T(?:E(?:D[^\]]*)?)?)?)?)?)?)?)?$/, '');
  return prefix;
}
function cleanLine(line: string, clean: Clean): string {
  // Do not try to redact a prefix of a credential or a provider protocol record.
  if (line.length > 512 * KiB || isPrivateStreamLine(line)) return '[OMITTED]';
  return publicText(line, clean);
}
async function readBounded(p: string, cap: number, whole = false) {
  const { file, stat } = await openRegular(p);
  try {
    if (whole && stat.size > cap) reject('Text file exceeds scan limit.');
    const chunks: Buffer[] = [];
    let n = 0;
    while (n < Math.min(stat.size, cap)) {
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
    // Do not paginate or search inside multiline secrets or internal role/protocol records.
    if (
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|<(?:system-reminder|thinking|analysis|developer_message|system_message)\b/i.test(
        text
      )
    )
      reject('Private content is not shared.');
    // Multiline credential values must not become visible by starting the page on line two.
    // No unbounded regex over project data: inspect only lines that could begin such a field.
    for (const row of lines(text)) {
      if (
        !/[:=]/.test(row) ||
        !/(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)/i.test(row)
      )
        continue;
      if (row.length > 512 * KiB) reject('Private overlong content is not shared.');
      const field =
        /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*(.*)$/i.exec(
          row
        );
      if (!field) continue;
      const v = field[1].trim();
      if (!v || /^[|>\\\x60]/.test(v) || (/^["']/.test(v) && !v.slice(1).includes(v[0])))
        reject('Private multiline content is not shared.');
    }
    return { text, size: stat.size, partial };
  } finally {
    await file.close();
  }
}
function* lines(text: string) {
  let i = 0;
  while (i < text.length) {
    const j = text.indexOf('\n', i),
      end = j < 0 ? text.length : j;
    yield text.slice(i, end > i && text[end - 1] === '\r' ? end - 1 : end);
    i = end + 1;
  }
}
export async function readProjectFile(root: ProjectRoot, args: Args, clean: Clean = redactSecrets) {
  const rel = validateRelative(args.path, false),
    start = numberArg(args.start_line, 1, Number.MAX_SAFE_INTEGER),
    max = numberArg(args.max_lines, 2000, 2000);
  if (isBinaryName(rel)) reject('Binary files are not shared.');
  const { text, size, partial } = await readBounded(checkedTarget(root.dir, rel).path, FILE_LIMITS.read);
  const out: string[] = [];
  let n = 0,
    bytes = 0,
    reason: 'max_lines' | 'max_bytes' | 'scan_limit' | undefined;
  for (const line of lines(text)) {
    if (++n < start) continue;
    if (out.length === max) {
      reason = 'max_lines';
      break;
    }
    if (line.length > 512 * KiB) {
      if (bytes + 10 <= FILE_LIMITS.returned) out.push('[OMITTED]');
      reason = 'max_bytes';
      break;
    }
    const safe = cleanLine(line, clean),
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
  truncated: boolean;
  end: number;
}
async function* walk(root: string, rel: string, state: WalkState, depth = 0): AsyncGenerator<string> {
  if (depth > 48 || Date.now() > state.end) {
    state.truncated = true;
    return;
  }
  const target = checkedTarget(root, rel);
  if (!target.stat.isDirectory()) reject('Expected a project directory.');
  const dir = await fs.opendir(target.path);
  const children: string[] = [];
  for await (const entry of dir) {
    if (++state.count > FILE_LIMITS.entries || Date.now() > state.end) {
      state.truncated = true;
      break;
    }
    const r = rel === '.' ? entry.name : rel + '/' + entry.name;
    if (entry.name.includes('\\') || r.length > 2048 || skipped(r) || entry.isSymbolicLink()) continue;
    if (entry.isDirectory() || entry.isFile()) children.push(r);
  }
  children.sort();
  for (const r of children) {
    if (Date.now() > state.end) {
      state.truncated = true;
      return;
    }
    try {
      const st = checkedTarget(root, r).stat;
      if (st.isDirectory()) {
        if (state.count < FILE_LIMITS.entries) yield* walk(root, r, state, depth + 1);
        else state.truncated = true;
      } else if (st.isFile() && st.nlink === 1) yield r;
    } catch {
      state.truncated = true;
    }
  }
}
function scanArgs(root: ProjectRoot, a: Args) {
  const base = validateRelative(a.path === undefined ? '.' : a.path),
    match = globFilter(a.glob);
  return {
    base,
    match,
    state: { count: 0, truncated: false, end: Date.now() + FILE_LIMITS.time },
    relative: (r: string) => (base === '.' ? r : r.slice(base.length + 1)),
  };
}
export async function listProjectFiles(root: ProjectRoot, a: Args, clean: Clean = redactSecrets) {
  const { base, match, state, relative } = scanArgs(root, a),
    max = numberArg(a.max_results, 500, 1000),
    files: string[] = [];
  for await (const r of walk(root.dir, base, state)) {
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
export async function searchProject(root: ProjectRoot, a: Args, clean: Clean = redactSecrets) {
  const { base, match, state, relative } = scanArgs(root, a),
    max = numberArg(a.max_results, 100, 200);
  if (typeof a.query !== 'string' || !a.query.trim() || a.query.length > 500 || /[\r\n\0]/.test(a.query))
    reject('Expected a nonempty single-line query (max 500 characters).');
  if (booleanArg(a.regex)) reject('Regex is disabled; use a literal query.');
  const cs = booleanArg(a.case_sensitive),
    query = a.query,
    needle = cs ? query : query.toLowerCase();
  const matches: { path: string; line: number; text: string }[] = [];
  let scanned = 0,
    searched = 0,
    bytes = 0,
    output = 2;
  outer: for await (const r of walk(root.dir, base, state)) {
    if (!match(relative(r)) || isBinaryName(r)) continue;
    if (++scanned > FILE_LIMITS.searchFiles) {
      state.truncated = true;
      break;
    }
    let text: string;
    try {
      const { path: p, stat } = checkedTarget(root.dir, r);
      if (stat.size > FILE_LIMITS.searchFile) continue;
      if (bytes + stat.size > FILE_LIMITS.searchBytes) {
        state.truncated = true;
        break;
      }
      bytes += stat.size;
      text = (await readBounded(p, FILE_LIMITS.searchFile, true)).text;
      searched++;
    } catch {
      continue;
    }
    let n = 0;
    for (const line of lines(text)) {
      n++;
      if ((n & 255) === 0 && Date.now() > state.end) {
        state.truncated = true;
        break outer;
      }
      const safe = cleanLine(line, clean),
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
