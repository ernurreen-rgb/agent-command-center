import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AgentId, AppSettings, Mission, ProjectContext, QuotaBucket } from './types';
import { DEFAULT_DOTS_SYSTEM_PROMPT, DEFAULT_DUET_SYSTEM_PROMPT } from './cloudPrompts';
import { isLegacyDefaultPrompt } from './cloudMcp';

/**
 * A saved prompt that is byte-for-byte an earlier built-in default was never customized:
 * upgrade it to the current default (otherwise the old copy hides tools added later).
 */
function migrateCloudPrompts(dotsBridge: AppSettings['dotsBridge']): AppSettings['dotsBridge'] {
  return {
    ...dotsBridge,
    systemPrompt: isLegacyDefaultPrompt('dots', dotsBridge.systemPrompt)
      ? DEFAULT_DOTS_SYSTEM_PROMPT
      : dotsBridge.systemPrompt,
    duetSystemPrompt: isLegacyDefaultPrompt('duet', dotsBridge.duetSystemPrompt)
      ? DEFAULT_DUET_SYSTEM_PROMPT
      : dotsBridge.duetSystemPrompt,
  };
}

export interface PersistedData {
  version: 1;
  settings: AppSettings;
  missions: Mission[];
  cachedQuotas?: Partial<Record<AgentId, QuotaBucket[]>>;
  projectContexts?: Record<string, ProjectContext>;
}

