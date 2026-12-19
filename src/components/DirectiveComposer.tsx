import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Clock,
  Folder,
  GitBranch,
  HardDrive,
  ImagePlus,
  ListPlus,
  Play,
  Plus,
  Square,
  X,
} from 'lucide-react';
import {
  AGENT_META,
  EFFORT_OPTIONS,
  type AgentContextBreakdown,
  type AgentId,
  type AttachmentItem,
  type CliStatus,
  type EffortLevel,
  type ModelOption,
  type MissionMode,
  type MissionPipeline,
  type PipelineRoles,
  type QueuedMessage,
  type WorkspaceMode,
} from '../types';
import { AttachmentThumb, primeAttachmentPreview } from './AttachmentPreview';
import { CleanSelect, type CleanSelectOption } from './CleanSelect';
import { PipelineModeSelect, PipelineStatus } from './PipelineControls';
import { ContextPopover, formatTokensRu } from './ContextPopover';

export type ComposerTarget = 'chief' | AgentId;

export interface QuotaWarningInfo {
  agent: AgentId;
  usedPct: number;
  bucketLabel?: string;
  resetsAt?: string;
  fallbackAgent?: AgentId;
}

interface DirectiveComposerProps {
  value: string;
  onChange: (v: string) => void;
  attachments: AttachmentItem[];
  onAddAttachments: (items: AttachmentItem[]) => void;
  onRemoveAttachment: (id: string) => void;
  onPreviewAttachment: (att: AttachmentItem) => void;
  onSend: () => void;
  onAbort: () => void;
  isRunning: boolean;
  elapsedLabel?: string;
  queuedMessages: QueuedMessage[];
  onRemoveQueued: (queueId: string) => void;
  onSendQueuedNow: (queueId: string) => void;
  quotaWarning?: QuotaWarningInfo | null;
  onApplyQuotaFallback?: (fallbackAgent: AgentId) => void;
  activeProjectPath: string;
  chiefAgent: AgentId;
  missionMode: MissionMode;
  pipelineRoles: PipelineRoles;
  pipelineTurn?: MissionPipeline;
  modeLocked: boolean;
  onSelectMissionMode: (mode: MissionMode) => void;
  composerTarget: ComposerTarget;
  onChangeComposerTarget: (target: ComposerTarget) => void;
  onPickFolder: () => void;
  onSelectWorkspaceMode: (mode: WorkspaceMode) => void;
  cliStatuses: Record<AgentId, CliStatus>;
  selectedModel: string;
  availableModelsForTarget: ModelOption[];
  onChangeTargetModel: (model: string) => void;
  selectedEffort: EffortLevel;
  onChangeTargetEffort: (effort: EffortLevel) => void;
  workspaceMode: WorkspaceMode;
  targetInstalled: boolean;
  showSuggestions: boolean;
  contextMap: Record<AgentId, AgentContextBreakdown> | null;
  contextPopoverOpen: boolean;
  contextPopoverAgent: AgentId;
  contextLoading: boolean;
  onToggleContextPopover: (open: boolean, agent?: AgentId) => void;
  onSelectContextAgent: (agent: AgentId) => void;
  onRefreshContext: () => Promise<void>;
  onResetAgentContext: (agent: AgentId) => Promise<void>;
}

