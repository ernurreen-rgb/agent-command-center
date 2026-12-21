import crypto from 'node:crypto';

export type Binding = { kind: 'duet' | 'oauth'; fingerprint: string };
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const credentialBinding = (kind: Binding['kind'], token: string): Binding => ({
  kind,
  fingerprint: hash(token),
});
const TTL = 12 * 60 * 60_000,
  LOCK = 60_000,
  LIMIT = 256;
/** Cookie bearers & bridge tokens are never stored here. No cookie parser is shared with MCP. */
export class PanelSessions {
  private readonly formKey = crypto.randomBytes(32);
  private formName(secure: boolean) {
    return secure ? '__Host-acc_form' : 'acc_form';
  }
  // No-referrer form navigations may send Origin:null. Only accept those with a fresh,
  // signed, origin-bound form proof that also matches the browser's strict HttpOnly cookie.
  form(origin: string, secure: boolean) {
    const prefix = String(this.now() + 300_000) + '.' + crypto.randomBytes(16).toString('hex');
    const sig = crypto
      .createHmac('sha256', this.formKey)
      .update(origin + '\n' + prefix)
      .digest('hex');
    const proof = prefix + '.' + sig;
    return {
      proof,
      cookie:
        this.formName(secure) +
        '=' +
        proof +
        '; HttpOnly; SameSite=Strict; Path=/; Max-Age=300' +
        (secure ? '; Secure' : ''),
    };
  }
  validForm(cookie: string | undefined, proof: string, origin: string, secure: boolean) {
    const fields = /^(\d{10,16})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(proof);
    if (!fields || Number(fields[1]) < this.now()) return false;
    const key = this.formName(secure) + '=';
    const cookies = (cookie || '')
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.startsWith(key));
    if (cookies.length !== 1 || cookies[0].slice(key.length) !== proof) return false;
    const sig = crypto
      .createHmac('sha256', this.formKey)
      .update(origin + '\n' + fields[1] + '.' + fields[2])
      .digest();
    return crypto.timingSafeEqual(sig, Buffer.from(fields[3], 'hex'));
  }
  private sessions = new Map<string, { binding: Binding; until: number; origin: string; tag:string }>();
  private failures = new Map<string, { count: number; until: number }>();
  constructor(private readonly now = () => Date.now()) {}
  issue(binding: Binding, origin: string, secure: boolean) {
    const now = this.now();
    for (const [id, s] of this.sessions) if (s.until <= now) this.sessions.delete(id);
    if (this.sessions.size >= LIMIT) this.sessions.delete(this.sessions.keys().next().value!);
    const id = 'ps_' + crypto.randomBytes(32).toString('hex');
    this.sessions.set(hash(id), { binding, origin, tag:crypto.randomBytes(8).toString('hex').toUpperCase(), until: now + TTL });
    return (
      (secure ? '__Host-acc_status' : 'acc_status') +
      '=' +
      id +
      '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' +
      TTL / 1000 +
      (secure ? '; Secure' : '')
    );
  }
  valid(cookie:string|undefined,origin:string,secure:boolean,active:(b:Binding)=>boolean) {
    return Boolean(this.viewer(cookie,origin,secure,active));
  }
  // This display label cannot log in, mint a session, or authorize a request.
  viewer(cookie: string | undefined, origin: string, secure: boolean, active: (b: Binding) => boolean) {
    const name = (secure ? '__Host-acc_status' : 'acc_status') + '=';
    const parts = (cookie || '')
      .split(';')
      .map((p) => p.trim())
      .filter((p) => p.startsWith(name));
    if (parts.length !== 1) return undefined;
    const id = parts[0].slice(name.length);
    if (!/^ps_[a-f0-9]{64}$/.test(id)) return undefined;
    const key = hash(id),
      s = this.sessions.get(key);
    if (!s || s.origin !== origin) return undefined;
    if (s.until <= this.now() || !active(s.binding)) {
      this.sessions.delete(key);
      return undefined;
    }
    return {tag:s.tag,binding:s.binding};
  }
  locked(peer: string) {
    const s = this.failures.get(peer);
    if (!s) return false;
    if (s.until <= this.now()) {
      this.failures.delete(peer);
      return false;
    }
    return s.count >= 5;
  }
  fail(peer: string) {
    const now = this.now();
    for (const [k, v] of this.failures) if (v.until <= now) this.failures.delete(k);
    if (!this.failures.has(peer) && this.failures.size >= LIMIT)
      this.failures.delete(this.failures.keys().next().value!);
    const s = this.failures.get(peer) ?? { count: 0, until: now + LOCK };
    s.count++;
    this.failures.set(peer, s);
  }
  success(peer: string) {
    this.failures.delete(peer);
  }
  clear() {
    this.sessions.clear();
    this.failures.clear();
  }
}
