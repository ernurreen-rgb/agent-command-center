import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentAuthQuota,
  AgentContextBreakdown,
  AgentId,
  AgentMessage,
  AgentRunLog,
  AppSettings,
  ApprovalRequest,
  AttachmentItem,
  CliStatus,
  DirectiveItem,
  EffortLevel,
  LiveAgentState,
  Mission,
  ModelOption,
  OrchestratorSnapshot,
  ProjectContext,
  QueuedMessage,
  QuotaBucket,
  ReportItem,
  ReportStatus,
  StreamEvent,
  WorkspaceMode,
  WorktreeDiffInfo,
} from './types';
import { StateStore } from './store';
import {
  checkAgyMcpStatus,
  configureAgyMcp,
  detectAllClis,
  discoverAllModels,
  probeAllAuthQuotas,
  resolveNodeExe,
} from './cliDetect';
import { LocalBridgeServer } from './bridgeServer';
import { inspectMissionContext } from './contextInspector';
import { DotsBridgeServer, projectNameFromPath, type CloudBridgeAgent } from './dotsBridge';
import { runCliAgent, type RunAgentResult } from './runners';
import {
  createMissionWorktree,
  createWorktreePullRequest,
  getWorktreeDiff,
  mergeWorktreeToProject,
  removeMissionWorktree,
} from './worktree';
import { decideLocalOpen, isNetworkPath } from './safeOpen';
import { DriveSync, redactSecrets } from './driveSync';
import {
  RUN_STARTING_TOOLS,
  buildFeedEntries,
  effectivePresetForMission,
  matchApprovalOption,
  summarizeMissions,
} from './remoteControl';

export interface EngineCallbacks {
  onSnapshotChanged: (snapshot: OrchestratorSnapshot) => void;
  onStreamEvent: (event: StreamEvent) => void;
  onNotify: (title: string, body: string, missionId?: string) => void;
  onFocusMission?: (missionId: string) => void;
  /**
   * Opens an http(s) URL or a local path. With `revealOnly`, a local path must only be
   * shown in the file manager and never launched.
   */
  onOpenTarget?: (
    target: string,
    opts?: { revealOnly?: boolean }
  ) => Promise<{ ok: boolean; message: string }>;
  /** Desktop confirmation for a new Cloud MCP (Dots / Duet) OAuth connection; resolve false to deny. */
  onConfirmDotsConnection?: (info: {
    clientName: string;
    clientId: string;
    redirectUri: string;
    scope: string;
    targetAgent?: CloudBridgeAgent | 'any';
  }) => Promise<boolean>;
  onLaunchAtLoginChanged?: (enabled: boolean) => void;
  /**
   * Optional desktop confirmation before a run started by a cloud agent (Duet / Dots).
   * Only used when settings.remoteControl.requireDesktopConfirm is on; missing callback = deny.
   */
  onConfirmRemoteRun?: (info: {
    sourceAgent: CloudBridgeAgent;
    action: string;
    summary: string;
  }) => Promise<boolean>;
}

const ALL_AGENTS: AgentId[] = ['claude', 'codex', 'antigravity', 'dots', 'duet'];

export class OrchestratorEngine {
  private readonly store: StateStore;
  private readonly bridge: LocalBridgeServer;
  private readonly dotsBridge: DotsBridgeServer;
  private readonly mcpScriptPath: string;
  private readonly ccToolScriptPath: string;
  private cliStatuses: Record<AgentId, CliStatus>;
  private availableModels: Record<AgentId, ModelOption[]>;
  private authQuotas: Record<AgentId, AgentAuthQuota>;
  private agyMcpConnected = false;
  private liveAgents: Record<AgentId, LiveAgentState>;
  private activeKillers = new Map<string, Set<() => void>>();
  private runKillers = new Map<string, () => void>();
  private pendingApprovals = new Map<
    string,
    {
      missionId: string;
      resolve: (res: {
        approved: boolean;
        selectedOption: string;
        comment?: string;
        cancelled?: boolean;
      }) => void;
    }
  >();
  private reportSubmittedInTurn = new Set<string>();
  private driveSync: DriveSync | null = null;
  private driveSyncKey = '';
  private driveSyncTimer: NodeJS.Timeout | null = null;
  private driveSyncFirstPendingAt = 0;
  private inboxTimer: NodeJS.Timeout | null = null;
  private inboxBusy = false;
  private workersUsedInTurn = new Map<string, Set<AgentId>>();

  constructor(
    dataDir: string,
    appRootDir: string,
    private readonly callbacks: EngineCallbacks,
    bridgeResourcesDir?: string
  ) {
    this.store = new StateStore(dataDir);
    const preferredMcp = bridgeResourcesDir
      ? path.join(bridgeResourcesDir, 'mcpServer.mjs')
      : path.join(appRootDir, 'dist-electron', 'bridge', 'mcpServer.mjs');
    const preferredCcTool = bridgeResourcesDir
      ? path.join(bridgeResourcesDir, 'ccTool.mjs')
      : path.join(appRootDir, 'dist-electron', 'bridge', 'ccTool.mjs');

    this.mcpScriptPath = fs.existsSync(preferredMcp)
      ? preferredMcp
      : path.join(appRootDir, 'electron', 'orchestrator', 'mcpServer.mjs');
    this.ccToolScriptPath = fs.existsSync(preferredCcTool)
      ? preferredCcTool
      : path.join(appRootDir, 'electron', 'orchestrator', 'ccTool.mjs');

    this.cliStatuses = {
      claude: { id: 'claude', name: 'Claude Code', installed: false },
      codex: { id: 'codex', name: 'Codex CLI', installed: false },
      antigravity: { id: 'antigravity', name: 'Antigravity', installed: false },
      dots: { id: 'dots', name: 'OpenAI Dots', installed: false, detail: 'Cloud MCP Bridge' },
      duet: { id: 'duet', name: 'Claude Duet', installed: false, detail: 'Cloud MCP Bridge (/mcp/duet)' },
    };

    this.availableModels = {
      claude: [],
      codex: [],
      antigravity: [],
      dots: [{ id: 'dots-cloud', label: 'OpenAI Dots (облачный агент)' }],
      duet: [{ id: 'duet-cloud', label: 'Claude Duet (облачный агент)' }],
    };

    const initTs = new Date().toISOString();
    this.authQuotas = {
      claude: { agent: 'claude', checkedAt: initTs, loggedIn: null, quotas: [] },
      codex: { agent: 'codex', checkedAt: initTs, loggedIn: null, quotas: [] },
      antigravity: { agent: 'antigravity', checkedAt: initTs, loggedIn: null, quotas: [] },
      dots: { agent: 'dots', checkedAt: initTs, loggedIn: null, plan: 'Cloud MCP', quotas: [] },
      duet: { agent: 'duet', checkedAt: initTs, loggedIn: null, plan: 'Cloud MCP', quotas: [] },
    };

    this.liveAgents = {
      claude: { agent: 'claude', state: 'idle' },
      codex: { agent: 'codex', state: 'idle' },
      antigravity: { agent: 'antigravity', state: 'idle' },
      dots: { agent: 'dots', state: 'idle' },
      duet: { agent: 'duet', state: 'idle' },
    };

    this.dotsBridge = new DotsBridgeServer(dataDir, this.store.getSettings().dotsBridge, {
      onStatusChanged: () => {
        this.syncDotsStatusIntoAgentMaps();
        this.emitSnapshot();
      },
      onGetTeamStatus: async () => {
        const active = this.store.getMissions()[0];
        return this.handleGetTeamStatus(active?.id || '');
      },
      onGetProjectDiff: async () => {
        const active = this.store.getMissions()[0];
        return active ? this.getMissionDiff(active.id) : { isGitRepo: false, worktreePath: '', changedFiles: [], diff: '', canMerge: false };
      },
      onDelegateLocal: async ({ sourceAgent, targetAgent, taskTitle, prompt }) => {
        const cloudChief: 'duet' | 'dots' = sourceAgent === 'duet' ? 'duet' : 'dots';
        const brand = cloudChief === 'duet' ? 'Claude Duet' : 'OpenAI Dots';
        const gate = await this.gateRemoteRun(
          cloudChief,
          'delegate_to_local_agent',
          `${targetAgent}: ${taskTitle}\n\n${prompt.slice(0, 600)}`
        );
        if (!gate.ok) {
          return { ok: false, agent: targetAgent, output: '', error: gate.error };
        }
        let mission = this.store.getMissions().find((m) => !m.archived);
        if (!mission) {
          mission = this.createMission({
            title: `${brand}: ${taskTitle.slice(0, 40)}`,
            chiefAgent: cloudChief,
          });
        }
        this.callbacks.onFocusMission?.(mission.id);
        mission.remoteSource = cloudChief;
        this.store.upsertMission(mission);
        return this.handleDelegate({
          missionId: mission.id,
          targetAgent,
          taskTitle,
          prompt,
          reuseSession: true,
        });
      },
      onCloudControl: ({ sourceAgent, name, args }) =>
        this.handleCloudControl(sourceAgent, name, args),
      onSendReport: async ({ sourceAgent, ...payload }) => {
        const cloudAuthor: AgentId = sourceAgent === 'duet' ? 'duet' : 'dots';
        let mission = this.store.getMissions().find((m) => !m.archived);
        if (!mission) {
          mission = this.createMission({
            title: payload.title.slice(0, 50),
            chiefAgent: cloudAuthor,
          });
        }
        return this.handleReport({
          missionId: mission.id,
          author: cloudAuthor,
          ...payload,
        });
      },
      // No desktop UI available → deny (fail closed)
      onConfirmConnection: async (info) =>
        (await this.callbacks.onConfirmDotsConnection?.(info)) ?? false,
    });

    this.bridge = new LocalBridgeServer({
      onDelegate: (payload) => this.handleDelegate(payload),
      onDelegateParallel: (payload) => this.handleDelegateParallel(payload),
      onReport: (payload) => this.handleReport(payload),
      onRequestApproval: (payload) => this.handleRequestApproval(payload),
      onGetTeamStatus: (missionId) => this.handleGetTeamStatus(missionId),
      onGetProjectDiff: (missionId) => this.getMissionDiff(missionId),
      onOpenInBrowser: async ({ missionId, target }) => {
        const clean = target.trim();
        if (!clean) return { ok: false, message: 'Empty target.' };
        if (/^https?:\/\//i.test(clean)) {
          return (
            (await this.callbacks.onOpenTarget?.(clean)) ?? {
              ok: false,
              message: 'Open handler unavailable.',
            }
          );
        }
        if (isNetworkPath(clean)) {
          return { ok: false, message: 'Network paths cannot be opened.' };
        }
        const m = this.store.getMission(missionId);
        const baseDir = m ? this.getMissionCwd(m) : this.store.getSettings().projectPath;
        const resolvedPath = path.isAbsolute(clean) ? clean : path.resolve(baseDir, clean);
        if (isNetworkPath(resolvedPath)) {
          return { ok: false, message: 'Network paths cannot be opened.' };
        }
        if (!fs.existsSync(resolvedPath)) {
          return { ok: false, message: `File not found: ${resolvedPath}` };
        }
        return this.openLocalPathFromAgent(resolvedPath, m);
      },
      onGetSnapshot: () => this.getSnapshot(),
      onSendDirective: async (payload) => {
        if (payload.chiefAgent || payload.projectPath || payload.workspaceMode) {
          this.updateSettings({
            ...(payload.chiefAgent ? { chiefAgent: payload.chiefAgent } : {}),
            ...(payload.projectPath ? { projectPath: payload.projectPath } : {}),
            ...(payload.workspaceMode ? { workspaceMode: payload.workspaceMode } : {}),
          });
        }
        const res = await this.sendDirective(payload);
        if (res.ok && res.missionId) {
          this.callbacks.onFocusMission?.(res.missionId);
        }
        return res;
      },
      onSendDirectMessage: async (payload) => {
        const res = await this.sendDirectMessage(payload);
        if (res.ok && res.missionId) {
          this.callbacks.onFocusMission?.(res.missionId);
        }
        return res;
      },
      onDotsSetup: async (payload) => {
        const curr = this.store.getSettings();
        const nextDots = {
          ...curr.dotsBridge,
          ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
          ...(typeof payload.autoStartTunnel === 'boolean'
            ? { autoStartTunnel: payload.autoStartTunnel }
            : {}),
          ...(typeof payload.ngrokDomain === 'string' ? { ngrokDomain: payload.ngrokDomain } : {}),
        };
        const nextAgents = {
          ...curr.agents,
          dots: {
            ...curr.agents.dots,
            ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
          },
        };
        this.store.updateSettings({
          dotsBridge: nextDots,
          agents: nextAgents,
          ...(typeof payload.launchAtLogin === 'boolean'
            ? { launchAtLogin: payload.launchAtLogin }
            : {}),
        });
        if (typeof payload.launchAtLogin === 'boolean') {
          this.callbacks.onLaunchAtLoginChanged?.(payload.launchAtLogin);
        }
        await this.dotsBridge.applySettings(nextDots);
        let tunnelRes: { ok: boolean; publicUrl?: string; error?: string } | undefined;
        if (payload.startTunnel && nextDots.enabled) {
          tunnelRes = await this.dotsBridge.startTunnel(payload.preferred);
        }
        this.syncDotsStatusIntoAgentMaps();
        this.emitSnapshot();
        return {
          ok: tunnelRes ? tunnelRes.ok : true,
          tunnel: tunnelRes,
          status: this.dotsBridge.getStatus(),
        };
      },
    });
  }

