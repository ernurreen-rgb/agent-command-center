import React, { useMemo, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import {
  type AgentAuthQuota,
  type AgentId,
  type CliStatus,
  type Mission,
} from '../types';
import { formatCostUsd, formatDurationMs, formatTokens } from '../utils/format';

interface QuotaModalProps {
  cliStatuses: Record<AgentId, CliStatus>;
  authQuotas: Record<AgentId, AgentAuthQuota>;
  missions: Mission[];
  onClose: () => void;
  onRefresh: () => Promise<void>;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots'];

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
}) => {
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const accStats = useMemo(() => {
    const map: Record<
      AgentId,
      { runs: number; totalTokens: number; durationMs: number; costUsd: number }
    > = {
      claude: { runs: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
      codex: { runs: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
      antigravity: { runs: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
      dots: { runs: 0, totalTokens: 0, durationMs: 0, costUsd: 0 },
    };
    for (const m of missions) {
      for (const r of m.runs) {
        const entry = map[r.agent];
        if (!entry) continue;
        entry.runs += 1;
        if (r.usage?.totalTokens) entry.totalTokens += r.usage.totalTokens;
        if (r.usage?.costUsd) entry.costUsd += r.usage.costUsd;
        if (r.usage?.durationMs) {
          entry.durationMs += r.usage.durationMs;
        } else if (r.startedAt && r.finishedAt) {
          const d = Date.parse(r.finishedAt) - Date.parse(r.startedAt);
          if (d > 0) entry.durationMs += d;
        }
      }
    }
    return map;
  }, [missions]);

  return (
    <div className="fixed inset-0 z-50 bg-black/30 dark:bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-6">
      <div className="w-full max-w-2xl max-h-[86vh] rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] shadow-2xl flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-[#1F1F1E] dark:text-[#ECEBE4]">
            Квоты и статус авторизации
          </h3>
          <div className="flex items-center gap-2">
            <button
              onClick={handleRefresh}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-xs text-[#5C5B57] dark:text-[#BDBCB4] cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Обновить</span>
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-[#7A7974] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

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

                  {cli.installed && (
                    <button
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
      </div>
    </div>
  );
};
