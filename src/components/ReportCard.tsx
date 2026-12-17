import React, { useMemo } from 'react';
import { ExternalLink, FileCode } from 'lucide-react';
import { AGENT_META, type ReportItem } from '../types';
import { formatUsageCompact } from '../utils/format';

interface ReportCardProps {
  report: ReportItem;
  onOpenDiff: () => void;
  onOpenFile: (filePath: string) => void;
  onQuickDirective: (text: string) => void;
}

const FILE_EXT_RE =
  /\.(html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|json|md|txt|py|go|rs|java|c|cpp|h|hpp|yaml|yml|toml|sql|sh|ps1|cmd|bat|svg|png|jpe?g|webp|gif|pdf|env|xml|csv)(:\d+(?::\d+)?)?$/i;

export function looksLikeClickablePath(token: string): boolean {
  const clean = token.trim();
  if (!clean || clean.length > 220 || /\s/.test(clean)) return false;
  if (/^https?:\/\//i.test(clean)) return true;
  // UNC / device paths (\\host\share, //host/share): never make them clickable — opening them
  // leaks Windows credentials via SMB. The main process rejects them as well.
  if (/^[\\/]{2}/.test(clean)) return false;
  if (/^[a-zA-Z]:[\\/]/.test(clean)) return true;
  if (FILE_EXT_RE.test(clean)) return true;
  return false;
}

/** Local files rendered inside the Live Preview pane (HTML pages and Markdown documents). */
export function isPreviewableFile(filePath: string): boolean {
  const clean = filePath.trim();
  return !/^https?:\/\//i.test(clean) && /\.(html?|md|markdown)(:\d+(?::\d+)?)?$/i.test(clean);
}

function isBrowserFile(filePath: string): boolean {
  return isPreviewableFile(filePath) || /^https?:\/\//i.test(filePath);
}

function openFileTitle(filePath: string): string {
  if (isPreviewableFile(filePath)) return `Открыть в превью: ${filePath}`;
  if (/^https?:\/\//i.test(filePath)) return `Открыть в браузере: ${filePath}`;
  return `Открыть файл: ${filePath}`;
}

function renderFormattedText(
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
          className="my-2.5 p-3 rounded-lg bg-[#F7F7F5] dark:bg-[#191817] border border-[#EAEAE6] dark:border-[#2E2D2A] text-[12.5px] font-code text-[#262624] dark:text-[#DDDCD4] overflow-x-auto leading-relaxed"
        >
          <code>{inner}</code>
        </pre>
      );
    }

    const lines = block.split(/\r?\n/);
    return (
      <div key={bi} className="space-y-2">
        {lines.map((line, li) => {
          const trimmed = line.trim();
          if (!trimmed) return <div key={li} className="h-0.5" />;

          if (trimmed.startsWith('### ')) {
            return (
              <h4
                key={li}
                className="text-[13.5px] font-semibold text-[#1F1F1E] dark:text-[#ECEBE4] pt-1.5"
              >
                {trimmed.slice(4)}
              </h4>
            );
          }
          if (trimmed.startsWith('## ')) {
            return (
              <h3
                key={li}
                className="text-[14.5px] font-semibold text-[#1F1F1E] dark:text-[#ECEBE4] pt-2"
              >
                {trimmed.slice(3)}
              </h3>
            );
          }
          if (/^[-*•]\s+/.test(trimmed)) {
            return (
              <div
                key={li}
                className="flex items-start gap-2 pl-1 text-[14px] text-[#262624] dark:text-[#DAD9D1] leading-[1.6]"
              >
                <span className="text-[#9B9A93] mt-2 w-1 h-1 rounded-full bg-current shrink-0" />
                <span className="flex-1">
                  {renderInline(trimmed.replace(/^[-*•]\s+/, ''), onOpenFile)}
                </span>
              </div>
            );
          }
          return (
            <p
              key={li}
              className="text-[14px] text-[#262624] dark:text-[#DAD9D1] leading-[1.62]"
            >
              {renderInline(trimmed, onOpenFile)}
            </p>
          );
        })}
      </div>
    );
  });
}

