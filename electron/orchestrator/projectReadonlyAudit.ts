import path from 'node:path';
import { appendLocalAudit, safeId } from './localAudit';
import type { DriveSync } from './driveSync';
import { CHECK_NAMES } from './projectReadonlyChecks';
import { publicText, type Args, type Clean } from './projectReadonlyTools';
import { validateRelative } from './projectReadonlyPaths';

export function auditArgs(args: Args, clean: Clean): Args {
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
    // Free-form input need not be copied to a durable shared log. Never log file content, absolute
    // paths, raw requests/invalid strings, regexes, search terms or credentials (even unrecognised).
    if (k === 'path') {
      try {
        out[k] = publicText(validateRelative(v), clean).slice(0, 160);
      } catch {
        out[k] = '[withheld]';
      }
    } else if (k === 'check' && CHECK_NAMES.includes(v as (typeof CHECK_NAMES)[number])) out[k] = v;
    else if (typeof v === 'boolean' || (typeof v === 'number' && Number.isSafeInteger(v))) out[k] = v;
    else out[k] = '[withheld]';
  }
  return out;
}
interface AuditRecord {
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
  record: AuditRecord,
  drive: DriveSync | null,
  logs: string | null,
  fallback: string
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
  if (!drive && !failed) await appendLocalAudit(fallback, 'duet-audit.jsonl', line);
  if (failed) throw new Error('Audit unavailable.');
}