  async init(): Promise<void> {
    await this.bridge.start();
    const dotsCfg = this.store.getSettings().dotsBridge;
    if (dotsCfg?.enabled) {
      await this.dotsBridge.applySettings(dotsCfg);
      if (dotsCfg.autoStartTunnel && !dotsCfg.publicUrl?.trim()) {
        void this.dotsBridge.startTunnel();
      }
    }
    await this.refreshCliStatuses();
    this.configureDriveSync();
  }

  shutdown(): void {
    if (this.driveSyncTimer) clearTimeout(this.driveSyncTimer);
    if (this.inboxTimer) clearInterval(this.inboxTimer);
    this.driveSyncTimer = null;
    this.inboxTimer = null;
    for (const missionId of Array.from(this.activeKillers.keys())) {
      this.abortMission(missionId);
    }
    this.dotsBridge.shutdown();
    this.bridge.stop();
    this.store.flushSync();
  }

  private syncDotsStatusIntoAgentMaps(): void {
    const st = this.dotsBridge.getStatus();
    const nowIso = new Date().toISOString();

    const dotsSubCount = st.dotsSubscriptions.length;
    this.cliStatuses.dots = {
      id: 'dots',
      name: 'OpenAI Dots',
      installed: st.running,
      version:
        dotsSubCount > 0
          ? `MCP · ${dotsSubCount} подп.`
          : st.running
            ? `MCP :${st.port}`
            : undefined,
      detail: st.running
        ? st.mcpEndpointUrl || st.localUrl
        : 'Включи встроенный MCP-мост в Настройках',
    };
    this.authQuotas.dots = {
      agent: 'dots',
      checkedAt: nowIso,
      loggedIn:
        dotsSubCount > 0 || st.dotsTokensCount > 0
          ? true
          : st.running
            ? null
            : false,
      account:
        dotsSubCount > 0
          ? `${dotsSubCount} подписок`
          : st.dotsTokensCount > 0
            ? 'OAuth подключён'
            : st.tunnelActive
              ? 'Туннель активен'
              : undefined,
      plan: 'Cloud MCP',
      quotas: [],
    };

    const duetSubCount = st.duetSubscriptions.length;
    const duetConnected = duetSubCount > 0 || st.duetTokensCount > 0 || st.duetApiKeySet;
    this.cliStatuses.duet = {
      id: 'duet',
      name: 'Claude Duet',
      installed: st.running,
      version:
        duetSubCount > 0
          ? `MCP · ${duetSubCount} подп.`
          : st.duetTokensCount > 0
            ? 'MCP · OAuth'
            : st.duetApiKeySet
              ? 'MCP · Key'
              : st.running
                ? `MCP :${st.port}`
                : undefined,
      detail: st.running
        ? st.duetEndpointUrl || (st.localUrl ? `${st.localUrl}/mcp/duet` : '')
        : 'Включи встроенный MCP-мост в Настройках',
    };
    this.authQuotas.duet = {
      agent: 'duet',
      checkedAt: nowIso,
      loggedIn: duetConnected ? true : st.running ? null : false,
      account:
        duetSubCount > 0
          ? `${duetSubCount} подписок`
          : st.duetTokensCount > 0
            ? 'OAuth подключён'
            : st.duetApiKeySet
              ? 'API-ключ активен'
              : st.tunnelActive
                ? 'Туннель активен'
                : undefined,
      plan: 'Cloud MCP',
      quotas: [],
    };
  }

  getSnapshot(): OrchestratorSnapshot {
    this.syncDotsStatusIntoAgentMaps();
    return {
      settings: this.store.getSettings(),
      cliStatuses: this.cliStatuses,
      availableModels: this.availableModels,
      authQuotas: this.authQuotas,
      missions: this.store.getMissions(),
      liveAgents: this.liveAgents,
      projectContexts: this.store.getProjectContexts(),
      dotsStatus: this.dotsBridge.getStatus(),
      bridgePort: this.bridge.port,
      agyMcpConnected: this.agyMcpConnected,
      driveSyncStatus: {
        enabled: Boolean(this.driveSync),
        rootPath: this.driveSync?.rootPath ?? '',
        lastSyncAt: this.driveSync?.lastSyncAt,
        lastError: this.driveSync?.lastError,
      },
    };
  }

  private emitSnapshot(): void {
    this.callbacks.onSnapshotChanged(this.getSnapshot());
    this.scheduleDriveSync();
  }

  // -------------------------------------------------------------------------
  // Google Drive shared memory & journal
  // -------------------------------------------------------------------------

  private configureDriveSync(): void {
    const cfg = this.store.getSettings().driveSync;
    const key = cfg?.enabled ? `${cfg.rootPath}|${cfg.fullJournal}|${cfg.inboxPollSeconds}` : '';
    if (key === this.driveSyncKey) return;
    this.driveSyncKey = key;
    if (this.inboxTimer) clearInterval(this.inboxTimer);
    this.inboxTimer = null;
    this.driveSync = null;
    if (!cfg?.enabled || !cfg.rootPath?.trim()) return;

    const sync = new DriveSync({ rootPath: cfg.rootPath.trim(), fullJournal: cfg.fullJournal !== false });
    this.driveSync = sync;
    void sync
      .ensureLayout()
      .then(async () => {
        for (const [projectPath, ctx] of Object.entries(this.store.getProjectContexts())) {
          await sync.writeProject(projectPath, ctx);
        }
        await sync.scanConflicts();
        this.scheduleDriveSync(true);
      })
      .catch((err) => {
        sync.lastError = err instanceof Error ? err.message : String(err);
        this.callbacks.onSnapshotChanged(this.getSnapshot());
      });
    const seconds = Math.max(5, Math.min(cfg.inboxPollSeconds || 30, 3600));
    this.inboxTimer = setInterval(() => void this.collectDriveInbox(), seconds * 1000);
  }

  /** Debounced mirror of missions + status into Drive (3 s debounce, at most 15 s delay). */
  private scheduleDriveSync(immediate = false): void {
    if (!this.driveSync) return;
    const now = Date.now();
    if (!this.driveSyncFirstPendingAt) this.driveSyncFirstPendingAt = now;
    if (this.driveSyncTimer) clearTimeout(this.driveSyncTimer);
    const waited = now - this.driveSyncFirstPendingAt;
    const delay = immediate ? 0 : waited > 15_000 ? 0 : 3_000;
    this.driveSyncTimer = setTimeout(() => {
      this.driveSyncTimer = null;
      this.driveSyncFirstPendingAt = 0;
      const sync = this.driveSync;
      if (!sync) return;
      void sync.sync({
        missions: this.store.getMissions(),
        liveAgents: this.liveAgents,
        remotePaused: Boolean(this.store.getSettings().remoteControl?.paused),
      });
    }, delay);
  }

  private async collectDriveInbox(): Promise<void> {
    const sync = this.driveSync;
    if (!sync || this.inboxBusy) return;
    this.inboxBusy = true;
    try {
      const entries = await sync.readInbox();
      for (const entry of entries) {
        await this.applyMemoryEntry(entry.project, entry.text, entry.author, entry.createdAt);
        await sync.markProcessed(entry);
      }
      await sync.scanConflicts();
      if (entries.length) this.emitSnapshot();
    } catch (err) {
      sync.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.inboxBusy = false;
    }
  }

  /** Add one fact to global memory (Drive MEMORY.md) or a project's memory. */
  private async applyMemoryEntry(
    project: string,
    text: string,
    author: string,
    createdAt = new Date().toISOString()
  ): Promise<{ ok: boolean; scope: string; error?: string }> {
    const clean = redactSecrets(text.trim()).replace(/\n{3,}/g, '\n\n');
    if (!clean) return { ok: false, scope: '', error: 'Empty text.' };
    const target = project.trim();
    if (!target || target.toLowerCase() === 'global') {
      if (!this.driveSync) {
        return { ok: false, scope: 'global', error: 'Google Drive sync is off; global memory lives in the Drive folder.' };
      }
      await this.driveSync.appendGlobalMemory({ file: '', author, project: 'global', text: clean, createdAt });
      return { ok: true, scope: 'global' };
    }
    const existing = this.store.getProjectContext(target);
    const line = `- ${createdAt.slice(0, 10)} (${author}): ${clean.replace(/\n+/g, ' ')}`;
    const memory = existing?.memory?.trim() ? `${existing.memory.trim()}\n${line}` : line;
    const updated = this.store.updateProjectContext(target, { memory });
    await this.driveSync?.writeProject(target, updated);
    return { ok: true, scope: target };
  }

  // -------------------------------------------------------------------------
  // Remote control from Claude Duet / OpenAI Dots
  // -------------------------------------------------------------------------

  /** Kill switch, optional desktop confirmation, and the remote log for every run-starting call. */
  private async gateRemoteRun(
    source: AgentId,
    action: string,
    summary: string
  ): Promise<{ ok: boolean; error?: string }> {
    const rc = this.store.getSettings().remoteControl;
    const who = source === 'duet' ? 'Claude Duet' : 'OpenAI Dots';
    if (rc?.paused) {
      void this.driveSync?.logRemote(`${who} · ${action} · ОТКЛОНЕНО (пауза) · ${summary.slice(0, 200)}`);
      return { ok: false, error: 'Remote tasks are paused in Agent Command Center (kill switch is on).' };
    }
    if (rc?.requireDesktopConfirm) {
      const approved = this.callbacks.onConfirmRemoteRun
        ? await this.callbacks
            .onConfirmRemoteRun({ sourceAgent: source as CloudBridgeAgent, action, summary })
            .catch(() => false)
        : false;
      if (!approved) {
        void this.driveSync?.logRemote(`${who} · ${action} · ОТКЛОНЕНО на ПК · ${summary.slice(0, 200)}`);
        return { ok: false, error: 'The user declined this remote task at the desktop.' };
      }
    }
    void this.driveSync?.logRemote(`${who} · ${action} · ${summary.slice(0, 300)}`);
    return { ok: true };
  }

  private presetFor(mission: Mission | undefined) {
    const settings = this.store.getSettings();
    return effectivePresetForMission(
      mission,
      settings.permissionPreset,
      settings.remoteControl?.maxPreset ?? 'standard'
    );
  }

