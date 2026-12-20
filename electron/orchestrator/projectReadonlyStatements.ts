import { literalKeyEvidence } from './readonlyPrivacyEvidence';

// Extra masks for logical assignments in unstructured source. This is deliberately not a
// language evaluator. Ambiguous delimiters, exhausted bounds and unfinished literals fail closed.
type Value = {
  stack: string[]; quote: string; literal: boolean; verbatim: boolean; comment: boolean;
  uncertain: boolean; need: boolean; grouped: boolean; colon: boolean; physical:boolean; indent: number;
  heredoc?: string; stripTabs?: boolean;
};
type Mask = { start: number; key?: number; end: number; marker: boolean };
export type LineMask = { spans: Mask[]; opaque: boolean };
const value = (indent: number): Value => ({ stack: [], quote: '', literal:false, verbatim:false,
  comment:false, uncertain:false, need:true, grouped:false, colon:false, physical:false, indent });
const closers: Record<string,string> = { '(':')', '[':']', '{':'}' };
const spaces = (s: string, i: number) => { while (s[i] === ' ' || s[i] === '\t') i++; return i; };
// configparser measures Unicode code points before the first non-whitespace character;
// Python also counts NEL and the ASCII information separators, but not a BOM.
const iniIndent = (s: string) => /^[\x09-\x0d\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*/.exec(s)![0].length;
const trivia = (s: string) => /^(?:\s*(?:#|\/\/)|\s*$)/.test(s);
const independent = (s: string) => /^\s*(?:(?:export|const|val|var|let)\s+)*[A-Za-z_][\w.-]*\s*=(?![=>])/.test(s);
const sectionName = /^\s*(?:\[\[([^\]\r\n]{1,256})\]\]|\[([^\]\r\n]{1,256})\])[\t ]*(?:[;#].*)?$/;
// For discovery only. Display spans are never derived from de-escaped offsets.
const simpleNames = /[a-z_][a-z0-9_.-]*/gi;
export function containsPrivateName(s: string, sensitive: (s:string)=>boolean) {
  for (const m of s.matchAll(simpleNames)) if (m[0].length <= 256 && sensitive(m[0])) return true;
  return false;
}
function tokenStart(s: string, offset: number, sensitive: (s:string)=>boolean, gradle: boolean, docker: boolean, delayedColon: boolean) {
  const names = new RegExp(simpleNames.source, 'gi');
  names.lastIndex = offset;
  const first=spaces(s,0), directive=(docker || /^\s*ENV\s/i.test(s)) && /^\s*(?:ENV|ARG)\s/i.test(s);
  for (let m; (m = names.exec(s));) {
    const name = m[0];
    if (name.length > 256 || !sensitive(name)) continue;
    let j = names.lastIndex;
    const q = s[m.index-1];
    const quoted = (q === '"' || q === "'") && s[j] === q;
    if (quoted) j++;
    j = spaces(s,j);
    if (quoted && s[j] === ']') j = spaces(s,j+1);
    const ch = s[j], next = s[j+1];
    if (ch === '=' && next !== '=' && next !== '>') j++;
    else if (ch === ':' && next !== ':' && next !== '/') j += next === '=' ? 2 : 1;
    else if (delayedColon && quoted && (!ch || ch === '#' || s.startsWith('//',j)))
      return { at:m.index-1, rhs:s.length, colon:true, special:true, physical:false };
    else if (((gradle || m.index===first) && j > names.lastIndex && /['"]/.test(ch ?? ' ')) ||
             (directive && j > names.lastIndex)) {
      return { at:m.index, rhs:j, colon:false, special:true, physical:true };
    } else continue;
    return { at:quoted ? m.index-1 : m.index, rhs:spaces(s,j), separator:ch, colon:false, special:s[j-2] === ':', physical:false };
  }
}
function take(s: string, i: number, v: Value, toml:boolean, python=false): { end:number; done:boolean; explicit:boolean } {
  const eol = (done:boolean) => ({end:s.length, done, explicit:false});
  if (v.uncertain) return eol(false);
  if (v.heredoc) {
    const t = v.stripTabs ? s.replace(/^\t+/,'') : s;
    if (t !== v.heredoc) return eol(false);
    v.heredoc = undefined; v.need = false;
    return eol(!v.stack.length && !v.grouped);
  }
  if (v.colon) {
    const j = spaces(s,i);
    if (s[j] !== ':') return eol(false);
    i = j+1; v.colon = false;
  }
  while (i < s.length) {
    if (v.comment) {
      const end = s.indexOf('*/',i);
      if (end < 0) return eol(false);
      v.comment = false; i = end+2; continue;
    }
    if (v.quote) {
      if (!v.literal && s[i] === '\\') { i+=2; continue; }
      if (!s.startsWith(v.quote,i)) { i++; continue; }
      i += v.quote.length;
      if (toml && v.quote.length===3) {
        for (let j=0;j<2 && s[i]===v.quote[0];j++) i++;
      }
      if (v.verbatim && s.startsWith(v.quote,i)) { i += v.quote.length; continue; }
      v.quote = ''; v.need = false; continue;
    }
    const c = s[i];
    if (c === '#' || (!python && s.startsWith('//',i))) break;
    if (!python && s.startsWith('/*',i)) { v.comment=true; i+=2; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (!python && s.startsWith('<<',i)) {
      const h = /^<<(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))(?=\s|[;)]|$)/.exec(s.slice(i,i+260));
      if (!h) { v.uncertain=true; return eol(false); }
      v.heredoc=h[2] ?? h[3] ?? h[4]; v.stripTabs=!!h[1]; return eol(false);
    }
    if (c === '"' || c === "'" || c === '`') {
      v.quote = c !== '`' && s.startsWith(c.repeat(3),i) ? c.repeat(3) : c;
      v.verbatim = c === '"' && /@\$?$/.test(s.slice(Math.max(0,i-2),i));
      v.literal = v.verbatim || (toml && c === "'"); i += v.quote.length; continue;
    }
    if (closers[c]) {
      if (v.stack.length >= 512) { v.uncertain=true; return eol(false); }
      v.stack.push(closers[c]); v.need=false; i++; continue;
    }
    if (')]}'.includes(c) && v.stack.length) {
      if (v.stack.pop() !== c) { v.uncertain=true; return eol(false); }
      v.need=false; i++; continue;
    }
    if (!v.stack.length && !v.physical && ',;)]}'.includes(c)) return {end:i, done:true, explicit:true};
    if (/[A-Za-z_]/.test(c)) {
      const start=i++;
      while (i<s.length && /[\w$]/.test(s[i])) i++;
      v.need = /^(?:else|if|and|or|not|in|is|await|return|[rbfut]|fr|rf|rb|br)$/i.test(s.slice(start,i));
    } else { v.need = '+\\-=*/?:&|.@$'.includes(c); i++; }
  }
  return eol(!v.quote && !v.stack.length && !v.comment && !v.need && !v.grouped);
}

export function statementGuard(file: string, sensitive:(s:string)=>boolean) {
  const properties=/\.properties$/i.test(file), sectioned=/\.(?:toml|ini|cfg)$/i.test(file), toml=/\.toml$/i.test(file);
  const python=/\.py[iw]?$/i.test(file), gradle=/\.gradle(?:\.kts)?$/i.test(file),
    docker=/(?:^|\/)(?:Dockerfile(?:\..*)?|[^/]+\.dockerfile)$/i.test(file);
  let active:Value|undefined, possiblePlus=false, section=false;
  const ini = /\.(?:ini|cfg)$/i.test(file);
  let iniOption: { indent: number; mask: boolean } | undefined;
  let shell = /(?:^|\/)(?:[^/]*\.(?:sh|bash|ksh|zsh|env)|\.(?:bashrc|zshrc|bash_profile|profile))$/i.test(file);
  let firstLine = true, continued = false, sectionIndent = 0;

  // Ambient grouping matters for Python implicit concatenation even if the key's own RHS
  // contains no opener. Track only bracket/quote tokens, including in lines before the key.
  const ambient=value(0);
  const advanceAmbient=(s:string) => {
    if (!python) return;
    const a=ambient;
    for (let i=0;i<s.length;) {
      const part=take(s,i,a,false,true);
      if (!part.explicit) break;
      i=part.end+1;
    }
  };
  return (raw:string):LineMask => {
    const escaped=(raw.includes('\\\"') || raw.includes("\\'")) && containsPrivateName(raw,sensitive);
    const s=escaped ? raw.replace(/\\+/g,(slashes,at)=>/["']/.test(raw[at+slashes.length] ?? '')?'':slashes) : raw;
    const spans:Mask[]=[], indent=ini ? iniIndent(s) : spaces(s,0);
    const result={spans,opaque:escaped};
    let i=0, ambientAt=0, probes=0;
    // Classify physical continuations before interpreting punctuation inside values.
    // Even the option name or instruction can be split. Withhold the logical record
    // as a unit and do not leave a partial assignment in the generic lexer.
    if (firstLine) {
      if (/^#![^\r\n]{0,200}\b(?:ba|da|k|z)?sh(?:\s|$)/.test(raw)) shell=true;
      firstLine=false;
    }
    if (docker || properties || shell) {
      const dockerComment = docker && /^\s*(?:#|$)/.test(raw);
      if (!continued && dockerComment) return result;
      if (continued && dockerComment) return {spans:[], opaque:true};
      const end = docker ? raw.trimEnd() : raw;
      let escapes = 0;
      // Docker permits either parser escape. Honouring both conservatively
      // prevents a late or ambiguous escape directive from weakening masking.
      const escape = docker && end.endsWith('\x60') ? '\x60' : '\\';
      while (escapes < end.length && end[end.length - 1 - escapes] === escape) escapes++;
      // Shell quoting can change the meaning of a doubled escape; mask on ambiguity.
      const joins = docker || shell ? escapes > 0 : escapes % 2 === 1;
      const hide = continued || joins;
      continued = joins;
      if (hide) return {spans:[], opaque:true};
      if (docker && /^\s*(?:ARG|ENV)\s/i.test(raw) &&
          (containsPrivateName(raw,sensitive) || /[\\\x60]/.test(raw))) return {spans:[], opaque:true};
    }
    if (sectioned && !section && /^\s*\[/.test(raw)) {
      // INI permits trailing header prose; TOML quoted components can contain
      // brackets. Tightening remains safe on an ambiguous continuation.
      const at=raw.indexOf('['), end=raw.lastIndexOf(']');
      if (end>at && literalKeyEvidence(raw.slice(at+1,end),sensitive)) {
        section=true; sectionIndent=indent; iniOption=undefined; active=undefined; possiblePlus=false;
        return result;
      }
    }
    // INI continuation indentation belongs to the preceding option, even when the
    // continuation looks exactly like a section header or contains another '='.
    if (ini) {
      const blank = s.length === indent || s[indent] === ';' || s[indent] === '#';
      if (iniOption && (blank || indent > iniOption.indent)) {
        if (iniOption.mask) {
          if (active && take(s,0,active,false).done) active=undefined;
          spans.push({start:0,end:raw.length,marker:false}); return result;
        }
        // Do not interpret header-looking public option text as a new section.
        if (!active && sectionName.test(s)) return result;
      } else if (!blank && !active) {
        // No-value options are supported by some INI readers. Track their indentation
        // conservatively too. Find a separator without backtracking through long whitespace.
        const colon = s.indexOf(':'), equal = s.indexOf('=');
        const stop = colon < 0 ? equal : equal < 0 ? colon : Math.min(colon,equal);
        const key = s.slice(indent,stop < 0 ? s.length : stop).trimEnd();
        iniOption = key && s[indent] !== '[' ?
          {indent, mask:section || containsPrivateName(key,sensitive)} : undefined;
      }
    }
    // Python's prefix lexer recognizes a mapping separator only after the full key,
    // across logical lines. For other formats a new assignment/closer ends a pending key.
    if (active?.colon && !trivia(s) && (independent(s) || /^\s*[,;}\])]/.test(s) ||
        /^\s*(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*\s*\(/.test(s))) active=undefined;
    if (sectioned && !active) {
      const head=ini ? (s[indent] === '[' && sectionName.exec(s.slice(indent))) : sectionName.exec(s);
      if (head) {
        // Only a simple, positively public name may end a sensitive section.
        if (ini && section && !iniOption && indent > sectionIndent) {
          // No proven option boundary at this indentation; do not re-open disclosure.
          spans.push({start:0,end:raw.length,marker:false}); return result;
        }
        sectionIndent=indent;
        const name=(head[1] ?? head[2]).trim();
        section=!/^[\w.-]+$/.test(name) || containsPrivateName(name,sensitive);
        active=undefined; possiblePlus=false; return result;
      }
    }
    if (active?.grouped && !active.colon && !active.quote && !active.uncertain && !active.comment &&
        !active.heredoc && !active.stack.length && !active.need && indent<=active.indent && independent(s))
      active=undefined;
    if (!active && possiblePlus && !trivia(s)) {
      possiblePlus=false;
      if (s[indent] === '+') active=value(indent);
    }
    // Section contents (including unknown keys and comments) are private. Track values so
    // header-looking text in multiline strings/arrays cannot switch the classifier back to public.
    if (section) {
      if (!active) {
        const eq=s.indexOf('=');
        if (eq>=0) { active=value(indent); i=eq+1; }
      }
      if (active && take(s,i,active,toml,python).done) active=undefined;
      spans.push({start:0,end:s.length,marker:false}); return result;
    }
    while (i<=s.length) {
      let from=i;
      if (!active) {
        if (++probes>64) {
          active=value(indent); active.uncertain=true;
          spans.push({start:i,end:s.length,marker:true}); break;
        }
        const start=tokenStart(s,i,sensitive,gradle,docker,!python);
        if (!start) break;
        if (/^-----BEGIN [A-Z0-9 ]{0,80}PRIVATE KEY-----/i.test(s.slice(start.rhs,start.rhs+112)) ||
            /^\s*(?:(?:const|let|var)\s+)?auth\s*=\s*\([\w\s,]*\)\s*=>\s*\{\s*$/.test(s)) {
          // The independent base policy handles PEM blocks and function declarations.
          break;
        }
        const rhs=s.slice(start.rhs);
        // Ordinary bounded scalars are already covered by the base policy; still remember
        // the logical statement so a leading '+' on a following physical line is not public.
        advanceAmbient(s.slice(ambientAt,start.at)); ambientAt=start.at;
        if (python && start.separator === ':' && !ambient.uncertain && ambient.stack.at(-1) === ']') {
          // Preserve the slice and visit its closer when advancing the ambient lexer.
          i=start.rhs; continue;
        }
        const inCall=python && (ambient.stack.at(-1)===')' || ambient.uncertain);
        active=value(indent); active.physical=start.physical || properties; active.colon=start.colon; active.grouped=!!inCall || start.colon;
        const special=active.physical || start.special || escaped || active.grouped || !rhs || /^[@$]|^(?:br|rb|fr|rf|[rfbut])['"]/i.test(rhs);
        const probe=take(s,start.rhs,active,toml,python);
        const open=!probe.done;
        const risky=special || open || /(?:['"\x60]|\w)\s*\+/.test(rhs) || /^['"\x60]{3}/.test(rhs) || /^[({[]/.test(rhs);
        if (!risky) {
          active=undefined;
          possiblePlus=!probe.explicit;
          if (probe.explicit) {i=probe.end+1;continue;}
          break;
        }
        from=start.colon ? start.at : start.rhs;
        spans.push({start:from,key:start.at,end:probe.end,marker:true});
        if (!probe.done) break;
        active=undefined; possiblePlus=!probe.explicit;
        if (!probe.explicit) break;
        i=probe.end+1; continue;
      }
      const end=take(s,i,active,toml,python);
      spans.push({start:from,end:end.end,marker:false});
      if (!end.done) break;
      active=undefined; possiblePlus=!end.explicit;
      if (!end.explicit) break;
      i=end.end+1;
    }
    advanceAmbient(s.slice(ambientAt));
    return result;
  };
}
