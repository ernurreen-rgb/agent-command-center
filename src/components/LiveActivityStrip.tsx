import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Square } from 'lucide-react';
import { AGENT_META, type AgentRunLog } from '../types';
import { formatStopwatch } from '../utils/format';
import {
  countToolSteps,
  formatToolCategoryLabel,
  getLatestLiveSummary,
  groupStreamLines,
} from '../utils/streamFormat';

interface LiveActivityStripProps {
  runningRuns: AgentRunLog[];
  liveStreams: Record<string, string[]>;
  nowMs: number;
  defaultExpanded?: boolean;
  onInspectRun: (runId: string) => void;
  onAbortRun: (runId: string) => void;
}

export const LiveActivityStrip: React.FC<LiveActivityStripProps> = React.memo(({
  runningRuns,
  liveStreams,
  nowMs,
  defaultExpanded = false,
  onInspectRun,
  onAbortRun,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded);

  React.useEffect(() => {
    if (defaultExpanded) {
      setExpanded(true);
    }
  }, [defaultExpanded]);

  const summary = useMemo(() => {
    let totalSteps = 0;
    let latest: { kind: string; text: string; toolCategory?: string } | null = null;
    let earliestStart = runningRuns[0]?.startedAt;

    for (const run of runningRuns) {
      if (earliestStart && run.startedAt < earliestStart) {
        earliestStart = run.startedAt;
      }
      const lines = liveStreams[run.id] ?? run.streamLines ?? [];
      totalSteps += countToolSteps(lines);
      const runLatest = getLatestLiveSummary(lines);
      if (runLatest) {
        latest = runLatest;
      }
    }

    return { totalSteps, latest, earliestStart };
  }, [runningRuns, liveStreams]);

  if (runningRuns.length === 0) {
    return (
      <div className="flex items-center gap-2 text-[13px] text-[#8A8983] dark:text-[#8E8D86]">
        <Loader2 className="w-3.5 h-3.5 text-[#C66547] animate-spin shrink-0" />
        <span>Выполняется…</span>
      </div>
    );
  }

  const elapsed = formatStopwatch(summary.earliestStart, nowMs);
  const uniqueAgents = Array.from(new Set(runningRuns.map((r) => r.agent)));
  const headerLabel =
    uniqueAgents.length > 1
      ? `Работают параллельно: ${uniqueAgents.map((a) => AGENT_META[a].label).join(', ')}`
      : `Работает ${AGENT_META[uniqueAgents[0]].label}`;

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-2 text-left text-[13px] text-[#6B6A64] dark:text-[#A5A49B] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] transition cursor-pointer"
      >
        <Loader2 className="w-3.5 h-3.5 text-[#C66547] animate-spin shrink-0" />
        <span className="font-medium text-[#3D3D3A] dark:text-[#D5D4CC]">{headerLabel}</span>
        {summary.totalSteps > 0 && (
          <span className="text-[12px] text-[#8A8983]">
            · {summary.totalSteps}{' '}
            {summary.totalSteps % 100 >= 11 && summary.totalSteps % 100 <= 19
              ? 'шагов'
              : summary.totalSteps % 10 === 1
                ? 'шаг'
                : summary.totalSteps % 10 >= 2 && summary.totalSteps % 10 <= 4
                  ? 'шага'
                  : 'шагов'}
          </span>
        )}
        {elapsed && (
          <span className="font-code text-[11.5px] text-[#8A8983]">· {elapsed}</span>
        )}
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-[#8A8983] shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-[#8A8983] shrink-0" />
        )}
      </button>

      {!expanded && summary.latest && (
        <div
          className={`pl-5.5 text-[12.5px] truncate ${
            summary.latest.kind === 'error'
              ? 'text-[#B84A39] dark:text-[#E28F72]'
              : summary.latest.kind === 'tool'
                ? 'text-[#7A7974] dark:text-[#8E8D86] font-code text-[12px]'
                : 'text-[#5C5B57] dark:text-[#A8A79F]'
          }`}
        >
          {summary.latest.kind === 'tool'
            ? `${formatToolCategoryLabel(summary.latest.toolCategory)}: ${summary.latest.text}`
            : summary.latest.kind === 'thought'
              ? `Мысль: ${summary.latest.text}`
              : summary.latest.text}
        </div>
      )}

      {expanded && (
        <div className="ml-1.5 pl-3.5 border-l-2 border-[#E6E5E0] dark:border-[#343330] space-y-2.5 py-1">
          {runningRuns.map((run) => {
            const rawLines = liveStreams[run.id] ?? run.streamLines ?? [];
            const grouped = groupStreamLines(rawLines);
            const recentBlocks = grouped.blocks.slice(-16);
            const runElapsed = formatStopwatch(run.startedAt, nowMs);

            return (
              <div key={run.id} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${AGENT_META[run.agent].dotColor}`}
                    />
                    <span className="font-medium text-[#3D3D3A] dark:text-[#D5D4CC]">
                      {AGENT_META[run.agent].label}
                    </span>
                    <span className="text-[#8A8983] truncate">
                      · {run.taskTitle.replace(/^Chief Directive:\s*/i, '')}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 text-[11px] text-[#8A8983]">
                    {runElapsed && <span className="font-code">{runElapsed}</span>}
                    <button
                      type="button"
                      onClick={() => onInspectRun(run.id)}
                      className="hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:underline cursor-pointer"
                    >
                      лог
                    </button>
                    <button
                      type="button"
                      onClick={() => onAbortRun(run.id)}
                      title="Остановить этот запуск"
                      className="p-0.5 rounded hover:bg-[#F2F1ED] dark:hover:bg-[#32312E] text-[#8A8983] hover:text-[#B84A39] cursor-pointer"
                    >
                      <Square className="w-2.5 h-2.5 fill-current" />
                    </button>
                  </div>
                </div>

                <div className="rounded-lg bg-[#F7F7F5] dark:bg-[#191817] border border-[#EAEAE6] dark:border-[#2E2D2A] px-3.5 py-2.5 text-[12.5px] leading-relaxed max-h-72 overflow-y-auto space-y-2 select-text">
                  {recentBlocks.length === 0 ? (
                    <div className="text-[#9B9A93] text-[12px]">Инициализация…</div>
                  ) : (
                    recentBlocks.map((block) => {
                      if (block.type === 'tool_group') {
                        const lastTool = block.tools[block.tools.length - 1];
                        return (
                          <div
                            key={block.id}
                            className="text-[11.5px] text-[#7A7974] dark:text-[#8E8D86] space-y-0.5"
                          >
                            <div>{block.summary}</div>
                            <div className="font-code text-[11px] text-[#8A8983] dark:text-[#75746E] truncate">
                              {formatToolCategoryLabel(lastTool.toolCategory)}: {lastTool.text}
                            </div>
                          </div>
                        );
                      }
                      const { entry } = block;
                      if (entry.kind === 'error') {
                        return (
                          <div
                            key={block.id}
                            className="font-code text-[11.5px] text-[#B84A39] dark:text-[#E28F72] break-words whitespace-pre-wrap"
                          >
                            {entry.text}
                          </div>
                        );
                      }
                      if (entry.kind === 'thought') {
                        return (
                          <div
                            key={block.id}
                            className="flex items-start gap-2 text-[12px] text-[#6B6A64] dark:text-[#96958D]"
                          >
                            <span className="mt-[7px] w-1 h-1 rounded-full bg-[#B6B5AE] shrink-0" />
                            <span className="break-words whitespace-pre-wrap">
                              {entry.text}
                              <span className="ml-1.5 text-[10.5px] text-[#9B9A93]">· мысль</span>
                            </span>
                          </div>
                        );
                      }
                      if (entry.kind === 'say') {
                        return (
                          <div
                            key={block.id}
                            className="flex items-start gap-2 text-[12.5px] text-[#1F1F1E] dark:text-[#ECEBE4]"
                          >
                            <span
                              className={`mt-[7px] w-1.5 h-1.5 rounded-full shrink-0 ${AGENT_META[run.agent].dotColor}`}
                            />
                            <span className="break-words whitespace-pre-wrap">{entry.text}</span>
                          </div>
                        );
                      }
                      return (
                        <div key={block.id} className="text-[11px] text-[#9B9A93]">
                          {entry.text}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
