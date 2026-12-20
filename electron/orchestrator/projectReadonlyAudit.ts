import path from 'node:path';
import { appendLocalAudit, safeId } from './localAudit';
import type { DriveSync } from './driveSync';
import { CHECK_NAMES } from './projectReadonlyChecks';
import { clipBytes, publicText, type Args, type Clean } from './projectReadonlyTools';
import { validateRelative } from './projectReadonlyPaths';

function shortPublicArg(value: string, clean: Clean): string {
  if (value.length > 2048 || /[\r\n\0]/.test(value)) return '[withheld]';
  const safe = publicText(value, clean);
  // Common literal token/key patterns are explicitly redacted by clean. Other likely
  // direct secrets, URLs, host paths and opaque high-entropy inputs need not be journaled.
  if (safe !== value && /\[REDACTED|\[OMITTED/.test(safe)) return '[REDACTED]';
  if (
    /(?:^|[\s(])(?:\/[a-z0-9_.~-]|[a-z]:[\\/]|\\\\)|(?:https?|file):\/\/|\b[A-Za-z0-9_-]{24,}\b/i.test(
      safe
    ) ||
    /(?:password|passwd|key|secret|token)\s*[:=]/i.test(safe)
  )
    return '[withheld]';
  return clipBytes(safe, 200);
}
export function auditArgs(args: Args, clean: Clean, missionId?: string, projectLabel?: string): Args {
  const out: Args = {};
  for (const k of [
    'project_path',
    'mission_id',
    'query',
    'glob',
    'base',
    'path',
    'check',
    'max_results',
    'max_lines',
    'start_line',
    'regex',
    'case_sensitive',
  ]) {
    if (!Object.hasOwn(args, k)) continue;
    const v = args[k];
    if (k === 'mission_id')
      out[k] = typeof v === 'string' && v === missionId ? shortPublicArg(v, clean) : '[withheld]';
    else if (k === 'project_path') out[k] = projectLabel ?? '[withheld]';
    else if (k === 'path') {
      try {
        out[k] = shortPublicArg(validateRelative(v), clean);
      } catch {
        out[k] = '[withheld]';
      }
    } else if (k === 'regex' || k === 'case_sensitive') out[k] = typeof v === 'boolean' ? v : '[withheld]';
    else if (['start_line', 'max_lines', 'max_results'].includes(k))
      out[k] = typeof v === 'number' && Number.isSafeInteger(v) ? v : '[withheld]';
    else if (
      typeof v === 'string' &&
      (k !== 'check' ||
        CHECK_NAMES.includes(v as (typeof CHECK_NAMES)[number]) ||
        ['git status', 'git log', 'git log -n 20', 'git diff --stat'].includes(v))
    )
      out[k] = shortPublicArg(v, clean);
    else out[k] = '[withheld]';
  }
  return out;
}
interface ToolAuditRecord {
  phase: 'tool';
  request_id: string;
  at: string;
  source: string;
  mission_id?: string;
  tool: string;
  args: Args;
  ok: boolean;
  outcome: string;
  result_bytes: number;
  duration_ms: number;
  error?: string;
}
export async function writeReadonlyAudit(
  record: ToolAuditRecord | {
    phase: 'delivery'; at: string; request_id: string; mission_id?: string;
    ok: false; outcome: 'unauthorized'; http_status: 401; result_bytes: number;
  },
  drive: DriveSync | null,
  logs: string | null,
  fallback: string,
  localReason?: string
) {
  const line = JSON.stringify(record);
  // A local app-data fallback also records denials when Drive is intentionally disabled.
  let failed = false;
  if (drive) {
    if (!(await drive.logRemote(line))) failed = true;
  }
  if (record.mission_id && logs) {
    try {
      await appendLocalAudit(path.join(logs, safeId(record.mission_id)), 'duet-audit.jsonl', line);
    } catch {
      failed = true;
    }
  }
  // Reasons for indistinguishable read refusals never go to Drive or a shared mission log.
  if (localReason || (!drive && !failed)) await appendLocalAudit(fallback, 'duet-audit.jsonl',
    localReason ? JSON.stringify({ ...record, local_reason: localReason }) : line);
  if (failed) throw new Error('Audit unavailable.');
}
