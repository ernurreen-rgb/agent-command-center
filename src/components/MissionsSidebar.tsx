import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Folder,
  Loader2,
  Minus,
  Moon,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import {
  AGENT_META,
  type AgentAuthQuota,
  type AgentId,
  type CliStatus,
  type Mission,
  type ThemeMode,
} from '../types';

interface MissionsSidebarProps {
  missions: Mission[];
  selectedMissionId: string | null;
  activeProjectPath: string;
  activeChief: AgentId;
  cliStatuses: Record<AgentId, CliStatus>;
  authQuotas: Record<AgentId, AgentAuthQuota>;
  theme: ThemeMode;
  uiZoom: number;
  onSelectMission: (id: string) => void;
  onCreateMission: () => void;
  onUpdateMission: (
    id: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean }
  ) => void;
  onDeleteMission: (id: string, cleanupWorktree: boolean) => void;
  onPickFolder: () => void;
  onOpenQuotas: () => void;
  onRefreshQuotas: () => Promise<void>;
  onToggleTheme: () => void;
  onChangeZoom: (zoom: number) => void;
  onOpenSettings: () => void;
}

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];

function formatPopoverReset(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const now = new Date();
  const isToday =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();

  const time = dt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (isToday) {
    return `Сброс в ${time}`;
  }
  const datePart = dt
    .toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
    .replace(/\.?$/, '.');
  return `Сброс: ${datePart}, ${time}`;
}

function getFiveHourUsedPct(auth?: AgentAuthQuota): number {
  if (!auth || !auth.quotas || auth.quotas.length === 0) return 0;
  const fiveH =
    auth.quotas.find(
      (q) => q.label.includes('5') && !q.group.toLowerCase().includes('claude and gpt')
    ) ??
    auth.quotas.find((q) => q.label.includes('5')) ??
    auth.quotas[0];
  return Math.max(0, Math.min(100, 100 - fiveH.percentRemaining));
}

function missionMatchesQuery(mission: Mission, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (mission.title.toLowerCase().includes(q)) return true;
  if (mission.projectPath?.toLowerCase().includes(q)) return true;
  if (mission.directives.some((d) => d.text.toLowerCase().includes(q))) return true;
  if (
    mission.reports.some(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.summary.toLowerCase().includes(q) ||
        r.filesChanged.some((f) => f.toLowerCase().includes(q))
    )
  ) {
    return true;
  }
  return false;
}

