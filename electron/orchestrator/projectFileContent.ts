import { stripVTControlCharacters } from 'node:util';
import { hasLongRun, rawLines, type Clean } from './projectReadonlyText';

const longLine=512*1024;
const marker='[REDACTED]';
const startsName=/[A-Za-z_$]/;
const partName=/[A-Za-z0-9_$]/;
const quotedName=/^[A-Za-z_][\w.-]{0,255}$/;
const keyBlock=/-----(BEGIN|END) ([A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?)-----/gi;

function isFieldName(name:string):boolean {
  const words=name.replace(/([a-z0-9])([A-Z])/g,'$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g,'$1_$2').toLowerCase().replace(/[^a-z0-9]+/g,'_');
  const label=/(?:^|_)(?:password|passwd|passphrase|pwd|secret|token|credentials?|api_key|apikey|access_key|private_key|client_key_data|auth)$/;
  return label.test(words) || label.test(name.toLowerCase().replace(/[^a-z0-9]+/g,'_'));
}

// These are same-line lexical boundaries, not a language parser. No assignment
// can carry quote, expression or container state into the next physical line.
function quotedEnd(s:string,i:number,quote:string) {
  for(let j=i+1;j<s.length;j++) {
    if(s[j]==='\\') j++;
    else if(s[j]===quote) return j+1;
  }
  return s.length+1;
}
function regexEnd(s:string,i:number) {
  let bracket=false;
  for(let j=i+1;j<s.length&&j-i<=8192;j++) {
    const c=s[j];
    if(c==='\\') { j++; continue; }
    if(c==='[') bracket=true;
    else if(c===']') bracket=false;
    else if(c==='/'&&!bracket) {
      let k=j+1; while(k<s.length && /[dgimsuvy]/.test(s[k])) k++;
      return k;
    }
  }
  return undefined;
}
const js=/\.[cm]?[jt]sx?$/i;
const typedField=/^(?:any|unknown|never|void|undefined|null|boolean|string|number|bigint|symbol|str|bytes)(?:[ \t]*\[\])?[ \t]*[,;}\t ]*$/;
function operator(s:string,i:number) {
  const c=s[i], n=s[i+1], prev=s[i-1];
  if(c===':' && n==='=') return 2;
  if(c===':' && n!==':' && prev!==':' && n!=='/') return 1;
  if(/[+*/%&|^?-]/.test(c) && n==='=' && s[i+2]!=='=') return 2;
  if(c==='=' && n!=='>' && n!=='=' && !/[!=<>]/.test(prev??'')) return 1;
  return 0;
}
type Part={kind:'name'|'quoted'|'punct';text:string};
function assignmentValue(s:string,file:string):number {
  const javascript=js.test(file);
  let last:Part|undefined, second:Part|undefined, third:Part|undefined;
  let i=0;
  const save=(kind:Part['kind'],text:string)=>{
    third=second; second=last; last={kind,text};
  };
  while(i<s.length) {
    const c=s[i];
    if(c===' '||c==='\t') { i++; continue; }
    if(c==='#'||(c==='/'&&(s[i+1]==='/'||s[i+1]==='*'))) break;
    if(c==='/' && javascript && (!last || /^[([{:;,=]$/.test(last.text))) {
      const end=regexEnd(s,i);
      if(end!==undefined) { i=end; save('punct','/'); continue; }
    }
    if(c==='"'||c==="'"||c==='\x60') {
      const end=quotedEnd(s,i,c);
      if(end>s.length) break;
      const name=s.slice(i+1,end-1);
      save(c!=='\x60' && quotedName.test(name) ? 'quoted':'punct',c==='\x60' ? '\x60' : name);
      i=end; continue;
    }
    if(startsName.test(c)) {
      const at=i++;
      while(i<s.length && partName.test(s[i])) i++;
      save('name',s.slice(at,i)); continue;
    }
    const length=operator(s,i);
    if(length) {
      const key=last?.kind==='name'||last?.kind==='quoted' ? last.text :
        last?.text===']' && second?.kind==='quoted' && third?.text==='[' ? second.text : '';
      if(key && key.length<=256 && isFieldName(key)) {
        let value=i+length; while(s[value]===' '||s[value]==='\t') value++;
        if(value<s.length && !/[,;})\]]/.test(s[value]) &&
          !(c===':' && length===1 && (javascript||/\.py$/i.test(file)) && typedField.test(s.slice(value))))
          return value;
      }
      save('punct',s.slice(i,i+length)); i+=length; continue;
    }
    save('punct',c); i++;
  }
  return -1;
}
type VisibleLine={text:string;searchable:boolean;tooLong?:boolean};

/** Full read, pagination and search all use this projection. Key blocks are the only
 * cross-line state. Other ineligible data is refused by the path/content policy. */
export function* projectContent(text:string,file:string,clean:Clean):Generator<VisibleLine> {
  const active=new Map<string,number>();
  let nesting=0;
  for(const raw of rawLines(text)) {
    const line=stripVTControlCharacters(raw), carried=nesting>0;
    let boundary=false;
    for(const m of line.matchAll(keyBlock)) {
      boundary=true;
      const label=m[2].toUpperCase(), count=active.get(label)??0;
      if(m[1].toUpperCase()==='BEGIN') { active.set(label,count+1); nesting++; }
      else if(count) {
        if(count===1) active.delete(label); else active.set(label,count-1);
        nesting--;
      }
    }
    if(raw.length>longLine) { yield {text:'[OMITTED]',searchable:false,tooLong:true}; continue; }
    if(carried||boundary) {
      yield {text:carried?'':'[REDACTED PRIVATE KEY]',searchable:false}; continue;
    }
    if(hasLongRun(line)) { yield {text:'[OMITTED]',searchable:false}; continue; }
    const at=assignmentValue(line,file);
    const safe=clean(at<0 ? line : line.slice(0,at)+marker).replace(
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'');
    yield {text:safe,searchable:at<0||!!safe.replaceAll(marker,'').trim()};
  }
}
