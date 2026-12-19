import { stripVTControlCharacters } from 'node:util';
import { redactSecrets } from './driveSync';
import { isPrivateStreamLine } from './streamPrivacy';
import { sensitiveFieldName } from './projectReadonlyPaths';

export type Clean = (s: string) => string;
const longLine = 512 * 1024;
export function publicText(raw: string, clean: Clean = redactSecrets): string {
  // Ordinary source (including '/mcp/duet', URL-like literals and slashes) is not a host path.
  // The engine additionally removes known exact private roots, not arbitrary route-shaped text.
  // Every record (file lines, matches, paths, Git log subjects/decorations and status lines)
  // also loses credential-field values and URL userinfo that the shared patterns do not know.
  return redactUserinfo(redactAssignments(clean(stripVTControlCharacters(raw)))).replace(
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    ''
  );
}

const fieldWords = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
/** Field names whose values are credentials: credential(s), auth, pwd, passphrase, ... */
export function sensitiveKey(name: string) {
  if (sensitiveFieldName(name)) return true;
  const words = fieldWords(name);
  return (
    words.some((w) => /^(?:pwd|passphrase|auth|authorization|apikeys?|credential\w*)$/.test(w)) ||
    /(?:^|_)(?:client_secret|session_key|auth_token|connection_string)(?:_|$)/.test(words.join('_'))
  );
}
const isIdent = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46;
const valueStop = /[\s,;(){}[\]<>"'\x60]/;
// End of a value starting at `v`: a quoted string (an unterminated one runs to the end of the
// record), a balanced {...}/[...] group (unbalanced: to the end), or a bare token.
function valueEnd(line: string, v: number) {
  const c = line[v];
  if (c === '"' || c === "'" || c === '\x60') {
    for (let i = v + 1; i < line.length; i++) {
      if (line[i] === '\\') i++;
      else if (line[i] === c) return i + 1;
    }
    return line.length;
  }
  if (c === '{' || c === '[') {
    let depth = 0,
      quote = '';
    for (let i = v; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (ch === '\\') i++;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{' || ch === '[') depth++;
      else if ((ch === '}' || ch === ']') && --depth === 0) return i + 1;
    }
    return line.length;
  }
  let i = v;
  while (i < line.length && !valueStop.test(line[i])) i++;
  return i;
}
/**
 * Redacts the value of every credential-named field anywhere in a record: `"credentials": {...}`,
 * `pwd=...`, `auth: ...`, `client_secret = '...'`. Linear scan (bounded look-back), no regex
 * backtracking over untrusted text; comparisons, arrows, '::' and '://' are not assignments.
 */
export function redactAssignments(line: string): string {
  let out = '',
    last = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch !== ':' && ch !== '=') continue;
    const prev = line[i - 1],
      next = line[i + 1];
    if (ch === '=' && (next === '=' || next === '>' || prev === '=' || prev === '!' || prev === '<' || prev === '>'))
      continue;
    if (ch === ':' && (next === ':' || prev === ':' || (next === '/' && line[i + 2] === '/'))) continue;
    let k = i - 1;
    while (k >= last && (line[k] === ' ' || line[k] === '\t')) k--;
    const quote = k >= last && (line[k] === '"' || line[k] === "'") ? line[k--] : '';
    const keyEnd = k + 1;
    while (k >= last && keyEnd - k <= 96 && isIdent(line.charCodeAt(k))) k--;
    if (k + 1 === keyEnd || (k >= last && isIdent(line.charCodeAt(k)))) continue;
    if (quote && line[k] !== quote) continue;
    if (!sensitiveKey(line.slice(k + 1, keyEnd))) continue;
    let v = i + 1;
    while (v < line.length && (line[v] === ' ' || line[v] === '\t')) v++;
    if (v >= line.length) continue;
    const end = valueEnd(line, v);
    if (end === v) continue;
    out += line.slice(last, v) + '[REDACTED]';
    last = end;
    i = end - 1;
  }
  return last ? out + line.slice(last) : line;
}
/** user:password@ (or a bare token@) in a URL of any scheme: postgres://, redis://, git+https://. */
export const redactUserinfo = (s: string) =>
  s.replace(/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#@"'\x60<>]{1,512}@/gi, '$1[REDACTED]@');
export function clipBytes(s: string, cap: number): string {
  if (Buffer.byteLength(s) <= cap) return s;
  const raw = Buffer.from(s);
  let end = Math.max(0, cap);
  while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
  const prefix = raw.subarray(0, end).toString();
  const bracket = prefix.lastIndexOf('[');
  if (
    bracket >= 0 &&
    !prefix.slice(bracket).includes(']') &&
    ['[REDACTED', '[REDACTED PRIVATE KEY]', '[OMITTED]'].some((m) => m.startsWith(prefix.slice(bracket)))
  )
    return prefix.slice(0, bracket);
  if (bracket >= 0 && /^\[REDACTED[^\]]*$/.test(prefix.slice(bracket))) return prefix.slice(0, bracket);
  return prefix;
}
function* rawLines(text: string) {
  let i = 0;
  while (i < text.length) {
    const j = text.indexOf('\n', i),
      end = j < 0 ? text.length : j;
    yield text.slice(i, end > i && text[end - 1] === '\r' ? end - 1 : end);
    i = end + 1;
  }
}
type Block =
  | { kind: 'pem' | 'role'; end: RegExp }
  | { kind: 'quote'; end: string }
  | { kind: 'indent'; spaces: number }
  | { kind: 'bracket'; depth: number };
// Net {[ minus }] outside quotes, starting from `depth`.
function bracketDepth(text: string, depth = 0) {
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
  }
  return depth;
}
type VisibleLine = { text: string; searchable: boolean; tooLong?: boolean };
const withheld: VisibleLine = { text: '', searchable: false };
const marker = (text: string): VisibleLine => ({ text, searchable: false });
const pemStart = /^-----BEGIN ([A-Z0-9 ]{0,80}PRIVATE KEY)-----/i;
const roleStart =
  /^<(system-reminder|thinking|analysis|developer(?:_message)?|system(?:_message)?)(?:[ \t][^<>]{0,1024})?>/i;
const field = /^(?:(?:export\s+)?(?:const|let|var)\s+)?["']?([A-Za-z0-9_.-]{1,96})["']?\s*[:=]\s*(.*)$/;
function unescaped(s: string, needle: string) {
  let escaped = false;
  for (const ch of s) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === needle) return true;
    escaped = ch === '\\';
  }
  return false;
}
export function* redactedLines(text: string, clean: Clean): Generator<VisibleLine> {
  let block: Block | undefined;
  for (const raw of rawLines(text)) {
    const value = stripVTControlCharacters(raw).trimStart();
    const indent = stripVTControlCharacters(raw).length - value.length;
    if (block) {
      if (block.kind === 'indent') {
        if (!value || indent > block.spaces) {
          yield withheld;
          continue;
        }
        block = undefined; // first non-indented line is ordinary input again
      } else if (block.kind === 'bracket') {
        block.depth = bracketDepth(value, block.depth);
        if (block.depth <= 0) block = undefined;
        yield withheld;
        continue;
      } else {
        if (block.kind === 'quote' ? unescaped(value, block.end) : block.end.test(value)) block = undefined;
        yield withheld;
        continue;
      }
    }
    const m = raw.length <= longLine ? field.exec(value) : null;
    const credential = m && sensitiveKey(m[1]) ? m[2].trim() : undefined;
    // Only a physical delimiter line or a recognized credential field begins a block. Regex
    // source/comments mentioning these strings as examples are not parsed as private records.
    const p =
      pemStart.exec(value) ??
      (credential === undefined ? null : pemStart.exec(credential.replace(/^["'\x60]/, '')));
    if (p) {
      const end = new RegExp('-----END ' + p[1] + '-----', 'i'); // p[1] is restricted above to letters/digits/spaces
      if (!end.test(value)) block = { kind: 'pem', end };
      yield marker('[REDACTED PRIVATE KEY]');
    } else {
      const r = roleStart.exec(value);
      if (r) {
        const end = new RegExp('</' + r[1] + '\\s*>', 'i');
        if (!end.test(value)) block = { kind: 'role', end };
        yield marker('[OMITTED]');
      } else if (
        credential !== undefined &&
        (!credential || /^[|>](?:[1-9][+-]?|[+-][1-9]?)?\s*(?:#.*)?$/.test(credential))
      ) {
        block = { kind: 'indent', spaces: indent };
        yield marker('[REDACTED]');
      } else if (
        credential !== undefined &&
        /^["'\x60]/.test(credential) &&
        !unescaped(credential.slice(1), credential[0])
      ) {
        block = { kind: 'quote', end: credential[0] };
        yield marker('[REDACTED]');
      } else if (credential !== undefined && /^[{[]/.test(credential) && bracketDepth(credential) > 0) {
        // A multi-line credentials object/array is withheld until its brackets close.
        block = { kind: 'bracket', depth: bracketDepth(credential) };
        yield marker('[REDACTED]');
      } else if (raw.length > longLine) {
        yield { ...marker('[OMITTED]'), tooLong: true };
      } else if (isPrivateStreamLine(raw)) {
        yield marker('[OMITTED]');
      } else {
        yield { text: publicText(raw, clean), searchable: true };
      }
    }
  }
}

export function withPrivatePaths(clean: Clean, paths: readonly string[]): Clean {
  const prefixes = new Set<string>();
  for (const p of paths) {
    if (typeof p !== 'string' || p.length < 4 || !/^(?:[A-Z]:[\\/]|\/)/i.test(p)) continue;
    for (const spelling of [p, p.replace(/\\/g, '/'), p.replace(/\\/g, '\\\\')])
      prefixes.add(spelling.replace(/[.*+?^$()[\]{}|\\]/g, '\\$&'));
  }
  if (!prefixes.size) return clean;
  const exact = new RegExp(
    '(?:' + [...prefixes].sort((a, b) => b.length - a.length).join('|') + ')(?=$|[\\\\/\\s"\'.,:)])',
    process.platform === 'win32' ? 'gi' : 'g'
  );
  return (text) => clean(text).replace(exact, '[LOCAL PATH]');
}
