import { stripVTControlCharacters } from 'node:util';
import { redactSecrets } from './driveSync';

export type CleanText = (value: string) => string;
const privateTag =
  /<\/?(system-reminder|thinking|analysis|developer(?:_message)?|system(?:_message)?)\b[^>]*>/gi;
const privatePrefix =
  /^(?:\[(?:thought|thinking|reasoning|analysis|debug|trace|system-reminder)(?:[: ][^\]]*)?\]|(?:DEBUG|TRACE)(?:[\s:]|$)|(?:system|developer)\s+(?:prompt|message|instructions)\s*:)/i;

/** A protocol marker is not public commentary. Never turn private events into UI text. */
export function isPrivateStreamLine(value: string): boolean {
  const text = stripVTControlCharacters(value)
    .trim()
    .replace(/^\[(?:say|progress|stderr|error|tool_error)\]\s*/i, '');
  return privatePrefix.test(text);
}

/** Only call for fields which the provider deliberately exposes as user-facing text. */
export function publicCliText(value: unknown, clean: CleanText = redactSecrets): string {
  if (typeof value !== 'string') return '';
  let text = stripVTControlCharacters(value).replace(/\x00/g, '').trim();
  if (isPrivateStreamLine(text)) return '';
  // Provider wrappers are not part of the public text channel. Ordinary prose in
  // app fields uses redactSecrets instead; mentioning "<analysis>" need not hide a report.
  text = text.replace(
    /<(system-reminder|thinking|analysis|developer(?:_message)?|system(?:_message)?)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
    ''
  );
  return clean(text).trim();
}

/** A fallback for text-mode CLI output, not a parser for untyped provider/debug objects. */
export function cliPlainTextGate(clean: CleanText = redactSecrets) {
  let concealed: string | undefined;
  return (value: string): string => {
    const text = stripVTControlCharacters(value).trim();
    // A record that opens a private block can span multiple plain lines or chunks.
    for (const token of text.matchAll(privateTag)) {
      const tag = token[1].toLowerCase();
      if (token[0].startsWith('</')) {
        if (concealed === tag) concealed = undefined;
      } else if (!concealed) {
        concealed = tag;
      }
      // Whether open, closed, or both, do not project the line carrying the boundary.
    }
    if (
      concealed ||
      /<\/?(?:system-reminder|thinking|analysis|developer(?:_message)?|system(?:_message)?)\b/i.test(text)
    )
      return '';
    if (
      !text ||
      isPrivateStreamLine(text) ||
      /^(?:[{}]|\[\s*(?:[{["\]]|$)|\]\s*$|"[^"]+"\s*:|at\s+\S+\s*\(|\w+\s*=|env\s|headers?\s*:)/i.test(text)
    )
      return '';
    return clean(text).trim();
  };
}

export function clipVisible(value: string, limit: number): string {
  if (value.length <= limit) return value;
  // Do not emit half a UTF-16 surrogate or half of the redaction marker on a label.
  const clipped = value
    .slice(0, limit - 1)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
  const open = clipped.lastIndexOf('[');
  const partialMarker = open >= 0 && '[REDACTED]'.startsWith(clipped.slice(open));
  return (partialMarker ? clipped.slice(0, open).trimEnd() : clipped) + '…';
}
