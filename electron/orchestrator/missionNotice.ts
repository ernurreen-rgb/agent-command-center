import { stripVTControlCharacters } from 'node:util';
import type { ApprovalRequest, Mission } from './types';
import { redactSecrets } from './driveSync';
import { clipVisible, type CleanText } from './streamPrivacy';
import { ACCEPTANCE_DETAILS_SEPARATOR } from './pipeline';

export const STATE_EVENTS = new Set([
  'agent_fallback',
  'mission_finished',
  'mission_completed',
  'mission_failed',
  'mission_blocked',
  'mission_aborted',
  'report_needs_approval',
  'approval_needed',
  'merge_queue_status',
]);
const privateTag = /<(\/?)(thinking|thought|reasoning|analysis|scratchpad|inner_monologue|system-reminder|developer_message|system_message)\b[^>]*(?:>|$)/gi;
// A public label can already precede the marker ("Approval: [thought] …").
const privateLine = /\[(?:thinking|thought|reasoning|analysis|scratchpad|inner_monologue|system-reminder|developer_message|system_message|debug|trace)(?:[ :][^\]]*)?\]|(?:^|:|\[(?:say|progress|stderr|error)\])\s*(?:thinking|thought|reasoning|analysis|scratchpad|inner_monologue|system-reminder|developer_message|system_message|(?:system|developer)\s+(?:prompt|message|instructions))\s*:/im;

/** Filter entire fields, including nested and unterminated private spans, before taking any prefix. */
export function noticeText(value: string, clean: CleanText = redactSecrets): string {
  const text = stripVTControlCharacters(value).replace(/\0/g, '');
  const stack: string[] = [];
  let visible = '', pos = 0;
  for (const token of text.matchAll(privateTag)) {
    if (!stack.length) visible += text.slice(pos, token.index);
    const tag = token[2].toLowerCase();
    if (!token[1]) stack.push(tag);
    else if (stack.at(-1) === tag) stack.pop();
    // An orphaned closing boundary has no trustworthy opening boundary.
    else if (!stack.length) visible = '';
    pos = token.index! + token[0].length;
  }
  if (!stack.length) visible += text.slice(pos);
  const marker = visible.search(privateLine);
  if (marker >= 0) visible = visible.slice(0, marker);
  visible = visible.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[REDACTED]');
  // Ordinary PR links are useful evidence. Other URL paths, queries and fragments may be credentials.
  return clean(visible).replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]').replace(/https?:\/\/[^\s<>"')]+/gi, raw => {
    try {
      const url = new URL(raw);
      if (url.hostname === 'github.com' && /^\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?$/.test(url.pathname))
        return url.origin + url.pathname;
      return url.origin;
    } catch { return '[REDACTED]'; }
  });
}

export const FINISH_EVENTS = new Set(['mission_finished', 'mission_completed', 'mission_failed', 'mission_blocked', 'approval_needed', 'report_needs_approval']);

export function shortPublic(value: unknown, max: number, clean: CleanText = redactSecrets): string {
  return clipVisible(
    noticeText(typeof value === 'string' ? value : '', clean)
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
      const safe = noticeText(original, clean);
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

export function reportPreview(value: string, clean: CleanText = redactSecrets): string {
  return clipVisible(noticeText(value, clean).split(/\r\n?|\n/).map(s => s.trim()).filter(Boolean).slice(0, 3).join('\n'), 320);
}

export function missionNotice(m: Mission, event: string, fallback: string, clean: CleanText = redactSecrets) {
  const directive = m.directives.at(-1);
  // A follow-up direct message can share a mission with an older chief report.
  const latest = m.reports.at(-1);
  const reportEvent = event === 'report_needs_approval' || event === 'report_submitted';
  const report = reportEvent || (!directive?.isDirect && latest && (!directive || latest.createdAt >= directive.createdAt)) ? latest : undefined;
  const reply = directive?.isDirect ? m.messages?.filter(msg => msg.kind === 'direct_reply' && msg.createdAt >= directive.createdAt).at(-1) : undefined;
  const isApproval = event === 'approval_needed';
  const summary = event === 'agent_fallback' || isApproval ? fallback : report?.summary || report?.title || reply?.body || fallback;
  const preview = reportPreview(summary, clean) || (isApproval ? 'Ожидается решение владельца.' : 'Откройте карточку миссии в ACC.');
  return {
    mission_id: shortPublic(m.id, 140, clean), event, title: publicMissionTitle(m, clean), status: m.status,
    summary: preview, last_report_summary: preview,
    ...(report && event !== 'agent_fallback' ? { report_title: shortPublic(report.title, 140, clean) } : {}),
    ...(m.remoteSource ? { remote_source: m.remoteSource } : {}),
  };
}
