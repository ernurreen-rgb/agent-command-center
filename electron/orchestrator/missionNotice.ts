import type { Mission } from './types';
import { redactSecrets } from './driveSync';

export const STATE_EVENTS = new Set(['mission_completed', 'mission_failed', 'mission_aborted', 'report_needs_approval', 'approval_needed']);
export function shortPublic(value: unknown, max: number, clean = redactSecrets) {
  return clean(typeof value === 'string' ? value : '').replace(/https?:\/\/[^\s<>"']+/gi, '[URL скрыт]')
    .replace(/\s+/g, ' ').trim().slice(0,max);
}

/** The desktop synthesizes titles by copying the beginning of a directive. Do not send a
 * raw prompt under the guise of a title. Deliberately assigned human titles remain intact. */
export function publicMissionTitle(m: Mission, clean = redactSecrets): string {
  const title = shortPublic(m.title,200,clean);
  const visible = title.replace(/[.…]+$/u,'').trim();
  const rawPrefix = m.title.trim().replace(/[.…]+$/u,'').trim();
  return rawPrefix && m.directives.some(d => d.text.trim().startsWith(rawPrefix) ||
    (visible && shortPublic(d.text,200,clean).startsWith(visible)))
    ? 'Миссия ' + shortPublic(m.id,140,clean) : title;
}

export function missionNotice(m: Mission, event: string, fallback: string, clean = redactSecrets) {
  const report = m.reports.at(-1);
  // Auto-generated cards may consist entirely of the raw runner reply/error.
  const auto = report && m.runs.some(r => (r.outputText && report.summary.includes(r.outputText))
    || (r.errorText && report.summary.includes(r.errorText)));
  return { mission_id: shortPublic(m.id,140,clean), event, title: publicMissionTitle(m,clean), status: m.status,
    last_report_summary: shortPublic(report && !auto ? (report.summary || report.title) : fallback,500,clean),
    ...(report && !auto ? { report_title: shortPublic(report.title,140,clean) } : {}),
    ...(m.remoteSource ? { remote_source: m.remoteSource } : {}) };
}
