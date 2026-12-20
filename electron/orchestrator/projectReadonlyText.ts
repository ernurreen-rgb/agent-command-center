import { stripVTControlCharacters } from 'node:util';
import {
  assignmentGate, discoveryText, hasBlockEvidence, literalKeyEvidence, scalarAssignmentEvidence, type BlockRun,
} from './readonlyPrivacyEvidence';
import { containsPrivateName, statementGuard } from './projectReadonlyStatements';
import { maskJson, type JsonMask } from './projectReadonlyJson';
import { redactSecrets } from './driveSync';
import { isPrivateStreamLine } from './streamPrivacy';
import { sensitiveFieldName } from './projectReadonlyPaths';

export type Clean = (s: string) => string;
const longLine = 512 * 1024;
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
  if ((record.includes('\\"') || record.includes("\\'")) && containsPrivateName(record,sensitiveKey)) return '[REDACTED]';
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
// Avoid changing the existing API role fields ('name' and 'key') in audit or
// Git output. These additional aliases apply only to file content.
export function privateFileField(s: string): boolean {
  const decoded=discoveryText(s).trim();
  return sensitiveKey(decoded) || /^(?:key|private|passphrases?|privatekeys?)$/i.test(decoded);
}
const isIdent = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46;
const OPENERS = '([{',
  CLOSERS = ')]}';
/** A credential value that is still open at the end of the record (continues on next lines). */
type Group = { closers:string[]; delimiter:string; comment:boolean; invalid:boolean };
const group = (): Group => ({closers:[],delimiter:'',comment:false,invalid:false});
export type OpenValue = { quote: string; literal?: boolean } | { group: Group };
// `) {` or `=> {` at the end opens a code body (a function named `auth`), not a value.
function opensCodeBody(s: string) {
  let e = s.length;
  while (e > 0 && /\s/.test(s[e - 1])) e--;
  if (s[e - 1] !== '{') return false;
  e--;
  while (e > 0 && /\s/.test(s[e - 1])) e--;
  return s[e - 1] === ')' || (s[e - 1] === '>' && s[e - 2] === '=');
}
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
// A Python annotation and RHS form one logical statement. Do not guess where a type ends
// (Final, unions, forward references, etc.) or treat an individual literal as the whole RHS.
// Start at the sensitive name's separator, then consume complete physical lines until all
// nested delimiters, quotes and explicit continuations close. Never evaluate Python source.
type PyKind = 'statement' | 'argument' | 'dict';
type PythonValue = { recoverIndent?: number; indent: number; kind: PyKind; closers: string[]; quote: string; uncertain: boolean };
type PythonStart = { key: number; rhs: number; kind: PyKind };
type PyFrame = { close: string; literalGroup: boolean; tuple?: boolean };
type PyPrefix = { quote: string; closers: PyFrame[]; keyPosition?: boolean; literal?: { name?: string; at: number };
  subscript?: boolean; uncertain: boolean };
const privatePythonName = (s: string) => s.toLowerCase() === 'key' || sensitiveKey(s);

