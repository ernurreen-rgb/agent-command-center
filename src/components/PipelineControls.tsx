import React from 'react';
import { AGENT_META, type AgentId, type AppSettings, type MissionMode, type MissionPipeline, type PipelineRoles, type PipelineStage } from '../types';

const selectClass = 'rounded-md border border-[#E2E1DC] dark:border-[#3A3935] bg-white dark:bg-[#282725] text-[#575651] dark:text-[#ECEBE4] px-2 py-1 text-xs disabled:opacity-65';
const stageText: Record<PipelineStage, string> = {
  ready: 'Готов к запуску', worker: '1/3 · Выполнение', reviewer: '2/3 · Независимое ревью',
  duet_acceptance: '3/3 · Ждёт решения в Duet или ACC', completed: 'Результат принят',
  failed: 'Не завершён', aborted: 'Остановлен',
};
const roleAgents = ['dots', 'antigravity', 'claude', 'codex'] as const;

export const PipelineModeSelect = ({ mode, onChange, locked = false }: {
  mode: MissionMode; onChange: (v: MissionMode) => void; locked?: boolean;
}) => <select aria-label="Режим миссии" title={locked ? 'Режим закреплён после первой директивы' : 'Режим миссии'}
  className={selectClass} value={mode} disabled={locked} onChange={(e) => onChange(e.target.value as MissionMode)}>
  <option value="chief">Главный агент</option>
  <option value="pipeline">Конвейер с приёмкой</option>
</select>;

export function pipelineChain(roles: PipelineRoles): string {
  const name = (id: keyof typeof AGENT_META) => AGENT_META[id]?.label ?? String(id);
  return `${name(roles.workerAgent)} → ${name(roles.reviewerAgent)} → Claude Duet`;
}

export const PipelineStatus = ({ roles, turn }: { roles: PipelineRoles; turn?: MissionPipeline }) =>
  <div role="status" className="text-xs flex items-baseline flex-wrap gap-x-3 gap-y-1 text-[#575651] dark:text-[#BDBCB4]">
    <span className="font-medium">{pipelineChain(roles)}</span>
    <span>{stageText[turn?.stage ?? 'ready']}{turn?.detail ? ` · ${turn.detail}` : ''}</span>
  </div>;

export const PipelineSettings = ({ settings, onUpdate }: {
  settings: AppSettings; onUpdate: (patch: Partial<AppSettings>) => void;
}) => <section className="space-y-2" aria-label="Режим новых миссий">
  <h4 className="text-sm font-medium text-[#1F1F1E] dark:text-[#ECEBE4]">Режим новых миссий</h4>
  <PipelineModeSelect mode={settings.missionMode} onChange={(missionMode) => onUpdate({ missionMode })} />
  <div className="flex flex-wrap gap-3">{(['workerAgent', 'reviewerAgent'] as const).map((role) =>
    <label key={role} className="flex flex-col gap-1 text-xs text-[#7A7974] dark:text-[#BDBCB4]">
      {role === 'workerAgent' ? 'Исполнитель' : 'Рецензент'}
      <select aria-label={role === 'workerAgent' ? 'Исполнитель' : 'Рецензент'}
        className={selectClass} value={settings.pipeline[role]} onChange={(e) =>
        onUpdate({ pipeline: { ...settings.pipeline, [role]: e.target.value as AgentId } })}>
        {roleAgents.map((a) => <option key={a} value={a}
          disabled={settings.pipeline[role === 'workerAgent' ? 'reviewerAgent' : 'workerAgent'] === a}>
          {AGENT_META[a].label}{!settings.agents[a].enabled ? ' (выключен)' : ''}
        </option>)}
      </select>
    </label>)}</div>
  <p className="text-xs text-[#7A7974] dark:text-[#BDBCB4]">Исполнитель и рецензент работают по очереди. Решение передаёт владелец через Claude Duet или принимает в ACC. Роли сохраняются для каждой новой миссии.</p>
</section>;