export function normalizeProjectKey(projectPath: string): string {
  if (!projectPath) return '';
  const cleaned = path.resolve(projectPath).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function getDefaultSettings(): AppSettings {
  const defaultProject = os.homedir();

  return {
    projectPath: defaultProject,
    missionMode: 'chief',
    pipeline: { workerAgent: 'dots', reviewerAgent: 'antigravity' },
    chiefAgent: 'claude',
    workspaceMode: 'worktree',
    permissionPreset: 'standard',
    notificationsEnabled: true,
    minimizeToTray: true,
    launchAtLogin: false,
    theme: 'light',
    uiZoom: 100,
    quotaWarningThreshold: 90,
    autoQuotaFallback: true,
    dotsBridge: {
      enabled: false,
      port: 47821,
      requireOAuth: true,
      publicUrl: '',
      ngrokDomain: '',
      systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
      duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
      duetWebhookUrl: '',
      duetWebhookToken: '',
    },
    driveSync: {
      agentLogsEnabled: true,
      agentLogsPath: '',
      enabled: false,
      rootPath: '',
      inboxPollSeconds: 30,
      fullJournal: true,
    },
    remoteControl: {
      readonlyProjectRoots: [],
      paused: false,
      requireDesktopConfirm: false,
      maxPreset: 'standard',
      wakeDuetOnEvents: true,
    },
    agents: {
      claude: {
        enabled: true,
        role: 'Lead Engineer (implementation, refactoring, architecture)',
        model: '',
      },
      codex: {
        enabled: true,
        role: 'Reviewer & QA Engineer (code review, edge cases, tests)',
        model: '',
      },
      antigravity: {
        enabled: true,
        role: 'Architect & Full-Stack Specialist (planning, UI, diagnostics)',
        model: '',
      },
      dots: {
        enabled: false,
        role: 'Cloud Always-On Agent (deep web research, GitHub/PR workflows, async tasks via OpenAI Dots MCP)',
        model: '',
      },
      duet: {
        enabled: false,
        role: 'Cloud Proactive Agent (workspace research, analysis, browser & async workflows via Claude Duet MCP)',
        model: '',
      },
    },
    customPaths: {},
  };
}

export class StateStore {
  private readonly filePath: string;
  private data: PersistedData;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'command-center-state.json');
    this.data = this.load();
  }

  private load(): PersistedData {
    const defaults: PersistedData = {
      version: 1,
      settings: getDefaultSettings(),
      missions: [],
    };

    if (!fs.existsSync(this.filePath)) {
      return defaults;
    }

    const hydrate = (raw: string): PersistedData => {
      const parsed = JSON.parse(raw) as Partial<PersistedData>;
      const mergedSettings: AppSettings = {
        ...defaults.settings,
        ...(parsed.settings ?? {}),
        missionMode: parsed.settings?.missionMode === 'pipeline' ? 'pipeline' : 'chief',
        pipeline: { ...defaults.settings.pipeline, ...parsed.settings?.pipeline },
        dotsBridge: migrateCloudPrompts({
          ...defaults.settings.dotsBridge,
          ...(parsed.settings?.dotsBridge ?? {}),
        }),
        driveSync: {
          ...defaults.settings.driveSync,
          ...(parsed.settings?.driveSync ?? {}),
        },
        remoteControl: {
          ...defaults.settings.remoteControl,
          ...(parsed.settings?.remoteControl ?? {}),
        },
        agents: {
          claude: {
            ...defaults.settings.agents.claude,
            ...(parsed.settings?.agents?.claude ?? {}),
          },
          codex: {
            ...defaults.settings.agents.codex,
            ...(parsed.settings?.agents?.codex ?? {}),
          },
          antigravity: {
            ...defaults.settings.agents.antigravity,
            ...(parsed.settings?.agents?.antigravity ?? {}),
          },
          dots: {
            ...defaults.settings.agents.dots,
            ...(parsed.settings?.agents?.dots ?? {}),
          },
          duet: {
            ...defaults.settings.agents.duet,
            ...(parsed.settings?.agents?.duet ?? {}),
          },
        },
        customPaths: {
          ...(parsed.settings?.customPaths ?? {}),
        },
      };

      // Any mission left in "running" or "waiting_approval" after an abrupt shutdown
      // should recover cleanly so the UI never looks stuck forever.
      const missions = (parsed.missions ?? []).map((m) => {
        const hadPending = m.status === 'running' || m.status === 'waiting_approval';
        const mode = m.missionMode === 'pipeline' ? 'pipeline' : 'chief';
        // Only an explicit final decision can close this gate. It has no in-process waiter.
        const gate = mode === 'pipeline' && m.status === 'waiting_approval' &&
          m.pipeline?.stage === 'duet_acceptance' && m.approvals?.find((a) =>
            a.id === m.pipeline?.approvalId && a.kind === 'pipeline_acceptance' && a.status === 'pending');
        const interrupted = mode === 'pipeline' && hadPending && !gate;
        return {
          ...m,
          missionMode: mode as Mission['missionMode'],
          pipeline: mode === 'pipeline' ? {
            ...mergedSettings.pipeline,
            stage: 'ready' as const,
            ...m.pipeline,
            ...(interrupted ? { stage: 'aborted' as const, detail: 'Выполнение прервано перезапуском ACC.' } : {}),
          } : undefined,
          status: gate ? 'waiting_approval' as const : interrupted ? 'aborted' as const : hadPending ? 'idle' as const : m.status,
          approvals: (m.approvals ?? []).map((a) =>
            a.status === 'pending' && a !== gate ? { ...a, status: 'cancelled' as const } : a
          ),
          messages: (m.messages ?? []).map((msg) =>
            msg.status === 'running' ? { ...msg, status: 'aborted' as const } : msg
          ),
          runs: (m.runs ?? []).map((r) =>
            r.status === 'running'
              ? {
                  ...r,
                  status: 'aborted' as const,
                  finishedAt: r.finishedAt ?? new Date().toISOString(),
                  errorText: r.errorText ?? 'Interrupted by app restart',
                }
              : r
          ),
        };
      });

      return {
        version: 1,
        settings: mergedSettings,
        missions,
        cachedQuotas: parsed.cachedQuotas ?? {},
        projectContexts: parsed.projectContexts ?? {},
      };
    };

    try {
      return hydrate(fs.readFileSync(this.filePath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      // Preserve unreadable file as a backup and try loading the last good .bak before resetting
      try {
        const corruptPath = `${this.filePath}.corrupt-${Date.now()}`;
        fs.copyFileSync(this.filePath, corruptPath);
      } catch {
        // ignore
      }
      const bakPath = `${this.filePath}.bak`;
      if (fs.existsSync(bakPath)) {
        try {
          const bakRaw = fs.readFileSync(bakPath, 'utf8').replace(/^\uFEFF/, '');
          return hydrate(bakRaw);
        } catch {
          // fall through to defaults
        }
      }
      return defaults;
    }
  }

  getSettings(): AppSettings {
    return this.data.settings;
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    this.data.settings = {
      ...this.data.settings,
      ...patch,
      pipeline: { ...this.data.settings.pipeline, ...patch.pipeline },
      dotsBridge: patch.dotsBridge
        ? { ...this.data.settings.dotsBridge, ...patch.dotsBridge }
        : this.data.settings.dotsBridge,
      driveSync: patch.driveSync
        ? { ...this.data.settings.driveSync, ...patch.driveSync }
        : this.data.settings.driveSync,
      remoteControl: patch.remoteControl
        ? { ...this.data.settings.remoteControl, ...patch.remoteControl }
        : this.data.settings.remoteControl,
      agents: patch.agents
        ? {
            claude: { ...this.data.settings.agents.claude, ...patch.agents.claude },
            codex: { ...this.data.settings.agents.codex, ...patch.agents.codex },
            antigravity: {
              ...this.data.settings.agents.antigravity,
              ...patch.agents.antigravity,
            },
            dots: {
              ...this.data.settings.agents.dots,
              ...patch.agents.dots,
            },
            duet: {
              ...this.data.settings.agents.duet,
              ...patch.agents.duet,
            },
          }
        : this.data.settings.agents,
      customPaths: patch.customPaths
        ? { ...this.data.settings.customPaths, ...patch.customPaths }
        : this.data.settings.customPaths,
    };
    this.scheduleSave();
    return this.data.settings;
  }

  getCachedQuotas(): Partial<Record<AgentId, QuotaBucket[]>> {
    return this.data.cachedQuotas ?? {};
  }

  setCachedQuotas(agent: AgentId, quotas: QuotaBucket[]): void {
    if (!this.data.cachedQuotas) this.data.cachedQuotas = {};
    this.data.cachedQuotas[agent] = quotas;
    this.scheduleSave();
  }

  getProjectContexts(): Record<string, ProjectContext> {
    return this.data.projectContexts ?? {};
  }

  getProjectContext(projectPath: string): ProjectContext | undefined {
    const key = normalizeProjectKey(projectPath);
    if (!key || !this.data.projectContexts) return undefined;
    return this.data.projectContexts[key];
  }

  updateProjectContext(
    projectPath: string,
    patch: { instructions?: string; memory?: string }
  ): ProjectContext {
    const key = normalizeProjectKey(projectPath);
    if (!this.data.projectContexts) this.data.projectContexts = {};
    const existing = this.data.projectContexts[key] ?? {
      instructions: '',
      memory: '',
      updatedAt: new Date().toISOString(),
    };
    const next: ProjectContext = {
      instructions: patch.instructions !== undefined ? patch.instructions : existing.instructions,
      memory: patch.memory !== undefined ? patch.memory : existing.memory,
      updatedAt: new Date().toISOString(),
    };
    this.data.projectContexts[key] = next;
    this.scheduleSave();
    return next;
  }

  getMissions(): Mission[] {
    return this.data.missions;
  }

  getMission(id: string): Mission | undefined {
    return this.data.missions.find((m) => m.id === id);
  }

  upsertMission(mission: Mission): void {
    const idx = this.data.missions.findIndex((m) => m.id === mission.id);
    if (idx === -1) {
      this.data.missions.unshift(mission);
    } else {
      this.data.missions[idx] = mission;
    }
    this.scheduleSave();
  }

  deleteMission(id: string): boolean {
    const before = this.data.missions.length;
    this.data.missions = this.data.missions.filter((m) => m.id !== id);
    if (this.data.missions.length !== before) {
      this.scheduleSave();
      return true;
    }
    return false;
  }

  flushSync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      const tmp = `${this.filePath}.tmp`;
      const bak = `${this.filePath}.bak`;
      if (fs.existsSync(this.filePath)) {
        try {
          fs.copyFileSync(this.filePath, bak);
        } catch {
          // ignore backup failure
        }
      }
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Ignore write race errors on shutdown
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSync();
    }, 150);
  }
}
