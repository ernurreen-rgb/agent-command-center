import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  AGENT_META,
  type AgentAuthQuota,
  type AgentContextBreakdown,
  type AgentId,
  type AgentMessage,
  type AppSettings,
  type ApprovalRequest,
  type AttachmentItem,
  type CliStatus,
  type DirectiveItem,
  type EffortLevel,
  type Mission,
  type MissionMode,
  type MissionWebhookDelivery,
  type OrchestratorSnapshot,
  type ProjectContext,
  type ReportItem,
  type ThemeMode,
  type WorkspaceMode,
} from './types';
import { TopBar, type AgentScopeMode, type FeedFilter } from './components/TopBar';
import { MissionsSidebar } from './components/MissionsSidebar';
import { ReportCard, isPreviewableFile } from './components/ReportCard';
import { ApprovalCard } from './components/ApprovalCard';
import { AgentMessageCard } from './components/AgentMessageCard';
import {
  DirectiveComposer,
  type ComposerTarget,
  type QuotaWarningInfo,
} from './components/DirectiveComposer';
import { LiveActivityStrip } from './components/LiveActivityStrip';
import { PreviewPane } from './components/PreviewPane';
import { TeamDrawer } from './components/TeamDrawer';
import { DiffModal } from './components/DiffModal';
import { SettingsModal } from './components/SettingsModal';
import {MergeQueuePanel} from './components/MergeQueuePanel';
import { QuotaModal } from './components/QuotaModal';
import { RunViewerModal } from './components/RunViewerModal';
import {
  ProjectContextModal,
  type ProjectContextTab,
} from './components/ProjectContextModal';
import { AttachmentThumb, ImageLightbox } from './components/AttachmentPreview';
import { formatStopwatch } from './utils/format';

type TimelineEntry =
  | { kind:'webhook_delivery'; createdAt:string; from:'acc'; to:'user'; item:MissionWebhookDelivery }
  | {
      kind: 'directive';
      createdAt: string;
      from: 'user';
      to: AgentId;
      item: DirectiveItem;
    }
  | {
      kind: 'agent_message';
      createdAt: string;
      from: AgentId;
      to: AgentId | 'user';
      item: AgentMessage;
    }
  | {
      kind: 'report';
      createdAt: string;
      from: AgentId;
      to: 'user';
      item: ReportItem;
    }
  | {
      kind: 'approval';
      createdAt: string;
      from: AgentId;
      to: 'user';
      item: ApprovalRequest;
    };

const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];

const MISSION_TEMPLATES: Array<{ label: string; prompt: string }> = [
  {
    label: 'Аудит проекта',
    prompt:
      'Проведи комплексный аудит текущего проекта (архитектура, безопасность, производительность, UI/UX) и составь приоритизированный план улучшений.',
  },
  {
    label: 'Ревью кода и багов',
    prompt:
      'Проверь последние изменения и ключевые модули проекта на скрытые баги, гонки, утечки памяти и краевые случаи. Оформи короткий отчёт со списком находок.',
  },
  {
    label: 'Исправить баг',
    prompt:
      'Воспроизведи проблему, найди первопричину в коде, внеси минимальный чистый фикс и проверь сборкой/тестами: ',
  },
  {
    label: 'Добавить тесты',
    prompt:
      'Найди самые критичные модули без покрытия и добавь для них надёжные автотесты, затем запусти их и проверь, что все проходят.',
  },
];

function normalizeProjectKeyClient(projectPath: string): string {
  if (!projectPath) return '';
  return projectPath.trim().replace(/[\\/]+$/, '').toLowerCase();
}

function getAgentQuotaUsage(auth?: AgentAuthQuota): {
  maxUsedPct: number;
  label?: string;
  resetsAt?: string;
} {
  if (!auth || !auth.quotas || auth.quotas.length === 0) {
    return { maxUsedPct: 0 };
  }
  const buckets =
    auth.agent === 'antigravity'
      ? auth.quotas.filter((q) => q.group.toLowerCase().includes('gemini'))
      : auth.quotas;
  const pool = buckets.length > 0 ? buckets : auth.quotas;
  let maxUsedPct = 0;
  let label: string | undefined;
  let resetsAt: string | undefined;
  for (const q of pool) {
    const used = Math.max(0, Math.min(100, 100 - q.percentRemaining));
    if (used >= maxUsedPct) {
      maxUsedPct = used;
      label = q.label;
      resetsAt = q.resetsAt;
    }
  }
  return { maxUsedPct, label, resetsAt };
}

function computeQuotaWarning(
  targetAgent: AgentId,
  authQuotas: Record<AgentId, AgentAuthQuota>,
  cliStatuses: Record<AgentId, CliStatus>,
  threshold: number
): QuotaWarningInfo | null {
  const usage = getAgentQuotaUsage(authQuotas?.[targetAgent]);
  if (usage.maxUsedPct < threshold) return null;

  const fallback = AGENTS.filter(
    (a) =>
      a !== targetAgent &&
      cliStatuses[a]?.installed &&
      authQuotas?.[a]?.loggedIn !== false
  )
    .map((a) => ({ agent: a, used: getAgentQuotaUsage(authQuotas?.[a]).maxUsedPct }))
    .filter((c) => c.used < threshold)
    .sort((a, b) => a.used - b.used)[0]?.agent;

  return {
    agent: targetAgent,
    usedPct: usage.maxUsedPct,
    bucketLabel: usage.label,
    resetsAt: usage.resetsAt,
    fallbackAgent: fallback,
  };
}

function resolveInterAgentMessages(mission: Mission): AgentMessage[] {
  if (mission.messages && mission.messages.length > 0) {
    return mission.messages;
  }

  const synthesized: AgentMessage[] = [];
  for (const run of mission.runs) {
    if (run.isChief) continue;
    const chief = mission.chiefAgent;
    synthesized.push({
      id: `syn_del_${run.id}`,
      missionId: mission.id,
      createdAt: run.startedAt,
      from: chief,
      to: run.agent,
      kind: 'delegation',
      title: run.taskTitle,
      body: run.prompt,
      runId: run.id,
      status: run.status,
      usage: run.usage,
    });
    if (run.finishedAt || run.outputText || run.errorText) {
      synthesized.push({
        id: `syn_rep_${run.id}`,
        missionId: mission.id,
        createdAt: run.finishedAt || run.startedAt,
        from: run.agent,
        to: chief,
        kind: 'reply',
        title: run.taskTitle,
        body:
          run.outputText ||
          run.errorText ||
          'Задача завершена без текстового комментария.',
        runId: run.id,
        status: run.status,
        usage: run.usage,
      });
    }
  }
  return synthesized;
}

