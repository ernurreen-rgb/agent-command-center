// Discovery only: decoded spelling is never returned. A bounded decode handles the
// common source spellings without evaluating code, importing config, or resolving references.
export function discoveryText(s: string): string {
  if (!s.includes('\\')) return s;
  for (let level = 0; level < 2; level++) {
    s = s.replace(/\\(?:u([a-f0-9]{4})|x([a-f0-9]{2})|([0-7]{1,3})|([nrt_ .'"\\]))/gi,
      (_, u: string, x: string, o: string, c: string) => u || x || o
        ? String.fromCharCode(parseInt(u || x || o, o ? 8 : 16))
        : c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c);
  }
  return s;
}

type Sensitive = (v: string) => boolean;
const names = /[a-z_][a-z0-9_.-]*/gi;
export function privateName(s: string, sensitive: Sensitive): boolean {
  for (const m of s.matchAll(names)) if (m[0].length <= 256 && sensitive(m[0])) return true;
  return false;
}

export function literalKeyEvidence(s: string, sensitive: Sensitive): boolean {
  const decoded = discoveryText(s);
  // Adjacent literal pieces are evidence about the key, never about its extent.
  const joined = decoded.replace(/(["'])[ \t]*(?:\+[ \t]*)?["']/g, '');
  return privateName(decoded, sensitive) || (joined !== decoded && privateName(joined, sensitive));
}

const delimiter = /-----(BEGIN|END) ((?:[A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?))-----|<(\/?)(system-reminder|thinking|analysis|developer(?:_message)?|system(?:_message)?)(?=[ \t>])(?:[ \t][^<>\r\n]{0,1024})?>/gi;
export function hasBlockEvidence(s: string): boolean {
  return new RegExp(delimiter.source, 'i').test(discoveryText(s));
}

export type BlockMark = 'key' | 'role' | 'body';
export function rawBlockGate() {
  const active = new Map<string, number>();
  return (raw: string): BlockMark | undefined => {
    let result: BlockMark | undefined = active.size ? 'body' : undefined;
    for (const m of discoveryText(raw).matchAll(delimiter)) {
      const key = m[2]?.toUpperCase() ?? m[4].toLowerCase();
      const opening = m[2] ? m[1].toUpperCase() === 'BEGIN' : !m[3];
      if (opening) {
        active.set(key,(active.get(key) ?? 0)+1);
        result ??= m[2] ? 'key' : 'role';
      } else {
        const count=active.get(key) ?? 0;
        if (count>1) active.set(key,count-1); else active.delete(key);
        result ??= 'body';
      }
    }
    return result;
  };
}

export type BlockRun = { from: number; to: number; mode: BlockMark };
/** Run once before parsing either content view. Bound retained metadata even for
 * inputs consisting of thousands of individual blocks. */
export async function rawBlockRuns(text: string, guard: () => void): Promise<BlockRun[]> {
  if (!/[-<\\]/.test(text)) return [];
  const runs: BlockRun[] = [], gate=rawBlockGate();
  let start=0, i=0;
  while(start<text.length) {
    const end=text.indexOf('\n',start);
    const row=gate(text.slice(start,end<0 ? text.length : end));
    if (row) {
      const last=runs.at(-1);
      if (last?.mode===row && last.to===i) last.to=i+1;
      else runs.push({from:i,to:i+1,mode:row});
      if (runs.length>8192) return [{from:0,to:Number.MAX_SAFE_INTEGER,mode:'body'}];
    }
    start=end<0 ? text.length : end+1;
    if ((++i&1023)===0 && text.length>=64*1024) { await new Promise<void>(r=>setImmediate(r)); guard(); }
  }
  return runs;
}

export function scalarAssignmentEvidence(input: string, sensitive: Sensitive): boolean {
  const s = discoveryText(input);
  // Complete key and operator on a decoded record, with or without a value.
  for (const m of s.matchAll(/(?:^|[\r\n;{, \t])(["']?)([a-z_][\w.-]{0,127})\1[ \t]*(?:\+=|:=|=(?!=|>)|:(?![:/]))/gi))
    if (sensitive(m[2])) return true;
  return false;
}

const starts = '([{<';
const ends = ')]}>';
type Value = {
  quote: string; brackets: string; heredoc: string; strip: boolean;
  uncertain: boolean; nonblank: boolean;
};
const open = (): Value =>
  ({ quote:'', brackets:'', heredoc:'', strip:false, uncertain:false, nonblank:false });

/** Track only positive value boundaries. No shell expansion, interpolation or source execution. */
function consume(v: Value, raw: string, shell: boolean, docker: boolean, toml: boolean): boolean {
  const s = raw.trimEnd();
  if (v.heredoc) {
    const t = v.strip ? raw.replace(/^\t+/,'') : raw;
    if (t === v.heredoc) {
      v.heredoc = '';
      // Parentheses in a here-document body are data. Resume only once the
      // enclosing expression closes, or on the conservative recovery boundary.
    }
    return !!(v.heredoc || v.brackets || v.quote || v.uncertain);
  }
  if (v.uncertain) return !!s;
  let arrow = false;
  for (let i=0; i<s.length; ++i) {
    const c=s[i];
    if (c==='\\') { ++i; continue; }
    if (v.quote) {
      if (s.startsWith(v.quote,i)) {
        if (toml && v.quote.length===3) {
          // TOML retains one or two quote characters before a triple delimiter.
          for (let j=3;j<5 && s[i+j]===c;j++) i++;
        }
        i+=v.quote.length-1; v.quote='';
      }
      continue;
    }
    if (c==='"' || c==="'" || c==='\x60') {
      const triple=c!=='\x60' && s.startsWith(c.repeat(3),i);
      v.quote=triple ? c.repeat(3) : c;
      if(triple) i+=2;
      continue;
    }
    if ((shell || docker) && s.startsWith('<<',i)) {
      const here=/^<<(-?)[ \t]*(['"]?)([A-Za-z_]\w{0,127})\2(?=\s|[;)]|$)/.exec(s.slice(i,i+260));
      if (!here) { v.uncertain=true; break; }
      v.heredoc=here[3]; v.strip=!!here[1]; i+=here[0].length-1; continue;
    }
    if (c==='#' && (i===0 || /\s/.test(s[i-1]))) break;
    if (c==='>' && (s[i-1]==='=' || s[i-1]==='-')) { arrow=true; continue; }
    if (starts.includes(c)) {
      if(v.brackets.length>=128) { v.uncertain=true; break; }
      v.brackets+=ends[starts.indexOf(c)];
    } else if (ends.includes(c)) {
      if (v.brackets.endsWith(c)) v.brackets=v.brackets.slice(0,-1);
      else if (v.brackets) { v.uncertain=true; break; }
    }
  }
  v.nonblank ||= !!s;
  const continued = s.endsWith('\\') || (docker && s.endsWith('\x60')) ||
    (!arrow && /(?:\|\||&&|\?\?|[=:,+])$/.test(s));
  return !!(v.quote || v.brackets || v.heredoc || v.uncertain || continued || !v.nonblank);
}

type Row = { private: boolean; first: boolean; keep?: number };
const operator = /(?:\+=|:=|=(?!=|>)|:(?![:/]))/g;
/** Independent veto. Format-aware masks may keep demonstrably structural siblings;
 * an ambiguous field/continuation is suppressed without trusting its terminator. */
export function assignmentGate(file: string, sensitive: Sensitive) {
  const docker = /(?:^|\/)(?:(?:docker|container)file(?:[.-].*)?|[^/]+\.(?:dockerfile|containerfile))$/i.test(file);
  const config = /\.(?:properties|ini|cfg|toml)$/i.test(file);
  const properties = /\.properties$/i.test(file);
  const toml = /\.toml$/i.test(file);
  const literalRecords=properties || /\.(?:ini|cfg)$/i.test(file);
  let shell = /(?:\.(?:sh|bash|ksh|zsh|env)|\/?(?:\.bashrc|\.zshrc|\.bash_profile|\.profile))$/i.test(file);
  let first = true, value: Value | undefined, pending = false;
  let indentBody: number | undefined;
  return (raw: string): Row | undefined => {
    if (first) { shell ||= /^#![^\r\n]{0,200}\b(?:ba|da|k|z)?sh(?:\s|$)/.test(raw); first=false; }
    const t=raw.trimStart(), indent=raw.length-t.length;
    if (value && literalRecords) {
      if (!raw.trimEnd().endsWith("\\")) value=undefined;
      return {private:true,first:false};
    }
    if (value) {
      // An open quoted value, group or heredoc never ends on a blank line.
      // Blank-line recovery is only for an otherwise undelimited ambiguous expression.
      if (!t && value.uncertain && !value.quote && !value.brackets && !value.heredoc) value=undefined;
      else {
        if (!consume(value,raw,shell,docker,toml)) value=undefined;
        return {private:true,first:false};
      }
    }
    if (indentBody !== undefined) {
      if (t && indent<=indentBody) indentBody=undefined;
      else return {private:true,first:false};
    }
    const s=discoveryText(raw);
    const leading=/^\s*(?:\+=|:=|[:=])/.exec(s);
    let rhs = pending && leading ? leading[0].length : -1;
    pending=false;
    let constructor=false;
    if (rhs<0 && /\bnew[ \t]+(?:Secret|Credential|PrivateKey)\s*\(/i.test(s)) {
      const m=/\bnew[ \t]+(?:Secret|Credential|PrivateKey)\s*(?=\()/i.exec(s)!;
      rhs=m.index+m[0].length; constructor=true;
    }
    let found = 0;
    if (rhs<0) for (const m of s.matchAll(operator)) {
      if (++found>128) return {private:true,first:true};
      const i=m.index!, left=s.slice(0,i).trimEnd(), tail=s.slice(i+m[0].length);
      if (s[i-1]==='=' || s[i-1]===':' || s[i-1]==='!' || s[i-1]==='<' || s[i-1]==='>') continue;
      const word=/([A-Za-z_][\w.-]{0,255})['"]?$/.exec(left);
      const indexed=m[0]!==':' && /\]\s*$/.test(left) &&
        literalKeyEvidence(left.slice(Math.max(left.lastIndexOf(';'),left.lastIndexOf('='))+1),sensitive);
      const dotted=/(?:["']\s*\.\s*|\.\s*["'])/.test(left) &&
        literalKeyEvidence(left.slice(Math.max(left.lastIndexOf(';'),left.lastIndexOf('='))+1),sensitive);
      const concat=/['"]\s*(?:\+\s*)?['"]/.test(left) && /(?:['"]|\))$/.test(left) &&
        literalKeyEvidence(left.slice(Math.max(left.lastIndexOf(';'),left.lastIndexOf('='),left.lastIndexOf('{'))+1),sensitive);
      const simple=word && sensitive(word[1]) &&
        !(m[0]===':' && /(?:['"]\s*\[|\[['"])[^,{\]]*$/.test(left));
      if (!simple && !indexed && !concat && !dotted) continue;
      // URLs, comparisons and common public route-shaped function declarations are not values.
      if (/^\s*\([^)]*\)\s*=>\s*\{\s*$/.test(tail)) continue;
      const nested=/\]\s*\[/.test(left);
      const typed=m[0]===':' && /^[ \t]*[\w.<>\[\] |&?]{1,256}[ \t]{0,256}=(?!=|>)/.test(tail);
      const wrapped=/^[ \t]*(?:[\w.$]+\s*\(|[^'"\x60]*?(?:\|\||\?\?))/.test(tail);
      const intrinsic=!!(word && /^(?:key|private)$/i.test(word[1]));
      const loose=m[0].length>1 || nested || typed || wrapped || intrinsic || /^[ \t]*</.test(tail) ||
        ((concat || indexed) && /\+/.test(left)) || dotted || config || shell || docker || s!==raw || /^\s*#/.test(s);
      if (!loose && rhs<0) continue; // existing parser has a positive structural field boundary
      rhs=i+m[0].length; break;
    }
    if (rhs<0 && properties) {
      const key = /^\s*([A-Za-z_][\w.-]{0,255})[ \t]+(?=\S)/.exec(s);
      if (key && sensitive(key[1])) { rhs=key[0].length; }
    }
    if (rhs<0 && docker && /^\s*(?:ONBUILD\s+)?(?:ARG|ENV|RUN|LABEL)\b/i.test(s) &&
        literalKeyEvidence(s,sensitive)) { rhs=0; }
    if (rhs<0) {
      const k = /^\s*(?:(?:const|let|var|readonly)\s+)?["']?([A-Za-z_][\w.-]{0,255})["']?\s*\\?\s*$/.exec(s);
      pending=!!(k && sensitive(k[1]));
      return;
    }
    // Use original spelling for offsets or withhold the full record.
    let v=s.slice(rhs);
    if (docker && rhs===0) v=v.replace(/^\s*(?:ONBUILD\s+)?(?:ARG|ENV|RUN|LABEL)\s*/i,'');
    const next=open();
    if (!v.trim() || /^[ \t]*[|>][+-]?\s*$/.test(v)) {
      indentBody=indent;
      // For an inline operator without a value, an unindented next line is
      // ambiguous too. Retain it until a positive boundary is reached.
      if (!v.trim()) value=next;
    } else if (literalRecords) {
      if (v.trimEnd().endsWith("\\")) value=next;
      else if (!properties) indentBody=indent;
    } else if (consume(next,v,shell,docker,toml)) value=next;
    else if (config && !properties) indentBody=indent;
    return {private:true,first:true,keep:s===raw && rhs>0 && !constructor ? rhs : undefined};
  };
}
