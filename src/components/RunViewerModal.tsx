import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { AGENT_META, type AgentRunLog } from '../types';
import { formatStopwatch, formatUsageCompact } from '../utils/format';
import {
  formatToolCategoryLabel,
  groupStreamLines,
  type ParsedStreamEntry,
} from '../utils/streamFormat';
import { looksLikeClickablePath } from './ReportCard';

interface RunViewerModalProps {
  run: AgentRunLog;
  liveLines: string[];
  totalStepCount?: number;
  nowMs: number;
  onClose: () => void;
  onOpenInCli: () => void;
  onAbortRun: () => void;
  onOpenFile: (filePath: string) => void;
}

type RunTab = 'output' | 'steps' | 'prompt';

function renderRichText(
  text: string,
  onOpenFile: (filePath: string) => void
): React.ReactNode {
  const blocks = text.split(/(```[\s\S]*?```)/g);
  return blocks.map((block, bi) => {
    if (block.startsWith('```') && block.endsWith('```')) {
      const inner = block.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, '');
      return (
        <pre
          key={bi}
          className="my-2.5 p-3 rounded-lg bg-[#F7F7F5] dark:bg-[#171615] border border-[#EAEAE6] dark:border-[#2E2D2A] text-[12.5px] font-code text-[#262624] dark:text-[#DDDCD4] overflow-x-auto leading-relaxed"
        >
          <code>{inner}</code>
        </pre>
      );
    }
    const parts = block.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
    return (
      <span key={bi} className="whitespace-pre-wrap break-words">
        {parts.map((part, idx) => {
          if (part.startsWith('`') && part.endsWith('`')) {
            const inner = part.slice(1, -1);
            if (looksLikeClickablePath(inner)) {
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onOpenFile(inner)}
                  title={`Открыть: ${inner}`}
                  className="inline px-1 py-0.5 rounded bg-[#F2F1ED] hover:bg-[#E6E4DC] dark:bg-[#2C2B29] dark:hover:bg-[#383734] text-[#2C5B8F] dark:text-[#89A8E0] font-code text-[12.5px] cursor-pointer"
                >
                  {inner}
                </button>
              );
            }
            return (
              <code
                key={idx}
                className="px-1 py-0.5 rounded bg-[#F2F1ED] dark:bg-[#2C2B29] text-[#1F1F1E] dark:text-[#ECEBE4] font-code text-[12.5px]"
              >
                {inner}
              </code>
            );
          }
          if (part.startsWith('**') && part.endsWith('**')) {
            return (
              <strong key={idx} className="font-semibold text-[#141413] dark:text-[#F5F4EE]">
                {part.slice(2, -2)}
              </strong>
            );
          }
          return <React.Fragment key={idx}>{part}</React.Fragment>;
        })}
      </span>
    );
  });
}