function matchesModelFilter(
  entry: TimelineEntry,
  filter: FeedFilter,
  scopeMode: AgentScopeMode
): boolean {
  if (filter === 'all') return true;
  if (scopeMode === 'sent_only') {
    return entry.from === filter;
  }
  return entry.from === filter || entry.to === filter;
}

export default function App() {
  const [snapshot, setSnapshot] = useState<OrchestratorSnapshot | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [selectedMissionId, setSelectedMissionId] = useState<string | null>(null);
  const [feedFilter, setFeedFilter] = useState<FeedFilter>('all');
  const [agentScopeMode, setAgentScopeMode] = useState<AgentScopeMode>('involved');
  const [composerTarget, setComposerTarget] = useState<ComposerTarget>('chief');
  const [reviewDrafts, setReviewDrafts] = useState<Record<string, { acceptanceCriteria: string; maxReviewRounds: number }>>({});
  const [directiveText, setDirectiveText] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<AttachmentItem[]>([]);
  const [lightboxAttachment, setLightboxAttachment] = useState<AttachmentItem | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [teamDrawerOpen, setTeamDrawerOpen] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewBaseUrl, setPreviewBaseUrl] = useState('');
  const [previewHtmlFiles, setPreviewHtmlFiles] = useState<string[]>([]);
  const [previewWidth, setPreviewWidth] = useState(500);
  const [previewReloadTick, setPreviewReloadTick] = useState(0);
  const [previewLastChanged, setPreviewLastChanged] = useState<string | undefined>(undefined);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mergeQueueOpen,setMergeQueueOpen]=useState(false);
  const [quotaModalOpen, setQuotaModalOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [viewerRunId, setViewerRunId] = useState<string | null>(null);
  const [missionContext, setMissionContext] = useState<Record<AgentId, AgentContextBreakdown> | null>(null);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);
  const [contextPopoverAgent, setContextPopoverAgent] = useState<AgentId>('claude');
  const [contextLoading, setContextLoading] = useState(false);
  const [projectContextTab, setProjectContextTab] = useState<ProjectContextTab | null>(null);
  const [zoomToast, setZoomToast] = useState<number | null>(null);
  const zoomToastTimerRef = useRef<number | null>(null);
  const [liveStreams, setLiveStreams] = useState<Record<string, string[]>>({});
  const [liveStreamTotals, setLiveStreamTotals] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const theme: ThemeMode = snapshot?.settings.theme ?? 'light';
  const uiZoom: number = snapshot?.settings.uiZoom ?? 100;

  const showZoomToast = (z: number) => {
    setZoomToast(z);
    if (zoomToastTimerRef.current) {
      window.clearTimeout(zoomToastTimerRef.current);
    }
    zoomToastTimerRef.current = window.setTimeout(() => {
      setZoomToast(null);
    }, 1200);
  };

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const anyAgentWorking = useMemo(() => {
    if (!snapshot) return false;
    return AGENTS.some((a) => snapshot.liveAgents[a]?.state === 'working');
  }, [snapshot]);

  useEffect(() => {
    if (!anyAgentWorking) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [anyAgentWorking]);

  useEffect(() => {
    void window.commandCenter
      .getSnapshot()
      .then((snap) => {
        setSnapshot(snap);
        const firstActive = snap.missions.find((m) => !m.archived) ?? snap.missions[0];
        if (firstActive) {
          setSelectedMissionId((prev) => prev ?? firstActive.id);
        }
      })
      .catch((err) => {
        setInitError(err instanceof Error ? err.message : 'Не удалось подключиться к движку ACC.');
      });

    const unsubSnap = window.commandCenter.onSnapshot((snap) => {
      setSnapshot(snap);
      // Prune liveStreams for finished runs so long-running sessions never leak memory
      const activeRunIds = new Set<string>();
      for (const m of snap.missions) {
        for (const r of m.runs) {
          if (r.status === 'running') activeRunIds.add(r.id);
        }
      }
      setLiveStreams((prev) => {
        const keys = Object.keys(prev);
        if (keys.every((k) => activeRunIds.has(k))) return prev;
        const next: Record<string, string[]> = {};
        for (const k of keys) {
          if (activeRunIds.has(k)) next[k] = prev[k];
        }
        return next;
      });
      setLiveStreamTotals((prev) => {
        const keys = Object.keys(prev);
        if (keys.every((k) => activeRunIds.has(k))) return prev;
        const next: Record<string, number> = {};
        for (const k of keys) {
          if (activeRunIds.has(k)) next[k] = prev[k];
        }
        return next;
      });
      setSelectedMissionId((prev) => {
        if (prev && snap.missions.some((m) => m.id === prev)) return prev;
        const firstActive = snap.missions.find((m) => !m.archived) ?? snap.missions[0];
        return firstActive?.id ?? null;
      });
    });

    const unsubStream = window.commandCenter.onStream((ev) => {
      setLiveStreams((prev) => {
        const existing = prev[ev.runId] ?? [];
        const next = [...existing, ev.line];
        if (next.length > 2000) next.splice(0, next.length - 2000);
        return { ...prev, [ev.runId]: next };
      });
      setLiveStreamTotals((prev) => ({
        ...prev,
        [ev.runId]:
          typeof ev.totalCount === 'number'
            ? ev.totalCount
            : (prev[ev.runId] ?? 0) + 1,
      }));
    });

    const unsubFocus = window.commandCenter.onFocusMission((mid) => {
      setSelectedMissionId(mid);
    });

    const unsubZoom = window.commandCenter.onZoomChanged((z) => {
      showZoomToast(z);
    });

    const unsubPreviewChanged = window.commandCenter.onPreviewFilesChanged((changedFile) => {
      setPreviewLastChanged(changedFile);
      setPreviewReloadTick((n) => n + 1);
    });

    const unsubOpenPreview = window.commandCenter.onOpenPreview((payload) => {
      setPreviewUrl(payload.url);
      setPreviewBaseUrl(payload.baseUrl || '');
      setPreviewHtmlFiles(payload.htmlFiles || []);
      setPreviewOpen(true);
      if (window.innerWidth < 1340) {
        setTeamDrawerOpen(false);
      }
    });

    return () => {
      unsubSnap();
      unsubStream();
      unsubFocus();
      unsubZoom();
      unsubPreviewChanged();
      unsubOpenPreview();
      if (zoomToastTimerRef.current !== null) {
        window.clearTimeout(zoomToastTimerRef.current);
      }
    };
  }, []);

  // Ctrl + Mouse Wheel zoom support
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (Math.abs(e.deltaY) < 4) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 10 : -10;
      const next = Math.max(70, Math.min(150, uiZoom + delta));
      if (next !== uiZoom) {
        void window.commandCenter.updateSettings({ uiZoom: next });
        showZoomToast(next);
      }
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, [uiZoom]);

  const activeMission = useMemo(() => {
    if (!snapshot || !selectedMissionId) return null;
    return snapshot.missions.find((m) => m.id === selectedMissionId) ?? null;
  }, [snapshot, selectedMissionId]);

  const fullTimeline = useMemo<TimelineEntry[]>(() => {
    if (!activeMission) return [];
    const interAgentMsgs = resolveInterAgentMessages(activeMission);
    const items: TimelineEntry[] = [
      ...activeMission.directives.map((d) => ({
        kind: 'directive' as const,
        createdAt: d.createdAt,
        from: 'user' as const,
        to: d.targetAgent ?? d.chiefAgent,
        item: d,
      })),
      ...(activeMission.webhookDeliveries ?? []).map(d => ({
        kind:'webhook_delivery' as const, createdAt:d.at, from:'acc' as const, to:'user' as const, item:d,
      })),
      ...interAgentMsgs.map((msg) => ({
        kind: 'agent_message' as const,
        createdAt: msg.createdAt,
        from: msg.from,
        to: msg.to,
        item: msg,
      })),
      ...activeMission.reports.map((r) => ({
        kind: 'report' as const,
        createdAt: r.createdAt,
        from: r.author,
        to: 'user' as const,
        item: r,
      })),
      ...activeMission.approvals.map((a) => ({
        kind: 'approval' as const,
        createdAt: a.createdAt,
        from: a.author,
        to: 'user' as const,
        item: a,
      })),
    ];
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return items;
  }, [activeMission]);

  const filteredTimeline = useMemo(() => {
    return fullTimeline.filter((entry) =>
      matchesModelFilter(entry, feedFilter, agentScopeMode)
    );
  }, [fullTimeline, feedFilter, agentScopeMode]);

  const filterCounts = useMemo(() => {
    const counts: Record<FeedFilter, number> = {
      all: fullTimeline.length,
      claude: 0,
      codex: 0,
      antigravity: 0,
      dots: 0,
      duet: 0,
    };
    for (const agent of AGENTS) {
      counts[agent] = fullTimeline.filter((e) =>
        matchesModelFilter(e, agent, agentScopeMode)
      ).length;
    }
    return counts;
  }, [fullTimeline, agentScopeMode]);

  const runningRuns = useMemo(() => {
    if (!activeMission) return [];
    return activeMission.runs.filter((r) => r.status === 'running');
  }, [activeMission]);

  const filteredRunningRuns = useMemo(() => {
    if (feedFilter === 'all') return runningRuns;
    return runningRuns.filter((r) => r.agent === feedFilter);
  }, [runningRuns, feedFilter]);

  const runningAgentsInMission = useMemo(() => {
    return Array.from(new Set(runningRuns.map((r) => r.agent)));
  }, [runningRuns]);

  const activeRunningStartedAt = useMemo(() => {
    if (runningRuns.length === 0) return undefined;
    return runningRuns[0].startedAt;
  }, [runningRuns]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [filteredTimeline.length, activeMission?.status, feedFilter]);

  const refreshMissionContext = async (missionId?: string) => {
    const id = missionId ?? activeMission?.id;
    if (!id) {
      setMissionContext(null);
      return;
    }
    setContextLoading(true);
    try {
      const ctx = await window.commandCenter.getMissionContext(id);
      setMissionContext(ctx);
    } finally {
      setContextLoading(false);
    }
  };

  // Refresh context breakdown whenever active mission changes or completes turns
  useEffect(() => {
    if (!activeMission?.id) {
      setMissionContext(null);
      return;
    }
    void refreshMissionContext(activeMission.id);
  }, [
    activeMission?.id,
    activeMission?.status,
    activeMission?.runs.length,
    activeMission?.reports.length,
    activeMission?.sessions?.claude,
    activeMission?.sessions?.codex,
    activeMission?.sessions?.antigravity,
    activeMission?.sessions?.dots,
    activeMission?.sessions?.duet,
  ]);

  const handleOpenDiff = useCallback(() => setDiffOpen(true), []);
  const handleInspectRunCb = useCallback((runId: string) => setViewerRunId(runId), []);
  const handleAbortRunCb = useCallback((runId: string) => {
    void window.commandCenter.abortRun(runId);
  }, []);
  const handleResolveApprovalCb = useCallback(
    async (approvalId: string, option: string, comment: string) => {
      await window.commandCenter.resolveApproval(approvalId, option, comment);
    },
    []
  );

  if (!snapshot) {
    if (initError) {
      return (
        <div className="h-screen bg-white dark:bg-[#1F1E1D] flex items-center justify-center p-6">
          <div className="max-w-sm text-center space-y-3">
            <div className="text-sm font-semibold text-[#1F1F1E] dark:text-[#ECEBE4]">
              Не удалось запустить Agent Command Center
            </div>
            <div className="text-xs text-[#B84A39] dark:text-[#E28F72] break-words">{initError}</div>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-3 py-1.5 rounded-lg bg-[#1F1F1E] text-white dark:bg-[#ECEBE4] dark:text-[#1F1F1E] text-xs font-medium cursor-pointer"
            >
              Повторить
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="h-screen bg-white dark:bg-[#1F1E1D] text-[#7A7974] flex items-center justify-center gap-2 text-sm">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>Запуск…</span>
      </div>
    );
  }

  const settings = snapshot.settings;
  const activeChief: AgentId = settings.chiefAgent;
  const missionMode = activeMission?.missionMode ?? settings.missionMode;
  const isPipeline = missionMode === 'pipeline';
  const reviewDraftKey = activeMission?.id ?? 'new';
  const reviewDraft = reviewDrafts[reviewDraftKey] ?? {
    acceptanceCriteria: activeMission?.acceptanceCriteria ?? '', maxReviewRounds: activeMission?.maxReviewRounds ?? 3,
  };
  const setReviewDraft = (patch: Partial<typeof reviewDraft>) =>
    setReviewDrafts(prev => ({ ...prev, [reviewDraftKey]: { ...reviewDraft, ...patch } }));
  const pipelineRoles = activeMission?.pipeline ?? settings.pipeline;
  const activeMode: WorkspaceMode =
    activeMission && activeMission.directives.length > 0
      ? activeMission.workspaceMode
      : settings.workspaceMode;
  const activeProjectPath = activeMission?.projectPath || settings.projectPath;
  const isMissionRunning =
    activeMission?.status === 'running' || activeMission?.status === 'waiting_approval';

  const effectiveTargetAgent: AgentId =
    isPipeline ? pipelineRoles.workerAgent : composerTarget === 'chief' ? activeChief : composerTarget;

  // Lookup shared instructions & memory for current project folder
  const activeProjectContext: ProjectContext | undefined = (() => {
    const key = normalizeProjectKeyClient(activeProjectPath);
    if (!key || !snapshot.projectContexts) return undefined;
    for (const [k, val] of Object.entries(snapshot.projectContexts)) {
      if (normalizeProjectKeyClient(k) === key) return val;
    }
    return undefined;
  })();

  const quotaWarning = computeQuotaWarning(
    effectiveTargetAgent,
    snapshot.authQuotas,
    snapshot.cliStatuses,
    settings.quotaWarningThreshold ?? 90
  );

  const handleSelectChief = (agent: AgentId) => {
    void window.commandCenter.updateSettings({ chiefAgent: agent });
  };

  const handleSelectMode = (mode: WorkspaceMode) => {
    void window.commandCenter.updateSettings({ workspaceMode: mode });
  };

  const handleSelectMissionMode = async (mode: MissionMode) => {
    setComposerTarget('chief');
    if (activeMission) {
      await window.commandCenter.updateMission(activeMission.id, { missionMode: mode });
    } else {
      const mission = await window.commandCenter.createMission({ missionMode: mode });
      setSelectedMissionId(mission.id);
    }
  };

  const handleToggleTheme = () => {
    void window.commandCenter.updateSettings({
      theme: theme === 'light' ? 'dark' : 'light',
    });
  };

  const handleChangeZoom = (nextZoom: number) => {
    const clamped = Math.max(70, Math.min(150, Math.round(nextZoom)));
    void window.commandCenter.updateSettings({ uiZoom: clamped });
    showZoomToast(clamped);
  };

  const handleSelectFeedFilter = (filter: FeedFilter) => {
    setFeedFilter(filter);
    if (filter === 'all' || filter === activeChief) {
      setComposerTarget('chief');
    } else if (snapshot.cliStatuses[filter]?.installed) {
      setComposerTarget(filter);
    }
  };

  const handleCreateMission = async () => {
    const m = await window.commandCenter.createMission({
      projectPath: settings.projectPath,
      chiefAgent: settings.chiefAgent,
      workspaceMode: settings.workspaceMode,
    });
    setSelectedMissionId(m.id);
    setFeedFilter('all');
    setComposerTarget('chief');
    setErrorBanner(null);
  };

  const handleUpdateMission = (
    id: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean }
  ) => {
    void window.commandCenter.updateMission(id, patch);
  };

  const handleDeleteMission = async (id: string, cleanupWorktree: boolean) => {
    if (!await window.commandCenter.deleteMission(id, cleanupWorktree)) {
      setErrorBanner(cleanupWorktree
        ? 'Не удалось безопасно удалить worktree. Чтобы сохранить папку и ветку, выберите «Только запись» в меню удаления.'
        : 'Миссия не удалена. Попробуйте ещё раз.');
      return;
    }
    setErrorBanner(null);
    if (selectedMissionId === id) {
      setSelectedMissionId(null);
    }
  };

  const openPreviewFor = async (missionId?: string, filePath?: string) => {
    const res = await window.commandCenter.preparePreview(missionId, filePath);
    if (!res.ok || !res.url) {
      setErrorBanner(res.error || 'Не удалось открыть Live Preview.');
      return;
    }
    setPreviewUrl(res.url);
    setPreviewBaseUrl(res.baseUrl || '');
    setPreviewHtmlFiles(res.htmlFiles || []);
    setPreviewOpen(true);
    if (window.innerWidth < 1340) {
      setTeamDrawerOpen(false);
    }
  };

  const handleTogglePreview = () => {
    if (previewOpen) {
      setPreviewOpen(false);
    } else {
      void openPreviewFor(activeMission?.id);
    }
  };

  const handleOpenFile = async (filePath: string) => {
    const clean = filePath.trim();
    const isLocalUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(clean);
    // HTML pages and Markdown docs open in the embedded Live Preview pane
    if (isPreviewableFile(clean) || isLocalUrl) {
      await openPreviewFor(activeMission?.id, clean);
      return;
    }
    const res = await window.commandCenter.openProjectFile(activeMission?.id, filePath);
    if (!res.ok) {
      setErrorBanner(res.error || `Не удалось открыть файл: ${filePath}`);
    }
  };

  const handleApplyQuotaFallback = (fallbackAgent: AgentId) => {
    if (composerTarget === 'chief') {
      void window.commandCenter.updateSettings({ chiefAgent: fallbackAgent });
    } else {
      setComposerTarget(fallbackAgent);
    }
  };

  const handleSendDirective = async (overrideText?: string, forceChief = false) => {
    const text = (overrideText ?? directiveText).trim();
    const attachmentsToSend = overrideText ? [] : pendingAttachments;
    if (!text && attachmentsToSend.length === 0) return;
    setErrorBanner(null);
    if (!overrideText) {
      setDirectiveText('');
      setPendingAttachments([]);
    }

    const useDirect = !isPipeline && !forceChief && composerTarget !== 'chief';

    // If current mission is already running, push to its automatic execution queue!
    if (isMissionRunning && activeMission) {
      const res = await window.commandCenter.enqueueMessage({
        missionId: activeMission.id,
        text,
        target: useDirect ? (composerTarget as AgentId) : 'chief',
        chiefAgent: settings.chiefAgent,
        attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
      });
      if (!res.ok) {
        setErrorBanner(res.error || 'Не удалось добавить в очередь.');
        if (!overrideText) {
          setDirectiveText(text);
          setPendingAttachments(attachmentsToSend);
        }
      }
      return;
    }

    const res = useDirect
      ? await window.commandCenter.sendDirectMessage({
          missionId: activeMission?.id,
          targetAgent: composerTarget as AgentId,
          text,
          workspaceMode: settings.workspaceMode,
          projectPath: activeMission?.projectPath || settings.projectPath,
          attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
        })
      : await window.commandCenter.sendDirective({
          missionId: activeMission?.id,
          text,
          chiefAgent: settings.chiefAgent,
          missionMode,
          ...(isPipeline && !activeMission?.directives.length ? reviewDraft : {}),
          workspaceMode: activeMode,
          projectPath: activeMission?.projectPath || settings.projectPath,
          attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
        });

    if (!res.ok) {
      setErrorBanner(res.error || 'Не удалось отправить сообщение.');
      if (!overrideText) {
        setDirectiveText(text);
        setPendingAttachments(attachmentsToSend);
      }
    } else if (res.missionId) {
      if (isPipeline) setReviewDrafts(prev => { const next = {...prev}; delete next[reviewDraftKey]; return next; });
      setSelectedMissionId(res.missionId);
    }
  };

  const handleResolveApproval = (approvalId: string, option: string, comment: string) => {
    void window.commandCenter.resolveApproval(approvalId, option, comment);
  };

  const handleUpdateSettings = (patch: Partial<AppSettings>) => {
    void window.commandCenter.updateSettings(patch);
  };

  const handleChangeAgentModel = (agent: AgentId, model: string) => {
    void window.commandCenter.updateSettings({
      agents: {
        ...settings.agents,
        [agent]: { ...settings.agents[agent], model },
      },
    });
  };

  const handleChangeAgentEffort = (agent: AgentId, effort: EffortLevel) => {
    void window.commandCenter.updateSettings({
      agents: {
        ...settings.agents,
        [agent]: { ...settings.agents[agent], effort },
      },
    });
  };

  const handleToggleAgentEnabled = (agent: AgentId, enabled: boolean) => {
    void window.commandCenter.updateSettings({
      agents: {
        ...settings.agents,
        [agent]: { ...settings.agents[agent], enabled },
      },
    });
  };

  const handleInspectRun = (runId: string) => {
    setViewerRunId(runId);
  };

  const liveElapsed = activeRunningStartedAt
    ? formatStopwatch(activeRunningStartedAt, nowMs)
    : undefined;

  return (
    <div className="h-screen flex bg-white dark:bg-[#1F1E1D] text-[#1F1F1E] dark:text-[#ECEBE4] overflow-hidden">
      {/* Left Sidebar (#F7F7F5 — exact Claude Code Desktop structure) */}
      <MissionsSidebar
        missions={snapshot.missions}
        selectedMissionId={selectedMissionId}
        activeProjectPath={activeProjectPath}
        activeChief={activeChief}
        cliStatuses={snapshot.cliStatuses}
        authQuotas={snapshot.authQuotas}
        theme={theme}
        uiZoom={uiZoom}
        onSelectMission={(id) => {
          setSelectedMissionId(id);
          setErrorBanner(null);
          if (previewOpen && previewBaseUrl && previewUrl.startsWith(previewBaseUrl)) {
            void openPreviewFor(id);
          }
        }}
        onCreateMission={() => void handleCreateMission()}
        onUpdateMission={handleUpdateMission}
        onDeleteMission={(id, cleanupWorktree) => void handleDeleteMission(id, cleanupWorktree)}
        onPickFolder={() => void window.commandCenter.pickFolder()}
        onOpenQuotas={() => setQuotaModalOpen(true)}
        onRefreshQuotas={async () => {
          await window.commandCenter.refreshQuotas();
        }}
        onToggleTheme={handleToggleTheme}
        onChangeZoom={handleChangeZoom}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {/* Center + Right area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <TopBar
          missionId={activeMission?.id}
          missionTitle={activeMission?.title}
          missionPinned={activeMission?.pinned}
          hasMission={Boolean(activeMission)}
          feedFilter={feedFilter}
          filterCounts={filterCounts}
          runningAgents={runningAgentsInMission}
          dotsVisible={Boolean(snapshot.dotsStatus?.running || settings.dotsBridge?.enabled)}
          duetVisible={Boolean(
            settings.agents.duet?.enabled ||
              snapshot.dotsStatus?.duetTokensCount ||
              snapshot.dotsStatus?.duetSubscriptions?.length ||
              snapshot.dotsStatus?.duetApiKeySet
          )}
          agentScopeMode={agentScopeMode}
          previewOpen={previewOpen}
          teamDrawerOpen={teamDrawerOpen}
          mergeQueue={snapshot.mergeQueue}
          onOpenMergeQueue={()=>setMergeQueueOpen(true)}
          onRenameMission={
            activeMission
              ? (title) => handleUpdateMission(activeMission.id, { title })
              : undefined
          }
          onSelectFeedFilter={handleSelectFeedFilter}
          onSelectAgentScopeMode={setAgentScopeMode}
          onTogglePreview={handleTogglePreview}
          onToggleTeamDrawer={() => setTeamDrawerOpen((v) => !v)}
        />

        <div className="flex-1 flex min-h-0 overflow-hidden">
          {/* Pure White Conversation Column */}
          <main className="flex-1 flex flex-col min-w-0 bg-white dark:bg-[#1F1E1D]">
            {errorBanner && (
              <div className="max-w-[700px] w-full mx-auto px-6 pt-3">
                <div className="px-3.5 py-2 rounded-lg bg-[#FDF6F3] dark:bg-[#2F2420] border border-[#F2DCD2] dark:border-[#4A322A] text-xs text-[#7A3E2A] dark:text-[#E5B8A8] flex items-center justify-between">
                  <span>{errorBanner}</span>
                  <button
                    onClick={() => setErrorBanner(null)}
                    className="ml-3 opacity-70 hover:opacity-100 cursor-pointer"
                  >
                    ✕
                  </button>
                </div>
              </div>
            )}

            {/* Feed */}
            <div className="flex-1 overflow-y-auto px-6 py-6">
              {fullTimeline.length === 0 ? (
                <div className="h-full max-w-[540px] mx-auto flex flex-col items-center justify-center text-center space-y-3">
                  <h1 className="text-[22px] font-medium tracking-tight text-[#1F1F1E] dark:text-[#F2F1EC]">
                    Над чем поработаем?
                  </h1>
                  <p className="text-[13.5px] text-[#7A7974] dark:text-[#96958D] leading-relaxed">
                    {isPipeline ? 'Отправьте задание: сначала работает исполнитель, затем независимый рецензент. После ревью появится карточка приёмки.' : <>Главный оркестратор —{' '}
                    <span className="text-[#1F1F1E] dark:text-[#ECEBE4] font-medium">
                      {AGENT_META[activeChief].label}
                    </span>
                    . Он координирует команду и присылает отчёты сюда; при желании можно
                    переключить Главного в правой панели или написать любой модели напрямую.</>}
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-1.5 pt-2">
                    {MISSION_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.label}
                        type="button"
                        onClick={() => setDirectiveText(tpl.prompt)}
                        className="px-3 py-1.5 rounded-full bg-[#F7F7F5] hover:bg-[#EFECE6] dark:bg-[#262523] dark:hover:bg-[#32312E] border border-[#EAEAE6] dark:border-[#343330] text-[12px] text-[#4B4A46] dark:text-[#D5D4CC] transition cursor-pointer"
                      >
                        {tpl.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : filteredTimeline.length === 0 && filteredRunningRuns.length === 0 ? (
                <div className="h-full max-w-md mx-auto flex flex-col items-center justify-center text-center space-y-2 text-[13px] text-[#8A8983]">
                  <div>
                    У {feedFilter !== 'all' ? AGENT_META[feedFilter].label : ''} пока нет
                    сообщений в этой сессии.
                  </div>
                  {feedFilter !== 'all' && agentScopeMode === 'sent_only' && (
                    <button
                      onClick={() => setAgentScopeMode('involved')}
                      className="text-xs text-[#5C5B57] dark:text-[#BDBCB4] hover:underline cursor-pointer"
                    >
                      Включить режим «диалог» (включая входящие поручения)
                    </button>
                  )}
                  <button
                    onClick={() => handleSelectFeedFilter('all')}
                    className="text-[#C66547] hover:underline cursor-pointer"
                  >
                    Показать всю переписку
                  </button>
                </div>
              ) : (
                <div className="max-w-[700px] mx-auto space-y-6">
                  {filteredTimeline.map((entry) => {
                    if (entry.kind === 'webhook_delivery') {
                      const d = entry.item;
                      const label: Record<MissionWebhookDelivery['outcome'], string> = {
                        pending:'Отправляется', unknown:'Доставка не подтверждена', delivered:'Доставлено',
                        failed:'Не доставлено', rate_limited:'Лимит запросов', missing_token:'Не задан токен',
                        not_configured:'Webhook не настроен', cancelled:'Отправка отменена',
                      };
                      return <div key={d.id} className="rounded-lg border border-[#BDBCB4] p-3 text-xs">
                        <strong>Уведомление: {label[d.outcome]}</strong>
                        <div>{d.status} · {d.event} · попыток: {d.attempts}
                          {d.httpStatus !== undefined && ' · HTTP ' + d.httpStatus}
                          {d.channel && ' · ' + d.channel}{d.targetOrigin && ' · ' + d.targetOrigin}
                          {d.detail === 'network_or_timeout' && ' · Нет подтверждения от сервера'}
                        </div>
                        <time dateTime={d.at}>{new Date(d.at).toLocaleString()}</time>
                      </div>;
                    }
                    if (entry.kind === 'directive') {
                      const d = entry.item;
                      const recipient =
                        d.targetAgent ?? d.chiefAgent;
                      return (
                        <div key={d.id} className="flex flex-col items-end gap-1.5">
                          {d.attachments && d.attachments.length > 0 && (
                            <div className="flex flex-wrap justify-end gap-1.5 max-w-[82%]">
                              {d.attachments.map((att) => (
                                <AttachmentThumb
                                  key={att.id}
                                  attachment={att}
                                  size="md"
                                  onOpen={setLightboxAttachment}
                                />
                              ))}
                            </div>
                          )}
                          {d.text.trim().length > 0 && (
                            <div className="max-w-[82%] rounded-2xl bg-[#F2F1ED] dark:bg-[#2C2B29] px-4 py-2.5 text-[14px] text-[#1F1F1E] dark:text-[#ECEBE4] whitespace-pre-wrap leading-relaxed">
                              {d.text}
                            </div>
                          )}
                          {d.isDirect && (
                            <span className="text-[11px] text-[#8A8983] pr-1">
                              напрямую → {AGENT_META[recipient].label}
                            </span>
                          )}
                        </div>
                      );
                    }

                    if (entry.kind === 'agent_message') {
                      return (
                        <AgentMessageCard
                          key={entry.item.id}
                          message={entry.item}
                          chiefAgent={activeMission?.chiefAgent ?? activeChief}
                          onInspectRun={handleInspectRun}
                          onOpenFile={(f) => void handleOpenFile(f)}
                        />
                      );
                    }

                    if (entry.kind === 'approval') {
                      return (
                        <ApprovalCard
                          key={entry.item.id}
                          approval={entry.item}
                          onResolve={handleResolveApprovalCb}
                        />
                      );
                    }

                    return (
                      <ReportCard
                        key={entry.item.id}
                        report={entry.item}
                        onOpenDiff={handleOpenDiff}
                        onOpenFile={(f) => void handleOpenFile(f)}
                        onQuickDirective={(nextText) => void handleSendDirective(nextText, true)}
                      />
                    );
                  })}

                  {(activeMission?.status === 'running' &&
                    (feedFilter === 'all' || filteredRunningRuns.length > 0)) && (
                    <LiveActivityStrip
                      runningRuns={feedFilter === 'all' ? runningRuns : filteredRunningRuns}
                      liveStreams={liveStreams}
                      nowMs={nowMs}
                      defaultExpanded={feedFilter !== 'all' && filteredTimeline.length === 0}
                      onInspectRun={handleInspectRunCb}
                      onAbortRun={handleAbortRunCb}
                    />
                  )}

                  <div ref={feedEndRef} />
                </div>
              )}
            </div>

            {isPipeline && !activeMission?.directives.length && !isMissionRunning && (
              <details className="px-4 py-1 text-xs">
                <summary className="cursor-pointer">Условия приёмки и число раундов ревью</summary>
                <label className="block py-1">Критерии приёмки
                  <textarea className="block w-full rounded border p-2" value={reviewDraft.acceptanceCriteria}
                    maxLength={8000} onChange={e => setReviewDraft({acceptanceCriteria:e.target.value})} />
                </label>
                <label>Максимум раундов (включая первое ревью)
                  <input type="number" className="mx-2 w-16 rounded border px-1" min={1} max={100}
                    value={reviewDraft.maxReviewRounds} onChange={e => setReviewDraft({maxReviewRounds:Math.min(100,
                      Math.max(1, Math.trunc(e.target.valueAsNumber) || 1))})} />
                </label>
              </details>
            )}
            {activeMission && !isMissionRunning && snapshot.activeDotsMissionIds?.includes(activeMission.id) && (
              <button type="button" className="mx-4 my-1 text-sm underline"
                title="ACC перестанет принимать ответы. Работа в облаке может продолжиться."
                onClick={() => void window.commandCenter.abortMission(activeMission.id)}>
                Прекратить приём результатов Dots
              </button>
            )}
            <DirectiveComposer
              value={directiveText}
              onChange={setDirectiveText}
              attachments={pendingAttachments}
              onAddAttachments={(items) =>
                setPendingAttachments((prev) => [...prev, ...items])
              }
              onRemoveAttachment={(id) =>
                setPendingAttachments((prev) => prev.filter((x) => x.id !== id))
              }
              onPreviewAttachment={setLightboxAttachment}
              onSend={() => void handleSendDirective()}
              onAbort={() => {
                if (activeMission) void window.commandCenter.abortMission(activeMission.id);
              }}
              isRunning={isMissionRunning}
              elapsedLabel={liveElapsed}
              queuedMessages={activeMission?.queue ?? []}
              onRemoveQueued={(queueId) => {
                if (activeMission) {
                  void window.commandCenter.removeQueuedMessage(activeMission.id, queueId);
                }
              }}
              onSendQueuedNow={(queueId) => {
                if (activeMission) {
                  void window.commandCenter.sendQueuedNow(activeMission.id, queueId);
                }
              }}
              quotaWarning={isPipeline ? undefined : quotaWarning}
              onApplyQuotaFallback={handleApplyQuotaFallback}
              activeProjectPath={activeProjectPath}
              chiefAgent={activeChief}
              missionMode={missionMode}
              pipelineRoles={pipelineRoles}
              pipelineTurn={activeMission?.pipeline}
              modeLocked={isMissionRunning || Boolean(activeMission?.directives.length)}
              onSelectMissionMode={(mode) => void handleSelectMissionMode(mode)}
              composerTarget={isPipeline ? 'chief' : composerTarget}
              onChangeComposerTarget={setComposerTarget}
              onPickFolder={() => void window.commandCenter.pickFolder()}
              onSelectWorkspaceMode={handleSelectMode}
              cliStatuses={snapshot.cliStatuses}
              selectedModel={settings.agents[effectiveTargetAgent]?.model || ''}
              availableModelsForTarget={snapshot.availableModels?.[effectiveTargetAgent] ?? []}
              onChangeTargetModel={(model) => handleChangeAgentModel(effectiveTargetAgent, model)}
              selectedEffort={settings.agents[effectiveTargetAgent]?.effort || ''}
              onChangeTargetEffort={(effort) => handleChangeAgentEffort(effectiveTargetAgent, effort)}
              workspaceMode={activeMode}
              targetInstalled={isPipeline || Boolean(snapshot.cliStatuses[effectiveTargetAgent]?.installed)}
              showSuggestions={fullTimeline.length === 0}
              contextMap={missionContext}
              contextPopoverOpen={contextPopoverOpen}
              contextPopoverAgent={contextPopoverAgent}
              contextLoading={contextLoading}
              onToggleContextPopover={(open, agent) => {
                if (agent) setContextPopoverAgent(agent);
                setContextPopoverOpen(open);
                if (open && activeMission?.id) {
                  void refreshMissionContext(activeMission.id);
                }
              }}
              onSelectContextAgent={(a) => setContextPopoverAgent(a)}
              onRefreshContext={() => refreshMissionContext()}
              onResetAgentContext={async (agent) => {
                if (!activeMission) return;
                await window.commandCenter.resetAgentContext(activeMission.id, agent);
                await refreshMissionContext(activeMission.id);
              }}
            />
          </main>

          {/* Embedded Live Preview Split Pane */}
          {previewOpen && (
            <PreviewPane
              url={previewUrl}
              baseUrl={previewBaseUrl}
              projectKey={activeMission?.worktreePath || activeMission?.projectPath || settings.projectPath}
              htmlFiles={previewHtmlFiles}
              reloadTick={previewReloadTick}
              lastChangedFile={previewLastChanged}
              width={previewWidth}
              onResizeWidth={setPreviewWidth}
              onNavigateUrl={(nextUrl) => setPreviewUrl(nextUrl)}
              onAttachScreenshot={(att) =>
                setPendingAttachments((prev) => [...prev, att])
              }
              onSendErrorsToChat={(errText) =>
                setDirectiveText((prev) => (prev.trim() ? `${prev.trim()}\n\n${errText}` : errText))
              }
              onClose={() => setPreviewOpen(false)}
            />
          )}

          {/* Right Flat Inspector Panel (exact Claude Code Desktop right sidebar) */}
          {teamDrawerOpen && (
            <TeamDrawer
              mission={activeMission}
              settings={settings}
              projectContext={activeProjectContext}
              cliStatuses={snapshot.cliStatuses}
              availableModels={
                snapshot.availableModels ?? { claude: [], codex: [], antigravity: [], dots: [], duet: [] }
              }
              authQuotas={snapshot.authQuotas}
              contextMap={missionContext}
              dotsStatus={snapshot.dotsStatus}
              liveAgents={snapshot.liveAgents}
              nowMs={nowMs}
              onPickFolder={() => void window.commandCenter.pickFolder()}
              onOpenProjectContext={(tab) => setProjectContextTab(tab)}
              onOpenDotsSettings={() => setSettingsOpen(true)}
              onSelectChief={handleSelectChief}
              onSelectWorkspaceMode={handleSelectMode}
              onChangeModel={handleChangeAgentModel}
              onChangeEffort={handleChangeAgentEffort}
              onToggleEnabled={handleToggleAgentEnabled}
              onRefreshQuotas={async () => {
                await window.commandCenter.refreshQuotas();
              }}
              onOpenQuotas={() => setQuotaModalOpen(true)}
              onOpenAgentContext={(agent) => {
                setContextPopoverAgent(agent);
                setContextPopoverOpen(true);
                if (activeMission?.id) {
                  void refreshMissionContext(activeMission.id);
                }
              }}
              onDiscardWorktree={() => {
                if (activeMission) void window.commandCenter.discardWorktree(activeMission.id);
              }}
            />
          )}
        </div>
      </div>

      {zoomToast !== null && (
        <div className="fixed bottom-5 right-5 z-[60] pointer-events-none px-3 py-1.5 rounded-lg bg-[#1F1F1E]/90 dark:bg-[#ECEBE4]/95 text-white dark:text-[#1F1F1E] text-xs font-medium font-code shadow-lg">
          Масштаб {zoomToast}%
        </div>
      )}

      {lightboxAttachment && (
        <ImageLightbox
          attachment={lightboxAttachment}
          onClose={() => setLightboxAttachment(null)}
        />
      )}

      {projectContextTab && (
        <ProjectContextModal
          projectPath={activeProjectPath}
          initialTab={projectContextTab}
          context={activeProjectContext}
          onClose={() => setProjectContextTab(null)}
          onSave={async (patch) => {
            await window.commandCenter.updateProjectContext(activeProjectPath, patch);
          }}
          onImportFromRepo={() =>
            window.commandCenter.importProjectInstructions(activeProjectPath)
          }
        />
      )}

      {quotaModalOpen && (
        <QuotaModal
          cliStatuses={snapshot.cliStatuses}
          authQuotas={snapshot.authQuotas}
          missions={snapshot.missions}
          onClose={() => setQuotaModalOpen(false)}
          onSelectMission={(id) => {
            setSelectedMissionId(id);
            setErrorBanner(null);
          }}
          onRefresh={async () => {
            await window.commandCenter.refreshQuotas();
          }}
        />
      )}

      {diffOpen && activeMission && (
        <DiffModal
          missionId={activeMission.id}
          missionTitle={activeMission.title}
          onClose={() => setDiffOpen(false)}
        />
      )}

      {viewerRunId && activeMission && (() => {
        const activeViewedRun = activeMission.runs.find((r) => r.id === viewerRunId);
        if (!activeViewedRun) return null;
        return (
          <RunViewerModal
            run={activeViewedRun}
            liveLines={liveStreams[activeViewedRun.id] ?? activeViewedRun.streamLines ?? []}
            totalStepCount={liveStreamTotals[activeViewedRun.id] ?? activeViewedRun.streamTotalCount}
            nowMs={nowMs}
            onClose={() => setViewerRunId(null)}
            onOpenInCli={async () => {
              const res = await window.commandCenter.openRunInCli(
                activeMission.id,
                activeViewedRun.id
              );
              if (!res.ok && res.message) {
                setErrorBanner(res.message);
              }
            }}
            onAbortRun={() => void window.commandCenter.abortRun(activeViewedRun.id)}
            onOpenFile={(f) => {
              setViewerRunId(null);
              void handleOpenFile(f);
            }}
          />
        );
      })()}

      {mergeQueueOpen&&snapshot.mergeQueue&&<MergeQueuePanel model={snapshot.mergeQueue} action={window.commandCenter.mergeQueueAction} close={()=>setMergeQueueOpen(false)}/>}
      {settingsOpen && (
        <SettingsModal
          settings={settings}
          cliStatuses={snapshot.cliStatuses}
          availableModels={
            snapshot.availableModels ?? { claude: [], codex: [], antigravity: [], dots: [] }
          }
          dotsStatus={snapshot.dotsStatus}
          bridgePort={snapshot.bridgePort}
          agyMcpConnected={snapshot.agyMcpConnected}
          driveSyncStatus={snapshot.driveSyncStatus}
          onOpenMergeQueue={()=>{setSettingsOpen(false);setMergeQueueOpen(true);}}
          onClose={() => setSettingsOpen(false)}
          onUpdateSettings={handleUpdateSettings}
          onRefreshClis={async () => {
            await window.commandCenter.refreshClis();
          }}
          onToggleAgyMcp={(enable) => window.commandCenter.toggleAgyMcp(enable)}
        />
      )}
    </div>
  );
}