export const MissionsSidebar: React.FC<MissionsSidebarProps> = ({
  missions,
  selectedMissionId,
  activeProjectPath,
  activeChief,
  cliStatuses,
  authQuotas,
  theme,
  uiZoom,
  onSelectMission,
  onCreateMission,
  onUpdateMission,
  onDeleteMission,
  onPickFolder,
  onOpenQuotas,
  onRefreshQuotas,
  onToggleTheme,
  onChangeZoom,
  onOpenSettings,
}) => {
  const [quotaPopoverOpen, setQuotaPopoverOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [popoverAgent, setPopoverAgent] = useState<AgentId>(activeChief);
  const [refreshing, setRefreshing] = useState(false);

  // Search, Pin, Rename, Archive state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [openMenuMissionId, setOpenMenuMissionId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [archiveExpanded, setArchiveExpanded] = useState(false);

  const footerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPopoverAgent(activeChief);
  }, [activeChief]);

  // Ctrl+K / Cmd+K opens mission search (uses e.code so RU/KZ keyboard layouts work too)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyK' || e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (renamingId) {
      setTimeout(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      }, 0);
    }
  }, [renamingId]);

  useEffect(() => {
    if (!quotaPopoverOpen && !profileMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (footerRef.current && !footerRef.current.contains(e.target as Node)) {
        setQuotaPopoverOpen(false);
        setProfileMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [quotaPopoverOpen, profileMenuOpen]);

  useEffect(() => {
    if (!openMenuMissionId) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-mission-menu]')) return;
      setOpenMenuMissionId(null);
      setConfirmDeleteId(null);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenuMissionId(null);
        setConfirmDeleteId(null);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [openMenuMissionId]);

  const deferredQuery = useDeferredValue(searchQuery);
  const isSearching = deferredQuery.trim().length > 0;

  const { pinnedMissions, groupedFolders, archivedMissions, searchResults } = useMemo(() => {
    if (isSearching) {
      const matched = missions.filter((m) => missionMatchesQuery(m, deferredQuery));
      return {
        pinnedMissions: [] as Mission[],
        groupedFolders: [] as Array<{ key: string; label: string; fullPath: string; items: Mission[] }>,
        archivedMissions: [] as Mission[],
        searchResults: matched,
      };
    }

    const pinned: Mission[] = [];
    const archived: Mission[] = [];
    const map = new Map<string, { key: string; label: string; fullPath: string; items: Mission[] }>();

    for (const m of missions) {
      if (m.archived) {
        archived.push(m);
        continue;
      }
      if (m.pinned) {
        pinned.push(m);
        continue;
      }
      const normKey = m.projectPath
        ? m.projectPath.replace(/[\\/]+$/, '').toLowerCase()
        : '__none__';
      const baseLabel = m.projectPath
        ? m.projectPath.split(/[/\\]/).filter(Boolean).pop() || m.projectPath
        : 'Без проекта';
      const existing = map.get(normKey);
      if (existing) {
        existing.items.push(m);
      } else {
        map.set(normKey, {
          key: normKey,
          label: baseLabel,
          fullPath: m.projectPath || '',
          items: [m],
        });
      }
    }

    // Disambiguate folders that share the same basename from different parent directories
    const groups = Array.from(map.values());
    const labelCounts = new Map<string, number>();
    for (const g of groups) {
      labelCounts.set(g.label, (labelCounts.get(g.label) ?? 0) + 1);
    }
    for (const g of groups) {
      if ((labelCounts.get(g.label) ?? 0) > 1 && g.fullPath) {
        const parts = g.fullPath.split(/[/\\]/).filter(Boolean);
        if (parts.length >= 2) {
          g.label = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
        }
      }
    }

    return {
      pinnedMissions: pinned,
      groupedFolders: groups,
      archivedMissions: archived,
      searchResults: [] as Mission[],
    };
  }, [missions, deferredQuery, isSearching]);

  const startRename = (mission: Mission) => {
    setOpenMenuMissionId(null);
    setRenamingId(mission.id);
    setRenameDraft(mission.title);
  };

  const commitRename = () => {
    if (!renamingId) return;
    const trimmed = renameDraft.trim();
    if (trimmed) {
      onUpdateMission(renamingId, { title: trimmed });
    }
    setRenamingId(null);
  };

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const accountLabel = authQuotas?.claude?.account?.split('@')[0] || 'Command Center';
  const planLabel = authQuotas?.claude?.plan
    ? authQuotas.claude.plan.charAt(0).toUpperCase() + authQuotas.claude.plan.slice(1)
    : 'Local';

  const currentFolder = activeProjectPath
    ? activeProjectPath.split(/[/\\]/).filter(Boolean).pop() || activeProjectPath
    : 'Выбрать папку';

  // Ring shows used % of the active Chief AI's 5-hour quota
  const ringAuth = authQuotas?.[activeChief] ?? authQuotas?.claude;
  const ringUsedPct = getFiveHourUsedPct(ringAuth);
  const ringRadius = 7.2;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - Math.max(ringUsedPct, 2) / 100);
  const ringStroke =
    ringUsedPct >= 85 ? '#D97757' : ringUsedPct === 0 ? '#9B9A93' : '#2563EB';

  const selectedAuth = authQuotas?.[popoverAgent];
  const selectedQuotas =
    popoverAgent === 'antigravity'
      ? (selectedAuth?.quotas ?? []).filter((q) => q.group.toLowerCase().includes('gemini'))
      : selectedAuth?.quotas ?? [];

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshQuotas();
    } finally {
      setRefreshing(false);
    }
  };

  const renderMissionRow = (mission: Mission, showFolderHint = false) => {
    const isSelected = mission.id === selectedMissionId;
    const isRunning = mission.status === 'running';
    const isWaiting = mission.status === 'waiting_approval';
    const queueCount = mission.queue?.length ?? 0;
    const isMenuOpen = openMenuMissionId === mission.id;
    const isRenaming = renamingId === mission.id;
    const folder = mission.projectPath
      ? mission.projectPath.split(/[/\\]/).filter(Boolean).pop() || ''
      : '';

    return (
      <div
        key={mission.id}
        onClick={() => {
          if (!isRenaming) onSelectMission(mission.id);
        }}
        className={`group relative rounded-lg px-2.5 py-1.5 cursor-pointer transition flex items-center gap-2 ${
          isSelected
            ? 'bg-[#EAE9E4] dark:bg-[#2A2926] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
            : 'text-[#3D3D3A] dark:text-[#BDBCB4] hover:bg-[#EFECE6] dark:hover:bg-[#232220]'
        }`}
      >
        {isRunning && <Loader2 className="w-3 h-3 text-[#C66547] animate-spin shrink-0" />}
        {isWaiting && (
          <span className="w-1.5 h-1.5 rounded-full bg-[#C66547] animate-pulse shrink-0" />
        )}

        {isRenaming ? (
          <input
            ref={renameInputRef}
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitRename();
              } else if (e.key === 'Escape') {
                setRenamingId(null);
              }
            }}
            className="flex-1 min-w-0 bg-white dark:bg-[#1F1E1D] border border-[#C66547] rounded px-1.5 py-0.5 text-[12.5px] text-[#1F1F1E] dark:text-[#ECEBE4] focus:outline-none"
          />
        ) : (
          <div className="flex-1 min-w-0 pr-5">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[12.5px] truncate">{mission.title}</span>
              {queueCount > 0 && (
                <span
                  title={`В очереди: ${queueCount}`}
                  className="text-[10px] font-code text-[#8A8983] dark:text-[#96958D] shrink-0"
                >
                  +{queueCount}
                </span>
              )}
            </div>
            {showFolderHint && folder && (
              <div className="text-[10.5px] text-[#8A8983] dark:text-[#75746E] truncate font-normal">
                {folder}
                {mission.archived ? ' · архив' : ''}
              </div>
            )}
          </div>
        )}

        {!isRenaming && (
          <button
            type="button"
            data-mission-menu
            onClick={(e) => {
              e.stopPropagation();
              setOpenMenuMissionId(isMenuOpen ? null : mission.id);
            }}
            title="Действия"
            className={`absolute right-1.5 p-1 rounded text-[#7A7974] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#E2E1DB] dark:hover:bg-[#363532] transition cursor-pointer ${
              isMenuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
            }`}
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>
        )}

        {/* Row action popover menu */}
        {isMenuOpen && (
          <div
            data-mission-menu
            onClick={(e) => e.stopPropagation()}
            className="absolute right-1.5 top-8 w-[164px] rounded-xl border border-[#E6E5E0] dark:border-[#363532] bg-white dark:bg-[#262523] shadow-[0_8px_24px_rgba(0,0,0,0.12)] py-1 z-50 text-[12px] font-normal"
          >
            {!mission.archived && (
              <button
                onClick={() => {
                  setOpenMenuMissionId(null);
                  onUpdateMission(mission.id, { pinned: !mission.pinned });
                }}
                className="w-full px-3 py-1.5 flex items-center gap-2 text-[#1F1F1E] dark:text-[#ECEBE4] hover:bg-[#F5F4F0] dark:hover:bg-[#32312E] cursor-pointer"
              >
                {mission.pinned ? (
                  <>
                    <PinOff className="w-3.5 h-3.5 text-[#7A7974]" />
                    <span>Открепить</span>
                  </>
                ) : (
                  <>
                    <Pin className="w-3.5 h-3.5 text-[#7A7974]" />
                    <span>Закрепить</span>
                  </>
                )}
              </button>
            )}

            <button
              onClick={() => startRename(mission)}
              className="w-full px-3 py-1.5 flex items-center gap-2 text-[#1F1F1E] dark:text-[#ECEBE4] hover:bg-[#F5F4F0] dark:hover:bg-[#32312E] cursor-pointer"
            >
              <Pencil className="w-3.5 h-3.5 text-[#7A7974]" />
              <span>Переименовать</span>
            </button>

            <button
              onClick={() => {
                setOpenMenuMissionId(null);
                onUpdateMission(mission.id, { archived: !mission.archived });
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2 text-[#1F1F1E] dark:text-[#ECEBE4] hover:bg-[#F5F4F0] dark:hover:bg-[#32312E] cursor-pointer"
            >
              {mission.archived ? (
                <>
                  <ArchiveRestore className="w-3.5 h-3.5 text-[#7A7974]" />
                  <span>Восстановить</span>
                </>
              ) : (
                <>
                  <Archive className="w-3.5 h-3.5 text-[#7A7974]" />
                  <span>В архив</span>
                </>
              )}
            </button>

            <div className="my-1 border-t border-[#EAEAE6] dark:border-[#343330]" />

            {confirmDeleteId === mission.id ? (
              <div className="px-2.5 py-1.5 space-y-1.5 bg-[#FDF6F3] dark:bg-[#332420] rounded-b-lg">
                <div className="text-[11px] text-[#7A3E2A] dark:text-[#E5B8A8] leading-snug">
                  {mission.worktreePath
                    ? 'Удалить миссию с worktree или оставить рабочую папку и ветку?'
                    : 'Удалить миссию навсегда?'}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteId(null);
                      setOpenMenuMissionId(null);
                      onDeleteMission(mission.id, true);
                    }}
                    className="flex-1 px-2 py-1 rounded bg-[#B84A39] hover:bg-[#9E3D2E] text-white text-[11px] font-medium cursor-pointer"
                  >
                    Удалить
                  </button>
                  {mission.worktreePath && (
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDeleteId(null);
                        setOpenMenuMissionId(null);
                        onDeleteMission(mission.id, false);
                      }}
                      className="shrink-0 px-2 py-1 rounded bg-white dark:bg-[#332420] text-[#7A3E2A] dark:text-[#E5B8A8] text-[11px] cursor-pointer"
                    >
                      Только запись
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(null)}
                    className="px-2 py-1 rounded bg-white dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#3A3935] text-[11px] text-[#5C5B57] dark:text-[#C5C4BC] cursor-pointer"
                  >
                    Отмена
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDeleteId(mission.id)}
                className="w-full px-3 py-1.5 flex items-center gap-2 text-[#B84A39] dark:text-[#E28F72] hover:bg-[#FDF6F3] dark:hover:bg-[#332420] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Удалить</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="relative w-[236px] shrink-0 border-r border-[#EAEAE6] dark:border-[#2E2D2A] bg-[#F7F7F5] dark:bg-[#191817] flex flex-col select-none">
      {/* Top Actions (exact Claude Code Desktop structure: Создать · Поиск · Папка) */}
      <div className="px-2.5 pt-3 pb-2 space-y-0.5">
        <button
          onClick={onCreateMission}
          className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-[13px] text-[#1F1F1E] dark:text-[#ECEBE4] hover:bg-[#ECEBE6] dark:hover:bg-[#262523] transition cursor-pointer"
        >
          <Plus className="w-4 h-4 text-[#5C5B57] dark:text-[#9E9D95]" />
          <span>Создать</span>
        </button>

        {searchOpen ? (
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-[#262523] border border-[#E2E1DC] dark:border-[#3A3935]">
            <Search className="w-3.5 h-3.5 text-[#8A8983] shrink-0" />
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSearchQuery('');
                  setSearchOpen(false);
                }
              }}
              placeholder="Поиск по миссиям…"
              className="flex-1 min-w-0 bg-transparent text-[12.5px] text-[#1F1F1E] dark:text-[#ECEBE4] placeholder:text-[#9B9A93] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setSearchOpen(false);
              }}
              className="text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <button
            onClick={() => {
              setSearchOpen(true);
              setTimeout(() => searchInputRef.current?.focus(), 0);
            }}
            title="Поиск по миссиям и отчётам (Ctrl+K)"
            className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[13px] text-[#1F1F1E] dark:text-[#ECEBE4] hover:bg-[#ECEBE6] dark:hover:bg-[#262523] transition cursor-pointer"
          >
            <span className="flex items-center gap-2.5">
              <Search className="w-4 h-4 text-[#5C5B57] dark:text-[#9E9D95]" />
              <span>Поиск</span>
            </span>
            <span className="text-[10.5px] text-[#9B9A93] font-code">Ctrl K</span>
          </button>
        )}

        <button
          onClick={onPickFolder}
          title={activeProjectPath}
          className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-[13px] text-[#1F1F1E] dark:text-[#ECEBE4] hover:bg-[#ECEBE6] dark:hover:bg-[#262523] transition cursor-pointer"
        >
          <Folder className="w-4 h-4 text-[#5C5B57] dark:text-[#9E9D95] shrink-0" />
          <span className="truncate">{currentFolder}</span>
        </button>
      </div>

      {/* Missions List */}
      <div ref={listRef} className="flex-1 overflow-y-auto px-2.5 py-2 space-y-4">
        {isSearching ? (
          <div className="space-y-1">
            <div className="px-2 pb-1 text-[11px] font-medium text-[#8A8983]">
              Найдено: {searchResults.length}
            </div>
            {searchResults.length === 0 ? (
              <div className="px-2 py-3 text-xs text-[#8A8983]">Ничего не найдено</div>
            ) : (
              searchResults.map((m) => renderMissionRow(m, true))
            )}
          </div>
        ) : missions.length === 0 ? (
          <div className="px-2.5 py-4 text-xs text-[#8A8983] dark:text-[#75746E]">
            Нет сохранённых сессий
          </div>
        ) : (
          <>
            {/* Pinned Section ("Закреплённые" — exact Claude Code Desktop layout) */}
            {pinnedMissions.length > 0 && (
              <div className="space-y-0.5">
                <button
                  onClick={() => toggleGroup('__pinned__')}
                  className="w-full px-2 pb-1 flex items-center gap-1 text-[11.5px] font-medium text-[#8A8983] dark:text-[#7D7C75] hover:text-[#4B4A46] dark:hover:text-[#BDBCB4] cursor-pointer"
                >
                  <span>Закреплённые</span>
                  {collapsedGroups['__pinned__'] ? (
                    <ChevronRight className="w-3 h-3 opacity-70" />
                  ) : (
                    <ChevronDown className="w-3 h-3 opacity-70" />
                  )}
                </button>
                {!collapsedGroups['__pinned__'] &&
                  pinnedMissions.map((m) => renderMissionRow(m, false))}
              </div>
            )}

            {/* Project Folder Groups */}
            {groupedFolders.map((group) => {
              const collapsed = Boolean(collapsedGroups[group.key]);
              return (
                <div key={group.key} className="space-y-0.5">
                  <button
                    onClick={() => toggleGroup(group.key)}
                    title={group.fullPath || undefined}
                    className="w-full px-2 pb-1 flex items-center gap-1 text-[11.5px] font-medium text-[#8A8983] dark:text-[#7D7C75] hover:text-[#4B4A46] dark:hover:text-[#BDBCB4] cursor-pointer"
                  >
                    <span className="truncate">{group.label}</span>
                    {collapsed ? (
                      <ChevronRight className="w-3 h-3 shrink-0 opacity-70" />
                    ) : (
                      <ChevronDown className="w-3 h-3 shrink-0 opacity-70" />
                    )}
                  </button>

                  {!collapsed && group.items.map((m) => renderMissionRow(m, false))}
                </div>
              );
            })}

            {/* Archived Section */}
            {archivedMissions.length > 0 && (
              <div className="space-y-0.5 pt-1">
                <button
                  onClick={() => setArchiveExpanded((v) => !v)}
                  className="w-full px-2 pb-1 flex items-center gap-1 text-[11.5px] font-medium text-[#9B9A93] dark:text-[#6E6D66] hover:text-[#5C5B57] dark:hover:text-[#A5A49B] cursor-pointer"
                >
                  <Archive className="w-3 h-3 shrink-0 opacity-75" />
                  <span>Архив ({archivedMissions.length})</span>
                  {archiveExpanded ? (
                    <ChevronDown className="w-3 h-3 shrink-0 opacity-70" />
                  ) : (
                    <ChevronRight className="w-3 h-3 shrink-0 opacity-70" />
                  )}
                </button>
                {archiveExpanded &&
                  archivedMissions.map((m) => (
                    <div key={m.id} className="opacity-75">
                      {renderMissionRow(m, true)}
                    </div>
                  ))}
              </div>
            )}
          </>
        )}
      </div>

      {/* Bottom Profile + Circular Quota Ring (exact Claude Code Desktop footer) */}
      <div
        ref={footerRef}
        className="relative px-2.5 py-2 border-t border-[#EAEAE6] dark:border-[#2E2D2A] flex items-center justify-between gap-1.5"
      >
        {/* Profile dropdown menu */}
        {profileMenuOpen && (
          <div className="absolute bottom-13 left-2.5 w-[212px] rounded-xl border border-[#E6E5E0] dark:border-[#363532] bg-white dark:bg-[#262523] shadow-[0_8px_28px_rgba(0,0,0,0.10)] py-1.5 z-50 text-[12.5px]">
            <button
              onClick={() => {
                setProfileMenuOpen(false);
                onOpenSettings();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-[#1F1F1E] dark:text-[#ECEBE4] hover:bg-[#F5F4F0] dark:hover:bg-[#32312E] transition cursor-pointer"
            >
              <Settings className="w-3.5 h-3.5 text-[#7A7974]" />
              <span>Настройки</span>
            </button>

            <button
              onClick={() => {
                setProfileMenuOpen(false);
                onToggleTheme();
              }}
              className="w-full px-3 py-1.5 flex items-center gap-2.5 text-[#1F1F1E] dark:text-[#ECEBE4] hover:bg-[#F5F4F0] dark:hover:bg-[#32312E] transition cursor-pointer"
            >
              {theme === 'light' ? (
                <Moon className="w-3.5 h-3.5 text-[#7A7974]" />
              ) : (
                <Sun className="w-3.5 h-3.5 text-[#7A7974]" />
              )}
              <span>{theme === 'light' ? 'Тёмная тема' : 'Светлая тема'}</span>
            </button>

            <div className="my-1 border-t border-[#EAEAE6] dark:border-[#343330]" />

            <div className="px-3 py-1.5 flex items-center justify-between gap-2 text-[#1F1F1E] dark:text-[#ECEBE4]">
              <span className="text-[12px] text-[#5C5B57] dark:text-[#BDBCB4]">Масштаб</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onChangeZoom(Math.max(70, uiZoom - 10))}
                  disabled={uiZoom <= 70}
                  title="Уменьшить (Ctrl -)"
                  className="w-6 h-6 rounded-md bg-[#F5F4F0] hover:bg-[#E8E6DF] dark:bg-[#32312E] dark:hover:bg-[#3E3D39] flex items-center justify-center transition cursor-pointer disabled:opacity-35"
                >
                  <Minus className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onChangeZoom(100)}
                  title="Сбросить на 100% (Ctrl 0)"
                  className="min-w-[40px] h-6 px-1 rounded-md hover:bg-[#F5F4F0] dark:hover:bg-[#32312E] font-code text-[11.5px] text-center transition cursor-pointer"
                >
                  {uiZoom}%
                </button>
                <button
                  type="button"
                  onClick={() => onChangeZoom(Math.min(150, uiZoom + 10))}
                  disabled={uiZoom >= 150}
                  title="Увеличить (Ctrl +)"
                  className="w-6 h-6 rounded-md bg-[#F5F4F0] hover:bg-[#E8E6DF] dark:bg-[#32312E] dark:hover:bg-[#3E3D39] flex items-center justify-center transition cursor-pointer disabled:opacity-35"
                >
                  <Plus className="w-3 h-3" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Quota Ring Popover */}
        {quotaPopoverOpen && (
          <div className="absolute bottom-13 left-[184px] w-[356px] rounded-2xl border border-[#E6E5E0] dark:border-[#363532] bg-white dark:bg-[#262523] shadow-[0_10px_36px_rgba(0,0,0,0.11)] p-4 z-50 space-y-3.5">
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <span className="text-[#7A7974] dark:text-[#96958D]">
                Лимиты использования ·{' '}
                <span className="text-[#4B4A46] dark:text-[#D5D4CC] font-medium">
                  {AGENT_META[popoverAgent].label}
                  {selectedAuth?.plan
                    ? ` ${selectedAuth.plan.charAt(0).toUpperCase() + selectedAuth.plan.slice(1)}`
                    : ''}
                </span>
              </span>

              <button
                onClick={() => {
                  setQuotaPopoverOpen(false);
                  onOpenQuotas();
                }}
                className="inline-flex items-center gap-1 text-[#1F1F1E] dark:text-[#ECEBE4] hover:opacity-75 font-medium transition cursor-pointer shrink-0"
              >
                <span>Показать все</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 text-[11.5px]">
                {AGENTS.map((a) => (
                  <button
                    key={a}
                    onClick={() => setPopoverAgent(a)}
                    disabled={!cliStatuses[a]?.installed}
                    className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                      popoverAgent === a
                        ? 'bg-[#F2F1ED] dark:bg-[#343330] text-[#1F1F1E] dark:text-[#ECEBE4] font-medium'
                        : 'text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4]'
                    }`}
                  >
                    {AGENT_META[a].label}
                  </button>
                ))}
              </div>

              <button
                onClick={() => void handleRefresh()}
                disabled={refreshing}
                title="Обновить лимиты"
                className="p-1 rounded-md text-[#8A8983] hover:text-[#1F1F1E] dark:hover:text-[#ECEBE4] hover:bg-[#F2F1ED] dark:hover:bg-[#343330] cursor-pointer disabled:opacity-40"
              >
                <RefreshCw className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {selectedQuotas.length === 0 ? (
              <div className="text-xs text-[#8A8983] py-2">
                {selectedAuth?.loggedIn === false
                  ? 'Требуется вход в аккаунт CLI.'
                  : 'Нет данных о лимитах — нажми «Обновить».'}
              </div>
            ) : (
              <div className="space-y-3.5 pt-0.5">
                {selectedQuotas.slice(0, 2).map((q) => {
                  const usedPct = Math.max(0, Math.min(100, 100 - q.percentRemaining));
                  const resetStr = formatPopoverReset(q.resetsAt);
                  const rowTitle = q.label.includes('5')
                    ? 'Лимит на 5 часов'
                    : 'Еженедельно · все модели';
                  const barColor =
                    usedPct >= 85
                      ? 'bg-[#D97757]'
                      : 'bg-[#2563EB] dark:bg-[#3B82F6]';

                  return (
                    <div key={`${q.group}-${q.label}`} className="space-y-1.5">
                      <div className="flex items-baseline justify-between gap-2 text-[13px]">
                        <span className="text-[#1F1F1E] dark:text-[#ECEBE4]">{rowTitle}</span>
                        <span className="text-[12px] text-[#7A7974] dark:text-[#96958D] shrink-0">
                          {resetStr ? `${resetStr}  ` : ''}
                          <span className="text-[#4B4A46] dark:text-[#D5D4CC] font-medium">
                            {usedPct} %
                          </span>
                        </span>
                      </div>
                      <div className="h-[5px] rounded-full bg-[#E6E5E0] dark:bg-[#3A3935] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${barColor}`}
                          style={{ width: `${Math.max(usedPct, usedPct > 0 ? 2 : 0)}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Left: User profile + chevron */}
        <button
          onClick={() => {
            setQuotaPopoverOpen(false);
            setProfileMenuOpen((v) => !v);
          }}
          className="flex items-center justify-between gap-2 px-1.5 py-1 rounded-lg hover:bg-[#ECEBE6] dark:hover:bg-[#262523] transition min-w-0 flex-1 cursor-pointer"
          title="Настройки и тема"
        >
          <span className="flex items-center gap-2 min-w-0">
            <span className="w-6 h-6 rounded-full bg-[#52524E] dark:bg-[#3A3935] text-white text-[11px] font-semibold flex items-center justify-center shrink-0 uppercase">
              {accountLabel.charAt(0)}
            </span>
            <span className="text-[12.5px] text-[#1F1F1E] dark:text-[#ECEBE4] truncate">
              {accountLabel} <span className="text-[#8A8983]">· {planLabel}</span>
            </span>
          </span>
          <ChevronDown className="w-3.5 h-3.5 text-[#8A8983] shrink-0" />
        </button>

        {/* Right: Circular Quota Ring Button */}
        <button
          onClick={() => {
            setProfileMenuOpen(false);
            setQuotaPopoverOpen((v) => !v);
          }}
          title={`Лимиты использования (${AGENT_META[activeChief].label}: ${ringUsedPct}% использовано за 5ч)`}
          className={`w-8 h-8 rounded-lg flex items-center justify-center transition cursor-pointer shrink-0 ${
            quotaPopoverOpen
              ? 'bg-[#E6E5DF] dark:bg-[#32312E]'
              : 'hover:bg-[#ECEBE6] dark:hover:bg-[#262523]'
          }`}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 20 20"
            className="-rotate-90"
            aria-hidden="true"
          >
            <circle
              cx="10"
              cy="10"
              r={ringRadius}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              className="text-[#D2D1CA] dark:text-[#45443F]"
            />
            {ringUsedPct > 0 && (
              <circle
                cx="10"
                cy="10"
                r={ringRadius}
                fill="none"
                stroke={ringStroke}
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeDasharray={ringCircumference}
                strokeDashoffset={ringOffset}
              />
            )}
          </svg>
        </button>
      </div>
    </aside>
  );
};
