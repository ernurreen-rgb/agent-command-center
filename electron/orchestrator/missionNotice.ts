import type { ApprovalRequest, Mission } from './types';
import { redactSecrets } from './driveSync';
import { clipVisible, type CleanText } from './streamPrivacy';
import { ACCEPTANCE_DETAILS_SEPARATOR } from './pipeline';

export const STATE_EVENTS = new Set([
  'agent_fallback',
  'mission_finished',
  'mission_completed',
  'mission_failed',
  'mission_aborted',
  'report_needs_approval',
  'approval_needed',
  'merge_queue_status',
]);
export function shortPublic(value: unknown, max: number, clean: CleanText = redactSecrets): string {
  return clipVisible(
    clean(typeof value === 'string' ? value : '')
      .replace(/\s+/g, ' ')
      .trim(),
    max
  );
}

export function publicMissionTitle(m: Mission, clean: CleanText = redactSecrets): string {
  // Old automatically generated titles could have been clipped across a token. If the
  // stored title is that exact prefix, re-create the same label from the redacted source.
  if (m.title.endsWith('…')) {
    const prefix = m.title.slice(0, -1).trimEnd();
    const directive = prefix && m.directives.find((d) => d.text.trim().startsWith(prefix));
    if (directive) {
      const original = directive.text.trim();
      const safe = clean(original);
      if (safe !== original) return shortPublic(safe, Math.min(200, m.title.length), clean);
    }
  }
  return shortPublic(m.title, 200, clean) || 'Миссия ' + shortPublic(m.id, 140, clean);
}

export function publicApprovalDescription(
  m: Mission,
  a: ApprovalRequest,
  clean: CleanText = redactSecrets
): string {
  if (a.kind !== 'pipeline_acceptance') return shortPublic(a.description, 360, clean);
  const separator = a.description.indexOf(ACCEPTANCE_DETAILS_SEPARATOR);
  if (separator === -1) return shortPublic(a.description, 360, clean);
  // Full acceptance cards embed raw directives and Git diff. Expose the actual opening
  // paragraph and the already user-visible reviewer report, never the evidence envelope.
  const report = m.reports.find(
    (r) => r.createdAt === a.createdAt && r.author === a.author && r.status === 'needs_approval'
  );
  const lead = a.description.slice(0, separator);
  const verdict = shortPublic(report?.summary || report?.title, 200, clean);
  return shortPublic(verdict ? lead + '\nВердикт: ' + verdict : lead, 360, clean);
}

export function reportPreview(value: string, clean: CleanText): string {
  const publicText = clean(value.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/<(thinking|analysis|system-reminder|developer_message|system_message)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ''));
  return clipVisible(publicText.split(/\r\n?|\n/).map(s => s.trim()).filter(Boolean).slice(0, 3).join('\n'), 320);
}

export function missionNotice(m: Mission, event: string, fallback: string, clean: CleanText = redactSecrets) {
  const report = m.reports.at(-1);
  // Only the report's public summary is eligible. Clean the whole field BEFORE
  // selecting lines (multi-line keys and a token crossing the clip boundary).
  if (event === 'agent_fallback') {
    return {mission_id:shortPublic(m.id,140,clean),event,title:publicMissionTitle(m,clean),status:m.status,
      last_report_summary:shortPublic(fallback,500,clean),...(m.remoteSource?{remote_source:m.remoteSource}:{})};
  }
  if (event === 'mission_finished') {
    return { mission_id: shortPublic(m.id, 140, clean), event, title: publicMissionTitle(m, s => reportPreview(s, clean)),
      status: m.status, remote_source: m.remoteSource,
      ...(report ? { report_title: shortPublic(reportPreview(report.title, clean), 140, clean) } : {}),
      last_report_summary: reportPreview(report?.summary || report?.title || '', clean) };
  }
  return {
    mission_id: shortPublic(m.id, 140, clean),
    event,
    title: publicMissionTitle(m, clean),
    status: m.status,
    last_report_summary: shortPublic(report?.summary || report?.title || fallback, 500, clean),
    ...(report ? { report_title: shortPublic(report.title, 140, clean) } : {}),
    ...(m.remoteSource ? { remote_source: m.remoteSource } : {}),
  };
}
