import { isAlias, isMap, isNode, isScalar, isSeq, parseAllDocuments, visit, type Node } from 'yaml';
import { type Clean, privateScalar, privateFileField } from './projectReadonlyText';

/** Mask YAML values by source range, retaining physical line numbers for reads and searches. */
export function maskYaml(text: string, clean: Clean): string | undefined {
  try {
    const ranges: [number, number][] = [];
    for (const doc of parseAllDocuments(text, { prettyErrors: false })) {
      if (doc.errors.length) return undefined;
      const pending: Node[] = [];
      const aliases = new Map<Node, Node>();
      const anchors = new Map<string, Node>();
      // Do not repeatedly traverse the document to resolve classification keys. If a role
      // itself is aliased, its meaning is ambiguous; withhold the document instead.
      const fieldValue = (n: unknown): string | undefined => {
        if (isAlias(n)) throw new Error('ambiguous YAML field');
        return isScalar(n) && typeof n.value === 'string' ? n.value : undefined;
      };
      visit(doc, {
        Node(_, node) {
          if (isAlias(node)) {
            const target = anchors.get(node.source);
            if (target) aliases.set(node, target);
          } else if (node.anchor) anchors.set(node.anchor, node);
          // Escapes or line folding can assemble a credential-bearing URI inside a public key.
          if (isScalar(node) && typeof node.value === 'string') {
            const v = node.value;
            if (privateScalar(v, clean)) pending.push(node);
          }
          if (isSeq(node)) {
            let parts:string[]=[], size=0;
            const classify=()=> {
              if(parts.length>1 && privateScalar(parts.join(''),clean)) pending.push(node);
              parts=[]; size=0;
            };
            for(const item of node.items) {
              // Do not try to expand aliases into textual chunks.
              if (isAlias(item)) { pending.push(node); classify(); continue; }
              if (!isScalar(item)) { classify(); continue; }
              if (item.value===null) continue;
              if (typeof item.value!=='string') { classify(); continue; }
              size+=item.value.length;
              if(size>64*1024 || parts.length>=4096) { pending.push(node); break; }
              parts.push(item.value);
            }
            classify();
          }
          if (isMap(node)) {
            // name/value env records and Kubernetes Secret payloads encode the sensitive field
            // outside its value. Suppress by semantic role, including collection/alias values.
            const pairs = node.items;
            const namedSecret = pairs.some(p => ['name','key'].includes(fieldValue(p.key)?.toLowerCase() ?? '') &&
              (privateFileField(fieldValue(p.value) ?? '')));
            const secretDoc = pairs.some(p => fieldValue(p.key) === 'kind' && fieldValue(p.value)?.toLowerCase() === 'secret');
            for (const p of pairs) {
              const k = fieldValue(p.key)?.toLowerCase();
              if (k === '<<' || (!k && !isScalar(p.key))) throw new Error('ambiguous YAML mapping');
              if (isNode(p.value) && ((k && privateFileField(k)) ||
                  (namedSecret && k !== 'name' && k !== 'key') ||
                  (secretDoc && (k === 'data' || k === 'stringdata' || k === 'binarydata')))) pending.push(p.value);
            }
          }
        },
        Pair(_, pair) {
          if (isScalar(pair.key) && typeof pair.key.value === 'string' &&
              privateFileField(pair.key.value) && isNode(pair.value)) pending.push(pair.value);
        },
      });
      const masked = new Set<Node>();
      for (const secret of pending) {
        if (secret.range) ranges.push([secret.range[0], secret.range[1]]);
        visit(secret, {
          Node(_, node) {
            if (masked.has(node)) return visit.SKIP;
            masked.add(node);
            const source = aliases.get(node);
            if (source && !masked.has(source)) pending.push(source);
          },
        });
      }
    }
    const chunks: string[] = [];
    let end = 0;
    for (const [start, stop] of ranges.sort(([a, b], [c, d]) => a - c || d - b)) {
      if (start < end || start === stop) continue;
      chunks.push(text.slice(end, start), '[REDACTED]', text.slice(start, stop).replace(/[^\r\n]/g, ''));
      end = stop;
    }
    chunks.push(text.slice(end));
    return chunks.join('');
  } catch {
    return undefined; // No raw fallback for malformed or excessively nested structured input.
  }
}
