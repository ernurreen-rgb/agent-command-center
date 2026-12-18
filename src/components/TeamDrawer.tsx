import React, { useState } from 'react';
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
  Trash2,
} from 'lucide-react';
import {
  AGENT_META,
  EFFORT_OPTIONS,
  type AgentAuthQuota,
  type AgentContextBreakdown,
  type AgentId,
  type AppSettings,
  type CliStatus,
  type DotsBridgeStatus,
  type EffortLevel,
  type LiveAgentState,
  type Mission,
  type ModelOption,
  type ProjectContext,
  type WorkspaceMode,
} from '../types';
import { formatStopwatch, formatUsageCompact } from '../utils/format';
import { CleanSelect } from './CleanSelect';
import { isPreviewableFile } from './ReportCard';
import type { ProjectContextTab } from './ProjectContextModal';

interface TeamDrawerProps {
  mission: Mission | null;
  settings: AppSettings;
  projectContext?: ProjectContext;
  cliStatuses: Record<AgentId, CliStatus>;
  availableModels: Record<AgentId, ModelOption[]>;
  authQuotas: Record<AgentId, AgentAuthQuota>;
  contextMap: Record<AgentId, AgentContextBreakdown> | null;
  dotsStatus?: DotsBridgeStatus;
  liveAgents: Record<AgentId, LiveAgentState>;
  nowMs: number;
  onPickFolder: () => void;
  onOpenProjectContext: (tab: ProjectContextTab) => void;
  onOpenDotsSettings: () => void;
  onSelectChief: (agent: AgentId) => void;
  onSelectWorkspaceMode: (mode: WorkspaceMode) => void;
  onChangeModel: (agent: AgentId, model: string) => void;
  onChangeEffort: (agent: AgentId, effort: EffortLevel) => void;
  onToggleEnabled: (agent: AgentId, enabled: boolean) => void;
  onRefreshQuotas: () => Promise<void>;
  onOpenQuotas: () => void;
  onOpenAgentContext: (agent: AgentId) => void;
  onOpenDiff: () => void;
  onOpenFile: (filePath: string) => void;
  onOpenRunInCli: (missionId: string, runId: string) => void;
  onDiscardWorktree: () => void;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];
const isCloudAgent = (a: AgentId) => a === 'dots' || a === 'duet';