function renderInline(
  line: string,
  onOpenFile: (filePath: string) => void
): React.ReactNode {
  const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`')) {
      const inner = part.slice(1, -1);
      if (looksLikeClickablePath(inner)) {
        return (
          <button
            key={idx}
            type="button"
            onClick={() => onOpenFile(inner)}
            title={openFileTitle(inner)}
            className="inline px-1 py-0.5 rounded bg-[#F2F1ED] hover:bg-[#E7E5DE] dark:bg-[#2C2B29] dark:hover:bg-[#383734] text-[#2C5B8F] dark:text-[#89A8E0] font-code text-[12.5px] underline decoration-transparent hover:decoration-current underline-offset-2 transition cursor-pointer"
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
  });
}

export const ReportCard: React.FC<ReportCardProps> = React.memo(({
  report,
  onOpenDiff,
  onOpenFile,
  onQuickDirective,
}) => {
  const authorMeta = AGENT_META[report.author];
  const usageLabel = formatUsageCompact(report.usage);
  const renderedSummary = useMemo(
    () => renderFormattedText(report.summary, onOpenFile),
    [report.summary, onOpenFile]
  );

  return (
    <article className="space-y-2.5">
      {/* Subtle single-line Claude Code Desktop disclosure header */}
      <div className="flex items-center gap-2 flex-wrap text-[12.5px] text-[#8A8983] dark:text-[#8E8D86]">
        <span>
          Отчёт от{' '}
          <span className="text-[#4B4A46] dark:text-[#C5C4BC] font-medium">
            {authorMeta.label}
          </span>
          {report.workersUsed.length > 0
            ? `, участвовал ${report.workersUsed.map((w) => AGENT_META[w].label).join(', ')}`
            : ''}
        </span>
        {usageLabel && (
          <>
            <span>·</span>
            <span className="font-code text-[11.5px]">{usageLabel}</span>
          </>
        )}
        {(report.filesChanged.length > 0 || report.diffSnapshot) && (
          <>
            <span>·</span>
            <button
              onClick={onOpenDiff}
              className="text-[#4B79A1] dark:text-[#89A8E0] hover:underline cursor-pointer"
            >
              Изменения ({report.filesChanged.length})
            </button>
          </>
        )}
      </div>

      {/* Headline + clean prose directly on white */}
      <div className="space-y-2">
        <h3 className="text-[15px] font-semibold text-[#1F1F1E] dark:text-[#F2F1EC]">
          {report.title}
        </h3>
        <div>{renderedSummary}</div>
      </div>

      {/* Clickable changed file chips (open HTML in browser, code in default editor) */}
      {report.filesChanged.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {report.filesChanged.slice(0, 8).map((file) => {
            const browser = isBrowserFile(file);
            return (
              <button
                key={file}
                type="button"
                onClick={() => onOpenFile(file)}
                title={openFileTitle(file)}
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-[#F7F7F5] hover:bg-[#ECEBE5] dark:bg-[#262523] dark:hover:bg-[#32312E] border border-[#EAEAE6] dark:border-[#343330] text-[11.5px] font-code text-[#3D3D3A] dark:text-[#D5D4CC] transition cursor-pointer"
              >
                {browser ? (
                  <ExternalLink className="w-3 h-3 text-[#4B79A1] dark:text-[#89A8E0] shrink-0" />
                ) : (
                  <FileCode className="w-3 h-3 text-[#8A8983] shrink-0" />
                )}
                <span className="truncate max-w-[240px]">{file}</span>
              </button>
            );
          })}
          {report.filesChanged.length > 8 && (
            <button
              type="button"
              onClick={onOpenDiff}
              className="text-[11.5px] text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer px-1"
            >
              +{report.filesChanged.length - 8} ещё
            </button>
          )}
        </div>
      )}

      {/* Risks if present */}
      {report.risks.length > 0 && (
        <div className="rounded-lg bg-[#FDF6F3] dark:bg-[#2F2420] border border-[#F2DCD2] dark:border-[#4A322A] px-3 py-2 text-[13px] text-[#7A3E2A] dark:text-[#E5B8A8]">
          {report.risks.map((risk, idx) => (
            <div key={idx}>• {renderInline(risk, onOpenFile)}</div>
          ))}
        </div>
      )}

      {/* Subtle inline next-step links (Claude style) */}
      {report.nextSteps.length > 0 && (
        <div className="pt-1 flex flex-wrap gap-2">
          {report.nextSteps.map((step, idx) => (
            <button
              key={idx}
              onClick={() => onQuickDirective(step)}
              className="px-2.5 py-1 rounded-lg bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#2A2926] dark:hover:bg-[#343330] border border-[#EAEAE6] dark:border-[#363532] text-xs text-[#3D3D3A] dark:text-[#D5D4CC] transition cursor-pointer"
            >
              {step}
            </button>
          ))}
        </div>
      )}
    </article>
  );
});
