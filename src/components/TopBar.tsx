import React, { useEffect, useRef, useState } from 'react';
import { Globe, ListOrdered, PanelRight, Pin } from 'lucide-react';
import { AGENT_META, type AgentId, type MergeQueueView } from '../types';

export type FeedFilter = 'all' | AgentId;
export type AgentScopeMode = 'involved' | 'sent_only';

interface TopBarProps {
  missionId?: string;
  missionTitle?: string;
  missionPinned?: boolean;
  hasMission: boolean;
  feedFilter: FeedFilter;
  filterCounts: Record<FeedFilter, number>;
  runningAgents?: AgentId[];
  dotsVisible?: boolean;
  duetVisible?: boolean;
  agentScopeMode: AgentScopeMode;
  previewOpen: boolean;
  teamDrawerOpen: boolean;
  mergeQueue: MergeQueueView;
  onOpenMergeQueue: () => void;
  onRenameMission?: (title: string) => void;
  onSelectFeedFilter: (filter: FeedFilter) => void;
  onSelectAgentScopeMode: (mode: AgentScopeMode) => void;
  onTogglePreview: () => void;
  onToggleTeamDrawer: () => void;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];

export const TopBar: React.FC<TopBarProps> = ({
  missionId,
  missionTitle,
  missionPinned,
  hasMission,
  feedFilter,
  filterCounts,
  runningAgents = [],
  dotsVisible = false,
  duetVisible = false,
  agentScopeMode,
  previewOpen,
  teamDrawerOpen,
  mergeQueue,
  onOpenMergeQueue,
  onRenameMission,
  onSelectFeedFilter,
  onSelectAgentScopeMode,
  onTogglePreview,
  onToggleTeamDrawer,
}) => {
  const [editing, setEditing] = useState(false);
  const [editingMissionId, setEditingMissionId] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setEditing(false);
    setEditingMissionId(undefined);
  }, [missionId]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const commit = () => {
    const trimmed = draft.trim();
    if (
      editing &&
      editingMissionId === missionId &&
      trimmed &&
      trimmed !== missionTitle &&
      onRenameMission
    ) {
      onRenameMission(trimmed);
    }
    setEditing(false);
    setEditingMissionId(undefined);
  };

  const pendingPRs=mergeQueue.items.filter(i=>i.stage!=='merged').length;
  const queueState=mergeQueue.running?'В работе':pendingPRs?'Остановлена':'Пуста';
  return (
    <header className="h-11 shrink-0 px-4 flex items-center justify-between gap-4 border-b border-[#EAEAE6] dark:border-[#2E2D2A] bg-white dark:bg-[#1F1E1D] select-none">
      {/* Left: Quiet mission title (double-click to rename) */}
      <div className="flex items-center gap-1.5 min-w-0 max-w-[300px]">
        {missionPinned && <Pin className="w-3 h-3 text-[#8A8983] shrink-0" />}
        {editing ? (
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commit();
              } else if (e.key === 'Escape') {
                setEditing(false);
              }
            }}
            className="min-w-[160px] w-full bg-[#F7F7F5] dark:bg-[#2A2926] border border-[#C66547] rounded px-2 py-0.5 text-[13px] font-medium text-[#1F1F1E] dark:text-[#ECEBE4] focus:outline-none"
          />
        ) : (
          <span
            onDoubleClick={() => {
              if (hasMission && onRenameMission) {
                setDraft(missionTitle || '');
                setEditingMissionId(missionId);
                setEditing(true);
              }
            }}
            title={hasMission ? 'Двойной клик — переименовать миссию' : undefined}
            className="text-[13px] font-medium text-[#1F1F1E] dark:text-[#ECEBE4] truncate cursor-default"
          >
            {missionTitle || 'Новая миссия'}
          </span>
        )}
      </div>

      {/* Center: Minimal monochrome model filter tabs */}
      {hasMission && (
        <div className="flex items-center gap-1 text-[12px]">
          <button
            onClick={() => onSelectFeedFilter('all')}
            className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
              feedFilter === 'all'
                ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                : 'text-[#7A7974] hover:text-[#1F1F1E] dark:text-[#8E8D86] dark:hover:text-[#ECEBE4]'
            }`}
          >
            Все{filterCounts.all > 0 ? ` · ${filterCounts.all}` : ''}
          </button>

          {AGENTS.filter((a) => {
            if (a === 'dots') return dotsVisible || filterCounts.dots > 0 || feedFilter === 'dots';
            if (a === 'duet') return duetVisible || filterCounts.duet > 0 || feedFilter === 'duet';
            return true;
          }).map((agent) => {
            const active = feedFilter === agent;
            const count = filterCounts[agent];
            const isWorking = runningAgents.includes(agent);
            return (
              <button
                key={agent}
                onClick={() => onSelectFeedFilter(agent)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md transition cursor-pointer ${
                  active
                    ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                    : 'text-[#7A7974] hover:text-[#1F1F1E] dark:text-[#8E8D86] dark:hover:text-[#ECEBE4]'
                }`}
              >
                {isWorking && (
                  <span className="w-1.5 h-1.5 rounded-full bg-[#C66547] animate-pulse shrink-0" />
                )}
                <span>
                  {AGENT_META[agent].label}
                  {count > 0 ? ` · ${count}` : ''}
                </span>
              </button>
            );
          })}

          {feedFilter !== 'all' && (
            <button
              onClick={() =>
                onSelectAgentScopeMode(agentScopeMode === 'involved' ? 'sent_only' : 'involved')
              }
              title="Переключить: диалог с моделью или только её исходящие сообщения"
              className="ml-1 px-2 py-1 rounded-md text-[11px] text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#F5F4F0] dark:hover:bg-[#2A2926] transition cursor-pointer hidden md:inline"
            >
              {agentScopeMode === 'involved' ? 'диалог' : 'только ответы'}
            </button>
          )}
        </div>
      )}

      {/* Right: Merge Queue, Live Preview, and Inspector */}
      <div className="flex items-center gap-1 shrink-0">
        <button type="button" onClick={onOpenMergeQueue} aria-haspopup="dialog"
          aria-label={'Очередь PR: '+pendingPRs+'. '+queueState} title={queueState}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[12px] text-[#7A7974] hover:bg-[#F5F4F0] dark:hover:bg-[#2A2926]">
          <ListOrdered className="h-3.5 w-3.5" aria-hidden="true"/>
          <span className="hidden xl:inline">Очередь PR</span>
          <span className="rounded bg-[#F2F1ED] px-1.5 dark:bg-[#2E2D2A]">{pendingPRs}</span>
          {mergeQueue.running&&<span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#3D8B68]"/>}
        </button>
        <button
          onClick={onTogglePreview}
          title="Открыть / скрыть встроенный Live Preview"
          className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[12px] transition cursor-pointer ${
            previewOpen
              ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
              : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#F5F4F0] dark:hover:bg-[#2A2926]'
          }`}
        >
          <Globe className="w-3.5 h-3.5" />
          <span>Превью</span>
        </button>

        <button
          onClick={onToggleTeamDrawer}
          title="Показать / скрыть правую панель"
          className={`p-1.5 rounded-md transition cursor-pointer ${
            teamDrawerOpen
              ? 'bg-[#F2F1ED] dark:bg-[#2E2D2A] text-[#1F1F1E] dark:text-[#ECEBE4]'
              : 'text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#F5F4F0] dark:hover:bg-[#2A2926]'
          }`}
        >
          <PanelRight className="w-4 h-4" />
        </button>
      </div>
    </header>
  );
};
