import type { UsageMetrics } from '../types';

export function formatDurationMs(ms?: number): string {
  if (!ms || ms <= 0) return '';
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(totalSec < 10 ? 1 : 0)}с`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}м ${secs.toString().padStart(2, '0')}с`;
}

export function formatStopwatch(startedAtIso: string | undefined, nowMs: number): string {
  if (!startedAtIso) return '00:00';
  const started = Date.parse(startedAtIso);
  if (Number.isNaN(started)) return '00:00';
  const sec = Math.max(0, Math.floor((nowMs - started) / 1000));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins.toString().padStart(2, '0')}:${rem.toString().padStart(2, '0')}`;
}

export function formatTokens(tokens?: number): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M tok`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tok`;
  return `${tokens} tok`;
}

export function formatCostUsd(cost?: number): string {
  if (!cost || cost <= 0) return '';
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

export function formatUsageCompact(usage?: UsageMetrics): string {
  if (!usage) return '';
  const parts: string[] = [];
  const dur = formatDurationMs(usage.durationMs);
  if (dur) parts.push(dur);
  const tok = formatTokens(usage.totalTokens);
  if (tok) parts.push(tok);
  const cost = formatCostUsd(usage.costUsd);
  if (cost) parts.push(cost);
  return parts.join(' · ');
}