// Decode only bounded, unambiguous string-key spellings. Unknown/named escapes or a
// multiline literal are private candidates, never evidence that a key is public.
function pythonKey(raw: string): string | undefined {
  if (raw.length > 256) return;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\') { out += raw[i]; continue; }
    const c = raw[++i], digits = c === 'x' ? 2 : c === 'u' ? 4 : c === 'U' ? 8 : 0;
    if (digits) {
      const hex = raw.slice(i + 1, i + 1 + digits);
      if (hex.length !== digits || !/^[0-9a-f]+$/i.test(hex)) return;
      const point = parseInt(hex, 16);
      if (point > 0x10ffff) return;
      out += String.fromCodePoint(point); i += digits;
    } else if (/[0-7]/.test(c ?? '')) {
      const octal = /^[0-7]{1,3}/.exec(raw.slice(i, i + 3))![0];
      out += String.fromCharCode(parseInt(octal, 8)); i += octal.length - 1;
    } else return;
  }
  return out;
}
// A small prefix lexer shared across physical lines (no evaluation). Remember just the
// delimiters and adjacent literal-key tokens. A newline in a call is not a value boundary.
function pythonValueStart(line: string, p: PyPrefix, offset: number): PythonStart | undefined {
  let i = offset, opened: number | undefined;
  const skip = (j: number) => { while (line[j] === ' ' || line[j] === '\t') j++; return j; };
  while (i < line.length) {
    if (p.quote) {
      const end = quoteEnd(line, i, p.quote);
      if (end === undefined) return;
      const name = opened === undefined ? undefined : pythonKey(line.slice(i, end - p.quote.length));
      const previous = p.literal;
      const joined = previous ? (previous.name !== undefined && name !== undefined ? previous.name + name : undefined) : name;
      p.literal = {name:joined && joined.length > 256 ? undefined : joined, at:previous?.at ?? opened ?? offset};
      p.quote = ''; opened = undefined; i = end; continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '\\' && i + 1 === line.length) return;
    if (ch === '"' || ch === "'") {
      p.keyPosition = false;
      opened = i; p.quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch; i += p.quote.length; continue;
    }
    const literal = p.literal, subscript = p.subscript, keyPosition = p.keyPosition;
    const frame = p.closers.at(-1);
    p.keyPosition = false;
    p.literal = undefined; p.subscript = undefined;
    const privateLiteral = literal && (literal.name === undefined || privatePythonName(literal.name));
    // A slice colon leaves the ambient subscript (and enclosing call) open.
    if (privateLiteral && ch === ':' && line[i+1] !== '=' && (frame?.close === '}' || p.uncertain)) return {key:literal.at, rhs:i+1, kind:'dict'};
    // A comma creates a compound key, even for a one-element tuple. Do not base
    // disclosure on the final element alone; an arbitrary component may name a secret.
    if (ch === ',' && frame && (frame.close === ')' || frame.close === ']')) frame.tuple = true;
    if (OPENERS.includes(ch)) {
      const literalGroup = ch === '(' && keyPosition === true;
      if (frame && !literalGroup) frame.literalGroup = false;
      p.keyPosition = ch === '{' || ch === '[' || literalGroup;
      if (p.closers.length >= 512) p.uncertain = true;
      else p.closers.push({close:CLOSERS[OPENERS.indexOf(ch)], literalGroup});
      i++; continue;
    }
    if (CLOSERS.includes(ch)) {
      if (p.closers.pop()?.close !== ch) p.uncertain = true;
      else if (ch === ')' && frame?.tuple) p.literal = {name:undefined, at:literal?.at ?? i};
      else if (ch === ')' && frame?.literalGroup) p.literal = literal;
      if (ch === ']') p.subscript = !!privateLiteral || !!frame?.tuple;
      i++; continue;
    }
    const key = i;
    let sensitive = subscript === true, j = i;
    if (/[a-z_]/i.test(ch)) {
      j++;
      while (j < line.length && /\w/.test(line[j])) j++;
      const word = line.slice(i,j);
      if (/^(?:br|rb|fr|rf|tr|rt|[brfut])$/i.test(word) && /["']/.test(line[j] ?? ' ')) {
        // A prefixed adjacent literal may have different decoding rules. Preserve its
        // classification conservatively instead of silently dropping the earlier fragment.
        p.literal = { at:literal?.at ?? key, name:undefined };
      } else if (frame) frame.literalGroup = false;
      sensitive = privatePythonName(word);
      i = j;
    } else {
      if (frame) frame.literalGroup = false;
      p.keyPosition = ch === ',' && frame?.close === '}';
      i++;
    }
    if (!sensitive) continue;
    j = skip(j);
    const op = line[j];
    if ((op === '=' && !['=', '>'].includes(line[j+1])) || (op === ':' && line[j+1] !== ':' && (frame?.close !== ']' || p.uncertain)) ||
        (op === '\\' && j+1 === line.length)) {
      const kind = frame?.close === ')' || p.uncertain ? 'argument' : 'statement';
      return {key, rhs:op === '\\' ? j : j+1, kind};
    }
  }
  // A complete standalone literal (or set/list member) is not an indefinitely pending key.
  if (!p.closers.length && !p.uncertain) { p.literal = undefined; p.subscript = undefined; p.keyPosition = false; }
}
// Return the first safe suffix, or undefined if the logical value continues. A dictionary
// already supplies an outer grouping: a newline alone never ends its value.
function finishPythonValue(s: string, i: number, state: PythonValue): number | undefined {
  if (state.uncertain) return;
  while (i < s.length) {
    if (state.quote) {
      const end = quoteEnd(s, i, state.quote);
      if (end === undefined) return;
      if (state.kind === 'argument' && state.quote.length === 3 && !state.closers.length &&
          !s.slice(end).trim()) state.recoverIndent = state.indent;
      state.quote = '';
      i = end;
      continue;
    }
    const ch = s[i++];
    if (ch === '#') break;
    if (state.kind !== 'statement' && state.closers.length === 0) {
      if (ch === ',' || ch === (state.kind === 'dict' ? '}' : ')')) return i - 1;
      // An ungrouped lambda can use commas in its parameter list. An unmatched
      // closer is similarly ambiguous. Withhold rather than guess a boundary.
      if (CLOSERS.includes(ch) || (ch === 'l' && s.startsWith('lambda', i - 1) &&
          !/\w/.test(s[i - 2] ?? '') && !/\w/.test(s[i + 5] ?? ''))) {
        state.uncertain = true;
        return;
      }
    }
    if (ch === '"' || ch === "'") {
      const triple = s[i] === ch && s[i + 1] === ch;
      state.quote = triple ? ch.repeat(3) : ch;
      if (triple) i += 2;
    } else if (OPENERS.includes(ch)) {
      if (state.closers.length === 512) { state.uncertain = true; return; }
      state.closers.push(CLOSERS[OPENERS.indexOf(ch)]);
    } else if (CLOSERS.includes(ch) && state.closers.length) {
      if (state.closers.pop() !== ch) { state.uncertain = true; return; }
    } else if (ch === '\\' && i === s.length) return;
  }
  return state.kind === 'statement' && !state.quote && !state.closers.length ? s.length : undefined;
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

const envAssignment = /(?:^|[\s;])(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*=/g;
export const hasPrivateAssignment = (v: string) => {
  for (const m of v.matchAll(envAssignment)) if (sensitiveKey(m[1])) return true;
  return false;
};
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
type Block =
  | { kind: 'pem' | 'role'; end: RegExp }
  | { kind: 'quote'; end: string; literal?: boolean }
  | { kind: 'indent'; spaces: number }
  | { kind: 'bracket'; group:Group };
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
function openGroup(s:string):Block|undefined {
  const g=group(); scanGroup(s,0,g);
  if (g.invalid || g.closers.length || g.delimiter || g.comment) return {kind:'bracket',group:g};
}
const openBlock = (open: OpenValue): Block =>
  'quote' in open ? { kind: 'quote', end: open.quote, literal:open.literal } : { kind: 'bracket', group:open.group };
type VisibleLine = { text: string; searchable: boolean; tooLong?: boolean; withheldReason?: 'invalid_json' | 'scan_limit' | 'structured_withheld' };
const withheld: VisibleLine = { text: '', searchable: false };
const marker = (text: string): VisibleLine => ({ text, searchable: false });
const pemStart = /^-----BEGIN ([A-Z0-9 ]{0,80}PRIVATE KEY)-----/i;
const roleStart =
  /^<(system-reminder|thinking|analysis|developer(?:_message)?|system(?:_message)?)(?:[ \t][^<>]{0,1024})?>/i;
const field = /^(?:export\s+)?(?:(?:const|let|var)\s+)?["']?([A-Za-z0-9_.-]{1,96})["']?\s*[:=]\s*(.*)$/;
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
/** JSON and YAML expose decoded scalar values, not just their source spelling. */
export function privateScalar(v: string, clean: Clean): boolean {
  if (hasLongRun(v) || hasBlockEvidence(v) || scalarAssignmentEvidence(v, privateFileField) ||
      authHeader.test(v) || hasPrivateAssignment(v) || publicText(v, clean) !== v) return true;
  for (const line of rawLines(v))
    if (isPrivateStreamLine(line) || roleStart.test(line.trimStart())) return true;
  return false;
}
export function classifyJson(text: string, clean: Clean, notebook = false): JsonMask {
  // Names and public strings can repeat thousands of times (e.g. lockfiles). Bound this
  // per-document cache; every distinct candidate is still classified before disclosure.
  const known = new Map<string, boolean>();
  const privateString = (v: string) => {
    const cached = known.get(v);
    if (cached !== undefined) return cached;
    const hide = privateScalar(v, clean);
    if (v.length <= 128 && known.size < 1024) known.set(v, hide);
    return hide;
  };
  return maskJson(text, privateFileField, privateString, notebook
    ? s => /\\(?:[uxN]|[0-7])/i.test(s) || literalKeyEvidence(s, privateFileField) || discoveryText(s)!==s
    : undefined);
}
/** Read and search call the same ordered projection. A later layer may withhold
 * additional content, never restore a byte masked earlier. */
export function* redactedLines(
  text: string, clean: Clean, file?: string, partial = false, prepared?: JsonMask, blocks: readonly BlockRun[] = [],
): Generator<VisibleLine> {
  const base=formatRedactedLines(text,clean,file,partial,prepared);
  const raw=rawLines(text);
  const yaml=!!file && /\.ya?ml$/i.test(file);
  const structured=!!file && /\.(?:json|ipynb|ya?ml)$/i.test(file);
  const classify=!structured && file ? assignmentGate(file,privateFileField) : undefined;
  let row=0, j=0;
  for (const safe of base) {
    const line=stripVTControlCharacters(raw.next().value ?? '');
    while(blocks[j]?.to<=row) j++;
    const privateBlock=blocks[j]?.from<=row ? blocks[j].mode : undefined;
    const decision=classify?.(line);
    row++;
    if (safe.withheldReason) { yield safe; continue; }
    if (privateBlock) {
      if (!safe.searchable) { yield safe; continue; }
      yield privateBlock==='key' ? marker('[REDACTED PRIVATE KEY]') :
        privateBlock==='role' ? marker('[OMITTED]') : withheld;
      continue;
    }
    if (yaml && /^\s*#/.test(line) && scalarAssignmentEvidence(line,privateFileField)) {
      yield marker('[REDACTED]'); continue;
    }
    if (!decision?.private || !safe.searchable) { yield safe; continue; }
    if (!decision.first) { yield withheld; continue; }
    const prefix=decision.keep ? line.slice(0,decision.keep) : '';
    // Retain a prefix only if it survived all independent filters.
    yield prefix && safe.text.startsWith(prefix)
      ? { text:prefix+' [REDACTED]', searchable:!!prefix.trim() }
      : marker('[REDACTED]');
  }
}
function* formatRedactedLines(text: string, clean: Clean, file?: string, partial = false, prepared?: JsonMask): Generator<VisibleLine> {
  const base = pythonRedactedLines(text, clean, file, partial, prepared);
  if (!file || /\.(?:json|ipynb|ya?ml)$/i.test(file)) { yield* base; return; }
  const source = rawLines(text), classify = statementGuard(file, /\.py[iw]?$/i.test(file) ? privatePythonName : sensitiveKey);
  for (const safe of base) {
    const record = source.next();
    if (record.done) { yield withheld; continue; }
    const raw = stripVTControlCharacters(record.value);
    const {spans, opaque} = classify(raw);
    if (!safe.searchable) { yield safe; continue; }
    if (opaque) { yield marker('[REDACTED]'); continue; }
    if (!spans.length) { yield safe; continue; }
    // This overlay may remove more, never restore text that the independent privacy filter
    // removed (including local paths, stream blocks, and the Python dict/annotation policy).
    const first=spans[0], last=spans[spans.length-1];
    let result='';
    if (safe.text===raw) {
      let i=0;
      for (const span of spans) {
        result+=raw.slice(i,span.start)+(span.marker?'[REDACTED]':''); i=span.end;
      }
      result+=raw.slice(i);
    } else {
      const prefix=raw.slice(0,first.start), suffix=raw.slice(last.end);
      const beforeKey=raw.slice(0,first.key ?? first.start);
      result=(safe.text.startsWith(prefix)?prefix:safe.text.startsWith(beforeKey)?beforeKey:'')+(spans.some(x=>x.marker)?'[REDACTED]':'')+
        (safe.text.endsWith(suffix)?suffix:'');
    }
    yield {...safe,text:result,searchable:!!result.replaceAll('[REDACTED]','').trim()};
  }
}
function* pythonRedactedLines(text: string, clean: Clean, file?: string, partial = false, prepared?: JsonMask): Generator<VisibleLine> {
  const visible = baseRedactedLines(text, clean, file, partial, prepared);
  if (!file || !/\.py[iw]?$/i.test(file)) { yield* visible; return; }

  // Overlay Python masks on the shared privacy filter; that filter must see *every* raw
  // line too, including openings/closings of PEM and private-stream blocks.
  const source = rawLines(text), prefix: PyPrefix = { quote: '', closers: [], uncertain: false };
  let value: PythonValue | undefined;
  for (const safe of visible) {
    const raw = source.next();
    if (raw.done) { yield withheld; continue; }
    const line = stripVTControlCharacters(raw.value);
    // Keep only prefix/suffix text that also survived the independent shared filter.
    // Statements retain their existing whole-line policy. For dict fields resume at
    // the field separator, so a public neighbour (or a second private key) isn't lost.
    // Documentation may end a call after a closed triple literal without writing ')'.
    // An unseparated, dedented name assignment cannot be part of that literal's value.
    if (value?.recoverIndent !== undefined) {
      if (/^\s*[A-Za-z_]\w*\s*=(?![=>])/.test(line) && line.length - line.trimStart().length <= value.recoverIndent) {
        value = undefined; prefix.closers = [];
      } else if (line.trim()) value.recoverIndent = undefined;
    }
    // A saved key may span physical records; its offset never does. Rebase here,
    // including after unfinished quotes and explicit continuations in the lexer.
    if (prefix.literal) prefix.literal.at = 0;
    let offset = 0, touched = !!value, prefixText = '', suffixText = '';
    let showMarker = false;
    for (;;) {
      if (!value) {
        const start = pythonValueStart(line, prefix, offset);
        if (!start) {
          const suffix = line.slice(offset);
          if (touched && safe.searchable && safe.text.endsWith(suffix)) suffixText = suffix;
          break;
        }
        if (!touched && start.kind === 'dict' && safe.searchable) {
          const before = line.slice(0, start.key);
          if (safe.text.startsWith(before)) prefixText = before;
        }
        touched = showMarker = true;
        value = { indent:line.length - line.trimStart().length, kind: start.kind, closers: [], quote: '', uncertain: false };
        offset = start.rhs;
      }
      const end = finishPythonValue(line, offset, value);
      if (end === undefined) break;
      value = undefined;
      if (end === line.length) break;
      offset = end;
    }
    if (!touched) { yield safe; continue; }
    const text = prefixText + (showMarker ? '[REDACTED]' : '') + suffixText;
    yield { ...safe, text, searchable: !!(prefixText.trim() || suffixText.trim()) };
  }
}
function* baseRedactedLines(text: string, clean: Clean, file?: string, partial = false, prepared?: JsonMask): Generator<VisibleLine> {
  const json = !!file && /\.(?:json|ipynb)$/i.test(file);
  const toml = !!file && /\.toml$/i.test(file);
  if (json || (file && /\.ya?ml$/i.test(file))) {
    let reason: VisibleLine['withheldReason'];
    if (partial || Buffer.byteLength(text) > 2 * 1024 * 1024) reason = 'scan_limit';
    else if (json) {
      const result = prepared ?? classifyJson(text, clean, /\.ipynb$/i.test(file!));
      if ('reason' in result) reason = result.reason;
      else text = result.text;
    } else {
      // YAML is parsed only by the shipped, resource-limited worker. No inline fallback.
      if (!prepared || 'reason' in prepared) reason = 'structured_withheld';
      else text = prepared.text;
    }
    if (reason) {
      if (!text.length) yield { ...withheld, withheldReason:reason };
      for (const _ of rawLines(text)) yield { ...marker('[OMITTED]'), withheldReason:reason };
      return;
    }
    if (json) {
      for (const line of rawLines(text)) {
        if (line.length > longLine) yield { ...marker('[OMITTED]'), tooLong:true };
        else if (hasLongRun(line)) yield marker('[OMITTED]');
        else yield { text:line, searchable:true };
      }
      return;
    }
  }
  let block: Block | undefined;
  for (let raw of rawLines(text)) {
    if (block?.kind === 'quote' && block.end.length === 3) {
      const end = quoteEnd(raw, 0, block.end, block.literal);
      if (end === undefined) { yield withheld; continue; }
      block = undefined;
      // The suffix may contain another assignment; never discard its opening delimiter.
      raw = raw.slice(end);
      if (!raw.trim()) { yield withheld; continue; }
    }
    const stripped = stripVTControlCharacters(raw),
      value = stripped.trimStart();
    const indent = stripped.length - value.length;
    if (block) {
      if (block.kind === 'indent') {
        if (!value || indent > block.spaces) {
          yield withheld;
          continue;
        }
        block = undefined; // first non-indented line is ordinary input again
      } else if (block.kind === 'bracket') {
        const g=block.group;
        if (scanGroup(value,0,g,true)!==undefined || (!g.invalid && !g.closers.length && !g.delimiter && !g.comment)) block=undefined;
        yield withheld;
        continue;
      } else {
        if (block.kind === 'quote' ? unescaped(value, block.end) : block.end.test(value)) block = undefined;
        yield withheld;
        continue;
      }
    }
    // Check open triple strings before a whole-record rule can discard their opener (a
    // Python statement may contain more than one assignment on the same physical line).
    if (stripped.includes('"""') || stripped.includes("'''")) {
      const open = scanAssignments(stripped, toml).open;
      if (open && 'quote' in open && open.quote.length === 3) {
        block = openBlock(open);
        yield marker('[REDACTED]');
        continue;
      }
    }
    // Dotenv-style entries may occur in otherwise public examples. A whole assignment is
    // one value, including spaces, comments and quoted multi-line tails.
    const env = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(?![=>])[ \t]*(.*)$/.exec(value);
    if (env && sensitiveKey(env[1]) && !pemStart.test(env[2].replace(/^["']/, ''))) {
      const val = env[2];
      if (!tripleAt(val, 0) && /^["']/.test(val) && !unescaped(val.slice(1), val[0])) block = {kind:'quote',end:val[0]};
      else if (/^[{[]/.test(val)) block=openGroup(val);
      yield marker('[REDACTED]');
      continue;
    }
    const m = raw.length <= longLine ? field.exec(value) : null;
    let credential = m && sensitiveKey(m[1]) ? m[2].trim() : undefined;
    if (m && credential !== undefined) {
      // `auth == x`, `auth => x`, `auth::x` and `auth://` are comparisons, arrows and paths.
      const head = value.slice(0, value.length - m[2].length).trimEnd(),
        sep = head[head.length - 1];
      if ((sep === '=' && /^[=>]/.test(m[2])) || (sep === ':' && /^(?::|\/\/)/.test(m[2]))) credential = undefined;
    }
    // A credential value that opens inside a line (`config = { credentials: {`) continues on the
    // following lines: withhold them until it closes, also when this line itself is omitted.
    const continueOpen = () => {
      const open = scanAssignments(stripped, toml).open;
      if (open) block = openBlock(open);
    };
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
      } else if (credential !== undefined && tripleAt(credential, 0)) {
        yield marker('[REDACTED]');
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
      } else if (credential !== undefined && /^[{[]/.test(credential) && (block=openGroup(credential))) {
        // A multi-line credentials object/array is withheld until its brackets close.
        yield marker('[REDACTED]');
      } else if (m && credential !== undefined && !/^["'\x60{[]/.test(credential)) {
        // A plain (unquoted) value runs to the end of the line: YAML/INI/env scalars hold spaces
        // and commas. Unclosed brackets keep it open; otherwise more-indented lines continue it
        // (YAML plain multi-line scalar). A code body (`auth = (req) => {`) is not withheld.
        const opened = openGroup(credential);
        if (opened && !opensCodeBody(credential)) block = opened;
        else if (!opened && !/[,;]\s*$/.test(credential)) block = { kind: 'indent', spaces: indent };
        const keep = stripped.slice(0, indent + value.length - m[2].length);
        yield { text: publicText(keep, clean) + '[REDACTED]', searchable: true };
      } else if (raw.length > longLine) {
        continueOpen();
        yield { ...marker('[OMITTED]'), tooLong: true };
      } else if (isPrivateStreamLine(raw) || hasLongRun(raw)) {
        continueOpen();
        yield marker('[OMITTED]');
      } else {
        continueOpen();
        yield { text: publicText(raw, clean, toml), searchable: true };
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
