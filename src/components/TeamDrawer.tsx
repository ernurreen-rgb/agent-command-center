import React, { useEffect, useRef, useState } from 'react';
import {
  Brain,
  Code2,
  ExternalLink,
  FileText,
  Folder,
  GitBranch,
  HardDrive,
  Loader2,
  RefreshCw,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  AGENT_META,
  EFFORT_OPTIONS,
  type AgentAuthQuota,
  type AgentId,
  type AppSettings,
  type CliStatus,
  type EffortLevel,
  type LiveAgentState,
  type Mission,
  type ModelOption,
  type ProjectContext,
  type WorkspaceMode,
} from '../types';
import { formatStopwatch, formatUsageCompact } from '../utils/format';
import { CleanSelect } from './CleanSelect';
import type { ProjectContextTab } from './ProjectContextModal';

interface TeamDrawerProps {
  mission: Mission | null;
  settings: AppSettings;
  projectContext?: ProjectContext;
  cliStatuses: Record<AgentId, CliStatus>;
  availableModels: Record<AgentId, ModelOption[]>;
  authQuotas: Record<AgentId, AgentAuthQuota>;
  liveAgents: Record<AgentId, LiveAgentState>;
  liveStreams: Record<string, string[]>;
  focusedRunId?: string | null;
  nowMs: number;
  onPickFolder: () => void;
  onOpenProjectContext: (tab: ProjectContextTab) => void;
  onSelectChief: (agent: AgentId) => void;
  onSelectWorkspaceMode: (mode: WorkspaceMode) => void;
  onChangeModel: (agent: AgentId, model: string) => void;
  onChangeEffort: (agent: AgentId, effort: EffortLevel) => void;
  onToggleEnabled: (agent: AgentId, enabled: boolean) => void;
  onRefreshQuotas: () => Promise<void>;
  onOpenQuotas: () => void;
  onOpenDiff: () => void;
  onOpenFile: (filePath: string) => void;
  onOpenRunInCli: (missionId: string, runId: string) => void;
  onDiscardWorktree: () => void;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];

