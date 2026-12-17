import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader2, Square, Terminal, X } from 'lucide-react';
import { AGENT_META, type AgentRunLog } from '../types';
import { formatStopwatch, formatUsageCompact } from '../utils/format';
import { looksLikeClickablePath } from './ReportCard';

interface RunViewerModalProps {
  run: AgentRunLog;
  liveLines: string[];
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

export const RunViewerModal: React.FC<RunViewerModalProps> = ({
  run,
  liveLines,
  nowMs,
  onClose,
  onOpenInCli,
  onAbortRun,
  onOpenFile,
}) => {
  const isRunning = run.status === 'running';
  const [tab, setTab] = useState<RunTab>(isRunning || !run.outputText ? 'steps' : 'output');
  const [copiedId, setCopiedId] = useState(false);
  const stepsEndRef = useRef<HTMLDivElement | null>(null);

  const lines = liveLines.length > 0 ? liveLines : run.streamLines ?? [];

  useEffect(() => {
    if (tab === 'steps' && isRunning) {
      stepsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [lines.length, tab, isRunning]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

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
        <div className="px-5 py-2 border-b border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center gap-1 text-[12.5px] select-none bg-[#FAFAFA] dark:bg-[#1B1A19]">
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
            Лог шагов ({lines.length})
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

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 select-text">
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
                  Агент ещё работает — переключись на вкладку «Лог шагов», чтобы следить в реальном времени.
                </div>
              ) : (
                <div className="text-sm text-[#8A8983]">Нет текстового вывода.</div>
              )}
            </div>
          )}

          {tab === 'steps' && (
            <div className="rounded-xl border border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#171615] p-4 font-code text-[12px] leading-relaxed space-y-1">
              {lines.length === 0 ? (
                <div className="text-[#8A8983]">Ожидаю вывод…</div>
              ) : (
                lines.map((line, i) => (
                  <div
                    key={i}
                    className={`break-words whitespace-pre-wrap ${
                      line.startsWith('[error]') || line.startsWith('[stderr]')
                        ? 'text-[#B84A39] dark:text-[#E28F72]'
                        : line.startsWith('Tool →')
                          ? 'text-[#3B5998] dark:text-[#89A8E0]'
                          : 'text-[#3D3D3A] dark:text-[#C5C4BC]'
                    }`}
                  >
                    {line}
                  </div>
                ))
              )}
              <div ref={stepsEndRef} />
            </div>
          )}

          {tab === 'prompt' && (
            <div className="text-[13.5px] text-[#262624] dark:text-[#DAD9D1] whitespace-pre-wrap leading-relaxed break-words">
              {run.prompt}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
