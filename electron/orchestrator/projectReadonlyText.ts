import { stripVTControlCharacters } from 'node:util';
import { redactSecrets } from './driveSync';
import { sensitiveFieldName } from './projectReadonlyPaths';

export type Clean = (s: string) => string;
// The shared secret patterns backtrack quadratically over one long identifier-like run (a 100K
// "tokentoken..." line took ~0.7 s on the Electron main thread). Such runs are blobs, not code.
const MAX_RUN = 1024;
export function hasLongRun(s: string, max = MAX_RUN) {
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45) {
      if (++run > max) return true;
    } else run = 0;
  }
  return false;
}
export function publicText(raw: string, clean: Clean = redactSecrets, toml = false): string {
  if (hasLongRun(raw)) return '[OMITTED]';
  // Ordinary source (including '/mcp/duet', URL-like literals and slashes) is not a host path.
  // The engine additionally removes known exact private roots, not arbitrary route-shaped text.
  // Every record (file lines, matches, paths, Git log subjects/decorations and status lines)
  // also loses credential-field values and URL userinfo that the shared patterns do not know.
  const record = stripVTControlCharacters(raw);
  if ((record.includes('\\"') || record.includes("\\'")) && (record.match(/[A-Za-z_][\w.-]*/g) ?? []).some(sensitiveKey)) return '[REDACTED]';
  return clean(scanAssignments(redactUriCredentials(redactAuthorization(record)), toml).text).replace(
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    ''
  );
}