function renderToolRow(
  tool: ParsedStreamEntry,
  key: string | number,
  onOpenFile: (filePath: string) => void
) {
  const catLabel = formatToolCategoryLabel(tool.toolCategory);
  const canClickFile =
    (tool.toolCategory === 'Read' || tool.toolCategory === 'Edit') &&
    tool.text &&
    !tool.text.includes(' ') &&
    looksLikeClickablePath(tool.text.replace(/^…\//, ''));

  return (
    <div
      key={key}
      className="flex items-baseline gap-2 text-[12px] leading-relaxed font-code text-[#5C5B57] dark:text-[#A8A79F] break-all"
    >
      <span className="shrink-0 text-[11px] font-sans font-medium text-[#8A8983] dark:text-[#7D7C75] min-w-[68px]">
        {catLabel}
      </span>
      {canClickFile ? (
        <button
          type="button"
          onClick={() => onOpenFile(tool.text.replace(/^…\//, ''))}
          className="text-left text-[#2C5B8F] dark:text-[#89A8E0] hover:underline cursor-pointer"
        >
          {tool.text}
        </button>
      ) : (
        <span className="text-[#3D3D3A] dark:text-[#C5C4BC]">{tool.text}</span>
      )}
    </div>
  );
}

export const RunViewerModal: React.FC<RunViewerModalProps> = ({
  run,
  liveLines,
  totalStepCount,
  nowMs,
  onClose,
  onOpenInCli,
  onAbortRun,
  onOpenFile,
}) => {
  const isRunning = run.status === 'running';
  const [tab, setTab] = useState<RunTab>(isRunning || !run.outputText ? 'steps' : 'output');
  const [verboseTools, setVerboseTools] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState(false);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const stepsEndRef = useRef<HTMLDivElement | null>(null);

  const rawLines = liveLines.length > 0 ? liveLines : run.streamLines ?? [];
  const lastRawLine = rawLines.length > 0 ? rawLines[rawLines.length - 1] : '';

  const grouped = useMemo(() => groupStreamLines(rawLines), [rawLines]);

  // Display clean meaningful step count (and never freeze at a rolling buffer cap!)
  const displayedStepCount = useMemo(() => {
    const cleanCount = grouped.entries.length;
    if (typeof totalStepCount === 'number' && totalStepCount > rawLines.length) {
      // Rolling buffer trimmed older lines: show clean entries + trimmed offset indicator
      return cleanCount + (totalStepCount - rawLines.length);
    }
    return cleanCount;
  }, [grouped.entries.length, rawLines.length, totalStepCount]);

  // Auto-scroll smoothly when pinned to bottom; triggered on lastRawLine + totalStepCount, not just lines.length!
  useEffect(() => {
    if (tab === 'steps' && isRunning && pinnedToBottom) {
      stepsEndRef.current?.scrollIntoView({ behavior: 'auto' });
    }
  }, [rawLines.length, lastRawLine, totalStepCount, tab, isRunning, pinnedToBottom]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el || tab !== 'steps') return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedToBottom(distFromBottom < 72);
  };

  const jumpToBottom = () => {
    setPinnedToBottom(true);
    stepsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  const toggleGroup = (id: string) => {
    setExpandedGroups((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const meta = AGENT_META[run.agent];
  const usageLabel = isRunning
    ? formatStopwatch(run.startedAt, nowMs)
    : formatUsageCompact(run.usage);

  const handleCopySession = () => {
    if (!run.sessionId) return;
    void navigator.clipboard.writeText(run.sessionId);
    setCopiedId(true);
    window.setTimeout(() => setCopiedId(false), 1400);
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/30 dark:bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl h-[82vh] rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2 min-w-0">
              {isRunning ? (
                <Loader2 className="w-3.5 h-3.5 text-[#C66547] animate-spin shrink-0" />
              ) : (
                <span className={`w-2 h-2 rounded-full shrink-0 ${meta.dotColor}`} />
              )}
              <h3 className="text-[14px] font-semibold text-[#1F1F1E] dark:text-[#ECEBE4] truncate">
                {meta.label}: {run.taskTitle.replace(/^Chief Directive:\s*/i, '')}
              </h3>
            </div>
            <div className="flex items-center gap-2 text-[11.5px] text-[#8A8983] flex-wrap">
              {usageLabel && <span className="font-code">{usageLabel}</span>}
              {run.sessionId && (
                <>
                  <span>·</span>
                  <button
                    type="button"
                    onClick={handleCopySession}
                    title="Скопировать ID сессии"
                    className="inline-flex items-center gap-1 font-code hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
                  >
                    <span>{run.sessionId.slice(0, 12)}</span>
                    {copiedId ? <Check className="w-3 h-3 text-[#3D8B68]" /> : <Copy className="w-3 h-3" />}
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isRunning && (
              <button
                type="button"
                onClick={onAbortRun}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#FDF6F3] hover:bg-[#F7E7DF] dark:bg-[#332420] border border-[#F2DCD2] dark:border-[#4A322A] text-xs font-medium text-[#B84A39] dark:text-[#E28F72] cursor-pointer"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                <span>Остановить</span>
              </button>
            )}

            <button
              type="button"
              onClick={onOpenInCli}
              title={`Открыть сессию в терминале (${meta.label} CLI)`}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#F2F1ED] hover:bg-[#E6E5DF] dark:bg-[#2C2B29] dark:hover:bg-[#363532] text-xs font-medium text-[#1F1F1E] dark:text-[#ECEBE4] transition cursor-pointer"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>Открыть в CLI</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29] text-[#7A7974] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="px-5 py-2 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-2 text-[12.5px] select-none bg-[#FAFAFA] dark:bg-[#1B1A19]">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setTab('output')}
              className={`px-3 py-1 rounded-md transition cursor-pointer ${
                tab === 'output'
                  ? 'bg-white dark:bg-[#2C2B29] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium shadow-2xs border border-[#EAEAE6] dark:border-[#363532]'
                  : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
              }`}
            >
              Результат
            </button>
            <button
              type="button"
              onClick={() => setTab('steps')}
              className={`px-3 py-1 rounded-md transition cursor-pointer ${
                tab === 'steps'
                  ? 'bg-white dark:bg-[#2C2B29] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium shadow-2xs border border-[#EAEAE6] dark:border-[#363532]'
                  : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
              }`}
            >
              Ход работы ({displayedStepCount})
            </button>
            <button
              type="button"
              onClick={() => setTab('prompt')}
              className={`px-3 py-1 rounded-md transition cursor-pointer ${
                tab === 'prompt'
                  ? 'bg-white dark:bg-[#2C2B29] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium shadow-2xs border border-[#EAEAE6] dark:border-[#363532]'
                  : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
              }`}
            >
              Задача
            </button>
          </div>

          {tab === 'steps' && grouped.toolCount > 0 && (
            <div className="flex items-center gap-1 text-[11.5px]">
              <button
                type="button"
                onClick={() => setVerboseTools(false)}
                className={`px-2 py-0.5 rounded transition cursor-pointer ${
                  !verboseTools
                    ? 'bg-[#EAEAE6] dark:bg-[#32312E] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                    : 'text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
                }`}
              >
                Как в CLI
              </button>
              <button
                type="button"
                onClick={() => setVerboseTools(true)}
                className={`px-2 py-0.5 rounded transition cursor-pointer ${
                  verboseTools
                    ? 'bg-[#EAEAE6] dark:bg-[#32312E] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                    : 'text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
                }`}
              >
                Все команды
              </button>
            </div>
          )}
        </div>

        {/* Body */}
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="relative flex-1 overflow-y-auto px-6 py-5 select-text"
        >
          {tab === 'output' && (
            <div className="text-[14px] text-[#262624] dark:text-[#DAD9D1] leading-[1.65] space-y-3">
              {run.errorText && (
                <div className="rounded-lg bg-[#FDF6F3] dark:bg-[#2F2420] border border-[#F2DCD2] dark:border-[#4A322A] px-3.5 py-2.5 text-[13px] text-[#7A3E2A] dark:text-[#E5B8A8]">
                  {run.errorText}
                </div>
              )}
              {run.outputText ? (
                <div>{renderRichText(run.outputText, onOpenFile)}</div>
              ) : isRunning ? (
                <div className="text-sm text-[#8A8983]">
                  Агент ещё работает — переключись на вкладку «Ход работы», чтобы следить в реальном времени.
                </div>
              ) : (
                <div className="text-sm text-[#8A8983]">Нет текстового вывода.</div>
              )}
            </div>
          )}

          {tab === 'steps' && (
            <div className="space-y-3.5 max-w-3xl">
              {grouped.blocks.length === 0 ? (
                <div className="text-[13px] text-[#8A8983]">
                  {isRunning ? 'Агент запускается, ожидаю первые мысли и шаги…' : 'Нет записанных шагов.'}
                </div>
              ) : (
                grouped.blocks.map((block, blockIdx) => {
                  const isLastBlock = blockIdx === grouped.blocks.length - 1;

                  if (block.type === 'tool_group') {
                    const isSingle = block.tools.length === 1;
                    const isOpen = verboseTools || Boolean(expandedGroups[block.id]);
                    const lastTool = block.tools[block.tools.length - 1];

                    if (isSingle && !verboseTools) {
                      return (
                        <div
                          key={block.id}
                          className="pl-4 border-l-2 border-[#EAEAE6] dark:border-[#2E2D2A] py-0.5"
                        >
                          {renderToolRow(lastTool, 0, onOpenFile)}
                        </div>
                      );
                    }

                    return (
                      <div key={block.id} className="space-y-1">
                        <button
                          type="button"
                          onClick={() => toggleGroup(block.id)}
                          className="inline-flex items-center gap-1.5 text-[12.5px] text-[#7A7974] dark:text-[#96958D] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] transition cursor-pointer select-none"
                        >
                          {isOpen ? (
                            <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>{block.summary}</span>
                          {isRunning && isLastBlock && (
                            <Loader2 className="w-3 h-3 text-[#C66547] animate-spin ml-1" />
                          )}
                        </button>

                        {!isOpen && isRunning && isLastBlock && (
                          <div className="pl-5 text-[11.5px] font-code text-[#8A8983] dark:text-[#7D7C75] truncate">
                            {formatToolCategoryLabel(lastTool.toolCategory)}: {lastTool.text}
                          </div>
                        )}

                        {isOpen && (
                          <div className="ml-1.5 pl-3.5 py-1.5 border-l-2 border-[#EAEAE6] dark:border-[#2E2D2A] space-y-1">
                            {block.tools.map((t, ti) => renderToolRow(t, ti, onOpenFile))}
                          </div>
                        )}
                      </div>
                    );
                  }

                  const { entry } = block;

                  if (entry.kind === 'say') {
                    return (
                      <div key={block.id} className="flex items-start gap-2.5">
                        <span
                          className={`mt-[8px] w-1.5 h-1.5 rounded-full shrink-0 ${meta.dotColor}`}
                        />
                        <div className="min-w-0 flex-1 text-[13.5px] leading-[1.6] text-[#1F1F1E] dark:text-[#ECEBE4]">
                          {renderRichText(entry.text, onOpenFile)}
                        </div>
                      </div>
                    );
                  }

                  if (entry.kind === 'thought') {
                    return (
                      <div key={block.id} className="flex items-start gap-2.5">
                        <span className="mt-[8px] w-1.5 h-1.5 rounded-full shrink-0 bg-[#B6B5AE] dark:bg-[#5E5D57]" />
                        <div className="min-w-0 flex-1 text-[13px] leading-[1.6] text-[#5C5B57] dark:text-[#A8A79F]">
                          {renderRichText(entry.text, onOpenFile)}
                          <span className="ml-2 text-[11px] text-[#9B9A93] dark:text-[#6E6D66] select-none">
                            · мысль
                          </span>
                        </div>
                      </div>
                    );
                  }

                  if (entry.kind === 'error') {
                    return (
                      <div
                        key={block.id}
                        className="rounded-lg bg-[#FDF6F3] dark:bg-[#2F2420] border border-[#F2DCD2] dark:border-[#4A322A] px-3 py-2 text-[12.5px] font-code text-[#B84A39] dark:text-[#E28F72] whitespace-pre-wrap break-words"
                      >
                        {entry.text}
                      </div>
                    );
                  }

                  return (
                    <div
                      key={block.id}
                      className="text-[11.5px] text-[#9B9A93] dark:text-[#6E6D66] pl-4"
                    >
                      {entry.text}
                    </div>
                  );
                })
              )}

              {isRunning && grouped.blocks.length > 0 && (
                <div className="flex items-center gap-2 pt-1 text-[12px] text-[#8A8983]">
                  <Loader2 className="w-3 h-3 text-[#C66547] animate-spin" />
                  <span>Агент продолжает работу…</span>
                </div>
              )}

              <div ref={stepsEndRef} />
            </div>
          )}

          {tab === 'prompt' && (
            <div className="text-[13.5px] text-[#262624] dark:text-[#DAD9D1] whitespace-pre-wrap leading-relaxed break-words">
              {run.prompt}
            </div>
          )}

          {tab === 'steps' && isRunning && !pinnedToBottom && (
            <button
              type="button"
              onClick={jumpToBottom}
              className="sticky bottom-2 left-full -translate-x-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#1F1F1E] hover:bg-[#3A3A37] dark:bg-[#ECEBE4] dark:hover:bg-white text-white dark:text-[#1F1F1E] text-[11.5px] font-medium shadow-lg cursor-pointer transition"
            >
              <ArrowDown className="w-3 h-3" />
              <span>К новым шагам</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