export const TeamDrawer: React.FC<TeamDrawerProps> = ({
  mission,
  settings,
  projectContext,
  cliStatuses,
  availableModels,
  authQuotas,
  contextMap,
  dotsStatus,
  liveAgents,
  nowMs,
  onPickFolder,
  onOpenProjectContext,
  onOpenDotsSettings,
  onSelectChief,
  onSelectWorkspaceMode,
  onChangeModel,
  onChangeEffort,
  onToggleEnabled,
  onRefreshQuotas,
  onOpenQuotas,
  onOpenAgentContext,
  onOpenDiff,
  onOpenFile,
  onOpenRunInCli,
  onDiscardWorktree,
}) => {
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);

  const runs = mission?.runs ?? [];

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
                onClick={() => onOpenAgentContext(activeChief)}
                className="text-[11px] text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
              >
                Контекст
              </button>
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
                      {isCloudAgent(agent) && !cli?.installed ? (
                        <button
                          onClick={onOpenDotsSettings}
                          className={`text-[11.5px] hover:underline cursor-pointer ${
                            agent === 'duet'
                              ? 'text-[#9E4770] dark:text-[#DF8CB3]'
                              : 'text-[#5B4BB7] dark:text-[#A598F2]'
                          }`}
                        >
                          Настроить
                        </button>
                      ) : !cli?.installed ? (
                        <span className="text-[11px] text-[#9B9A93]">нет CLI</span>
                      ) : !isCloudAgent(agent) && auth?.loggedIn === false ? (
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

                  {/* Subtle Claude-style model + effort picker row (or Cloud MCP status for Dots/Duet) */}
                  {isCloudAgent(agent) ? (
                    cli?.installed && (
                      <div className="pl-4 flex items-center justify-between gap-2 text-[11px] text-[#8A8983]">
                        <span className="truncate">
                          {agent === 'duet'
                            ? dotsStatus?.duetSubscriptions?.length
                              ? `Подключён · ${dotsStatus.duetSubscriptions.length} подп.`
                              : dotsStatus?.duetTokensCount
                                ? 'Подключён · OAuth'
                                : dotsStatus?.duetApiKeySet
                                  ? 'Подключён · API-ключ'
                                  : dotsStatus?.tunnelActive
                                    ? 'Готов (/mcp/duet)'
                                    : `Локальный мост :${dotsStatus?.port ?? 47821}`
                            : dotsStatus?.dotsSubscriptions?.length
                              ? `Подключён · ${dotsStatus.dotsSubscriptions.length} подп.`
                              : dotsStatus?.dotsTokensCount
                                ? 'Подключён · OAuth'
                                : dotsStatus?.tunnelActive
                                  ? 'Мост и туннель готовы'
                                  : `Локальный мост :${dotsStatus?.port ?? 47821}`}
                        </span>
                        <button
                          onClick={onOpenDotsSettings}
                          className="hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:underline cursor-pointer shrink-0"
                        >
                          URL
                        </button>
                      </div>
                    )
                  ) : (
                    cli?.installed && (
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
                  )
                  )}

                  {/* Minimal quota & context summary for ALL harnesses */}
                  {((auth?.quotas ?? []).length > 0 || contextMap?.[agent]?.hasSession) && (
                    <div className="pl-4 pt-0.5 flex items-center flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-[#8A8983] dark:text-[#7D7C75]">
                      {(agent === 'antigravity' ? agyQuotas : auth?.quotas ?? [])
                        .slice(0, 2)
                        .map((q) => (
                          <button
                            key={`${q.group}-${q.label}`}
                            type="button"
                            onClick={onOpenQuotas}
                            className="font-code hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
                          >
                            {q.label}:{' '}
                            <strong className="font-medium text-[#4B4A46] dark:text-[#C5C4BC]">
                              {q.percentRemaining}%
                            </strong>
                          </button>
                        ))}
                      {contextMap?.[agent]?.hasSession && (
                        <button
                          type="button"
                          onClick={() => onOpenAgentContext(agent)}
                          title="Показать детальный состав контекста"
                          className="font-code hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
                        >
                          Контекст:{' '}
                          <strong
                            className={`font-medium ${
                              contextMap[agent].usedPercent >= 75
                                ? 'text-[#C66547] dark:text-[#E28F72]'
                                : 'text-[#4B4A46] dark:text-[#C5C4BC]'
                            }`}
                          >
                            {contextMap[agent].usedPercent}%
                          </strong>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Section 3: Запуски (single-click opens Antigravity UI / native CLI) */}
        {runs.length > 0 && (
          <section className="space-y-2">
            <div className="text-[11.5px] font-medium text-[#8A8983] dark:text-[#7D7C75]">
              Запуски ({runs.length})
            </div>

            <div className="space-y-0.5">
              {runs.map((run) => (
                <button
                  key={run.id}
                  onClick={() => {
                    if (mission) onOpenRunInCli(mission.id, run.id);
                  }}
                  title="Открыть подробности запуска"
                  className="group w-full flex items-center justify-between gap-2 px-1.5 py-1 rounded-md text-left text-[#3D3D3A] dark:text-[#BDBCB4] hover:bg-[#F7F7F5] dark:hover:bg-[#262523] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] transition cursor-pointer"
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
                    <ExternalLink className="w-3 h-3 text-[#8A8983] opacity-0 group-hover:opacity-80 transition" />
                  </span>
                </button>
              ))}
            </div>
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
                  const isHtml = isPreviewableFile(file);
                  return (
                    <button
                      key={file}
                      onClick={() => onOpenFile(file)}
                      title={isHtml ? `Открыть в превью: ${file}` : `Открыть файл: ${file}`}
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
