import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Square } from 'lucide-react';
import { AGENT_META, type AgentRunLog } from '../types';
import { formatStopwatch } from '../utils/format';

interface LiveActivityStripProps {
  runningRuns: AgentRunLog[];
  liveStreams: Record<string, string[]>;
  nowMs: number;
  defaultExpanded?: boolean;
  onInspectRun: (runId: string) => void;
  onAbortRun: (runId: string) => void;
}

function summarizeStepLine(line: string): string {
  const clean = line.trim();
  if (!clean) return '';
  if (clean.startsWith('Tool →')) {
    return clean.replace(/^Tool →\s*/, 'Инструмент: ').slice(0, 120);
  }
  return clean.slice(0, 120);
}

function isStepLine(line: string): boolean {
  const c = line.trim();
  return (
    c.startsWith('Tool →') ||
    c.startsWith('[tool]') ||
    c.startsWith('Running ') ||
    c.startsWith('Command:') ||
    c.startsWith('Step ')
  );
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
    let latestLine = '';
    let earliestStart = runningRuns[0]?.startedAt;

    for (const run of runningRuns) {
      if (earliestStart && run.startedAt < earliestStart) {
        earliestStart = run.startedAt;
      }
      const lines = liveStreams[run.id] ?? run.streamLines ?? [];
      for (const l of lines) {
        if (isStepLine(l)) totalSteps++;
      }
      for (let i = lines.length - 1; i >= 0; i--) {
        const candidate = lines[i].trim();
        if (candidate && !candidate.startsWith('[system]') && candidate.length > 2) {
          latestLine = summarizeStepLine(candidate);
          break;
        }
      }
    }

    return { totalSteps, latestLine, earliestStart };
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
            {summary.totalSteps === 1
              ? 'шаг'
              : summary.totalSteps < 5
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

      {!expanded && summary.latestLine && (
        <div className="pl-5.5 text-[12px] text-[#8A8983] dark:text-[#7D7C75] font-code truncate">
          {summary.latestLine}
        </div>
      )}

      {expanded && (
        <div className="ml-1.5 pl-3.5 border-l-2 border-[#E6E5E0] dark:border-[#343330] space-y-2.5 py-1">
          {runningRuns.map((run) => {
            const lines = (liveStreams[run.id] ?? run.streamLines ?? []).filter(
              (l) => l.trim().length > 0
            );
            const recent = lines.slice(-24);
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

                <div className="rounded-lg bg-[#F7F7F5] dark:bg-[#191817] border border-[#EAEAE6] dark:border-[#2E2D2A] px-3 py-2.5 font-code text-[11.5px] leading-relaxed max-h-72 overflow-y-auto space-y-0.5 select-text">
                  {recent.length === 0 ? (
                    <div className="text-[#9B9A93]">Инициализация…</div>
                  ) : (
                    recent.map((line, idx) => (
                      <div
                        key={idx}
                        className={`break-words whitespace-pre-wrap ${
                          line.startsWith('[error]') || line.startsWith('[stderr]')
                            ? 'text-[#B84A39] dark:text-[#E28F72]'
                            : line.startsWith('Tool →')
                              ? 'text-[#3B5998] dark:text-[#89A8E0]'
                              : 'text-[#4B4A46] dark:text-[#BDBCB4]'
                        }`}
                      >
                        {line}
                      </div>
                    ))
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
