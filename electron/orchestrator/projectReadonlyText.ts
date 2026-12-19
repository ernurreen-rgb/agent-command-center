import { stripVTControlCharacters } from 'node:util';
import { redactSecrets } from './driveSync';
import { isPrivateStreamLine } from './streamPrivacy';
import { sensitiveFieldName } from './projectReadonlyPaths';

export type Clean = (s: string) => string;
const longLine = 512 * 1024;
export function publicText(raw: string, clean: Clean = redactSecrets): string {
  // Ordinary source (including '/mcp/duet', URL-like literals and slashes) is not a host path.
  // The engine additionally removes known exact private roots, not arbitrary route-shaped text.
  return clean(stripVTControlCharacters(raw)).replace(
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    ''
  );
}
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
  | { kind: 'indent'; spaces: number };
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
      } else {
        if (block.kind === 'quote' ? unescaped(value, block.end) : block.end.test(value)) block = undefined;
        yield withheld;
        continue;
      }
    }
    const m = raw.length <= longLine ? field.exec(value) : null;
    const credential = m && sensitiveFieldName(m[1]) ? m[2].trim() : undefined;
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
