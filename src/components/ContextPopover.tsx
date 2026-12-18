import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, RotateCcw } from 'lucide-react';
import {
  AGENT_META,
  type AgentContextBreakdown,
  type AgentId,
  type CliStatus,
} from '../types';

interface ContextPopoverProps {
  activeAgent: AgentId;
  onSelectAgent: (agent: AgentId) => void;
  contextMap: Record<AgentId, AgentContextBreakdown> | null;
  cliStatuses: Record<AgentId, CliStatus>;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onResetContext: (agent: AgentId) => Promise<void>;
  onClose: () => void;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];

export function formatTokensRu(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    const str = Number.isInteger(val) ? String(val) : val.toFixed(1).replace('.', ',');
    return `${str} млн`;
  }
  if (tokens >= 1_000) {
    const val = tokens / 1_000;
    const str = val >= 100 ? val.toFixed(1).replace('.', ',') : val.toFixed(1).replace('.', ',');
    return `${str.replace(/,0$/, '')} тыс.`;
  }
  return String(Math.round(tokens));
}

function formatPctRu(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0,0 %';
  return `${pct.toFixed(1).replace('.', ',')} %`;
}

function formatRelativeAgo(iso?: string): string {
  if (!iso) return '';
  const diffMs = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diffMs) || diffMs < 0) return '';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'только что';
  if (mins < 60) return `${mins} мин назад`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} ч назад`;
  const days = Math.floor(hrs / 24);
  return `${days} дн назад`;
}

export const ContextPopover: React.FC<ContextPopoverProps> = ({
  activeAgent,
  onSelectAgent,
  contextMap,
  cliStatuses,
  loading,
  onRefresh,
  onResetContext,
  onClose,
}) => {
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const data = contextMap?.[activeAgent];

  const toggleGroup = (id: string) => {
    setExpandedGroups((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleReset = async () => {
    setResetting(true);
    try {
      await onResetContext(activeAgent);
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="w-[372px] max-h-[76vh] rounded-2xl border border-[#E6E5E0] dark:border-[#363532] bg-white dark:bg-[#242321] shadow-[0_12px_40px_rgba(0,0,0,0.13)] flex flex-col overflow-hidden text-[13px] select-none z-50">
      {/* Header + Agent Switcher */}
      <div className="px-4 pt-3.5 pb-2.5 border-b border-[#F0EFEA] dark:border-[#2F2E2B] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[14px] font-semibold text-[#1F1F1E] dark:text-[#ECEBE4]">
            Контекст
          </span>

          <div className="flex items-center gap-1">
            {AGENTS.map((a) => {
              const installed = cliStatuses[a]?.installed;
              const pct = contextMap?.[a]?.usedPercent ?? 0;
              const hasSess = contextMap?.[a]?.hasSession;
              return (
                <button
                  key={a}
                  type="button"
                  disabled={!installed}
                  onClick={() => onSelectAgent(a)}
                  className={`px-2 py-0.5 rounded-md text-[11.5px] transition cursor-pointer disabled:opacity-35 ${
                    activeAgent === a
                      ? 'bg-[#F2F1ED] dark:bg-[#343330] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                      : 'text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
                  }`}
                >
                  {AGENT_META[a].label}
                  {hasSess && pct > 0 ? ` ${pct}%` : ''}
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => void onRefresh()}
              disabled={loading}
              title="Обновить данные контекста"
              className="p-1 ml-0.5 rounded-md text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#F2F1ED] dark:hover:bg-[#343330] cursor-pointer disabled:opacity-40"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Main Used % + Token ratio + Multi-segment colored bar */}
        {data ? (
          <div className="space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[14.5px] font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                Использовано: {data.usedPercent} %
              </span>
              <span className="text-[12.5px] text-[#7A7974] dark:text-[#96958D] tabular-nums">
                {formatTokensRu(data.usedTokens)} / {formatTokensRu(data.contextWindow)}
              </span>
            </div>

            {/* Segmented Context Bar (exact Claude Desktop look) */}
            <div className="h-[6px] w-full rounded-full bg-[#EAEAE6] dark:bg-[#383734] overflow-hidden flex gap-[1.5px]">
              {data.segments.map((seg) => {
                const widthPct = Math.max(0.6, (seg.tokens / data.contextWindow) * 100);
                return (
                  <div
                    key={seg.id}
                    title={`${seg.label}: ${formatTokensRu(seg.tokens)} (${formatPctRu(seg.percent)})`}
                    style={{ width: `${widthPct}%`, backgroundColor: seg.color }}
                    className="h-full first:rounded-l-full last:rounded-r-full transition-all duration-300"
                  />
                );
              })}
              {data.autocompactBuffer > 0 && (
                <div
                  title={`Буфер автосжатия: ${formatTokensRu(data.autocompactBuffer)}`}
                  style={{
                    width: `${Math.max(1, (data.autocompactBuffer / data.contextWindow) * 100)}%`,
                  }}
                  className="h-full bg-[#C9C8C1] dark:bg-[#575651]"
                />
              )}
            </div>
          </div>
        ) : (
          <div className="text-xs text-[#8A8983] py-2">Загрузка…</div>
        )}
      </div>

      {/* Scrollable Breakdown Body */}
      {data && (
        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3.5">
          {!data.hasSession ? (
            <div className="text-[12.5px] text-[#7A7974] dark:text-[#96958D] leading-relaxed">
              У {AGENT_META[activeAgent].label} ещё нет активной сессии в этой миссии — окно
              контекста свободно ({formatTokensRu(data.contextWindow)} токенов).
            </div>
          ) : (
            <>
              {/* Active Segments Legend */}
              <div className="space-y-2">
                {data.segments.map((seg) => (
                  <div
                    key={seg.id}
                    className="flex items-center justify-between gap-2 text-[12.5px]"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="w-2.5 h-2.5 rounded-[3px] shrink-0"
                        style={{ backgroundColor: seg.color }}
                      />
                      <span className="text-[#4B4A46] dark:text-[#CBCAC2] truncate">
                        {seg.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 shrink-0 tabular-nums">
                      <span className="text-[#7A7974] dark:text-[#96958D]">
                        {formatTokensRu(seg.tokens)}
                      </span>
                      <span className="w-[46px] text-right font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                        {formatPctRu(seg.percent)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              {/* Buffer + Free Space rows */}
              <div className="pt-2.5 border-t border-[#F0EFEA] dark:border-[#2F2E2B] space-y-2 text-[12.5px]">
                {data.autocompactBuffer > 0 && (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <span className="w-2.5 h-2.5 rounded-[3px] bg-[#C9C8C1] dark:bg-[#575651] shrink-0" />
                      <span className="text-[#6B6A64] dark:text-[#96958D]">
                        Буфер автосжатия
                      </span>
                    </div>
                    <div className="flex items-center gap-3 shrink-0 tabular-nums">
                      <span className="text-[#7A7974] dark:text-[#96958D]">
                        {formatTokensRu(data.autocompactBuffer)}
                      </span>
                      <span className="w-[46px] text-right font-medium text-[#4B4A46] dark:text-[#BDBCB4]">
                        {formatPctRu((data.autocompactBuffer / data.contextWindow) * 100)}
                      </span>
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="w-2.5 h-2.5 rounded-[3px] bg-[#EFECE6] dark:bg-[#3A3935] border border-[#E2E1DC] dark:border-[#4A4944] shrink-0" />
                    <span className="text-[#6B6A64] dark:text-[#96958D]">Свободное место</span>
                  </div>
                  <div className="flex items-center gap-3 shrink-0 tabular-nums">
                    <span className="text-[#7A7974] dark:text-[#96958D]">
                      {formatTokensRu(data.freeTokens)}
                    </span>
                    <span className="w-[46px] text-right font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">
                      {formatPctRu(data.freePercent)}
                    </span>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* Expandable Detail Accordions (MCP Tools, System Tools, Memory Files, Used Tools) */}
          {data.details.length > 0 && (
            <div className="pt-2.5 border-t border-[#F0EFEA] dark:border-[#2F2E2B] space-y-1">
              {data.details.map((grp) => {
                const open = Boolean(expandedGroups[grp.id]);
                return (
                  <div key={grp.id}>
                    <button
                      type="button"
                      onClick={() => toggleGroup(grp.id)}
                      className="w-full py-1 flex items-center justify-between gap-2 text-[12.5px] text-[#4B4A46] dark:text-[#C5C4BC] hover:text-[#1F1F1E] dark:hover:text-white transition cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        {open ? (
                          <ChevronDown className="w-3.5 h-3.5 text-[#8A8983] shrink-0" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-[#8A8983] shrink-0" />
                        )}
                        <span className="truncate">{grp.label}</span>
                      </span>
                      <span className="text-[12px] text-[#8A8983] tabular-nums shrink-0">
                        {grp.count}
                      </span>
                    </button>

                    {open && (
                      <div className="pl-5.5 pr-1 pb-1.5 pt-0.5 space-y-1 max-h-36 overflow-y-auto">
                        {grp.items.map((item, idx) => (
                          <div
                            key={`${item.name}-${idx}`}
                            className="flex items-center justify-between gap-2 text-[11.5px] text-[#6B6A64] dark:text-[#9E9D95]"
                          >
                            <span className="font-code truncate">{item.name}</span>
                            <span className="tabular-nums shrink-0 text-[#8A8983]">
                              {item.detail ? `${item.detail} ` : ''}
                              {item.tokens ? formatTokensRu(item.tokens) : ''}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Quiet Footer: Model / Compaction Status + Reset Context */}
      {data && (
        <div className="px-4 py-2.5 border-t border-[#F0EFEA] dark:border-[#2F2E2B] bg-[#FAFAFA] dark:bg-[#1D1C1B] flex items-center justify-between gap-2 text-[11.5px] text-[#8A8983]">
          <span className="truncate">
            {data.lastCompactedAt
              ? `Сжато ${formatRelativeAgo(data.lastCompactedAt)}`
              : data.model
                ? data.model
                : data.hasSession && data.sessionId
                  ? `Сессия · ${data.sessionId.slice(0, 8)}`
                  : 'Новая сессия'}
          </span>

          {data.hasSession && (
            <button
              type="button"
              onClick={() => void handleReset()}
              disabled={resetting}
              title="Начать новый чистый контекст для этой модели (история в ленте сохранится)"
              className="inline-flex items-center gap-1 text-[#5C5B57] dark:text-[#BDBCB4] hover:text-[#C66547] dark:hover:text-[#E28F72] transition cursor-pointer shrink-0 disabled:opacity-40"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Сбросить контекст</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
