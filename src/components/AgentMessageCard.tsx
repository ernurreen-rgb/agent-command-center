import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { AGENT_META, type AgentId, type AgentMessage } from '../types';
import { formatUsageCompact } from '../utils/format';
import { looksLikeClickablePath } from './ReportCard';

interface AgentMessageCardProps {
  message: AgentMessage;
  chiefAgent: AgentId;
  onInspectRun?: (runId: string) => void;
  onOpenFile?: (filePath: string) => void;
}

function renderMessageBody(
  body: string,
  onOpenFile?: (filePath: string) => void
): React.ReactNode {
  if (!onOpenFile) return body;
  const parts = body.split(/(`[^`\n]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`')) {
      const inner = part.slice(1, -1);
      if (looksLikeClickablePath(inner)) {
        return (
          <button
            key={idx}
            type="button"
            onClick={() => onOpenFile(inner)}
            title={`Открыть: ${inner}`}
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
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export const AgentMessageCard: React.FC<AgentMessageCardProps> = React.memo(({
  message,
  onInspectRun,
  onOpenFile,
}) => {
  const isDirectReply = message.kind === 'direct_reply';
  const [expanded, setExpanded] = useState(isDirectReply);

  const fromMeta = AGENT_META[message.from];
  const isToUser = message.to === 'user';
  const toMeta = !isToUser ? AGENT_META[message.to as AgentId] : null;
  const usageLabel = formatUsageCompact(message.usage);

  // Direct reply from a model sits directly on the clean white canvas like Claude's text
  if (isDirectReply) {
    return (
      <article className="space-y-2">
        <div className="flex items-center gap-2 text-[12.5px] text-[#8A8983] dark:text-[#8E8D86]">
          <span className="text-[#4B4A46] dark:text-[#C5C4BC] font-medium">
            {fromMeta.label}
          </span>
          <span>· прямой ответ</span>
          {usageLabel && <span className="font-code text-[11.5px]">· {usageLabel}</span>}
          {message.runId && onInspectRun && (
            <button
              onClick={() => onInspectRun(message.runId!)}
              className="hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:underline cursor-pointer"
            >
              · лог
            </button>
          )}
        </div>
        <div className="text-[14px] text-[#262624] dark:text-[#DAD9D1] whitespace-pre-wrap leading-[1.62] break-words">
          {renderMessageBody(message.body, onOpenFile)}
        </div>
      </article>
    );
  }

  // Inter-agent delegation & reply — exact Claude Code Desktop style:
  // "Сообщение из вложенной сессии  <Title> >"
  const isDelegation = message.kind === 'delegation';

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5 flex-wrap text-[13px] text-[#7A7974] dark:text-[#96958D]">
        <button
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1.5 hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] transition cursor-pointer text-left"
        >
          {message.status === 'running' ? (
            <Loader2 className="w-3.5 h-3.5 text-[#C66547] animate-spin shrink-0" />
          ) : null}

          <span>
            {isDelegation
              ? `Поручение ${fromMeta.label} → ${toMeta?.label}`
              : `Ответ от ${fromMeta.label} → ${toMeta?.label}`}
          </span>

          <span className="underline underline-offset-4 decoration-[#C9C8C1] dark:decoration-[#52514C] text-[#3D3D3A] dark:text-[#D5D4CC]">
            {message.title}
          </span>

          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-75" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-75" />
          )}
        </button>

        {usageLabel && (
          <span className="text-[11.5px] font-code text-[#9B9A93] dark:text-[#75746E]">
            {usageLabel}
          </span>
        )}

        {message.runId && onInspectRun && (
          <button
            onClick={() => onInspectRun(message.runId!)}
            className="text-[11.5px] text-[#9B9A93] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:underline cursor-pointer ml-1"
          >
            лог
          </button>
        )}
      </div>

      {expanded && (
        <div className="ml-0.5 pl-3.5 border-l-2 border-[#E6E5E0] dark:border-[#343330] py-1 text-[13px] text-[#3D3D3A] dark:text-[#CBCAC2] whitespace-pre-wrap leading-relaxed break-words">
          {renderMessageBody(message.body, onOpenFile)}
        </div>
      )}
    </div>
  );
});
