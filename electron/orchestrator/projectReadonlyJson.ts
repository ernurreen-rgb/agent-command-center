import { hasBlockEvidence } from './readonlyPrivacyEvidence';

// JSON.parse is the grammar authority. The scanner only locates source spans in *validated*
// JSON; it never reserializes JS objects (which would lose duplicate keys and source offsets).
type Span = { start: number; end: number; hide: boolean; payload: boolean };
type Fragment = { value: string; span: Span };
type TextGroup = { owner: Span; parts: string[]; size: number };
type Frame = { output?: TextGroup; outputText?: boolean; array?: boolean; fragments?: Fragment[]; fragmentSize?: number; span?: Span; source?: Span; joined?:boolean; fields: Span[]; named: boolean; secret: boolean };
export type JsonMask = { text: string } | { reason: 'invalid_json' | 'structured_withheld' };
export function maskJson(
  source: string, sensitive: (name: string) => boolean, privateText: (value: string) => boolean,
  privateSource?: (value: string) => boolean,
): JsonMask {
  try { JSON.parse(source); } catch { return { reason: 'invalid_json' }; }
  const spans: Span[] = [], stack: Frame[] = [];
  // Contiguous string elements may be chunks of one logical text in ordinary JSON
  // as well as notebook outputs. Classify once per run without flattening object
  // siblings, losing duplicate keys, or repeatedly scanning a growing prefix.
  const finishRun = (f: Frame) => {
    const parts=f.fragments;
    if (!parts) return;
    f.fragments=undefined; f.fragmentSize=0;
    if (parts.length < 2) return;
    const mask = (start:number, end:number) => {
      for (let j=start;j<end;j++) parts[j].span.hide=true;
    };
    const full=parts.map(p=>p.value).join('');
    if (hasBlockEvidence(full)) {
      mask(0,parts.length); return;
    }
    // Independently labelled records keep their own boundaries; otherwise only
    // the complete joined text can establish that a fragment is safe to share.
    let first=0;
    const classify = (end:number) => {
      if (end-first>1 && privateText(parts.slice(first,end).map(p=>p.value).join(''))) mask(first,end);
      first=end;
    };
    for (let j=1;j<parts.length;j++) {
      const next=parts[j];
      if (!/[\r\n]/.test(parts[j-1].value) && /^[A-Za-z_][\w.-]*[ \t]*=[ \t]*[^ \t\r\n]/.test(next.value) &&
          (next.span.hide || parts[j-1].span.hide && /^[A-Za-z_][\w.-]*[ \t]*=[ \t]*[^ \t\r\n]/.test(parts[j-1].value)))
        classify(j);
    }
    classify(parts.length);
  };
  let key: string | undefined;
  try {
    for (let i = 0; i < source.length;) {
      const start = i, c = source[i++];
      if (c <= ' ' || c === ',' || c === ':') continue;
      if (c === '}' || c === ']') {
        const frame = stack.pop()!;
        finishRun(frame);
        if (frame.output?.owner===frame.span && frame.output &&
            privateText(frame.output.parts.join(''))) frame.output.owner.hide=true;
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
      // Null is not a positive boundary between string chunks.
      if (frame?.array && value === undefined && c!=='n') finishRun(frame);
      const output=frame?.output;
      const outputText=frame?.outputText || (!!output && !!lower && (lower==='text' || lower.startsWith('text/')));
      if (output && outputText && value !== undefined && !output.owner.hide) {
        output.size+=value.length;
        if (output.size>64*1024 || output.parts.length>=4096) {
          output.owner.hide=true; output.parts=[];
        } else output.parts.push(value);
      }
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
      if (hide || candidate || c === '[' || (frame?.array && value !== undefined)) {
        span = { start, end:i, hide, payload: lower === 'data' || lower === 'stringdata' || lower === 'binarydata' };
        spans.push(span);
        if (candidate) frame.fields.push(span);
      }
      if (frame?.array && value !== undefined && !frame.span!.hide) {
        const size=(frame.fragmentSize ?? 0)+value.length;
        // Parsing already has a file cap. Also cap fragment count and assembly
        // independently; on overflow the enclosing array cannot be safely released.
        if (size>64*1024 || (frame.fragments?.length ?? 0)>=4096) {
          frame.span!.hide=true; frame.fragments=undefined;
        } else {
          (frame.fragments ??= []).push({value,span:span!}); frame.fragmentSize=size;
        }
      }
      key = undefined;
      if (container) {
        if (stack.length >= 512) return { reason:'structured_withheld' };
        const outputRoot = privateSource && lower==='outputs' && span && !output
          ? {owner:span,parts:[],size:0} as TextGroup : undefined;
        stack.push({span, output:output??outputRoot, outputText, array:c === '[', source:frame?.source ?? (privateSource && lower === 'source' ? span : undefined), fields:[], named:false, secret:false});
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
