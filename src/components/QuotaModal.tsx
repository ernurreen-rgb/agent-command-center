import React, { useMemo, useState } from 'react';
import { BarChart3, Gauge, RefreshCw, X } from 'lucide-react';
import {
  AGENT_META,
  type AgentAuthQuota,
  type AgentId,
  type CliStatus,
  type Mission,
} from '../types';
import { formatCostUsd, formatDurationMs, formatTokens } from '../utils/format';
import { useModalEscape } from '../hooks/useModalEscape';

interface QuotaModalProps {
  cliStatuses: Record<AgentId, CliStatus>;
  authQuotas: Record<AgentId, AgentAuthQuota>;
  missions: Mission[];
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onSelectMission?: (missionId: string) => void;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];

function barColorClass(pct: number): string {
  if (pct >= 50) return 'bg-[#3D8B68]';
  if (pct >= 20) return 'bg-[#D97757]';
  return 'bg-[#B84A39]';
}

function formatResetTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffMs = ts - Date.now();
  if (diffMs > 0 && diffMs < 48 * 3600 * 1000) {
    const hrs = Math.floor(diffMs / 3600000);
    const mins = Math.floor((diffMs % 3600000) / 60000);
    return hrs > 0 ? `через ${hrs}ч ${mins}м` : `через ${mins}м`;
  }
  return new Date(ts).toLocaleString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const QuotaModal: React.FC<QuotaModalProps> = ({
  cliStatuses,
  authQuotas,
  missions,
  onClose,
  onRefresh,
  onSelectMission,
}) => {
  const [tab, setTab] = useState<'quotas' | 'usage'>('quotas');
  const [refreshing, setRefreshing] = useState(false);

  useModalEscape(onClose);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const { accStats, totals, topMissions } = useMemo(() => {
    const map: Record<
      AgentId,
      {
        runs: number;
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        durationMs: number;
        costUsd: number;
      }
    > = {
      claude: { runs: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
      codex: { runs: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
      antigravity: { runs: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
      dots: { runs: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
      duet: { runs: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
    };

    const missionRows: Array<{
      id: string;
      title: string;
      runs: number;
      totalTokens: number;
      costUsd: number;
      durationMs: number;
    }> = [];

    let totalRuns = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;
    let totalDurationMs = 0;

    for (const m of missions) {
      let mTokens = 0;
      let mCost = 0;
      let mDur = 0;
      for (const r of m.runs) {
        const entry = map[r.agent];
        if (!entry) continue;
        entry.runs += 1;
        totalRuns += 1;
        const tok =
          r.usage?.totalTokens ??
          ((r.usage?.inputTokens ?? 0) + (r.usage?.outputTokens ?? 0));
        if (r.usage?.inputTokens) entry.inputTokens += r.usage.inputTokens;
        if (r.usage?.outputTokens) entry.outputTokens += r.usage.outputTokens;
        if (tok > 0) {
          entry.totalTokens += tok;
          totalTokens += tok;
          mTokens += tok;
        }
        if (r.usage?.costUsd) {
          entry.costUsd += r.usage.costUsd;
          totalCostUsd += r.usage.costUsd;
          mCost += r.usage.costUsd;
        }
        let dur = r.usage?.durationMs ?? 0;
        if (!dur && r.startedAt && r.finishedAt) {
          const d = Date.parse(r.finishedAt) - Date.parse(r.startedAt);
          if (d > 0) dur = d;
        }
        if (dur > 0) {
          entry.durationMs += dur;
          totalDurationMs += dur;
          mDur += dur;
        }
      }
      if (m.runs.length > 0) {
        missionRows.push({
          id: m.id,
          title: m.title,
          runs: m.runs.length,
          totalTokens: mTokens,
          costUsd: mCost,
          durationMs: mDur,
        });
      }
    }

    missionRows.sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs);

    return {
      accStats: map,
      totals: {
        runs: totalRuns,
        totalTokens,
        costUsd: totalCostUsd,
        durationMs: totalDurationMs,
      },
      topMissions: missionRows.slice(0, 8),
    };
  }, [missions]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Квоты и расход"
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/30 dark:bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[86vh] rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="px-5 py-3 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-3">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTab('quotas')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs transition cursor-pointer ${
                tab === 'quotas'
                  ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4] font-semibold'
                  : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
              }`}
            >
              <Gauge className="w-3.5 h-3.5" />
              <span>Квоты и доступ</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('usage')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs transition cursor-pointer ${
                tab === 'usage'
                  ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4] font-semibold'
                  : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" />
              <span>Расход и токены</span>
            </button>
          </div>
          <div className="flex items-center gap-2">
            {tab === 'quotas' && (
              <button
                type="button"
                onClick={handleRefresh}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-xs text-[#5C5B57] dark:text-[#BDBCB4] cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                <span>Обновить</span>
              </button>
            )}
            <button
              type="button"
              aria-label="Закрыть"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-[#7A7974] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {tab === 'quotas' ? (
          <div className="flex-1 overflow-y-auto divide-y divide-[#EAEAE6] dark:divide-[#2E2D2A]">
            {AGENTS.map((id) => {
              const cli = cliStatuses[id];
              const info = authQuotas[id];
              const stats = accStats[id];

              const groupedQuotas = new Map<string, typeof info.quotas>();
              for (const q of info?.quotas ?? []) {
                const list = groupedQuotas.get(q.group) ?? [];
                list.push(q);
                groupedQuotas.set(q.group, list);
              }

              return (
                <div key={id} className="p-5 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 flex-wrap">
                      <span className="text-[13.5px] font-semibold text-[#1F1F1E] dark:text-[#ECEBE4]">
                        {cli.name}
                      </span>
                      <span className="text-xs text-[#7A7974]">
                        {!cli.installed
                          ? 'не установлен'
                          : info?.loggedIn === true
                            ? `вошёл${info.plan ? ` · ${info.plan}` : ''}${info.account ? ` · ${info.account}` : info.authMethod ? ` · ${info.authMethod}` : ''}`
                            : info?.loggedIn === false
                              ? 'требуется вход'
                              : 'проверка…'}
                      </span>
                    </div>

                    {cli.installed && id !== 'dots' && id !== 'duet' && (
                      <button
                        type="button"
                        onClick={() => void window.commandCenter.openCliLogin(id)}
                        className="text-xs text-[#C66547] dark:text-[#E28F72] hover:underline cursor-pointer shrink-0"
                      >
                        {info?.loggedIn ? 'Сменить аккаунт' : 'Войти'}
                      </button>
                    )}
                  </div>

                  {groupedQuotas.size > 0 && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {Array.from(groupedQuotas.entries()).map(([group, buckets]) => (
                        <div
                          key={group}
                          className="rounded-xl bg-[#F7F7F5] dark:bg-[#262523] p-3 space-y-2.5"
                        >
                          <div className="text-[11.5px] font-medium text-[#4B4A46] dark:text-[#C5C4BC]">
                            {group}
                          </div>
                          {buckets.map((q) => (
                            <div key={`${q.group}-${q.label}`} className="space-y-1">
                              <div className="flex items-center justify-between text-[11.5px]">
                                <span className="text-[#7A7974]">{q.label}</span>
                                <span className="font-code text-[#1F1F1E] dark:text-[#ECEBE4]">
                                  {q.percentRemaining}%
                                  {q.resetsAt ? (
                                    <span className="text-[#9B9A93] ml-1.5 text-[10.5px]">
                                      ({formatResetTime(q.resetsAt)})
                                    </span>
                                  ) : null}
                                </span>
                              </div>
                              <div className="h-1.5 rounded-full bg-[#E6E5E0] dark:bg-[#383733] overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${barColorClass(q.percentRemaining)}`}
                                  style={{ width: `${q.percentRemaining}%` }}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="text-[11.5px] text-[#8A8983] font-code">
                    В Command Center: {stats.runs} запуск(ов)
                    {stats.totalTokens > 0 ? ` · ${formatTokens(stats.totalTokens)}` : ''}
                    {stats.durationMs > 0 ? ` · ${formatDurationMs(stats.durationMs)}` : ''}
                    {stats.costUsd > 0 ? ` · ${formatCostUsd(stats.costUsd)}` : ''}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {/* Summary strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="rounded-xl bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] p-3">
                <div className="text-[11px] text-[#8A8983]">Запусков</div>
                <div className="text-base font-semibold font-code text-[#1F1F1E] dark:text-[#ECEBE4] mt-0.5">
                  {totals.runs}
                </div>
              </div>
              <div className="rounded-xl bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] p-3">
                <div className="text-[11px] text-[#8A8983]">Токены</div>
                <div className="text-base font-semibold font-code text-[#1F1F1E] dark:text-[#ECEBE4] mt-0.5">
                  {totals.totalTokens > 0 ? formatTokens(totals.totalTokens) : '—'}
                </div>
              </div>
              <div className="rounded-xl bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] p-3">
                <div className="text-[11px] text-[#8A8983]">Оценка ($)</div>
                <div className="text-base font-semibold font-code text-[#1F1F1E] dark:text-[#ECEBE4] mt-0.5">
                  {totals.costUsd > 0 ? formatCostUsd(totals.costUsd) : '—'}
                </div>
              </div>
              <div className="rounded-xl bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] p-3">
                <div className="text-[11px] text-[#8A8983]">Время работы</div>
                <div className="text-base font-semibold font-code text-[#1F1F1E] dark:text-[#ECEBE4] mt-0.5">
                  {totals.durationMs > 0 ? formatDurationMs(totals.durationMs) : '—'}
                </div>
              </div>
            </div>

            {/* Breakdown by agent */}
            <div className="space-y-2.5">
              <h4 className="text-xs font-medium text-[#8A8983]">По агентам</h4>
              <div className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] divide-y divide-[#EAEAE6] dark:divide-[#2E2D2A]">
                {AGENTS.map((id) => {
                  const stats = accStats[id];
                  const share =
                    totals.totalTokens > 0
                      ? Math.round((stats.totalTokens / totals.totalTokens) * 100)
                      : totals.runs > 0
                        ? Math.round((stats.runs / totals.runs) * 100)
                        : 0;
                  return (
                    <div key={id} className="p-3 space-y-1.5">
                      <div className="flex items-center justify-between gap-3 text-xs">
                        <div className="flex items-center gap-2">
                          <span className={`w-2 h-2 rounded-full ${AGENT_META[id].dotColor}`} />
                          <span className="font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                            {AGENT_META[id].label}
                          </span>
                          <span className="text-[11px] text-[#8A8983]">
                            {stats.runs} запуск(ов)
                          </span>
                        </div>
                        <div className="font-code text-[11.5px] text-[#5C5B57] dark:text-[#C5C4BC] flex items-center gap-2">
                          {stats.totalTokens > 0 && <span>{formatTokens(stats.totalTokens)}</span>}
                          {stats.costUsd > 0 && <span>{formatCostUsd(stats.costUsd)}</span>}
                          {stats.durationMs > 0 && (
                            <span className="text-[#8A8983]">{formatDurationMs(stats.durationMs)}</span>
                          )}
                        </div>
                      </div>
                      <div className="h-1.5 rounded-full bg-[#EFECE6] dark:bg-[#2E2D2A] overflow-hidden">
                        <div
                          className={`h-full rounded-full ${AGENT_META[id].dotColor}`}
                          style={{ width: `${share}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Top missions */}
            {topMissions.length > 0 && (
              <div className="space-y-2.5">
                <h4 className="text-xs font-medium text-[#8A8983]">Топ миссий по расходу</h4>
                <div className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] divide-y divide-[#EAEAE6] dark:divide-[#2E2D2A]">
                  {topMissions.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        onSelectMission?.(m.id);
                        onClose();
                      }}
                      className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-[#F7F7F5] dark:hover:bg-[#262523] transition cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-[#1F1F1E] dark:text-[#ECEBE4] truncate">
                          {m.title}
                        </div>
                        <div className="text-[11px] text-[#8A8983]">
                          {m.runs} запуск(ов)
                          {m.durationMs > 0 ? ` · ${formatDurationMs(m.durationMs)}` : ''}
                        </div>
                      </div>
                      <div className="font-code text-[11.5px] text-[#5C5B57] dark:text-[#C5C4BC] shrink-0 text-right">
                        {m.totalTokens > 0 ? formatTokens(m.totalTokens) : '—'}
                        {m.costUsd > 0 ? ` · ${formatCostUsd(m.costUsd)}` : ''}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