const SUGGESTIONS = [
  'Проведи аудит проекта и составь план',
  'Распараллель задачу между агентами',
  'Реализуй фичу в worktree и пришли отчёт',
];

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function formatResetShort(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export const DirectiveComposer: React.FC<DirectiveComposerProps> = ({
  value,
  onChange,
  attachments,
  onAddAttachments,
  onRemoveAttachment,
  onPreviewAttachment,
  onSend,
  onAbort,
  isRunning,
  elapsedLabel,
  queuedMessages,
  onRemoveQueued,
  onSendQueuedNow,
  quotaWarning,
  onApplyQuotaFallback,
  activeProjectPath,
  chiefAgent,
  missionMode, pipelineRoles, pipelineTurn, modeLocked, onSelectMissionMode,
  composerTarget,
  onChangeComposerTarget,
  onPickFolder,
  onSelectWorkspaceMode,
  cliStatuses,
  selectedModel,
  availableModelsForTarget,
  onChangeTargetModel,
  selectedEffort,
  onChangeTargetEffort,
  workspaceMode,
  targetInstalled,
  showSuggestions,
  contextMap,
  contextPopoverOpen,
  contextPopoverAgent,
  contextLoading,
  onToggleContextPopover,
  onSelectContextAgent,
  onRefreshContext,
  onResetAgentContext,
}) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const contextAnchorRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!contextPopoverOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (contextAnchorRef.current && !contextAnchorRef.current.contains(e.target as Node)) {
        onToggleContextPopover(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [contextPopoverOpen, onToggleContextPopover]);

  const effectiveAgent: AgentId = missionMode === 'pipeline' ? pipelineRoles.workerAgent : composerTarget === 'chief' ? chiefAgent : composerTarget;
  const isDirectMode = composerTarget !== 'chief';
  const meta = AGENT_META[effectiveAgent] ?? AGENT_META[chiefAgent];

  const folderName = activeProjectPath
    ? activeProjectPath.split(/[/\\]/).filter(Boolean).pop() || activeProjectPath
    : 'проект';

  const hasContent = value.trim().length > 0 || attachments.length > 0;
  const canSubmit = targetInstalled && hasContent;

  const saveImageFiles = async (files: File[]) => {
    const imageFiles = files.filter((f) => f.type.startsWith('image/'));
    if (imageFiles.length === 0) return;

    const saved: AttachmentItem[] = [];
    for (const file of imageFiles) {
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const item = await window.commandCenter.saveAttachment({
          name: file.name || `screenshot-${Date.now()}.png`,
          mimeType: file.type || 'image/png',
          base64Data: dataUrl,
        });
        primeAttachmentPreview(item.path, dataUrl);
        saved.push(item);
      } catch {
        // ignore unreadable file
      }
    }
    if (saved.length > 0) {
      onAddAttachments(saved);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void saveImageFiles(imageFiles);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      void saveImageFiles(files);
    }
  };

  const handlePickImages = async () => {
    const picked = await window.commandCenter.pickImages();
    if (picked.length > 0) {
      onAddAttachments(picked);
      textareaRef.current?.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (canSubmit) {
        onSend();
      }
    }
  };

  const recipientOptions: CleanSelectOption[] = [
    { value: 'chief', label: `Главный: ${AGENT_META[chiefAgent].label}` },
    ...AGENTS.map((a) => ({
      value: a,
      label: `Напрямую: ${AGENT_META[a].label}`,
      disabled: !cliStatuses[a]?.installed,
    })),
  ];

  const modelOptions: CleanSelectOption[] = [
    { value: '', label: `${meta.label} (по умолч.)` },
    ...availableModelsForTarget.map((opt) => ({ value: opt.id, label: opt.label })),
    ...(selectedModel && !availableModelsForTarget.some((opt) => opt.id === selectedModel)
      ? [{ value: selectedModel, label: selectedModel }]
      : []),
  ];

  const activeModelObj = availableModelsForTarget.find((m) => m.id === selectedModel);
  const effortOptions: CleanSelectOption[] = EFFORT_OPTIONS.filter((opt) => {
    if (opt.id === '') return true;
    if (effectiveAgent === 'codex' && opt.id === 'max') return false;
    if (effectiveAgent === 'antigravity' && activeModelObj?.effortSlugs) {
      return Boolean(activeModelObj.effortSlugs[opt.id]);
    }
    return true;
  }).map((opt) => ({
    value: opt.id,
    label: opt.id === '' ? 'Effort: авто' : opt.label,
  }));

  return (
    <div className="shrink-0 px-6 pb-3.5 pt-2 bg-white dark:bg-[#1F1E1D]">
      <div className="max-w-[700px] mx-auto space-y-2">
        {/* Subtle Quota Warning + 1-click Fallback Banner */}
        {quotaWarning && (
          <div className="px-3 py-1.5 rounded-xl bg-[#FDF6F3] dark:bg-[#2E231F] border border-[#F0D9CE] dark:border-[#4A322A] flex items-center justify-between gap-3 text-[12px]">
            <div className="flex items-center gap-2 text-[#7A3E2A] dark:text-[#E5B8A8] min-w-0">
              <AlertTriangle className="w-3.5 h-3.5 text-[#C66547] shrink-0" />
              <span className="truncate">
                Лимит {AGENT_META[quotaWarning.agent].label}:{' '}
                <strong className="font-semibold">{quotaWarning.usedPct}%</strong>
                {quotaWarning.bucketLabel ? ` (${quotaWarning.bucketLabel})` : ''}
                {quotaWarning.resetsAt ? ` · сброс в ${formatResetShort(quotaWarning.resetsAt)}` : ''}
              </span>
            </div>
            {quotaWarning.fallbackAgent && onApplyQuotaFallback && (
              <button
                type="button"
                onClick={() => onApplyQuotaFallback(quotaWarning.fallbackAgent!)}
                className="px-2.5 py-0.5 rounded-md bg-white hover:bg-[#F7F3F0] dark:bg-[#3A2B26] dark:hover:bg-[#49362F] border border-[#E6CFC4] dark:border-[#5C4035] text-[11.5px] font-medium text-[#7A3E2A] dark:text-[#F0C9BA] transition cursor-pointer shrink-0"
              >
                Переключить на {AGENT_META[quotaWarning.fallbackAgent].label}
              </button>
            )}
          </div>
        )}

        {/* Message Queue Strip (shown when follow-ups are queued while agents work) */}
        {queuedMessages.length > 0 && (
          <div className="rounded-xl border border-[#EAEAE6] dark:border-[#343330] bg-[#F7F7F5] dark:bg-[#242321] px-3 py-2 space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#7A7974] dark:text-[#96958D]">
              <Clock className="w-3 h-3" />
              <span>В очереди ({queuedMessages.length}) — запустится автоматически</span>
            </div>
            <div className="space-y-1">
              {queuedMessages.map((item) => {
                const targetLabel =
                  item.target === 'chief'
                    ? AGENT_META[item.chiefAgent || chiefAgent].label
                    : `→ ${AGENT_META[item.target].label}`;
                return (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 text-[12px] bg-white dark:bg-[#1F1E1D] border border-[#EAEAE6] dark:border-[#32312E] rounded-lg px-2.5 py-1.5"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-[11px] text-[#8A8983] shrink-0">{targetLabel}</span>
                      <span className="text-[#1F1F1E] dark:text-[#ECEBE4] truncate">
                        {item.text || `[${item.attachments?.length ?? 0} скриншотов]`}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => onSendQueuedNow(item.id)}
                        title="Прервать текущую задачу и отправить сейчас"
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-[#5C5B57] dark:text-[#BDBCB4] hover:bg-[#F2F1ED] dark:hover:bg-[#2E2D2A] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] transition cursor-pointer"
                      >
                        <Play className="w-2.5 h-2.5" />
                        <span>Сейчас</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onRemoveQueued(item.id)}
                        title="Убрать из очереди"
                        className="p-0.5 rounded text-[#8A8983] hover:text-[#B84A39] hover:bg-[#F2F1ED] dark:hover:bg-[#2E2D2A] cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {showSuggestions && !isRunning && attachments.length === 0 && (
          <div className="flex flex-wrap gap-1.5 pb-1">
            {SUGGESTIONS.map((s) => (
              <button
                key={s}
                onClick={() => {
                  onChange(s);
                  textareaRef.current?.focus();
                }}
                className="px-2.5 py-1 rounded-lg bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#2A2926] dark:hover:bg-[#33322E] border border-[#EAEAE6] dark:border-[#363532] text-xs text-[#575651] dark:text-[#BDBCB4] transition cursor-pointer"
              >
                {s}
              </button>
            ))}
          </div>
        )}

        {missionMode === 'pipeline' && <PipelineStatus roles={pipelineRoles} turn={pipelineTurn} />}
        {/* Slim single-bar Claude Code Desktop input box — stays active during runs for queueing! */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          className={`rounded-xl border transition shadow-[0_1px_4px_rgba(0,0,0,0.03)] px-3 py-2 ${
            dragging
              ? 'border-[#C66547] bg-[#FDF6F3] dark:bg-[#2C2420]'
              : 'border-[#E2E1DC] dark:border-[#3A3935] bg-white dark:bg-[#282725] focus-within:border-[#C9C7BE] dark:focus-within:border-[#52514B]'
          }`}
        >
          {/* Attached screenshot thumbnails strip */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 pb-2.5 pt-0.5 px-0.5">
              {attachments.map((att) => (
                <AttachmentThumb
                  key={att.id}
                  attachment={att}
                  size="sm"
                  onOpen={onPreviewAttachment}
                  onRemove={() => onRemoveAttachment(att.id)}
                />
              ))}
            </div>
          )}

          <div className="flex items-end gap-2">
            <button
              type="button"
              onClick={() => void handlePickImages()}
              title="Прикрепить скриншот / изображение (или вставь через Ctrl+V)"
              className="p-1 mb-0.5 rounded-md text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#F2F1ED] dark:hover:bg-[#343330] transition cursor-pointer shrink-0"
            >
              {dragging ? (
                <ImagePlus className="w-4 h-4 text-[#C66547]" />
              ) : (
                <Plus className="w-4 h-4" />
              )}
            </button>

            <textarea
              ref={textareaRef}
              rows={1}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={handleKeyDown}
              placeholder={
                dragging
                  ? 'Отпусти, чтобы прикрепить скриншот…'
                  : isRunning
                    ? 'Напиши следующую задачу — встанет в очередь (Enter)…'
                    : isDirectMode
                      ? `Написать напрямую ${meta.label} (Ctrl+V для скриншота)…`
                      : `Введите указ для ${meta.label} (Ctrl+V для скриншота)…`
              }
              className="flex-1 resize-none bg-transparent py-1 text-[13.5px] text-[#1F1F1E] dark:text-[#ECEBE4] placeholder:text-[#9B9A93] dark:placeholder:text-[#75746E] focus:outline-none max-h-36 leading-relaxed"
            />

            <div className="flex items-center gap-1.5 mb-0.5 shrink-0">
              {isRunning && elapsedLabel && (
                <span className="font-code text-[11px] text-[#8A8983] dark:text-[#96958D] mr-0.5">
                  {elapsedLabel}
                </span>
              )}

              {isRunning && hasContent && (
                <button
                  type="button"
                  onClick={onSend}
                  disabled={!canSubmit}
                  title="Добавить в очередь (Enter)"
                  className="h-7 px-2 rounded-lg bg-[#F2F1ED] hover:bg-[#E6E5DF] dark:bg-[#343330] dark:hover:bg-[#403F3B] text-[#1F1F1E] dark:text-[#ECEBE4] inline-flex items-center gap-1 text-[11.5px] font-medium transition cursor-pointer disabled:opacity-40"
                >
                  <ListPlus className="w-3.5 h-3.5" />
                  <span>В очередь</span>
                </button>
              )}

              {isRunning ? (
                <button
                  type="button"
                  onClick={onAbort}
                  title="Остановить текущий запуск"
                  className="w-7 h-7 rounded-lg bg-[#1F1F1E] hover:bg-[#3D3D3A] dark:bg-[#ECEBE4] text-white dark:text-[#1F1F1E] flex items-center justify-center transition cursor-pointer"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onSend}
                  disabled={!canSubmit}
                  title="Отправить (Enter)"
                  className="w-7 h-7 rounded-lg bg-[#1F1F1E] hover:bg-[#3A3A37] dark:bg-[#ECEBE4] dark:hover:bg-white disabled:bg-[#EAEAE6] disabled:text-[#A3A29A] dark:disabled:bg-[#343330] dark:disabled:text-[#66655F] text-white dark:text-[#1F1F1E] flex items-center justify-center transition cursor-pointer"
                >
                  <ArrowUp className="w-3.5 h-3.5 stroke-[2.25]" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Clean metadata footer row directly below the box */}
        <div className="px-1 flex items-center justify-between gap-2 flex-wrap text-[11.5px] text-[#7A7974] dark:text-[#8E8D86] select-none">
          <div className="flex items-center gap-3 flex-wrap">
            <button
              onClick={onPickFolder}
              title={activeProjectPath}
              className="inline-flex items-center gap-1 hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] transition cursor-pointer max-w-[160px]"
            >
              <Folder className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{folderName}</span>
            </button>

            <button
              onClick={() =>
                onSelectWorkspaceMode(workspaceMode === 'worktree' ? 'direct' : 'worktree')
              }
              title="Нажми чтобы переключить режим правок (Worktree / Локально)"
              className="inline-flex items-center gap-1 hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] transition cursor-pointer"
            >
              {workspaceMode === 'worktree' ? (
                <>
                  <GitBranch className="w-3.5 h-3.5" />
                  <span>Worktree</span>
                </>
              ) : (
                <>
                  <HardDrive className="w-3.5 h-3.5" />
                  <span>Локально</span>
                </>
              )}
            </button>

            <PipelineModeSelect mode={missionMode} onChange={onSelectMissionMode} locked={modeLocked} />
            {missionMode !== 'pipeline' && <CleanSelect
              value={composerTarget}
              options={recipientOptions}
              onChange={(val) => onChangeComposerTarget(val as ComposerTarget)}
              direction="up"
              align="left"
              menuWidthClass="min-w-[190px]"
              triggerClassName={
                isDirectMode
                  ? 'text-[#C66547] dark:text-[#E28F72] font-medium'
                  : 'text-[#7A7974] dark:text-[#8E8D86] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
              }
            />}
          </div>

          <div className="flex items-center gap-1.5">
            {effectiveAgent !== 'dots' && effectiveAgent !== 'duet' && (
              <>
                <CleanSelect
                  value={selectedModel}
                  options={modelOptions}
                  onChange={onChangeTargetModel}
                  disabled={isRunning}
                  direction="up"
                  align="right"
                  menuWidthClass="min-w-[215px]"
                  triggerClassName="max-w-[180px] text-[#575651] dark:text-[#BDBCB4] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]"
                  title={`Модель для ${meta.label}`}
                />

                <CleanSelect
                  value={selectedEffort}
                  options={effortOptions}
                  onChange={(val) => onChangeTargetEffort(val as EffortLevel)}
                  disabled={isRunning}
                  direction="up"
                  align="right"
                  menuWidthClass="min-w-[155px]"
                  triggerClassName="text-[#7A7974] dark:text-[#96958D] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]"
                  title="Уровень мышления (Reasoning Effort)"
                />
              </>
            )}

            {/* Subtle Claude-style Context Ring Button + Popover */}
            <div ref={contextAnchorRef} className="relative">
              {(() => {
                const ctx = contextMap?.[effectiveAgent];
                const pct = ctx?.usedPercent ?? 0;
                const radius = 5.5;
                const circ = 2 * Math.PI * radius;
                const offset = circ * (1 - Math.max(pct, pct > 0 ? 3 : 0) / 100);
                const stroke =
                  pct >= 75 ? '#D97757' : pct > 0 ? '#2563EB' : '#9B9A93';
                const tooltip = ctx?.hasSession
                  ? `Контекст ${meta.label}: ${pct}% (${formatTokensRu(ctx.usedTokens)} / ${formatTokensRu(ctx.contextWindow)})`
                  : `Контекст ${meta.label}: 0%`;

                return (
                  <button
                    type="button"
                    onClick={() =>
                      onToggleContextPopover(!contextPopoverOpen, effectiveAgent)
                    }
                    title={tooltip}
                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md transition cursor-pointer ${
                      contextPopoverOpen
                        ? 'bg-[#EAE9E4] dark:bg-[#32312E] text-[#1F1F1E] dark:text-[#ECEBE4]'
                        : 'text-[#7A7974] dark:text-[#8E8D86] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#F2F1ED] dark:hover:bg-[#2C2B29]'
                    }`}
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 16 16"
                      className="-rotate-90 shrink-0"
                      aria-hidden="true"
                    >
                      <circle
                        cx="8"
                        cy="8"
                        r={radius}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className="text-[#D4D3CC] dark:text-[#45443F]"
                      />
                      {pct > 0 && (
                        <circle
                          cx="8"
                          cy="8"
                          r={radius}
                          fill="none"
                          stroke={stroke}
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeDasharray={circ}
                          strokeDashoffset={offset}
                        />
                      )}
                    </svg>
                    <span className="font-code text-[11px] tabular-nums">{pct}%</span>
                  </button>
                );
              })()}

              {contextPopoverOpen && (
                <div className="absolute bottom-8 right-0 z-50">
                  <ContextPopover
                    activeAgent={contextPopoverAgent}
                    onSelectAgent={onSelectContextAgent}
                    contextMap={contextMap}
                    cliStatuses={cliStatuses}
                    loading={contextLoading}
                    onRefresh={onRefreshContext}
                    onResetContext={onResetAgentContext}
                    onClose={() => onToggleContextPopover(false)}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
