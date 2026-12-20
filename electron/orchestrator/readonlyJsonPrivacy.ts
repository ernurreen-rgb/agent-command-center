import { redactSecrets } from './driveSync';

// Only trusted, in-process code may build this policy. It is not a transport DTO.
export type JsonPrivacy = { values: string[]; paths: string[] };
export function cleanOpaqueText(text: string, values: readonly string[]): string {
  for (const v of values) if (v) text = text.split(v).join('[REDACTED]');
  return redactSecrets(text);
}
export function samePrivacy(a: JsonPrivacy, b: JsonPrivacy): boolean {
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((v, i) => v === y[i]);
  return same(a.values, b.values) && same(a.paths, b.paths);
}
