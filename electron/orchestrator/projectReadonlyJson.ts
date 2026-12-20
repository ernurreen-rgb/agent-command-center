// JSON.parse is the grammar authority. The scanner only locates source spans in *validated*
// JSON; it never reserializes JS objects (which would lose duplicate keys and source offsets).
type Span = { start: number; end: number; hide: boolean; payload: boolean };
type Frame = { span?: Span; source?: Span; joined?:boolean; fields: Span[]; named: boolean; secret: boolean };
export type JsonMask = { text: string } | { reason: 'invalid_json' | 'structured_withheld' };
export function maskJson(
  source: string, sensitive: (name: string) => boolean, privateText: (value: string) => boolean,
  privateSource?: (value: string) => boolean,
): JsonMask {
  try { JSON.parse(source); } catch { return { reason: 'invalid_json' }; }
  const spans: Span[] = [], stack: Frame[] = [];
  let key: string | undefined;
  try {
    for (let i = 0; i < source.length;) {
      const start = i, c = source[i++];
      if (c <= ' ' || c === ',' || c === ':') continue;
      if (c === '}' || c === ']') {
        const frame = stack.pop()!;
        if (frame.span) frame.span.end = i;
        // Role markers may follow their data. Each member belongs to just one frame.
        if (frame.named || frame.secret)
          for (const member of frame.fields) if (frame.named || member.payload) member.hide = true;
        continue;
      }
      const container = c === '{' || c === '[';
      let value: string | undefined, rawPrivate = false;
      if (c === '"') {
        let escaped = false;
        while (source[i] !== '"') {
          if (source[i++] === '\\') { escaped = true; i++; }
        }
        i++;
        value = escaped ? JSON.parse(source.slice(start, i)) as string : source.slice(start + 1, i - 1);
        // Source spelling is what leaves the machine: check both it and the decoded string.
        if (escaped) rawPrivate = privateText(source.slice(start + 1, i - 1));
        let next = i;
        while (next < source.length && source[next] <= ' ') next++;
        if (source[next] === ':') {
          key = value;
          if (rawPrivate || privateText(value)) spans.push({start, end:i, hide:true, payload:false});
          i = next + 1;
          continue;
        }
      } else if (!container) {
        while (i < source.length && source[i] > ' ' && !',]}'.includes(source[i])) i++;
      }
      const frame = stack[stack.length - 1], lower = key?.toLowerCase();
      // Notebook source arrays are one logical program, not independent JSON strings.
      // If any decoded fragment names a private field, withhold this source span as a unit.
      // Public sibling cells/metadata stay intact; no reserialization or recursive reparsing.
      if (frame?.source && privateSource) {
        // A notebook may store arbitrary chunks, not just complete physical lines. If a
        // boundary could split a sensitive identifier, do not classify the chunks separately.
        if (frame.joined || value === undefined || privateSource(value)) frame.source.hide = true;
        frame.joined = !value?.endsWith('\n');
      }
      const roleKey = lower === 'name' || lower === 'key';
      if (frame && value !== undefined) {
        if (roleKey && sensitive(value)) frame.named = true;
        if (key === 'kind' && value.toLowerCase() === 'secret') frame.secret = true;
      }
      const hide = rawPrivate || (lower === 'source' && value !== undefined && !!privateSource?.(value)) || (key !== undefined && sensitive(key)) || (value !== undefined && privateText(value));
      const candidate = key !== undefined && !roleKey;
      let span: Span | undefined;
      if (hide || candidate) {
        span = { start, end:i, hide, payload: lower === 'data' || lower === 'stringdata' || lower === 'binarydata' };
        spans.push(span);
        if (candidate) frame.fields.push(span);
      }
      key = undefined;
      if (container) {
        if (stack.length >= 512) return { reason:'structured_withheld' };
        stack.push({span, source:frame?.source ?? (privateSource && lower === 'source' ? span : undefined), fields:[], named:false, secret:false});
      }
    }
    // Spans were reserved at opening tokens, hence already in source order, parents first.
    // Jump over hidden descendants. Copy untouched slices verbatim, including public siblings.
    const chunks: string[] = [];
    let copied = 0;
    for (const {start, end, hide} of spans) {
      if (!hide || start < copied) continue;
      chunks.push(source.slice(copied, start), '[REDACTED]', source.slice(start, end).replace(/[^\r\n]/g, ''));
      copied = end;
    }
    return { text: copied ? chunks.join('') + source.slice(copied) : source };
  } catch {
    return { reason:'structured_withheld' }; // Never fall back to unclassified file text.
  }
}