  private async handleCloudControl(
    sourceAgent: CloudBridgeAgent,
    name: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const source: 'duet' | 'dots' = sourceAgent === 'duet' ? 'duet' : 'dots';
    const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

    if (RUN_STARTING_TOOLS.has(name)) {
      const summary =
        name === 'answer_approval'
          ? `${str(args.approval_id)} → ${str(args.option)}`
          : name === 'send_directive'
            ? `${str(args.mission_id)}: ${str(args.text).slice(0, 600)}`
            : `${str(args.title) || 'mission'}: ${str(args.prompt).slice(0, 600)}`;
      const gate = await this.gateRemoteRun(source, name, summary);
      if (!gate.ok) return { ok: false, error: gate.error };
    }

    switch (name) {
      case 'list_missions':
        return {
          ok: true,
          remote_paused: Boolean(this.store.getSettings().remoteControl?.paused),
          missions: summarizeMissions(this.store.getMissions(), Boolean(args.include_archived), Number(args.limit) || 20),
        };

      case 'get_mission_feed': {
        const mission = this.store.getMission(str(args.mission_id));
        if (!mission) return { ok: false, error: 'Mission not found.' };
        const { entries, truncated } = buildFeedEntries(mission, {
          since: str(args.since) || undefined,
          includeRunOutput: Boolean(args.include_run_output),
          maxChars: Number(args.max_chars) || 20_000,
        });
        return {
          ok: true,
          mission_id: mission.id,
          title: redactSecrets(mission.title),
          status: mission.status,
          updated_at: mission.updatedAt,
          truncated,
          entries,
        };
      }

      case 'get_approvals':
        return {
          ok: true,
          approvals: this.store
            .getMissions()
            .flatMap((m) =>
              m.approvals
                .filter((a) => a.status === 'pending')
                .map((a) => ({
                  approval_id: a.id,
                  mission_id: m.id,
                  mission_title: redactSecrets(m.title),
                  author: a.author,
                  title: redactSecrets(a.title),
                  description: redactSecrets(a.description),
                  options: a.options,
                  created_at: a.createdAt,
                }))
            ),
        };

      case 'answer_approval': {
        const approvalId = str(args.approval_id);
        const mission = this.store.getMissions().find((m) => m.approvals.some((a) => a.id === approvalId));
        const approval = mission?.approvals.find((a) => a.id === approvalId);
        if (!mission || !approval || approval.status !== 'pending') {
          return { ok: false, error: 'No pending approval with this id.' };
        }
        const option = matchApprovalOption(approval.options, str(args.option));
        if (!option) {
          return { ok: false, error: `Option must be one of: ${approval.options.join(' | ')}` };
        }
        const who = source === 'duet' ? 'Claude Duet' : 'OpenAI Dots';
        const comment = [str(args.comment).trim(), `(ответ передан через ${who})`].filter(Boolean).join(' ');
        mission.remoteSource = sourceAgent;
        this.store.upsertMission(mission);
        if (source === 'duet') this.dotsBridge.resetDuetWakeCooldownIfNotRateLimited();
        return { ...this.resolveApproval(approvalId, option, comment), selected_option: option };
      }

      case 'start_mission': {
        const prompt = str(args.prompt).trim();
        if (!prompt) return { ok: false, error: 'prompt is required.' };
        const chief = str(args.chief_agent) as AgentId;
        const chiefAgent = (['claude', 'codex', 'antigravity'] as AgentId[]).includes(chief) ? chief : undefined;
        const projectPath = str(args.project_path).trim() || undefined;
        if (projectPath && !fs.existsSync(projectPath)) {
          return { ok: false, error: `Project folder not found on the PC: ${projectPath}` };
        }
        const title = str(args.title).trim();
        if (source === 'duet') this.dotsBridge.resetDuetWakeCooldownIfNotRateLimited();
        const res = await this.sendDirective({ text: prompt, chiefAgent, projectPath, source });
        const created = res.ok ? this.store.getMission(res.missionId) : undefined;
        if (created && title) {
          created.title = title.slice(0, 80);
          this.store.upsertMission(created);
          this.emitSnapshot();
        }
        // Echo the project the mission actually got, so a caller that omitted project_path sees
        // when it fell back to the ACC settings project (not necessarily the repo it meant).
        return {
          ...res,
          mission_id: res.missionId,
          ...(created
            ? {
                project_path: created.projectPath,
                project_name: projectNameFromPath(created.projectPath),
                project_path_source: projectPath ? 'argument' : 'acc_settings_default',
              }
            : {}),
        };
      }

      case 'send_directive': {
        const mission = this.store.getMission(str(args.mission_id));
        if (!mission) return { ok: false, error: 'Mission not found.' };
        if (source === 'duet') this.dotsBridge.resetDuetWakeCooldownIfNotRateLimited();
        const res = await this.sendDirective({ missionId: mission.id, text: str(args.text), source });
        return { ...res, mission_id: res.missionId };
      }

      case 'stop_mission': {
        const mission = this.store.getMission(str(args.mission_id));
        if (!mission) return { ok: false, error: 'Mission not found.' };
        void this.driveSync?.logRemote(`${source} · stop_mission · ${mission.id}`);
        this.abortMission(mission.id);
        return { ok: true, mission_id: mission.id, status: this.store.getMission(mission.id)?.status };
      }

      case 'read_memory': {
        const settings = this.store.getSettings();
        const active = this.store.getMissions().find((m) => !m.archived);
        const projectPath = str(args.project_path).trim() || active?.projectPath || settings.projectPath;
        const ctx = this.store.getProjectContext(projectPath);
        return {
          ok: true,
          drive_sync: Boolean(this.driveSync),
          global_memory: this.driveSync ? redactSecrets(this.driveSync.readGlobalMemorySync()) : '',
          project_path: projectPath,
          project_instructions: redactSecrets(ctx?.instructions ?? ''),
          project_memory: redactSecrets(ctx?.memory ?? ''),
        };
      }

      case 'remember': {
        const res = await this.applyMemoryEntry(str(args.project_path), str(args.text), source);
        if (res.ok) {
          void this.driveSync?.logRemote(`${source} · remember · ${res.scope}`);
          this.emitSnapshot();
        }
        return res;
      }

      default:
        return { ok: false, error: `Unknown tool: ${name}` };
    }
  }

  async refreshCliStatuses(): Promise<Record<AgentId, CliStatus>> {
    const settings = this.store.getSettings();
    this.cliStatuses = await detectAllClis(settings.customPaths);
    const [agyMcp, models, authQuotas] = await Promise.all([
      checkAgyMcpStatus(this.cliStatuses.antigravity),
      discoverAllModels(this.cliStatuses),
      probeAllAuthQuotas(this.cliStatuses, this.store.getCachedQuotas(), false),
    ]);
    this.agyMcpConnected = agyMcp;
    this.availableModels = models;
    this.authQuotas = authQuotas;
    this.syncDotsStatusIntoAgentMaps();
    if (authQuotas.claude.quotas.length > 0) {
      this.store.setCachedQuotas('claude', authQuotas.claude.quotas);
    }

    // If current chief isn't installed, automatically switch default chief to an installed one
    if (!this.cliStatuses[settings.chiefAgent]?.installed) {
      const firstInstalled = ALL_AGENTS.find((a) => this.cliStatuses[a].installed);
      if (firstInstalled) {
        this.store.updateSettings({ chiefAgent: firstInstalled });
      }
    }

    this.emitSnapshot();
    return this.cliStatuses;
  }

  async refreshQuotas(activeClaudeProbe = true): Promise<Record<AgentId, AgentAuthQuota>> {
    this.authQuotas = await probeAllAuthQuotas(
      this.cliStatuses,
      this.store.getCachedQuotas(),
      activeClaudeProbe
    );
    this.syncDotsStatusIntoAgentMaps();
    if (this.authQuotas.claude.quotas.length > 0) {
      this.store.setCachedQuotas('claude', this.authQuotas.claude.quotas);
    }
    this.emitSnapshot();
    return this.authQuotas;
  }

  private applyLiveQuotaUpdate(agent: AgentId, quotas: QuotaBucket[]): void {
    if (quotas.length === 0) return;
    this.store.setCachedQuotas(agent, quotas);
    this.authQuotas[agent] = {
      ...this.authQuotas[agent],
      checkedAt: new Date().toISOString(),
      loggedIn: true,
      quotas,
    };
    this.emitSnapshot();
  }

  async toggleAgyMcp(enable: boolean): Promise<{ ok: boolean; message: string }> {
    const res = await configureAgyMcp(this.cliStatuses.antigravity, this.mcpScriptPath, enable);
    this.agyMcpConnected = await checkAgyMcpStatus(this.cliStatuses.antigravity);
    this.emitSnapshot();
    return res;
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const updated = this.store.updateSettings(patch);
    if (patch.dotsBridge) {
      void this.dotsBridge.applySettings(updated.dotsBridge);
    }
    if (patch.driveSync) {
      this.configureDriveSync();
    }
    this.emitSnapshot();
    return updated;
  }

  async startDotsTunnel(
    provider?: 'ngrok' | 'cloudflared' | 'ssh'
  ): Promise<{ ok: boolean; publicUrl?: string; error?: string }> {
    const cfg = this.store.getSettings().dotsBridge;
    if (!cfg.enabled) {
      this.store.updateSettings({
        dotsBridge: { ...cfg, enabled: true },
        agents: {
          ...this.store.getSettings().agents,
          dots: { ...this.store.getSettings().agents.dots, enabled: true },
        },
      });
      await this.dotsBridge.applySettings({ ...cfg, enabled: true });
    }
    const res = await this.dotsBridge.startTunnel(provider);
    this.syncDotsStatusIntoAgentMaps();
    this.emitSnapshot();
    return res;
  }

  stopDotsTunnel(): { ok: boolean } {
    this.dotsBridge.stopTunnel(true);
    this.syncDotsStatusIntoAgentMaps();
    this.emitSnapshot();
    return { ok: true };
  }

  onSystemResume(): void {
    this.dotsBridge.handleSystemResume();
  }

  async configureNgrokToken(token: string): Promise<{ ok: boolean; error?: string }> {
    return this.dotsBridge.configureNgrokToken(token);
  }

  revokeDotsConnections(scope: 'all' | 'dots' | 'duet' = 'all'): { ok: boolean } {
    this.dotsBridge.revokeAllConnections(scope);
    this.syncDotsStatusIntoAgentMaps();
    this.emitSnapshot();
    return { ok: true };
  }

  generateDuetApiKey(): { ok: boolean; apiKey: string } {
    const apiKey = this.dotsBridge.generateDuetApiKey();
    this.syncDotsStatusIntoAgentMaps();
    this.emitSnapshot();
    return { ok: true, apiKey };
  }

  revokeDuetApiKey(): { ok: boolean } {
    this.dotsBridge.revokeDuetApiKey();
    this.syncDotsStatusIntoAgentMaps();
    this.emitSnapshot();
    return { ok: true };
  }

  private async runCloudAgentTurn(params: {
    targetAgent: CloudBridgeAgent;
    missionId: string;
    runId: string;
    from: AgentId | 'user';
    title: string;
    prompt: string;
    runLog: AgentRunLog;
  }): Promise<RunAgentResult> {
    const startMs = Date.now();
    // The task names the mission's project (repo root) as its project, and the mission worktree
    // separately as the workspace. project_path used to be the worktree
    // ("…\worktrees\<Project>-<hash>\mission-…"), leaving cloud agents to guess the repo from it.
    const mission = this.store.getMission(params.missionId);
    const workspacePath = mission ? this.getMissionCwd(mission) : this.store.getSettings().projectPath;
    const { taskId, promise, abort } = this.dotsBridge.dispatchTask({
      targetAgent: params.targetAgent,
      missionId: params.missionId,
      from: params.from,
      title: params.title,
      prompt: params.prompt,
      projectPath: mission?.projectPath || workspacePath,
      workspacePath,
      onProgress: (line) => {
        this.pushStreamLine(params.missionId, params.runLog, line);
      },
    });
    params.runLog.sessionId = taskId;
    this.registerKiller(params.missionId, params.runId, abort);
    try {
      const res = await promise;
      return {
        ok: res.ok,
        exitCode: res.ok ? 0 : 1,
        outputText: res.outputText,
        errorText: res.errorText,
        sessionId: taskId,
        aborted: Boolean(res.aborted),
        usage: { durationMs: Date.now() - startMs },
      };
    } finally {
      this.unregisterKiller(params.missionId, params.runId, abort);
    }
  }