// An authorization scheme is not the whole header value. Consume the entire record when its
// boundary is not structurally known, before a generic assignment scanner can split it.
export const authHeader = /\b(?:proxy[-_])?authorization["']?[ \t]*[:=][ \t]*/i;
function redactAuthorization(s: string): string {
  const header = authHeader.exec(s);
  return header ? s.slice(0, header.index + header[0].length) + '[REDACTED]' : s;
}
/** Git subjects/decorations are prose, not config syntax. Never infer the end of an ambiguous
 * credential expression. Preserve the trusted object ID so the commit remains identifiable. */
export function publicGitRecord(record: string, clean: Clean): string {
  const m = /^([a-f0-9]{7,64}) (.*)$/u.exec(stripVTControlCharacters(record));
  if (!m) return '[OMITTED]';
  const body = m[2];
  if (hasLongRun(body) || authHeader.test(body) || /\b(?:Bearer|Basic|Digest|Negotiate)\s+\S/i.test(body) ||
      (body.match(/[a-z0-9_.-]+/gi) ?? []).some(sensitiveKey))
    return m[1] + ' [OMITTED]';
  return publicText(record, clean);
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
const OPENERS = '([{',
  CLOSERS = ')]}';
/** A credential value that is still open at the end of the record (continues on next lines). */
type Group = { closers:string[]; delimiter:string; comment:boolean; invalid:boolean };
const group = (): Group => ({closers:[],delimiter:'',comment:false,invalid:false});
export type OpenValue = { quote: string; literal?: boolean } | { group: Group };
const valueStop = /[\s,;(){}[\]<>"'\x60]/;
// End of a value starting at `v`: a quoted string (an unterminated one runs to the end of the
// record and stays open), a balanced bracket group (unbalanced: to the end, open), or plain text.
function tripleAt(line: string, at: number): { delimiter: string; after: number } | undefined {
  // Python permits a string prefix; TOML and dotenv examples usually start at the quotes.
  const m = /^(?:br|rb|fr|rf|tr|rt|[brfut])?("""|''')/i.exec(line.slice(at, at + 5));
  return m ? { delimiter: m[1], after: at + m[0].length } : undefined;
}
function quoteEnd(line: string, start: number, delimiter: string, literal = false) {
  for (let i = start; i < line.length; i++) {
    if (!literal && line[i] === '\\') i++;
    else if (line.startsWith(delimiter, i)) return i + delimiter.length;
  }
  return undefined;
}
function valueEnd(line: string, v: number, toml: boolean): { end: number; open?: OpenValue } {
  const triple = tripleAt(line, v);
  if (triple) {
    const literal = toml && triple.delimiter === "'''";
    const end = quoteEnd(line, triple.after, triple.delimiter, literal);
    return end !== undefined ? { end } : { end: line.length, open: { quote:triple.delimiter, literal } };
  }
  const c = line[v];
  if (c === '"' || c === "'" || c === '\x60') {
    for (let i = v + 1; i < line.length; i++) {
      if (line[i] === '\\') i++;
      else if (line[i] === c) return { end: i + 1 };
    }
    return { end: line.length, open: { quote: c } };
  }
  if (c === '{' || c === '[') {
    const g=group(), end=scanGroup(line,v,g,true);
    return end===undefined ? {end:line.length,open:{group:g}} : {end};
  }
  let i = v;
  while (i < line.length && !valueStop.test(line[i])) i++;
  return { end: i };
}
/**
 * Redacts the value of every credential-named field anywhere in a record: `"credentials": {...}`,
 * `pwd=...`, `auth: ...`, `client_secret = '...'`. Linear scan (bounded look-back), no regex
 * backtracking over untrusted text; comparisons, arrows, '::' and '://' are not assignments.
 */
export function redactAssignments(line: string): string {
  return scanAssignments(line).text;
}
/** As redactAssignments, and reports a credential value left open at the end of the record. */
export function scanAssignments(line: string, toml = false): { text: string; open?: OpenValue } {
  let out = '',
    last = 0,
    open: OpenValue | undefined;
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
    // Literal mapping-key assignment (settings["api_key"] = ...).
    const subscript = ch === '=' && line[k] === ']';
    if (subscript) { k--; while (k >= last && (line[k] === ' ' || line[k] === '\t')) k--; }
    const quote = k >= last && (line[k] === '"' || line[k] === "'") ? line[k--] : '';
    const keyEnd = k + 1;
    while (k >= last && keyEnd - k <= 96 && isIdent(line.charCodeAt(k))) k--;
    if (k + 1 === keyEnd || (k >= last && isIdent(line.charCodeAt(k)))) continue;
    if (quote && line[k] !== quote) continue;
    if (subscript) {
      let left = k - 1;
      while (left >= last && (line[left] === ' ' || line[left] === '\t')) left--;
      if (!quote || line[left] !== '[') continue;
    }
    if (!sensitiveKey(line.slice(k + 1, keyEnd))) continue;
    let v = i + 1;
    while (v < line.length && (line[v] === ' ' || line[v] === '\t')) v++;
    if (v >= line.length) continue;
    if (ch === ':') {
      // Common Python scalar annotations are not the value of the field.
      const annotation = /^(?:str|bytes)[ \t]*=[ \t]*/.exec(line.slice(v, v + 96));
      if (annotation && tripleAt(line, v + annotation[0].length)) v += annotation[0].length;
    }
    const value = valueEnd(line, v, toml);
    if (value.end === v) continue;
    out += line.slice(last, v) + '[REDACTED]';
    last = value.end;
    open = value.open;
    i = value.end - 1;
  }
  return { text: last ? out + line.slice(last) : line, open };
}
function sensitiveQueryKey(name: string) {
  try {
    name = decodeURIComponent(name.replace(/\+/g, ' '));
  } catch {
    // Check the raw name if decoding fails.
  }
  return sensitiveKey(name) || /^(?:key|sig|signature|x-amz-signature|x-goog-signature)$/i.test(name);
}

/** Redacts URI credentials before any other sanitizer can split them. */
export const redactUriCredentials = (s: string) =>
  s.replace(/\b([a-z][a-z0-9+.-]{0,62}:\/\/)([^\s/?#"\x60<>]*)([^\s?#"\x60<>]*)(?:\?([^\s#"\x60<>]*))?/gi,
    (_all, scheme: string, authority: string, pathname: string, query?: string) => {
      const at = authority.lastIndexOf('@');
      const host = at < 0 ? authority : '[REDACTED]' + authority.slice(at);
      const params = query?.split('&').map((param) => {
        const eq = param.indexOf('=');
        return eq > 0 && sensitiveQueryKey(param.slice(0, eq)) ? param.slice(0, eq + 1) + '[REDACTED]' : param;
      });
      return scheme + host + pathname + (params ? '?' + params.join('&') : '');
  });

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
export function* rawLines(text: string) {
  let i = 0;
  while (i < text.length) {
    const j = text.indexOf('\n', i),
      end = j < 0 ? text.length : j;
    yield text.slice(i, end > i && text[end - 1] === '\r' ? end - 1 : end);
    i = end + 1;
  }
}
// Keep lexical state across physical lines. Comment or literal brackets cannot close/open
// the surrounding field. Mismatches and excess depth never manufacture a safe suffix.
function scanGroup(s:string, i:number, g:Group, stop=false):number|undefined {
  if (g.invalid) return;
  while (i<s.length) {
    if (g.comment) {
      const e=s.indexOf('*/',i);
      if (e<0) return;
      g.comment=false; i=e+2; continue;
    }
    if (g.delimiter) {
      const e=quoteEnd(s,i,g.delimiter);
      if (e===undefined) return;
      g.delimiter=''; i=e; continue;
    }
    const c=s[i];
    if (c==='#' || s.startsWith('//',i)) return;
    if (s.startsWith('/*',i)) {g.comment=true;i+=2;continue;}
    if (c==='"' || c==="'" || c==='\x60') {
      g.delimiter=c!=='\x60' && s.startsWith(c.repeat(3),i)?c.repeat(3):c;
      i+=g.delimiter.length;continue;
    }
    i++;
    if (OPENERS.includes(c)) {
      if (g.closers.length>=512) {g.invalid=true;return;}
      g.closers.push(CLOSERS[OPENERS.indexOf(c)]);
    } else if (CLOSERS.includes(c)) {
      if (!stop && !g.closers.length) continue;
      if (g.closers.pop()!==c) {g.invalid=true;return;}
      if (stop && !g.closers.length) return i;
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