export const TeamDrawer: React.FC<TeamDrawerProps> = ({
  mission,
  settings,
  projectContext,
  cliStatuses,
  availableModels,
  authQuotas,
  liveAgents,
  liveStreams,
  focusedRunId,
  nowMs,
  onPickFolder,
  onOpenProjectContext,
  onSelectChief,
  onSelectWorkspaceMode,
  onChangeModel,
  onChangeEffort,
  onToggleEnabled,
  onRefreshQuotas,
  onOpenQuotas,
  onOpenDiff,
  onOpenFile,
  onOpenRunInCli,
  onDiscardWorktree,
}) => {
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (focusedRunId) {
      setSelectedRunId(focusedRunId);
    }
  }, [focusedRunId]);

  const runs = mission?.runs ?? [];
  const activeRun =
    runs.find((r) => r.id === selectedRunId) ??
    runs.find((r) => r.status === 'running') ??
    null;

  const displayedLines = activeRun
    ? liveStreams[activeRun.id] ?? activeRun.streamLines ?? []
    : [];

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [displayedLines.length, activeRun?.id]);

  const handleRefreshQuotas = async () => {
    setRefreshingQuotas(true);
    try {
      await onRefreshQuotas();
    } finally {
      setRefreshingQuotas(false);
    }
  };

  const activeChief = settings.chiefAgent;
  const projectPath = mission?.projectPath || settings.projectPath;
  const folderName = projectPath
    ? projectPath.split(/[/\\]/).filter(Boolean).pop() || projectPath
    : 'Не выбрана';
  const workspaceMode =
    mission && mission.directives.length > 0 ? mission.workspaceMode : settings.workspaceMode;

  const changedFiles = Array.from(
    new Set((mission?.reports ?? []).flatMap((r) => r.filesChanged))
  );

  const agyQuotas = (authQuotas?.antigravity?.quotas ?? []).filter((q) =>
    q.group.toLowerCase().includes('gemini')
  );

  return (
    <aside className="w-[292px] shrink-0 border-l border-[#EAEAE6] dark:border-[#2E2D2A] bg-white dark:bg-[#1F1E1D] flex flex-col overflow-hidden select-none">
      <div className="flex-1 overflow-y-auto px-4 py-3.5 space-y-5 text-[12.5px]">
        {/* Section 1: Среда (exact Claude Code Desktop right-pane layout) */}
        <section className="space-y-2">
          <div className="text-[11.5px] font-medium text-[#8A8983] dark:text-[#7D7C75]">
            Среда
          </div>

          <div className="space-y-1.5 text-[#2B2B29] dark:text-[#DDDCD4]">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-[#5C5B57] dark:text-[#9E9D95] shrink-0">
                <HardDrive className="w-3.5 h-3.5" />
                <span>Режим</span>
              </span>
              <button
                onClick={() =>
                  onSelectWorkspaceMode(workspaceMode === 'worktree' ? 'direct' : 'worktree')
                }
                className="text-xs text-[#C66547] dark:text-[#E28F72] hover:underline cursor-pointer"
              >
                {workspaceMode === 'worktree' ? 'Worktree' : 'Локально'}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span
                className="inline-flex items-center gap-2 text-[#5C5B57] dark:text-[#9E9D95] min-w-0"
                title={projectPath}
              >
                <Folder className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{folderName}</span>
              </span>
              <button
                onClick={onPickFolder}
                className="text-xs text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] shrink-0 cursor-pointer"
              >
                Изменить
              </button>
            </div>

            {mission?.worktreeBranch && (
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-[#5C5B57] dark:text-[#9E9D95] min-w-0">
                  <GitBranch className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate font-code text-[11.5px]">
                    {mission.worktreeBranch}
                  </span>
                </span>
                <button
                  onClick={onDiscardWorktree}
                  title="Удалить worktree"
                  className="text-[#9B9A93] hover:text-[#B84A39] cursor-pointer shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-[#5C5B57] dark:text-[#9E9D95]">
                <FileText className="w-3.5 h-3.5 shrink-0" />
                <span>Инструкции</span>
              </span>
              <button
                onClick={() => onOpenProjectContext('instructions')}
                className="inline-flex items-center gap-1.5 text-xs text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
              >
                {projectContext?.instructions?.trim() ? (
                  <>
                    <span className="w-1.5 h-1.5 rounded-full bg-[#C66547]" />
                    <span>Изменить</span>
                  </>
                ) : (
                  <span>Добавить</span>
                )}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-[#5C5B57] dark:text-[#9E9D95]">
                <Brain className="w-3.5 h-3.5 shrink-0" />
                <span>Память</span>
              </span>
              <button
                onClick={() => onOpenProjectContext('memory')}
                className="inline-flex items-center gap-1.5 text-xs text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
              >
                {projectContext?.memory?.trim() ? (
                  <>
                    <span className="w-1.5 h-1.5 rounded-full bg-[#3D8B68]" />
                    <span>Изменить</span>
                  </>
                ) : (
                  <span>Добавить</span>
                )}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[#5C5B57] dark:text-[#9E9D95]">Главный AI</span>
              <CleanSelect
                value={activeChief}
                options={AGENTS.map((a) => ({
                  value: a,
                  label: AGENT_META[a].label,
                  disabled: !cliStatuses[a]?.installed,
                }))}
                onChange={(val) => onSelectChief(val as AgentId)}
                direction="down"
                align="right"
                menuWidthClass="min-w-[150px]"
                triggerClassName="text-xs font-medium text-[#1F1F1E] dark:text-[#ECEBE4]"
              />
            </div>
          </div>
        </section>

        {/* Section 2: Команда (exact Claude Code Desktop "Коннекторы" look) */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11.5px] font-medium text-[#8A8983] dark:text-[#7D7C75]">
              Команда
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={onOpenQuotas}
                className="text-[11px] text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
              >
                Квоты
              </button>
              <button
                onClick={handleRefreshQuotas}
                disabled={refreshingQuotas}
                title="Обновить статусы и квоты"
                className="text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer disabled:opacity-40"
              >
                <RefreshCw className={`w-3 h-3 ${refreshingQuotas ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          <div className="space-y-2.5">
            {AGENTS.map((agent) => {
              const meta = AGENT_META[agent];
              const cli = cliStatuses[agent];
              const auth = authQuotas?.[agent];
              const live = liveAgents[agent];
              const cfg = settings.agents[agent];
              const isChief = activeChief === agent;
              const isWorking = live?.state === 'working';

              return (
                <div key={agent} className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          !cli?.installed || auth?.loggedIn === false
                            ? 'bg-[#D4D3CC] dark:bg-[#4A4944]'
                            : isWorking
                              ? 'bg-[#D97757] animate-pulse'
                              : cfg.enabled || isChief
                                ? meta.dotColor
                                : 'bg-[#D4D3CC] dark:bg-[#4A4944]'
                        }`}
                      />
                      <span className="font-medium text-[#1F1F1E] dark:text-[#ECEBE4] truncate">
                        {meta.label}
                      </span>
                      {isChief && (
                        <span className="text-[10.5px] text-[#8A8983] dark:text-[#7D7C75]">
                          главный
                        </span>
                      )}
                    </div>

                    <div className="shrink-0">
                      {!cli?.installed ? (
                        <span className="text-[11px] text-[#9B9A93]">нет CLI</span>
                      ) : auth?.loggedIn === false ? (
                        <button
                          onClick={() => void window.commandCenter.openCliLogin(agent)}
                          className="text-[11.5px] text-[#C66547] dark:text-[#E28F72] hover:underline font-medium cursor-pointer"
                        >
                          Войти
                        </button>
                      ) : isWorking ? (
                        <span className="inline-flex items-center gap-1 font-code text-[11px] text-[#C66547] dark:text-[#E28F72]">
                          <Loader2 className="w-3 h-3 animate-spin" />
                          {formatStopwatch(live.startedAt, nowMs)}
                        </span>
                      ) : isChief ? (
                        <span className="text-[11px] text-[#8A8983]">активен</span>
                      ) : (
                        <button
                          onClick={() => onToggleEnabled(agent, !cfg.enabled)}
                          className={`text-[11.5px] hover:underline cursor-pointer ${
                            cfg.enabled
                              ? 'text-[#7A7974] dark:text-[#96958D]'
                              : 'text-[#C66547] dark:text-[#E28F72]'
                          }`}
                        >
                          {cfg.enabled ? 'Вкл' : 'Подключить'}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Subtle Claude-style model + effort picker row */}
                  {cli?.installed && (
                    <div className="pl-2.5 flex items-center justify-between gap-1">
                      <CleanSelect
                        value={cfg.model || ''}
                        options={[
                          { value: '', label: 'По умолчанию' },
                          ...(availableModels[agent] ?? []).map((opt) => ({
                            value: opt.id,
                            label: opt.label,
                          })),
                          ...(cfg.model &&
                          !(availableModels[agent] ?? []).some((opt) => opt.id === cfg.model)
                            ? [{ value: cfg.model, label: cfg.model }]
                            : []),
                        ]}
                        onChange={(val) => onChangeModel(agent, val)}
                        disabled={isWorking}
                        direction="down"
                        align="left"
                        menuWidthClass="min-w-[195px]"
                        triggerClassName="max-w-[155px] text-[11.5px] text-[#7A7974] dark:text-[#8E8D86] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]"
                      />

                      <CleanSelect
                        value={cfg.effort || ''}
                        options={EFFORT_OPTIONS.filter((opt) => {
                          if (opt.id === '') return true;
                          if (agent === 'codex' && opt.id === 'max') return false;
                          const mObj = (availableModels[agent] ?? []).find(
                            (m) => m.id === cfg.model
                          );
                          if (agent === 'antigravity' && mObj?.effortSlugs) {
                            return Boolean(mObj.effortSlugs[opt.id]);
                          }
                          return true;
                        }).map((opt) => ({
                          value: opt.id,
                          label: opt.id === '' ? 'Авто' : opt.label,
                        }))}
                        onChange={(val) => onChangeEffort(agent, val as EffortLevel)}
                        disabled={isWorking}
                        direction="down"
                        align="right"
                        menuWidthClass="min-w-[140px]"
                        triggerClassName="text-[11px] text-[#9B9A93] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]"
                        title="Reasoning effort"
                      />
                    </div>
                  )}

                  {/* Minimal quota summary for ALL harnesses that report limits */}
                  {(auth?.quotas ?? []).length > 0 && (
                    <div
                      onClick={onOpenQuotas}
                      className="pl-4 pt-0.5 flex items-center gap-3 text-[10.5px] text-[#8A8983] dark:text-[#7D7C75] cursor-pointer hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]"
                    >
                      {(agent === 'antigravity' ? agyQuotas : auth!.quotas)
                        .slice(0, 2)
                        .map((q) => (
                          <span key={`${q.group}-${q.label}`} className="font-code">
                            {q.label}:{' '}
                            <strong className="font-medium text-[#4B4A46] dark:text-[#C5C4BC]">
                              {q.percentRemaining}%
                            </strong>
                          </span>
                        ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Section 3: Запуски и логи (exact Claude Code Desktop "Результаты" look) */}
        {runs.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium text-[#8A8983] dark:text-[#7D7C75]">
                Запуски ({runs.length})
              </span>
              <span className="text-[10.5px] text-[#A3A29A] dark:text-[#6E6D66]">
                2× клик → открыть
              </span>
            </div>

            <div className="space-y-0.5">
              {runs.map((run) => {
                const isSelected = activeRun?.id === run.id;
                return (
                  <button
                    key={run.id}
                    onClick={() => setSelectedRunId(isSelected ? null : run.id)}
                    onDoubleClick={(e) => {
                      e.preventDefault();
                      if (mission) onOpenRunInCli(mission.id, run.id);
                    }}
                    title={
                      run.agent === 'antigravity'
                        ? 'Клик — лог · Двойной клик — открыть в окне Antigravity UI'
                        : 'Клик — лог · Двойной клик — открыть сессию в родном CLI'
                    }
                    className={`group w-full flex items-center justify-between gap-2 px-1.5 py-1 rounded-md text-left transition cursor-pointer ${
                      isSelected
                        ? 'bg-[#F2F1ED] dark:bg-[#2C2B29] text-[#1F1F1E] dark:text-[#ECEBE4]'
                        : 'text-[#3D3D3A] dark:text-[#BDBCB4] hover:bg-[#F7F7F5] dark:hover:bg-[#262523]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 min-w-0">
                      {run.status === 'running' ? (
                        <Loader2 className="w-3.5 h-3.5 text-[#C66547] animate-spin shrink-0" />
                      ) : (
                        <Code2 className="w-3.5 h-3.5 text-[#8A8983] shrink-0" />
                      )}
                      <span className="truncate text-[12px]">
                        {AGENT_META[run.agent].label}:{' '}
                        {run.taskTitle.replace(/^Chief Directive:\s*/i, '')}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1.5 shrink-0">
                      {run.usage?.durationMs && (
                        <span className="text-[10.5px] font-code text-[#9B9A93]">
                          {formatUsageCompact({ durationMs: run.usage.durationMs })}
                        </span>
                      )}
                      <Terminal className="w-3 h-3 text-[#8A8983] opacity-0 group-hover:opacity-80 transition" />
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Quiet expandable log viewer when a run is clicked */}
            {activeRun && (
              <div className="mt-2 rounded-lg border border-[#EAEAE6] dark:border-[#32312E] bg-[#F7F7F5] dark:bg-[#171615] p-2.5 max-h-56 overflow-y-auto font-code text-[11px] leading-relaxed select-text">
                <div className="flex items-center justify-between gap-2 pb-1.5 mb-1.5 border-b border-[#EAEAE6] dark:border-[#2C2B29] text-[10px] text-[#8A8983] select-none">
                  <span className="truncate">{AGENT_META[activeRun.agent].label}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span>
                      {activeRun.status === 'running'
                        ? formatStopwatch(activeRun.startedAt, nowMs)
                        : formatUsageCompact(activeRun.usage)}
                    </span>
                    {mission && (
                      <button
                        type="button"
                        onClick={() => onOpenRunInCli(mission.id, activeRun.id)}
                        title="Открыть эту сессию в родном CLI"
                        className="inline-flex items-center gap-1 text-[#5C5B57] dark:text-[#BDBCB4] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:underline cursor-pointer font-sans"
                      >
                        <Terminal className="w-2.5 h-2.5" />
                        <span>CLI</span>
                      </button>
                    )}
                  </div>
                </div>
                {displayedLines.length === 0 ? (
                  <div className="text-[#9B9A93]">Ожидаю вывод…</div>
                ) : (
                  displayedLines.map((line, i) => (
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
                <div ref={logEndRef} />
              </div>
            )}
          </section>
        )}

        {/* Section 4: Изменения (exact Claude Code Desktop bottom-right section) */}
        {mission && (
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-[#8A8983] dark:text-[#7D7C75]">
                Изменения
              </span>
              <button
                onClick={onOpenDiff}
                className="px-2 py-0.5 rounded-md bg-[#F2F1ED] hover:bg-[#E8E6DF] dark:bg-[#2C2B29] dark:hover:bg-[#363532] text-[11px] text-[#1F1F1E] dark:text-[#ECEBE4] transition cursor-pointer"
              >
                Открыть Diff
              </button>
            </div>

            {changedFiles.length === 0 ? (
              <div className="text-xs text-[#9B9A93] dark:text-[#6E6D66]">
                Пока нет изменённых файлов
              </div>
            ) : (
              <div className="space-y-1">
                {changedFiles.slice(0, 8).map((file) => {
                  const isHtml = /\.html?$/i.test(file);
                  return (
                    <button
                      key={file}
                      onClick={() => onOpenFile(file)}
                      title={isHtml ? `Открыть в браузере: ${file}` : `Открыть файл: ${file}`}
                      className="w-full flex items-center gap-2 text-left text-[12px] text-[#3D3D3A] dark:text-[#C5C4BC] hover:text-[#2C5B8F] dark:hover:text-[#89A8E0] truncate cursor-pointer transition"
                    >
                      {isHtml ? (
                        <ExternalLink className="w-3.5 h-3.5 text-[#4B79A1] dark:text-[#89A8E0] shrink-0" />
                      ) : (
                        <Code2 className="w-3.5 h-3.5 text-[#9B9A93] shrink-0" />
                      )}
                      <span className="truncate font-code text-[11.5px]">{file}</span>
                    </button>
                  );
                })}
                {changedFiles.length > 8 && (
                  <button
                    onClick={onOpenDiff}
                    className="text-[11.5px] text-[#8A8983] hover:text-[#1F1F1E] cursor-pointer"
                  >
                    Показать ещё ({changedFiles.length - 8})
                  </button>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </aside>
  );
};