  updateMission(
    missionId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean }
  ): Mission | null {
    const mission = this.store.getMission(missionId);
    if (!mission) return null;
    if (patch.title !== undefined && patch.title.trim()) {
      mission.title = patch.title.trim();
    }
    if (patch.pinned !== undefined) {
      mission.pinned = patch.pinned;
      if (patch.pinned) mission.archived = false;
    }
    if (patch.archived !== undefined) {
      mission.archived = patch.archived;
      if (patch.archived) mission.pinned = false;
    }
    mission.updatedAt = new Date().toISOString();
    this.store.upsertMission(mission);
    this.emitSnapshot();
    return mission;
  }

  updateProjectContext(
    projectPath: string,
    patch: { instructions?: string; memory?: string }
  ): ProjectContext {
    const updated = this.store.updateProjectContext(projectPath, patch);
    void this.driveSync?.writeProject(projectPath, updated);
    this.emitSnapshot();
    return updated;
  }

  getMissionContext(missionId: string): Record<AgentId, AgentContextBreakdown> {
    const settings = this.store.getSettings();
    const mission = this.store.getMission(missionId);
    if (!mission) {
      const dummyMission: Mission = {
        id: 'empty',
        title: '',
        projectPath: settings.projectPath,
        chiefAgent: settings.chiefAgent,
        workspaceMode: settings.workspaceMode,
        status: 'idle',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        sessions: {},
        directives: [],
        reports: [],
        approvals: [],
        runs: [],
      };
      return inspectMissionContext(
        dummyMission,
        settings,
        this.store.getProjectContext(settings.projectPath)
      );
    }
    return inspectMissionContext(
      mission,
      settings,
      this.store.getProjectContext(mission.projectPath)
    );
  }

  resetAgentContext(missionId: string, agent: AgentId): { ok: boolean } {
    const mission = this.store.getMission(missionId);
    if (!mission) return { ok: false };
    if (mission.sessions[agent]) {
      delete mission.sessions[agent];
      mission.updatedAt = new Date().toISOString();
      this.store.upsertMission(mission);
      this.emitSnapshot();
    }
    return { ok: true };
  }

  importProjectInstructions(
    projectPath: string
  ): { ok: boolean; source?: string; content?: string } {
    if (!projectPath || !fs.existsSync(projectPath)) {
      return { ok: false };
    }
    const candidates = [
      'CLAUDE.md',
      'AGENTS.md',
      '.cursorrules',
      path.join('.github', 'copilot-instructions.md'),
    ];
    for (const rel of candidates) {
      const full = path.join(projectPath, rel);
      if (fs.existsSync(full)) {
        try {
          const content = fs.readFileSync(full, 'utf8').trim();
          if (content) {
            return { ok: true, source: rel, content };
          }
        } catch {
          // continue
        }
      }
    }
    return { ok: false };
  }

  async openProjectFile(
    missionId: string | undefined,
    rawFilePath: string
  ): Promise<{ ok: boolean; resolvedPath?: string; error?: string }> {
    const trimmed = rawFilePath.trim().replace(/^["'`]+|["'`]+$/g, '');
    if (!trimmed) return { ok: false, error: 'Пустой путь.' };
    if (/^https?:\/\//i.test(trimmed)) {
      const res = await this.callbacks.onOpenTarget?.(trimmed);
      return res?.ok
        ? { ok: true, resolvedPath: trimmed }
        : { ok: false, error: res?.message || 'Не удалось открыть URL.' };
    }

    // Strip optional :line or :line:col suffix (preserving Windows drive letter like C:\)
    const clean = trimmed.replace(/:\d+(?::\d+)?$/, '');
    // Reject UNC/device paths before any fs access (existsSync on \\host\share triggers SMB auth)
    if (isNetworkPath(clean)) {
      return { ok: false, error: 'Сетевые пути из ссылок агентов не открываются.' };
    }
    const mission = missionId ? this.store.getMission(missionId) : undefined;
    const cwd = mission ? this.getMissionCwd(mission) : this.store.getSettings().projectPath;

    const candidates: string[] = [];
    if (path.isAbsolute(clean)) {
      candidates.push(clean);
    } else {
      candidates.push(path.resolve(cwd, clean));
      if (mission?.projectPath && mission.projectPath !== cwd) {
        candidates.push(path.resolve(mission.projectPath, clean));
      }
    }

    for (const candidate of candidates) {
      if (isNetworkPath(candidate)) {
        return { ok: false, error: 'Сетевые пути из ссылок агентов не открываются.' };
      }
      if (fs.existsSync(candidate)) {
        const res = await this.openLocalPathFromAgent(candidate, mission);
        return res.ok
          ? { ok: true, resolvedPath: candidate }
          : { ok: false, resolvedPath: candidate, error: res.message };
      }
    }
    return { ok: false, error: `Файл не найден: ${clean}` };
  }

  /**
   * Single entry point for opening local paths that come from agent output
   * (clickable links, open_in_browser). Files outside the mission workspace or of
   * executable/unknown type are only revealed in the file manager, never launched.
   */
  private async openLocalPathFromAgent(
    target: string,
    mission?: Mission
  ): Promise<{ ok: boolean; message: string }> {
    const roots = mission
      ? [this.getMissionCwd(mission), mission.projectPath, mission.worktreePath]
      : [this.store.getSettings().projectPath];
    const decision = decideLocalOpen(target, roots);
    if (decision.action === 'deny') {
      return { ok: false, message: decision.reason };
    }
    const handler = this.callbacks.onOpenTarget;
    if (!handler) {
      return { ok: false, message: 'Open handler unavailable.' };
    }
    return handler(decision.path, { revealOnly: decision.action === 'reveal' });
  }

  async enqueueMessage(params: {
    missionId: string;
    text: string;
    target: 'chief' | AgentId;
    chiefAgent?: AgentId;
    attachments?: AttachmentItem[];
  }): Promise<{ ok: boolean; item?: QueuedMessage; error?: string }> {
    const mission = this.store.getMission(params.missionId);
    if (!mission) {
      return { ok: false, error: 'Миссия не найдена.' };
    }
    const cleanText = params.text.trim();
    const attachments = params.attachments ?? [];
    if (!cleanText && attachments.length === 0) {
      return { ok: false, error: 'Пустое сообщение.' };
    }
    const item: QueuedMessage = {
      id: `q_${crypto.randomBytes(5).toString('hex')}`,
      missionId: mission.id,
      createdAt: new Date().toISOString(),
      text: cleanText,
      target: params.target,
      chiefAgent: params.chiefAgent,
      attachments: attachments.length > 0 ? attachments : undefined,
    };
    if (!mission.queue) mission.queue = [];
    mission.queue.push(item);
    mission.updatedAt = new Date().toISOString();
    this.store.upsertMission(mission);
    this.emitSnapshot();

    if (mission.status !== 'running' && mission.status !== 'waiting_approval') {
      void this.drainMissionQueue(mission.id);
    }

    return { ok: true, item };
  }

  removeQueuedMessage(missionId: string, queueId: string): { ok: boolean } {
    const mission = this.store.getMission(missionId);
    if (!mission || !mission.queue) return { ok: false };
    mission.queue = mission.queue.filter((q) => q.id !== queueId);
    mission.updatedAt = new Date().toISOString();
    this.store.upsertMission(mission);
    this.emitSnapshot();
    return { ok: true };
  }

  async sendQueuedNow(missionId: string, queueId: string): Promise<{ ok: boolean; error?: string }> {
    const mission = this.store.getMission(missionId);
    if (!mission || !mission.queue) return { ok: false, error: 'Элемент очереди не найден.' };
    const idx = mission.queue.findIndex((q) => q.id === queueId);
    if (idx === -1) return { ok: false, error: 'Элемент очереди не найден.' };
    const [item] = mission.queue.splice(idx, 1);
    mission.updatedAt = new Date().toISOString();
    this.store.upsertMission(mission);
    this.emitSnapshot();

    if (mission.status === 'running' || mission.status === 'waiting_approval') {
      this.abortMission(missionId);
      await new Promise((r) => setTimeout(r, 150));
    }

    return this.dispatchQueuedItem(missionId, item);
  }

  private async dispatchQueuedItem(
    missionId: string,
    item: QueuedMessage
  ): Promise<{ ok: boolean; error?: string }> {
    const mission = this.store.getMission(missionId);
    if (!mission) return { ok: false, error: 'Миссия не найдена.' };
    if (item.target === 'chief') {
      const res = await this.sendDirective({
        missionId,
        text: item.text,
        chiefAgent: item.chiefAgent || mission.chiefAgent,
        workspaceMode: mission.workspaceMode,
        projectPath: mission.projectPath,
        attachments: item.attachments,
      });
      return { ok: res.ok, error: res.error };
    }
    const res = await this.sendDirectMessage({
      missionId,
      targetAgent: item.target,
      text: item.text,
      workspaceMode: mission.workspaceMode,
      projectPath: mission.projectPath,
      attachments: item.attachments,
    });
    return { ok: res.ok, error: res.error };
  }

  private async drainMissionQueue(missionId: string): Promise<void> {
    const mission = this.store.getMission(missionId);
    if (!mission || !mission.queue || mission.queue.length === 0) return;
    if (mission.status === 'running' || mission.status === 'waiting_approval') return;

    const next = mission.queue.shift();
    if (!next) return;
    mission.updatedAt = new Date().toISOString();
    this.store.upsertMission(mission);
    this.emitSnapshot();

    await this.dispatchQueuedItem(missionId, next);
  }

  private buildProjectContextBlock(projectPath: string): string {
    const ctx = this.store.getProjectContext(projectPath);
    const sections: string[] = [];
    const globalMemory = this.driveSync?.readGlobalMemorySync().trim();
    if (globalMemory) {
      sections.push(`SHARED GLOBAL MEMORY (Google Drive MEMORY.md, shared by all agents):\n${globalMemory}`);
    }
    if (this.driveSync) {
      sections.push(
        `To add a durable fact or convention to the shared memory, create a new .md file in ${path.join(
          this.driveSync.rootPath,
          'inbox'
        )}${path.sep}<your agent id>${path.sep} with "project: ${projectPath}" (or "project: global") in a --- front matter block. Never write secrets there.`
      );
    }
    if (!ctx) return sections.length ? `\n\n${sections.join('\n\n')}` : '';
    if (ctx.instructions?.trim()) {
      sections.push(`SHARED PROJECT INSTRUCTIONS (applies to Claude, Codex, and Antigravity):\n${ctx.instructions.trim()}`);
    }
    if (ctx.memory?.trim()) {
      sections.push(`SHARED PROJECT MEMORY (persisted facts & conventions):\n${ctx.memory.trim()}`);
    }
    if (sections.length === 0) return '';
    return `\n\n${sections.join('\n\n')}`;
  }

  private getAgentMaxUsedPct(agent: AgentId): { maxUsedPct: number; label?: string } {
    const auth = this.authQuotas[agent];
    if (!auth || !auth.quotas || auth.quotas.length === 0) {
      return { maxUsedPct: 0 };
    }
    const buckets =
      agent === 'antigravity'
        ? auth.quotas.filter((q) => q.group.toLowerCase().includes('gemini'))
        : auth.quotas;
    const pool = buckets.length > 0 ? buckets : auth.quotas;
    let maxUsedPct = 0;
    let label: string | undefined;
    for (const q of pool) {
      const used = Math.max(0, Math.min(100, 100 - q.percentRemaining));
      if (used >= maxUsedPct) {
        maxUsedPct = used;
        label = q.label;
      }
    }
    return { maxUsedPct, label };
  }

  private findFallbackAgent(exclude: AgentId[], maxAllowedUsedPct = 90): AgentId | null {
    const settings = this.store.getSettings();
    const candidates = ALL_AGENTS.filter(
      (a) =>
        a !== 'dots' &&
        a !== 'duet' &&
        !exclude.includes(a) &&
        this.cliStatuses[a]?.installed &&
        settings.agents[a]?.enabled &&
        this.authQuotas[a]?.loggedIn !== false &&
        this.liveAgents[a]?.state !== 'working'
    )
      .map((a) => ({ agent: a, used: this.getAgentMaxUsedPct(a).maxUsedPct }))
      .filter((c) => c.used < maxAllowedUsedPct)
      .sort((a, b) => a.used - b.used);
    return candidates[0]?.agent ?? null;
  }

  createMission(params?: {
    title?: string;
    projectPath?: string;
    chiefAgent?: AgentId;
    workspaceMode?: WorkspaceMode;
  }): Mission {
    const settings = this.store.getSettings();
    const now = new Date().toISOString();
    const mission: Mission = {
      id: `m_${crypto.randomBytes(6).toString('hex')}`,
      title: params?.title?.trim() || 'Новая миссия',
      projectPath: params?.projectPath || settings.projectPath,
      chiefAgent: params?.chiefAgent || settings.chiefAgent,
      workspaceMode: params?.workspaceMode || settings.workspaceMode,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      sessions: {},
      directives: [],
      reports: [],
      approvals: [],
      messages: [],
      runs: [],
    };
    this.store.upsertMission(mission);
    this.emitSnapshot();
    return mission;
  }

  async deleteMission(missionId: string, cleanupWorktree = true): Promise<boolean> {
    this.abortMission(missionId);
    const mission = this.store.getMission(missionId);
    if (mission && cleanupWorktree && mission.worktreePath) {
      await removeMissionWorktree(mission.projectPath, mission.worktreePath, mission.worktreeBranch);
    }
    const deleted = this.store.deleteMission(missionId);
    this.emitSnapshot();
    return deleted;
  }

  abortMission(missionId: string): void {
    const killers = this.activeKillers.get(missionId);
    if (killers) {
      for (const kill of killers) {
        try {
          kill();
        } catch {
          // ignore
        }
      }
      this.activeKillers.delete(missionId);
    }

    // Cancel any pending approvals for this mission
    for (const [approvalId, entry] of Array.from(this.pendingApprovals.entries())) {
      if (entry.missionId === missionId) {
        this.pendingApprovals.delete(approvalId);
        entry.resolve({
          approved: false,
          selectedOption: 'Cancelled',
          cancelled: true,
        });
      }
    }

    const mission = this.store.getMission(missionId);
    if (mission) {
      for (const app of mission.approvals) {
        if (app.status === 'pending') {
          app.status = 'cancelled';
          app.resolvedAt = new Date().toISOString();
        }
      }
      if (mission.status === 'running' || mission.status === 'waiting_approval') {
        mission.status = 'aborted';
        mission.updatedAt = new Date().toISOString();
      }
      this.store.upsertMission(mission);
    }

    for (const agent of ALL_AGENTS) {
      if (this.liveAgents[agent].missionId === missionId) {
        this.liveAgents[agent] = { agent, state: 'idle' };
      }
    }
    this.emitSnapshot();
  }

  abortRun(runId: string): void {
    const killer = this.runKillers.get(runId);
    if (killer) {
      killer();
      this.runKillers.delete(runId);
    }
  }

  resolveApproval(
    approvalId: string,
    selectedOption: string,
    userComment?: string
  ): { ok: boolean } {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return { ok: false };
    this.pendingApprovals.delete(approvalId);

    const mission = this.store.getMission(entry.missionId);
    if (mission) {
      const app = mission.approvals.find((a) => a.id === approvalId);
      if (app) {
        app.status = 'resolved';
        app.selectedOption = selectedOption;
        app.userComment = userComment?.trim() || undefined;
        app.resolvedAt = new Date().toISOString();
      }
      mission.status = 'running';
      mission.updatedAt = new Date().toISOString();
      this.store.upsertMission(mission);

      const chiefState = this.liveAgents[mission.chiefAgent];
      if (chiefState.missionId === mission.id) {
        this.liveAgents[mission.chiefAgent] = {
          ...chiefState,
          state: 'working',
        };
      }
    }

    const lower = selectedOption.toLowerCase();
    const approved =
      !lower.includes('reject') &&
      !lower.includes('отклон') &&
      !lower.includes('отмен') &&
      !lower.includes('cancel') &&
      !lower.includes('deny');

    entry.resolve({
      approved,
      selectedOption,
      comment: userComment?.trim() || undefined,
    });
    this.emitSnapshot();
    return { ok: true };
  }

  async sendDirective(params: {
    missionId?: string;
    text: string;
    chiefAgent?: AgentId;
    workspaceMode?: WorkspaceMode;
    projectPath?: string;
    attachments?: AttachmentItem[];
    /** 'duet' / 'dots' when a cloud agent sent it through the bridge. */
    source?: 'user' | 'duet' | 'dots';
  }): Promise<{ ok: boolean; missionId: string; error?: string }> {
    const attachments = params.attachments ?? [];
    const cleanText = params.text.trim();
    if (!cleanText && attachments.length === 0) {
      return { ok: false, missionId: params.missionId || '', error: 'Empty directive.' };
    }
    const fallbackLabel =
      attachments.length > 1 ? `Скриншоты (${attachments.length})` : 'Скриншот';
    const titleSource = cleanText || fallbackLabel;

    const settings = this.store.getSettings();
    let mission = params.missionId ? this.store.getMission(params.missionId) : undefined;

    const chosenChief = params.chiefAgent || settings.chiefAgent;
    const chosenMode = params.workspaceMode || settings.workspaceMode;
    const chosenProject = params.projectPath || mission?.projectPath || settings.projectPath;

    if (!this.cliStatuses[chosenChief]?.installed) {
      return {
        ok: false,
        missionId: mission?.id || '',
        error: `${this.cliStatuses[chosenChief]?.name || chosenChief} CLI не установлен.`,
      };
    }

    if (!mission) {
      const autoTitle =
        titleSource.length > 52 ? `${titleSource.slice(0, 52).trim()}…` : titleSource;
      mission = this.createMission({
        title: autoTitle,
        projectPath: chosenProject,
        chiefAgent: chosenChief,
        workspaceMode: chosenMode,
      });
    } else {
      if (mission.status === 'running' || mission.status === 'waiting_approval') {
        return {
          ok: false,
          missionId: mission.id,
          error: 'Миссия уже выполняется. Дождитесь завершения или остановите текущий запуск.',
        };
      }
      mission.chiefAgent = chosenChief;
      if (mission.directives.length === 0) {
        mission.title =
          titleSource.length > 52 ? `${titleSource.slice(0, 52).trim()}…` : titleSource;
        mission.workspaceMode = chosenMode;
        mission.projectPath = chosenProject;
      }
    }

    // Prepare worktree on first run if workspaceMode === 'worktree'
    if (mission.workspaceMode === 'worktree' && !mission.worktreePath) {
      const wt = await createMissionWorktree(mission.projectPath, mission.id);
      mission.worktreePath = wt.worktreePath;
      mission.worktreeBranch = wt.branch || undefined;
      if (wt.fallbackDirect && wt.reason) {
        mission.workspaceMode = 'direct';
        mission.reports.push({
          id: `rep_${crypto.randomBytes(5).toString('hex')}`,
          missionId: mission.id,
          createdAt: new Date().toISOString(),
          author: chosenChief,
          title: 'Переключение на прямую папку проекта',
          summary: wt.reason,
          status: 'info',
          filesChanged: [],
          workersUsed: [],
          risks: [],
          nextSteps: [],
        });
      }
    }

    const directive: DirectiveItem = {
      id: `dir_${crypto.randomBytes(5).toString('hex')}`,
      missionId: mission.id,
      createdAt: new Date().toISOString(),
      text: cleanText,
      chiefAgent: chosenChief,
      workspaceMode: mission.workspaceMode,
      attachments: attachments.length > 0 ? attachments : undefined,
      source: params.source ?? 'user',
    };

    mission.remoteSource =
      params.source === 'duet' || params.source === 'dots' ? params.source : undefined;
    mission.directives.push(directive);
    mission.status = 'running';
    mission.updatedAt = new Date().toISOString();
    this.store.upsertMission(mission);
    this.bridge.setActiveMission(mission.id);
    this.emitSnapshot();

    // Run Chief asynchronously so IPC returns immediately to the renderer
    void this.executeChiefTurn(mission.id, directive);

    return { ok: true, missionId: mission.id };
  }

  async sendDirectMessage(params: {
    missionId?: string;
    targetAgent: AgentId;
    text: string;
    workspaceMode?: WorkspaceMode;
    projectPath?: string;
    attachments?: AttachmentItem[];
  }): Promise<{ ok: boolean; missionId: string; error?: string }> {
    const attachments = params.attachments ?? [];
    const cleanText = params.text.trim();
    if (!cleanText && attachments.length === 0) {
      return { ok: false, missionId: params.missionId || '', error: 'Пустое сообщение.' };
    }
    const fallbackLabel =
      attachments.length > 1 ? `Скриншоты (${attachments.length})` : 'Скриншот';
    const titleSource = cleanText || fallbackLabel;

    const settings = this.store.getSettings();
    const target = params.targetAgent;

    if (!this.cliStatuses[target]?.installed) {
      return {
        ok: false,
        missionId: params.missionId || '',
        error: `${this.cliStatuses[target]?.name || target} CLI не установлен.`,
      };
    }

    if (this.liveAgents[target]?.state === 'working') {
      return {
        ok: false,
        missionId: params.missionId || '',
        error: `${this.cliStatuses[target].name} уже занят выполнением задачи.`,
      };
    }

    let mission = params.missionId ? this.store.getMission(params.missionId) : undefined;
    const chosenMode = params.workspaceMode || settings.workspaceMode;
    const chosenProject = params.projectPath || mission?.projectPath || settings.projectPath;

    if (!mission) {
      const autoTitle =
        titleSource.length > 52 ? `${titleSource.slice(0, 52).trim()}…` : titleSource;
      mission = this.createMission({
        title: autoTitle,
        projectPath: chosenProject,
        chiefAgent: settings.chiefAgent,
        workspaceMode: chosenMode,
      });
    } else if (mission.directives.length === 0) {
      mission.title =
        titleSource.length > 52 ? `${titleSource.slice(0, 52).trim()}…` : titleSource;
      mission.workspaceMode = chosenMode;
      mission.projectPath = chosenProject;
    }

    if (mission.workspaceMode === 'worktree' && !mission.worktreePath) {
      const wt = await createMissionWorktree(mission.projectPath, mission.id);
      mission.worktreePath = wt.worktreePath;
      mission.worktreeBranch = wt.branch || undefined;
      if (wt.fallbackDirect) mission.workspaceMode = 'direct';
    }

    const directive: DirectiveItem = {
      id: `dir_${crypto.randomBytes(5).toString('hex')}`,
      missionId: mission.id,
      createdAt: new Date().toISOString(),
      text: cleanText,
      chiefAgent: mission.chiefAgent,
      targetAgent: target,
      isDirect: true,
      workspaceMode: mission.workspaceMode,
      attachments: attachments.length > 0 ? attachments : undefined,
      source: 'user',
    };

    mission.remoteSource = undefined;
    mission.directives.push(directive);
    mission.status = 'running';
    mission.updatedAt = new Date().toISOString();
    this.store.upsertMission(mission);
    this.bridge.setActiveMission(mission.id);
    this.emitSnapshot();

    void this.executeDirectTurn(mission.id, directive);

    return { ok: true, missionId: mission.id };
  }

  private async executeDirectTurn(missionId: string, directive: DirectiveItem): Promise<void> {
    const mission = this.store.getMission(missionId);
    if (!mission || !directive.targetAgent) return;

    const settings = this.store.getSettings();
    const target = directive.targetAgent;
    const cwd = this.getMissionCwd(mission);
    const existingSession = mission.sessions[target];
    const runId = `run_${crypto.randomBytes(5).toString('hex')}`;

    const attachmentBlock = this.formatAttachmentsBlock(directive.attachments, target);
    const contextBlock = this.buildProjectContextBlock(mission.projectPath);
    const displayLabel =
      directive.text ||
      (directive.attachments && directive.attachments.length > 1
        ? `Скриншоты (${directive.attachments.length})`
        : 'Скриншот');
    const userPayload = directive.text ? `\n\n${directive.text}` : '';
    const prompt = existingSession
      ? `DIRECT MESSAGE FROM USER (continuation in mission "${mission.title}"):${contextBlock}${userPayload}${attachmentBlock}\n\nRespond clearly in the same language as the conversation.`
      : `You are ${this.cliStatuses[target].name} (${settings.agents[target].role}) responding directly to the user inside Agent Command Center.\nWorkspace: ${cwd}${contextBlock}\n\nUSER MESSAGE:${userPayload}${attachmentBlock}\n\nRespond clearly in the same language as the conversation.`;

    const runLog: AgentRunLog = {
      id: runId,
      missionId,
      agent: target,
      isChief: false,
      taskTitle: `Прямой запрос: ${displayLabel.slice(0, 60)}`,
      prompt: directive.text || displayLabel,
      cwd,
      worktreeBranch: mission.worktreeBranch,
      status: 'running',
      startedAt: new Date().toISOString(),
      sessionId: existingSession,
      outputText: '',
      streamLines: [],
    };

    mission.runs.push(runLog);
    this.store.upsertMission(mission);

    this.liveAgents[target] = {
      agent: target,
      state: 'working',
      missionId,
      runId,
      isChief: false,
      currentTask: `Прямой диалог: ${displayLabel.slice(0, 70)}`,
      startedAt: runLog.startedAt,
    };
    this.emitSnapshot();

    let killHandle: (() => void) | null = null;

    const resolved = this.resolveModelAndEffort(
      target,
      settings.agents[target].model,
      settings.agents[target].effort
    );

    const result =
      target === 'dots' || target === 'duet'
        ? await this.runCloudAgentTurn({
            targetAgent: target,
            missionId,
            runId,
            from: 'user',
            title: runLog.taskTitle,
            prompt,
            runLog,
          })
        : await runCliAgent({
            agent: target,
            cliStatus: this.cliStatuses[target],
            prompt,
            cwd,
            isChief: false,
            permissionPreset: this.presetFor(mission),
            model: resolved.model,
            effort: resolved.effort,
            sessionId: existingSession,
            missionId,
            bridgeUrl: this.bridge.url,
            bridgeToken: this.bridge.token,
            mcpScriptPath: this.mcpScriptPath,
            attachments: directive.attachments,
            onSpawned: (_proc, killFn) => {
              killHandle = killFn;
              this.registerKiller(missionId, runId, killFn);
            },
            onSessionId: (sid) => {
              const m = this.store.getMission(missionId);
              if (m) {
                m.sessions[target] = sid;
                runLog.sessionId = sid;
                this.store.upsertMission(m);
              }
            },
            onQuotaUpdate: (quotas) => {
              this.applyLiveQuotaUpdate(target, quotas);
            },
            onStreamLine: (line) => {
              this.pushStreamLine(missionId, runLog, line);
            },
          });

    if (killHandle) {
      this.unregisterKiller(missionId, runId, killHandle);
    }

    const freshMission = this.store.getMission(missionId);
    if (!freshMission) return;

    runLog.finishedAt = new Date().toISOString();
    runLog.outputText = result.outputText;
    runLog.errorText = result.errorText;
    runLog.usage = result.usage;
    runLog.sessionId = result.sessionId || runLog.sessionId;
    runLog.status = result.aborted ? 'aborted' : result.ok ? 'completed' : 'failed';
    if (result.sessionId) {
      freshMission.sessions[target] = result.sessionId;
    }

    if (!result.aborted) {
      if (!freshMission.messages) freshMission.messages = [];
      const replyBody = result.ok
        ? result.outputText || 'Задача выполнена без текстового комментария.'
        : `${result.errorText || 'Ошибка выполнения.'}${result.outputText ? `\n\n${result.outputText}` : ''}`;

      freshMission.messages.push({
        id: `msg_${crypto.randomBytes(5).toString('hex')}`,
        missionId,
        createdAt: runLog.finishedAt,
        from: target,
        to: 'user',
        kind: 'direct_reply',
        title: `Прямой ответ (${this.cliStatuses[target].name})`,
        body: replyBody,
        runId,
        status: runLog.status,
        usage: result.usage,
      });
    }

    const anyRunning = ALL_AGENTS.some(
      (a) => a !== target && this.liveAgents[a].missionId === missionId && this.liveAgents[a].state === 'working'
    );
    if (!anyRunning) {
      freshMission.status = result.aborted ? 'aborted' : result.ok ? 'completed' : 'failed';
    }
    freshMission.updatedAt = new Date().toISOString();
    this.store.upsertMission(freshMission);

    this.liveAgents[target] = {
      agent: target,
      state: result.ok || result.aborted ? 'idle' : 'error',
    };
    this.emitSnapshot();
    if (!result.aborted) {
      this.notifyIfEnabled(
        `Ответ от ${this.cliStatuses[target].name}`,
        directive.text.slice(0, 90),
        missionId,
        {
          event: result.ok ? 'direct_reply' : 'direct_failed',
          status: freshMission.status,
          remoteSource: freshMission.remoteSource,
        }
      );
    }
    void this.refreshQuotas(false);
    if (!result.aborted && !anyRunning) {
      void this.drainMissionQueue(missionId);
    }
  }

  private formatAttachmentsBlock(attachments: AttachmentItem[] | undefined, agent: AgentId): string {
    if (!attachments || attachments.length === 0) return '';
    const hint =
      agent === 'codex'
        ? 'The images below are attached directly via -i and also available at these local paths:'
        : agent === 'claude'
          ? 'The user attached screenshots/images. Inspect them using your Read tool before answering (and pass these paths to subordinates if you delegate visual work):'
          : 'The user attached screenshots/images. Inspect them using view_file / read_file before answering:';
    const list = attachments.map((a) => `- ${a.path} (${a.name})`).join('\n');
    return `\n\nATTACHED IMAGES:\n${hint}\n${list}`;
  }

  private resolveModelAndEffort(
    agent: AgentId,
    rawModel?: string,
    rawEffort?: EffortLevel
  ): { model?: string; effort?: EffortLevel } {
    if (agent !== 'antigravity' || !rawModel) {
      return { model: rawModel, effort: rawEffort };
    }
    const entry = (this.availableModels.antigravity ?? []).find((m) => m.id === rawModel);
    if (!entry?.effortSlugs) {
      return { model: rawModel, effort: rawEffort };
    }
    const order: string[] = rawEffort
      ? [rawEffort, 'xhigh', 'high', 'medium', 'low']
      : ['high', 'medium', 'xhigh', 'low'];
    for (const key of order) {
      if (entry.effortSlugs[key]) {
        // Effort is encoded inside the agy model slug, so don't pass a conflicting --effort flag
        return { model: entry.effortSlugs[key], effort: undefined };
      }
    }
    return { model: rawModel, effort: rawEffort };
  }

  private getMissionCwd(mission: Mission): string {
    if (mission.workspaceMode === 'worktree' && mission.worktreePath) {
      return mission.worktreePath;
    }
    return mission.projectPath;
  }

  private buildChiefPrompt(mission: Mission, directive: DirectiveItem, isFirstForChief: boolean): string {
    const settings = this.store.getSettings();
    const chief = directive.chiefAgent;
    const cwd = this.getMissionCwd(mission);

    const subordinates = ALL_AGENTS.filter(
      (a) => a !== chief && this.cliStatuses[a].installed && settings.agents[a].enabled
    );

    const teamLines = subordinates.length
      ? subordinates
          .map(
            (a) =>
              `- \`${a}\` (${this.cliStatuses[a].name}): ${settings.agents[a].role}`
          )
          .join('\n')
      : '- No subordinate agents are currently enabled/installed; handle the task directly.';

    const usesNativeMcp =
      chief === 'claude' || chief === 'codex' || (chief === 'antigravity' && this.agyMcpConnected);

    const nodeExe = resolveNodeExe();
    const toolInstructions = usesNativeMcp
      ? `You have the \`command_center\` MCP server attached with these tools:
- \`delegate_to_agent(target_agent, task_title, prompt, reuse_session)\`: Delegate coding, code review, testing, or research to a single subordinate agent (${subordinates.join(', ') || 'none'}). They work in the exact same mission workspace.
- \`delegate_parallel(tasks)\`: Delegate independent subtasks to MULTIPLE subordinate agents AT THE SAME TIME (concurrently) when tasks touch separate files or are read-only/review tasks — faster than sequential delegation!
- \`send_report(title, summary, status, files_changed, workers_used, risks, next_steps)\`: Send a clean, structured executive report card directly to the user's desktop app. ALWAYS call \`send_report\` when finishing the directive!
- \`request_approval(title, description, options)\`: Pause and ask the user for an explicit decision/approval in the desktop app before risky/irreversible actions or major trade-offs.
- \`get_team_status()\`: Inspect available agents and current statuses.
- \`get_project_diff()\`: Inspect current Git changes in the mission workspace.
- \`open_in_browser(target)\`: Open a built HTML file (e.g. \`index.html\`) or local URL directly in the user's desktop browser.`
      : `You can control the Agent Command Center bridge via shell commands using Node (env vars CC_BRIDGE_URL, CC_BRIDGE_TOKEN, CC_MISSION_ID are already set in your environment). Use PowerShell-safe named flags (NOT inline JSON):
- Check team status: \`& "${nodeExe}" "${this.ccToolScriptPath}" status\`
- Inspect git diff: \`& "${nodeExe}" "${this.ccToolScriptPath}" diff\`
- Delegate to subordinate (${subordinates.join(', ') || 'none'}): \`& "${nodeExe}" "${this.ccToolScriptPath}" delegate --agent <agent> --title "<short title>" --prompt "<clear instructions>"\`
- Parallel delegation (multiple agents at once): write a JSON array file \`[{"target_agent":"...","task_title":"...","prompt":"..."}]\` and run \`& "${nodeExe}" "${this.ccToolScriptPath}" delegate-parallel --file <path.json>\`
- Request user approval: \`& "${nodeExe}" "${this.ccToolScriptPath}" approval --title "<title>" --description "<details>" --options "Одобрить,Отклонить"\`
- Open a local HTML file or URL in the user's desktop browser: \`& "${nodeExe}" "${this.ccToolScriptPath}" open-browser --target "index.html"\`
- Submit final executive report (ALWAYS call before finishing!): \`& "${nodeExe}" "${this.ccToolScriptPath}" report --title "<title>" --summary "<clear summary>" --status done --workers "<comma-separated-agents>"\``;

    const priorContext =
      isFirstForChief && mission.reports.length > 0
        ? `\nPrevious reports in this mission (for continuity after Chief handoff):\n${mission.reports
            .slice(-3)
            .map((r) => `- [${r.author}] ${r.title} (${r.status}): ${r.summary.slice(0, 400)}`)
            .join('\n')}\n`
        : '';

    const attachmentBlock = this.formatAttachmentsBlock(directive.attachments, chief);
    const contextBlock = this.buildProjectContextBlock(mission.projectPath);
    const directiveBody = directive.text
      ? `${directive.text}${attachmentBlock}`
      : attachmentBlock.trimStart();

    if (!isFirstForChief) {
      return `NEW USER DIRECTIVE (follow-up in this mission):${contextBlock}
${directiveBody}

Remember:
- Coordinate subordinate agents (${subordinates.join(', ') || 'none'}) when useful.
- Use \`request_approval\` if a risky decision needs user confirmation.
- Call \`send_report\` with a clear executive summary (in the same language as the user's directive) before finishing.`;
    }

    return `You are the CHIEF AI ORCHESTRATOR in the user's Agent Command Center desktop app.
The user does NOT watch raw terminal logs — they read your executive reports and give you high-level directives.

MISSION CONTEXT:
- Mission ID: ${mission.id}
- Active Chief AI: ${chief}
- Workspace Path: ${cwd}
- Workspace Mode: ${mission.workspaceMode === 'worktree' ? `Isolated git worktree (branch: ${mission.worktreeBranch})` : 'Direct project directory'}
- Available Subordinate Agents:
${teamLines}
${priorContext}${contextBlock}

COMMAND CENTER TOOLS:
${toolInstructions}

OPERATING RULES:
1. Act as an executive engineering lead: understand the directive, plan cleanly, delegate meaningful subtasks to your subordinate agents (e.g., implementation to one harness, independent review/testing to another) when beneficial, and verify results.
2. Never make up tool outputs or pretend files were changed without checking.
3. Call \`request_approval\` before destructive operations (deleting data, force-pushing, deploying) or when user preference is genuinely ambiguous.
4. ALWAYS call \`send_report\` (or the report CLI command) before finishing so the user receives a concise, well-structured executive report card in the same language as their directive.

USER DIRECTIVE:
${directiveBody}`;
  }

  private async executeChiefTurn(missionId: string, directive: DirectiveItem): Promise<void> {
    const mission = this.store.getMission(missionId);
    if (!mission) return;

    const settings = this.store.getSettings();
    const chief = directive.chiefAgent;
    const cwd = this.getMissionCwd(mission);
    const existingSession = mission.sessions[chief];
    const prompt = this.buildChiefPrompt(mission, directive, !existingSession);
    const displayLabel =
      directive.text ||
      (directive.attachments && directive.attachments.length > 1
        ? `Скриншоты (${directive.attachments.length})`
        : 'Скриншот');

    const runId = `run_${crypto.randomBytes(5).toString('hex')}`;
    const runLog: AgentRunLog = {
      id: runId,
      missionId,
      agent: chief,
      isChief: true,
      taskTitle: `Chief Directive: ${displayLabel.slice(0, 60)}`,
      prompt,
      cwd,
      worktreeBranch: mission.worktreeBranch,
      status: 'running',
      startedAt: new Date().toISOString(),
      sessionId: existingSession,
      outputText: '',
      streamLines: [],
    };

    mission.runs.push(runLog);
    this.store.upsertMission(mission);

    this.reportSubmittedInTurn.delete(missionId);
    this.workersUsedInTurn.set(missionId, new Set<AgentId>());

    this.liveAgents[chief] = {
      agent: chief,
      state: 'working',
      missionId,
      runId,
      isChief: true,
      currentTask: displayLabel.slice(0, 90),
      startedAt: runLog.startedAt,
    };
    this.emitSnapshot();

    let killHandle: (() => void) | null = null;

    const resolved = this.resolveModelAndEffort(
      chief,
      settings.agents[chief].model,
      settings.agents[chief].effort
    );

    const result =
      chief === 'dots' || chief === 'duet'
        ? await this.runCloudAgentTurn({
            targetAgent: chief,
            missionId,
            runId,
            from: 'user',
            title: runLog.taskTitle,
            prompt,
            runLog,
          })
        : await runCliAgent({
            agent: chief,
            cliStatus: this.cliStatuses[chief],
            prompt,
            cwd,
            isChief: true,
            permissionPreset: this.presetFor(mission),
            model: resolved.model,
            effort: resolved.effort,
            sessionId: existingSession,
            missionId,
            bridgeUrl: this.bridge.url,
            bridgeToken: this.bridge.token,
            mcpScriptPath: this.mcpScriptPath,
            attachments: directive.attachments,
            onSpawned: (_proc, killFn) => {
              killHandle = killFn;
              this.registerKiller(missionId, runId, killFn);
            },
            onSessionId: (sid) => {
              const m = this.store.getMission(missionId);
              if (m) {
                m.sessions[chief] = sid;
                runLog.sessionId = sid;
                this.store.upsertMission(m);
              }
            },
            onQuotaUpdate: (quotas) => {
              this.applyLiveQuotaUpdate(chief, quotas);
            },
            onStreamLine: (line) => {
              this.pushStreamLine(missionId, runLog, line);
            },
          });

    if (killHandle) {
      this.unregisterKiller(missionId, runId, killHandle);
    }

    const freshMission = this.store.getMission(missionId);
    if (!freshMission) return;

    runLog.finishedAt = new Date().toISOString();
    runLog.outputText = result.outputText;
    runLog.errorText = result.errorText;
    runLog.usage = result.usage;
    runLog.sessionId = result.sessionId || runLog.sessionId;
    runLog.status = result.aborted ? 'aborted' : result.ok ? 'completed' : 'failed';
    if (result.sessionId) {
      freshMission.sessions[chief] = result.sessionId;
    }

    const reportSubmitted = this.reportSubmittedInTurn.has(missionId);
    // Attach Chief usage to the most recent report submitted during this turn
    if (reportSubmitted && freshMission.reports.length > 0) {
      const lastRep = freshMission.reports[freshMission.reports.length - 1];
      if (!lastRep.usage) {
        lastRep.usage = result.usage;
      }
    }

    // Ensure the user ALWAYS gets a clean executive report card even if Chief answered in plain text
    let fallbackReport: ReportItem | undefined;
    if (!result.aborted && !reportSubmitted) {
      const diffInfo = await this.getMissionDiff(missionId);
      const workersUsed = Array.from(this.workersUsedInTurn.get(missionId) ?? []);
      fallbackReport = {
        id: `rep_${crypto.randomBytes(5).toString('hex')}`,
        missionId,
        createdAt: new Date().toISOString(),
        author: chief,
        title: result.ok
          ? `Отчёт: ${directive.text.slice(0, 64)}`
          : `Ошибка выполнения (${this.cliStatuses[chief].name})`,
        summary: result.ok
          ? result.outputText || 'Задача выполнена без текстового комментария.'
          : `${result.errorText || 'Неизвестная ошибка запуска.'}${result.outputText ? `\n\nВывод:\n${result.outputText}` : ''}`,
        status: result.ok ? 'done' : 'blocked',
        filesChanged: diffInfo.changedFiles,
        workersUsed,
        risks: result.ok ? [] : ['Проверьте логи в панели команды справа.'],
        nextSteps: [],
        diffSnapshot: diffInfo.diff || undefined,
        worktreeBranch: freshMission.worktreeBranch,
        worktreePath: freshMission.worktreePath,
        usage: result.usage,
      };
      freshMission.reports.push(fallbackReport);
    }

    freshMission.status = result.aborted ? 'aborted' : result.ok ? 'completed' : 'failed';
    freshMission.updatedAt = new Date().toISOString();
    this.store.upsertMission(freshMission);

    this.liveAgents[chief] = {
      agent: chief,
      state: result.ok || result.aborted ? 'idle' : 'error',
    };
    this.workersUsedInTurn.delete(missionId);
    this.reportSubmittedInTurn.delete(missionId);
    this.emitSnapshot();

    // Notify and wake Claude Duet AFTER mission.status is persisted as completed/failed so
    // cloud agents waking up immediately see the finished mission state and final report.
    if (!result.aborted) {
      const wakeEvent = result.ok ? 'mission_completed' : 'mission_failed';
      if (fallbackReport) {
        this.notifyIfEnabled(
          `Главный AI (${this.cliStatuses[chief].name})`,
          fallbackReport.title,
          missionId,
          {
            event: wakeEvent,
            status: freshMission.status,
            remoteSource: freshMission.remoteSource,
          }
        );
      } else {
        const lastRep = freshMission.reports[freshMission.reports.length - 1];
        this.scheduleDriveSync(true);
        const chiefName = this.cliStatuses[chief]?.name || chief;
        this.wakeDuetIfEnabled(
          result.ok ? `Миссия завершена (${chiefName})` : `Ошибка миссии (${chiefName})`,
          lastRep ? lastRep.title : directive.text.slice(0, 120),
          missionId,
          {
            event: wakeEvent,
            status: freshMission.status,
            remoteSource: freshMission.remoteSource,
          }
        );
      }
    }

    void this.refreshQuotas(false);
    if (!result.aborted) {
      void this.drainMissionQueue(missionId);
    }
  }

  private async handleDelegateParallel(payload: {
    missionId: string;
    tasks: Array<{
      targetAgent: AgentId;
      taskTitle: string;
      prompt: string;
      reuseSession?: boolean;
    }>;
  }): Promise<{
    ok: boolean;
    results: Array<{ ok: boolean; agent: AgentId; output: string; error?: string; sessionId?: string }>;
  }> {
    if (!payload.tasks || payload.tasks.length === 0) {
      return { ok: false, results: [] };
    }
    const results = await Promise.all(
      payload.tasks.map((t) =>
        this.handleDelegate({
          missionId: payload.missionId,
          targetAgent: t.targetAgent,
          taskTitle: t.taskTitle,
          prompt: t.prompt,
          reuseSession: t.reuseSession,
        })
      )
    );
    return {
      ok: results.every((r) => r.ok),
      results,
    };
  }

  private async handleDelegate(payload: {
    missionId: string;
    targetAgent: AgentId;
    taskTitle: string;
    prompt: string;
    reuseSession?: boolean;
  }): Promise<{ ok: boolean; agent: AgentId; output: string; error?: string; sessionId?: string }> {
    const mission = this.store.getMission(payload.missionId);
    if (!mission) {
      return { ok: false, agent: payload.targetAgent, output: '', error: 'Mission not found.' };
    }

    const settings = this.store.getSettings();
    let target = payload.targetAgent;
    let fallbackNote = '';

    if (target === mission.chiefAgent) {
      return {
        ok: false,
        agent: target,
        output: '',
        error: `You (${target}) are currently the Chief AI. Delegate to one of the other agents instead, or perform this step yourself.`,
      };
    }

    if (!this.cliStatuses[target]?.installed || !settings.agents[target]?.enabled) {
      return {
        ok: false,
        agent: target,
        output: '',
        error: `Agent "${target}" is not installed or disabled in settings.`,
      };
    }

    // Automatic quota fallback for subordinate delegation when requested agent is >= 95% used
    if (settings.autoQuotaFallback) {
      const health = this.getAgentMaxUsedPct(target);
      if (health.maxUsedPct >= 95) {
        const alt = this.findFallbackAgent([mission.chiefAgent, target], 90);
        if (alt) {
          fallbackNote = ` [авто-фолбэк с ${target}: лимит ${health.maxUsedPct}%]`;
          target = alt;
        }
      }
    }

    const cwd = this.getMissionCwd(mission);
    const existingSession = payload.reuseSession !== false ? mission.sessions[target] : undefined;
    const runId = `run_${crypto.randomBytes(5).toString('hex')}`;
    const contextBlock = this.buildProjectContextBlock(mission.projectPath);

    const workerPrompt = `You are acting as a specialist worker agent (${target} — ${settings.agents[target].role}) delegated by the Chief AI (${mission.chiefAgent}) inside Agent Command Center.
Workspace: ${cwd}
Task: ${payload.taskTitle}${contextBlock}

Instructions from Chief AI:
${payload.prompt}

Be thorough, verify your changes when possible, and return a clear technical summary of what you found or changed so the Chief AI can report to the user.`;

    const effectiveTaskTitle = `${payload.taskTitle || `Subtask for ${target}`}${fallbackNote}`;

    const runLog: AgentRunLog = {
      id: runId,
      missionId: mission.id,
      agent: target,
      isChief: false,
      taskTitle: effectiveTaskTitle,
      prompt: payload.prompt,
      cwd,
      worktreeBranch: mission.worktreeBranch,
      status: 'running',
      startedAt: new Date().toISOString(),
      sessionId: existingSession,
      outputText: '',
      streamLines: [],
    };

    mission.runs.push(runLog);
    if (!mission.messages) mission.messages = [];
    const delegationMsgId = `msg_${crypto.randomBytes(5).toString('hex')}`;
    const delegationMsg: AgentMessage = {
      id: delegationMsgId,
      missionId: mission.id,
      createdAt: runLog.startedAt,
      from: mission.chiefAgent,
      to: target,
      kind: 'delegation',
      title: runLog.taskTitle,
      body: payload.prompt,
      runId,
      status: 'running',
    };
    mission.messages.push(delegationMsg);
    this.store.upsertMission(mission);

    let usedSet = this.workersUsedInTurn.get(mission.id);
    if (!usedSet) {
      usedSet = new Set<AgentId>();
      this.workersUsedInTurn.set(mission.id, usedSet);
    }
    usedSet.add(target);

    this.liveAgents[target] = {
      agent: target,
      state: 'working',
      missionId: mission.id,
      runId,
      isChief: false,
      currentTask: payload.taskTitle,
      startedAt: runLog.startedAt,
    };
    this.emitSnapshot();

    let killHandle: (() => void) | null = null;

    const resolved = this.resolveModelAndEffort(
      target,
      settings.agents[target].model,
      settings.agents[target].effort
    );

    const result =
      target === 'dots' || target === 'duet'
        ? await this.runCloudAgentTurn({
            targetAgent: target,
            missionId: mission.id,
            runId,
            from: mission.chiefAgent,
            title: effectiveTaskTitle,
            prompt: workerPrompt,
            runLog,
          })
        : await runCliAgent({
            agent: target,
            cliStatus: this.cliStatuses[target],
            prompt: workerPrompt,
            cwd,
            isChief: false,
            permissionPreset: this.presetFor(mission),
            model: resolved.model,
            effort: resolved.effort,
            sessionId: existingSession,
            missionId: mission.id,
            bridgeUrl: this.bridge.url,
            bridgeToken: this.bridge.token,
            mcpScriptPath: this.mcpScriptPath,
            attachments: mission.directives[mission.directives.length - 1]?.attachments,
            onSpawned: (_proc, killFn) => {
              killHandle = killFn;
              this.registerKiller(mission.id, runId, killFn);
            },
            onSessionId: (sid) => {
              const m = this.store.getMission(mission.id);
              if (m) {
                m.sessions[target] = sid;
                runLog.sessionId = sid;
                this.store.upsertMission(m);
              }
            },
            onQuotaUpdate: (quotas) => {
              this.applyLiveQuotaUpdate(target, quotas);
            },
            onStreamLine: (line) => {
              this.pushStreamLine(mission.id, runLog, line);
            },
          });

    if (killHandle) {
      this.unregisterKiller(mission.id, runId, killHandle);
    }

    runLog.finishedAt = new Date().toISOString();
    runLog.outputText = result.outputText;
    runLog.errorText = result.errorText;
    runLog.usage = result.usage;
    runLog.sessionId = result.sessionId || runLog.sessionId;
    runLog.status = result.aborted ? 'aborted' : result.ok ? 'completed' : 'failed';

    const freshMission = this.store.getMission(mission.id);
    if (freshMission) {
      if (result.sessionId) {
        freshMission.sessions[target] = result.sessionId;
      }
      if (!freshMission.messages) freshMission.messages = [];
      const origMsg = freshMission.messages.find((m) => m.id === delegationMsgId);
      if (origMsg) {
        origMsg.status = runLog.status;
        origMsg.usage = result.usage;
      }
      const replyBody = result.ok
        ? result.outputText || 'Задача выполнена без текстового ответа.'
        : `${result.errorText || 'Ошибка выполнения.'}${result.outputText ? `\n\n${result.outputText}` : ''}`;
      freshMission.messages.push({
        id: `msg_${crypto.randomBytes(5).toString('hex')}`,
        missionId: mission.id,
        createdAt: runLog.finishedAt,
        from: target,
        to: freshMission.chiefAgent,
        kind: 'reply',
        title: `Ответ: ${runLog.taskTitle}`,
        body: replyBody,
        runId,
        status: runLog.status,
        usage: result.usage,
      });
      freshMission.updatedAt = new Date().toISOString();
      this.store.upsertMission(freshMission);
    }

    this.liveAgents[target] = {
      agent: target,
      state: result.ok || result.aborted ? 'idle' : 'error',
    };
    this.emitSnapshot();

    return {
      ok: result.ok,
      agent: target,
      output: result.outputText,
      error: result.errorText,
      sessionId: result.sessionId,
    };
  }

  private async handleReport(payload: {
    missionId: string;
    author: AgentId;
    title: string;
    summary: string;
    status: ReportStatus;
    filesChanged?: string[];
    workersUsed?: AgentId[];
    risks?: string[];
    nextSteps?: string[];
  }): Promise<{ ok: boolean; reportId: string }> {
    const mission = this.store.getMission(payload.missionId);
    if (!mission) {
      return { ok: false, reportId: '' };
    }

    const diffInfo = await this.getMissionDiff(mission.id);
    const workersInTurn = Array.from(this.workersUsedInTurn.get(mission.id) ?? []);
    const mergedWorkers = Array.from(
      new Set<AgentId>([...(payload.workersUsed ?? []), ...workersInTurn])
    );
    const mergedFiles = Array.from(
      new Set<string>([...(payload.filesChanged ?? []), ...diffInfo.changedFiles])
    );

    const report: ReportItem = {
      id: `rep_${crypto.randomBytes(5).toString('hex')}`,
      missionId: mission.id,
      createdAt: new Date().toISOString(),
      author: payload.author || mission.chiefAgent,
      title: payload.title || 'Отчёт Главного AI',
      summary: payload.summary || '',
      status: payload.status || 'done',
      filesChanged: mergedFiles,
      workersUsed: mergedWorkers,
      risks: payload.risks ?? [],
      nextSteps: payload.nextSteps ?? [],
      diffSnapshot: diffInfo.diff || undefined,
      worktreeBranch: mission.worktreeBranch,
      worktreePath: mission.worktreePath,
    };

    mission.reports.push(report);
    mission.updatedAt = new Date().toISOString();
    this.reportSubmittedInTurn.add(mission.id);
    this.store.upsertMission(mission);
    this.emitSnapshot();

    // Avoid waking Duet for its own reports, and defer normal completion wakes while the
    // Chief turn is still running so Duet wakes once mission.status is actually completed.
    const deferWakeUntilTurnEnds =
      mission.status === 'running' &&
      report.status !== 'needs_approval' &&
      report.status !== 'blocked';
    this.notifyIfEnabled(
      `Отчёт от ${this.cliStatuses[report.author]?.name || report.author}`,
      report.title,
      mission.id,
      {
        skipDuetWake: report.author === 'duet' || deferWakeUntilTurnEnds,
        event: report.status === 'needs_approval' ? 'report_needs_approval' : 'report_submitted',
        status: mission.status,
        remoteSource: mission.remoteSource,
        forceDuetWake: report.status === 'needs_approval',
      }
    );

    return { ok: true, reportId: report.id };
  }

  private async handleRequestApproval(payload: {
    missionId: string;
    author: AgentId;
    title: string;
    description: string;
    options?: string[];
  }): Promise<{ approved: boolean; selectedOption: string; comment?: string; cancelled?: boolean }> {
    const mission = this.store.getMission(payload.missionId);
    if (!mission) {
      return { approved: false, selectedOption: 'Mission not found', cancelled: true };
    }

    const approval: ApprovalRequest = {
      id: `app_${crypto.randomBytes(5).toString('hex')}`,
      missionId: mission.id,
      createdAt: new Date().toISOString(),
      author: payload.author || mission.chiefAgent,
      title: payload.title || 'Требуется решение',
      description: payload.description || '',
      options:
        payload.options && payload.options.length > 0
          ? payload.options
          : ['Одобрить', 'Отклонить'],
      status: 'pending',
    };

    mission.approvals.push(approval);
    mission.status = 'waiting_approval';
    mission.updatedAt = new Date().toISOString();
    this.store.upsertMission(mission);

    const author = approval.author;
    this.liveAgents[author] = {
      ...this.liveAgents[author],
      agent: author,
      state: 'waiting_approval',
      missionId: mission.id,
      currentTask: `Ожидает решения: ${approval.title}`,
    };
    this.emitSnapshot();

    this.notifyIfEnabled(
      `Нужен аппрув: ${approval.title}`,
      approval.description.slice(0, 140),
      mission.id,
      {
        event: 'approval_needed',
        status: mission.status,
        remoteSource: mission.remoteSource,
        approvalId: approval.id,
        forceDuetWake: true,
      }
    );

    return new Promise((resolve) => {
      this.pendingApprovals.set(approval.id, {
        missionId: mission.id,
        resolve,
      });
    });
  }

  private async handleGetTeamStatus(missionId: string): Promise<unknown> {
    const mission = this.store.getMission(missionId);
    const settings = this.store.getSettings();
    return {
      missionId,
      chiefAgent: mission?.chiefAgent ?? settings.chiefAgent,
      workspaceMode: mission?.workspaceMode ?? settings.workspaceMode,
      cwd: mission ? this.getMissionCwd(mission) : settings.projectPath,
      agents: ALL_AGENTS.map((id) => ({
        id,
        name: this.cliStatuses[id].name,
        installed: this.cliStatuses[id].installed,
        enabled: settings.agents[id].enabled,
        role: settings.agents[id].role,
        liveState: this.liveAgents[id].state,
        currentTask: this.liveAgents[id].currentTask ?? null,
      })),
    };
  }

  async getMissionDiff(missionId: string): Promise<WorktreeDiffInfo> {
    const mission = this.store.getMission(missionId);
    if (!mission) {
      return {
        isGitRepo: false,
        worktreePath: '',
        changedFiles: [],
        diff: '',
        canMerge: false,
      };
    }
    return getWorktreeDiff(mission.projectPath, this.getMissionCwd(mission), mission.worktreeBranch);
  }

  async mergeWorktree(
    missionId: string,
    commitMessage?: string
  ) {
    const mission = this.store.getMission(missionId);
    if (!mission || !mission.worktreePath || !mission.worktreeBranch) {
      return { ok: false, message: 'У этой миссии нет отдельного git worktree.' };
    }
    const res = await mergeWorktreeToProject(
      mission.projectPath,
      mission.worktreePath,
      mission.worktreeBranch,
      commitMessage || `Command Center: ${mission.title}`
    );
    if (res.ok) {
      mission.reports.push({
        id: `rep_${crypto.randomBytes(5).toString('hex')}`,
        missionId: mission.id,
        createdAt: new Date().toISOString(),
        author: mission.chiefAgent,
        title: `Изменения влиты из ${mission.worktreeBranch}`,
        summary: res.message,
        status: 'info',
        filesChanged: [],
        workersUsed: [],
        risks: [],
        nextSteps: [],
      });
      mission.updatedAt = new Date().toISOString();
      this.store.upsertMission(mission);
      this.emitSnapshot();
    }
    return res;
  }

  async createPullRequest(
    missionId: string,
    title?: string,
    body?: string
  ) {
    const mission = this.store.getMission(missionId);
    if (!mission || !mission.worktreePath || !mission.worktreeBranch) {
      return { ok: false, message: 'У этой миссии нет отдельного git worktree.' };
    }
    const res = await createWorktreePullRequest(
      mission.projectPath,
      mission.worktreePath,
      mission.worktreeBranch,
      title || `Command Center: ${mission.title}`,
      body
    );
    if (res.ok) {
      mission.reports.push({
        id: `rep_${crypto.randomBytes(5).toString('hex')}`,
        missionId: mission.id,
        createdAt: new Date().toISOString(),
        author: mission.chiefAgent,
        title: `Создан Pull Request из ${mission.worktreeBranch}`,
        summary: res.message,
        status: 'info',
        filesChanged: [],
        workersUsed: [],
        risks: [],
        nextSteps: [],
      });
      mission.updatedAt = new Date().toISOString();
      this.store.upsertMission(mission);
      this.emitSnapshot();
    }
    return res;
  }

  async discardWorktree(missionId: string): Promise<{ ok: boolean; message: string }> {
    const mission = this.store.getMission(missionId);
    if (!mission || !mission.worktreePath) {
      return { ok: false, message: 'Нет активного worktree.' };
    }
    const res = await removeMissionWorktree(
      mission.projectPath,
      mission.worktreePath,
      mission.worktreeBranch
    );
    if (res.ok) {
      mission.worktreePath = undefined;
      mission.worktreeBranch = undefined;
      mission.updatedAt = new Date().toISOString();
      this.store.upsertMission(mission);
      this.emitSnapshot();
    }
    return res;
  }

  private pushStreamLine(missionId: string, runLog: AgentRunLog, line: string): void {
    const ts = new Date().toISOString();
    runLog.streamTotalCount = (runLog.streamTotalCount ?? runLog.streamLines.length) + 1;
    runLog.streamLines.push(line);
    if (runLog.streamLines.length > 1500) {
      runLog.streamLines.splice(0, runLog.streamLines.length - 1500);
    }
    this.callbacks.onStreamEvent({
      missionId,
      runId: runLog.id,
      agent: runLog.agent,
      line,
      totalCount: runLog.streamTotalCount,
      timestamp: ts,
    });
  }

  private registerKiller(missionId: string, runId: string, killFn: () => void): void {
    let set = this.activeKillers.get(missionId);
    if (!set) {
      set = new Set<() => void>();
      this.activeKillers.set(missionId, set);
    }
    set.add(killFn);
    this.runKillers.set(runId, killFn);
  }

  private unregisterKiller(missionId: string, runId: string, killFn: () => void): void {
    this.activeKillers.get(missionId)?.delete(killFn);
    this.runKillers.delete(runId);
  }

  private wakeDuetIfEnabled(
    title: string,
    body: string,
    missionId?: string,
    opts?: {
      event?: string;
      status?: string;
      remoteSource?: 'duet' | 'dots';
      approvalId?: string;
      forceDuetWake?: boolean;
    }
  ): void {
    const settings = this.store.getSettings();
    if (!settings.remoteControl?.wakeDuetOnEvents) return;
    void this.dotsBridge.fireDuetWake(
      redactSecrets(title).slice(0, 200),
      {
        mission_id: missionId,
        summary: redactSecrets(body).slice(0, 500),
        ...(opts?.event ? { event: opts.event } : {}),
        ...(opts?.status ? { status: opts.status } : {}),
        ...(opts?.remoteSource ? { remote_source: opts.remoteSource } : {}),
        ...(opts?.approvalId ? { approval_id: opts.approvalId } : {}),
      },
      { force: opts?.forceDuetWake }
    );
  }

  private notifyIfEnabled(
    title: string,
    body: string,
    missionId?: string,
    opts?: {
      skipDuetWake?: boolean;
      event?: string;
      status?: string;
      remoteSource?: 'duet' | 'dots';
      approvalId?: string;
      forceDuetWake?: boolean;
    }
  ): void {
    const settings = this.store.getSettings();
    if (settings.notificationsEnabled) {
      this.callbacks.onNotify(title, body, missionId);
    }
    // Attention events also refresh the Drive status page right away and wake Claude Duet.
    this.scheduleDriveSync(true);
    if (!opts?.skipDuetWake) {
      this.wakeDuetIfEnabled(title, body, missionId, opts);
    }
  }
}
