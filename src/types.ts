export type AgentId = 'claude' | 'codex' | 'antigravity' | 'dots' | 'duet';

import type { MissionMode, MissionPipeline, PipelineRoles } from '../electron/orchestrator/types';
export type { MissionMode, MissionPipeline, PipelineRoles, PipelineStage } from '../electron/orchestrator/types';

export type WorkspaceMode = 'worktree' | 'direct';

export type PermissionPreset = 'safe' | 'standard' | 'autonomous';

export type ThemeMode = 'light' | 'dark';

export type EffortLevel = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const EFFORT_OPTIONS: Array<{ id: EffortLevel; label: string }> = [
  { id: '', label: 'Авто' },
  { id: 'low', label: 'Низкий' },
  { id: 'medium', label: 'Средний' },
  { id: 'high', label: 'Высокий' },
  { id: 'xhigh', label: 'Сверхвысокий' },
  { id: 'max', label: 'Максимум' },
];

export type MissionStatus =
  | 'idle'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'aborted';

export type ReportStatus =
  | 'done'
  | 'in_progress'
  | 'needs_approval'
  | 'blocked'
  | 'info';

export interface ModelOption {
  id: string;
  label: string;
  effortSlugs?: Record<string, string>;
}

export interface QuotaBucket {
  group: string;
  label: string;
  percentRemaining: number;
  resetsAt?: string;
}

export interface AgentAuthQuota {
  agent: AgentId;
  checkedAt: string;
  loggedIn: boolean | null;
  authMethod?: string;
  account?: string;
  plan?: string;
  expiresAt?: string;
  error?: string;
  quotas: QuotaBucket[];
}

export interface CliStatus {
  id: AgentId;
  name: string;
  installed: boolean;
  version?: string;
  executablePath?: string;
  nodeScriptPath?: string;
  detail?: string;
}

export interface AgentRoleConfig {
  fallbackAgent?: AgentId;
  enabled: boolean;
  role: string;
  model?: string;
  effort?: EffortLevel;
}

export interface ProjectContext {
  instructions: string;
  memory: string;
  updatedAt: string;
}

export interface QueuedMessage {
  id: string;
  missionId: string;
  createdAt: string;
  text: string;
  target: 'chief' | AgentId;
  chiefAgent?: AgentId;
  attachments?: AttachmentItem[];
}

export interface DotsBridgeSettings {
  enabled: boolean;
  port: number;
  requireOAuth: boolean;
  publicUrl: string;
  ngrokDomain?: string;
  autoStartTunnel?: boolean;
  systemPrompt?: string;
  duetSystemPrompt?: string;
  duetWebhookUrl?: string;
  notifyOnMissionFinish?: boolean;
  duetWebhookToken?: string;
}

export interface DotsSubscriptionSummary {
  id: string;
  agent?: 'dots' | 'duet';
  eventName: string;
  channel: string;
  createdAt: string;
  refreshBefore?: string;
}

export interface DotsBridgeStatus {
  running: boolean;
  port: number;
  localUrl: string;
  publicUrl: string;
  statusPanelUrl: string;
  mcpEndpointUrl: string;
  duetEndpointUrl: string;
  tunnelActive: boolean;
  tunnelProvider?: 'ngrok' | 'cloudflared' | 'ssh' | 'custom';
  tunnelAvailable: { ngrok: boolean; cloudflared: boolean; ssh?: boolean };
  ngrokConfigured?: boolean;
  reconnecting?: boolean;
  tunnelError?: string;
  oauthClientsCount: number;
  activeTokensCount: number;
  dotsTokensCount: number;
  duetTokensCount: number;
  subscriptions: DotsSubscriptionSummary[];
  dotsSubscriptions: DotsSubscriptionSummary[];
  duetSubscriptions: DotsSubscriptionSummary[];
  pendingTasksCount: number;
  duetPendingTasksCount: number;
  /** Push transports, not evidence of OAuth login or agent availability. */
  duetWebhookConfigured?: boolean;
  dotsSseClientsCount?: number;
  duetSseClientsCount?: number;
  duetApiKeySet: boolean;
  duetApiKeyPreview?: string;
  lastActivityAt?: string;
  duetLastActivityAt?: string;
}

export interface DriveSyncSettings {
  agentLogsEnabled?: boolean;
  agentLogsPath?: string;
  /** Mirror shared memory, mission journal and status into a Google Drive for desktop folder. */
  enabled: boolean;
  /** Local path of the synced folder, e.g. G:\\My Drive\\ACC. Secrets never go here. */
  rootPath: string;
  /** How often agent inbox files are merged into shared memory. */
  inboxPollSeconds: number;
  /** Write full agent output into missions/<id>/feed.md (after redaction), not only summaries. */
  fullJournal: boolean;
}

export interface RemoteControlSettings {
  /** Exact folders explicitly shared in desktop Settings. Mission creation never grants access. */
  readonlyProjectRoots?: string[];
  readonlyProjectGrants?: { path: string; dev: string; ino: string; birth: string }[];
  /** Kill switch: refuse every run started from Claude Duet / OpenAI Dots. */
  paused: boolean;
  /** Ask at the desktop before a cloud-originated run starts. */
  requireDesktopConfirm: boolean;
  /** Strongest permission preset a cloud-originated run may use. */
  maxPreset: PermissionPreset;
  /** Fire the Duet wake-up webhook when an approval is needed or a mission finishes. */
  wakeDuetOnEvents: boolean;
}

export type MergeStage = 'queued'|'preflight'|'syncing'|'checking'|'reviewing'|'merging'|'merged'|'stopped'|'awaiting_merge_approval';
export type MergeStop = 'interrupted'|'remote_paused'|'user_paused'|'pr_ineligible'|'head_changed'|'main_changed'|'merge_conflict'|
  'sync_error'|'ci_failed'|'ci_timeout'|'ci_unavailable'|'changes_requested'|'review_inconclusive'|'review_error'|
  'merge_gate_off'|'merge_policy_unavailable'|'merge_error'|'merge_unverified'|'storage_error';
export interface MergeQueueItem {
  id:string; prNumber:number; source:'desktop'|'duet'; stage:MergeStage; expectedHead?:string; syncedMainSha?:string;
  ci?:'pending'|'green'|'failed'|'unavailable'; review?:{verdict:'approved'|'changes_requested'|'inconclusive';head:string;openFindings:number};
  stopReason?:MergeStop; checks?:string[]; mergeCommitSha?:string; mergedAt?:string;
}
export interface MergeQueueView {
  allowMergeToMain:boolean; activePr:number|null; running:boolean; items:Omit<MergeQueueItem,'id'>[];
}

export interface AppSettings {
  mergeQueue?: {allowMergeToMain:boolean};
  prBoard?: {enabled:boolean;ownerSession?:string};
  missionMode: MissionMode;
  pipeline: PipelineRoles;
  projectPath: string;
  chiefAgent: AgentId;
  workspaceMode: WorkspaceMode;
  permissionPreset: PermissionPreset;
  notificationsEnabled: boolean;
  minimizeToTray: boolean;
  launchAtLogin: boolean;
  selfUpdateWhenIdle?:boolean;
  theme: ThemeMode;
  uiZoom: number;
  quotaWarningThreshold: number;
  autoQuotaFallback: boolean;
  prAutoSync?: boolean;
  dotsBridge: DotsBridgeSettings;
  driveSync: DriveSyncSettings;
  remoteControl: RemoteControlSettings;
  agents: Record<AgentId, AgentRoleConfig>;
  customPaths: Partial<Record<AgentId, string>>;
}

export interface UsageMetrics {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  durationMs?: number;
}

export interface AttachmentItem {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface DirectiveItem {
  id: string;
  missionId: string;
  createdAt: string;
  text: string;
  chiefAgent: AgentId;
  targetAgent?: AgentId;
  isDirect?: boolean;
  workspaceMode: WorkspaceMode;
  attachments?: AttachmentItem[];
  /** Who sent it: the person at the desktop, or a cloud agent through the bridge. */
  source?: 'user' | 'duet' | 'dots';
}

export interface ReportItem {
  id: string;
  missionId: string;
  createdAt: string;
  author: AgentId;
  title: string;
  summary: string;
  status: ReportStatus;
  filesChanged: string[];
  workersUsed: AgentId[];
  risks: string[];
  nextSteps: string[];
  diffSnapshot?: string;
  worktreeBranch?: string;
  worktreePath?: string;
  usage?: UsageMetrics;
}

export interface ApprovalRequest {
  kind?: 'pipeline_acceptance';
  decidedBy?: 'user' | 'duet';
  id: string;
  missionId: string;
  createdAt: string;
  author: AgentId;
  title: string;
  description: string;
  options: string[];
  status: 'pending' | 'resolved' | 'cancelled';
  selectedOption?: string;
  userComment?: string;
  resolvedAt?: string;
}

export interface AgentMessage {
  id: string;
  missionId: string;
  createdAt: string;
  from: AgentId;
  to: AgentId | 'user';
  kind: 'delegation' | 'reply' | 'direct_reply';
  title: string;
  body: string;
  runId?: string;
  status?: 'running' | 'completed' | 'failed' | 'aborted';
  usage?: UsageMetrics;
}

export interface AgentRunLog {
  id: string;
  missionId: string;
  agent: AgentId;
  isChief: boolean;
  taskTitle: string;
  prompt: string;
  cwd: string;
  worktreeBranch?: string;
  status: 'running' | 'completed' | 'failed' | 'aborted';
  startedAt: string;
  finishedAt?: string;
  sessionId?: string;
  outputText: string;
  errorText?: string;
  streamLines: string[];
  streamTotalCount?: number;
  usage?: UsageMetrics;
}

export interface MissionWebhookDelivery {
  /** Local transition identity; never includes report or directive text. */
  id: string;
  at: string;
  event: string;
  status: MissionStatus;
  detail?: 'network_or_timeout' | 'http_response' | 'no_bound_subscription' | 'no_destination' | 'no_credential' | 'interrupted';
  outcome: 'pending' | 'unknown' | 'delivered' | 'failed' | 'rate_limited' | 'missing_token' | 'not_configured' | 'cancelled';
  channel?: 'webhook' | 'mcp_event';
  targetOrigin?: string;
  httpStatus?: number;
  attempts: number;
}

export interface Mission {
  webhookDeliveries?: MissionWebhookDelivery[];
  acceptanceCriteria?: string;
  maxReviewRounds?: number;
  /** Last normal sync push; lets the checked-out branch stay untouched across subsequent main updates. */
  prSyncProof?: {number:number;branch:string;localHead:string;lastPushed:string};
  /** Only written for a verified conflict on this mission's ACC-owned remote PR. */
  prSyncConflict?: { key:string; notified:boolean; dispatched:boolean; finished?:boolean };
  /** Absent only on records written before mission modes were introduced. */
  missionMode?: MissionMode;
  pipeline?: MissionPipeline;
  id: string;
  title: string;
  projectPath: string;
  chiefAgent: AgentId;
  workspaceMode: WorkspaceMode;
  status: MissionStatus;
  createdAt: string;
  updatedAt: string;
  pinned?: boolean;
  archived?: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  sessions: Partial<Record<AgentId, string>>;
  directives: DirectiveItem[];
  reports: ReportItem[];
  approvals: ApprovalRequest[];
  messages?: AgentMessage[];
  runs: AgentRunLog[];
  queue?: QueuedMessage[];
  /** Set while the latest instruction came from a cloud agent; caps the permission preset. */
  remoteSource?: 'duet' | 'dots';
}

export interface LiveAgentState {
  agent: AgentId;
  state: 'idle' | 'working' | 'waiting_approval' | 'error';
  missionId?: string;
  runId?: string;
  isChief?: boolean;
  currentTask?: string;
  startedAt?: string;
  errorAt?: string;
}

export interface WorktreeDiffInfo {
  isGitRepo: boolean;
  branch?: string;
  baseBranch?: string;
  worktreePath: string;
  changedFiles: string[];
  diff: string;
  canMerge: boolean;
  canCreatePr?: boolean;
  error?: string;
}

export interface WorktreeMergeResult {
  ok: boolean;
  message: string;
  targetBranch?: string;
  conflictFiles?: string[];
  dirtyFiles?: string[];
}

export interface WorktreePrResult {
  ok: boolean;
  message: string;
  url?: string;
}

export interface OrchestratorSnapshot {
  mergeQueue:MergeQueueView;
  settings: AppSettings;
  cliStatuses: Record<AgentId, CliStatus>;
  availableModels: Record<AgentId, ModelOption[]>;
  authQuotas: Record<AgentId, AgentAuthQuota>;
  missions: Mission[];
  liveAgents: Record<AgentId, LiveAgentState>;
  projectContexts: Record<string, ProjectContext>;
  dotsStatus: DotsBridgeStatus;
  activeDotsMissionIds?: string[];
  bridgePort: number;
  agyMcpConnected: boolean;
  driveSyncStatus?: {
    agentLogsDir?: string;
    agentLogsError?: string;
    enabled: boolean;
    rootPath: string;
    lastSyncAt?: string;
    lastError?: string;
  };
}

export interface StreamEvent {
  missionId: string;
  runId: string;
  agent: AgentId;
  line: string;
  totalCount?: number;
  timestamp: string;
}

export interface ContextSegment {
  id: string;
  label: string;
  tokens: number;
  percent: number;
  color: string;
  muted?: boolean;
}

export interface ContextDetailItem {
  name: string;
  tokens?: number;
  detail?: string;
}

export interface ContextDetailGroup {
  id: string;
  label: string;
  count: number;
  items: ContextDetailItem[];
}

export interface AgentContextBreakdown {
  agent: AgentId;
  model?: string;
  sessionId?: string;
  hasSession: boolean;
  source: 'claude_jsonl' | 'codex_jsonl' | 'agy_runs' | 'empty';
  contextWindow: number;
  usedTokens: number;
  usedPercent: number;
  autocompactBuffer: number;
  freeTokens: number;
  freePercent: number;
  segments: ContextSegment[];
  details: ContextDetailGroup[];
  lastCompactedAt?: string;
  compactionCount?: number;
  updatedAt: string;
}

export const AGENT_META: Record<
  AgentId,
  {
    label: string;
    short: string;
    accentText: string;
    accentBg: string;
    accentBorder: string;
    dotColor: string;
  }
> = {
  claude: {
    label: 'Claude',
    short: 'CL',
    accentText: 'text-[#B85C3D] dark:text-[#E28F72]',
    accentBg: 'bg-[#D97757]/10 dark:bg-[#D97757]/16',
    accentBorder: 'border-[#D97757]/25 dark:border-[#D97757]/30',
    dotColor: 'bg-[#D97757]',
  },
  codex: {
    label: 'Codex',
    short: 'CX',
    accentText: 'text-[#2D6A4F] dark:text-[#74C69D]',
    accentBg: 'bg-[#2D6A4F]/8 dark:bg-[#74C69D]/12',
    accentBorder: 'border-[#2D6A4F]/20 dark:border-[#74C69D]/25',
    dotColor: 'bg-[#3D8B68]',
  },
  antigravity: {
    label: 'Antigravity',
    short: 'AG',
    accentText: 'text-[#3B5998] dark:text-[#89A8E0]',
    accentBg: 'bg-[#3B5998]/8 dark:bg-[#89A8E0]/12',
    accentBorder: 'border-[#3B5998]/20 dark:border-[#89A8E0]/25',
    dotColor: 'bg-[#5B7EC2]',
  },
  dots: {
    label: 'Dots',
    short: 'DT',
    accentText: 'text-[#5B4BB7] dark:text-[#A598F2]',
    accentBg: 'bg-[#5B4BB7]/8 dark:bg-[#A598F2]/12',
    accentBorder: 'border-[#5B4BB7]/20 dark:border-[#A598F2]/25',
    dotColor: 'bg-[#6F5FD6]',
  },
  duet: {
    label: 'Duet',
    short: 'DU',
    accentText: 'text-[#9E4770] dark:text-[#DF8CB3]',
    accentBg: 'bg-[#9E4770]/8 dark:bg-[#DF8CB3]/12',
    accentBorder: 'border-[#9E4770]/20 dark:border-[#DF8CB3]/25',
    dotColor: 'bg-[#B25480]',
  },
};

export interface CommandCenterApi {
  mergeQueueAction: (action:'enqueue'|'remove'|'start'|'stop'|'gate'|'approve', value?:number|boolean, head?:string) => Promise<{ok:boolean;error?:string}>;

  getSnapshot: () => Promise<OrchestratorSnapshot>;
  refreshClis: () => Promise<Record<AgentId, CliStatus>>;
  refreshQuotas: () => Promise<Record<AgentId, AgentAuthQuota>>;
  approveReadonlyProject: (path: string) => Promise<{ ok: boolean }>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  pickFolder: () => Promise<string | null>;
  createMission: (params?: {
    title?: string;
    projectPath?: string;
    chiefAgent?: AgentId;
    acceptanceCriteria?: string;
    maxReviewRounds?: number;
    missionMode?: MissionMode;
    workspaceMode?: WorkspaceMode;
  }) => Promise<Mission>;
  updateMission: (
    missionId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; missionMode?: MissionMode }
  ) => Promise<Mission | null>;
  deleteMission: (missionId: string, cleanupWorktree?: boolean) => Promise<boolean>;
  sendDirective: (params: {
    missionId?: string;
    text: string;
    chiefAgent?: AgentId;
    acceptanceCriteria?: string;
    maxReviewRounds?: number;
    missionMode?: MissionMode;
    workspaceMode?: WorkspaceMode;
    projectPath?: string;
    attachments?: AttachmentItem[];
  }) => Promise<{ ok: boolean; missionId: string; error?: string }>;
  sendDirectMessage: (params: {
    missionId?: string;
    targetAgent: AgentId;
    text: string;
    workspaceMode?: WorkspaceMode;
    projectPath?: string;
    attachments?: AttachmentItem[];
  }) => Promise<{ ok: boolean; missionId: string; error?: string }>;
  enqueueMessage: (params: {
    missionId: string;
    text: string;
    target: 'chief' | AgentId;
    chiefAgent?: AgentId;
    attachments?: AttachmentItem[];
  }) => Promise<{ ok: boolean; item?: QueuedMessage; error?: string }>;
  removeQueuedMessage: (missionId: string, queueId: string) => Promise<{ ok: boolean }>;
  sendQueuedNow: (missionId: string, queueId: string) => Promise<{ ok: boolean; error?: string }>;
  updateProjectContext: (
    projectPath: string,
    patch: { instructions?: string; memory?: string }
  ) => Promise<ProjectContext>;
  importProjectInstructions: (
    projectPath: string
  ) => Promise<{ ok: boolean; source?: string; content?: string }>;
  openProjectFile: (
    missionId: string | undefined,
    filePath: string
  ) => Promise<{ ok: boolean; resolvedPath?: string; error?: string }>;
  preparePreview: (
    missionId?: string,
    filePath?: string
  ) => Promise<{
    ok: boolean;
    url?: string;
    baseUrl?: string;
    rootDir?: string;
    htmlFiles?: string[];
    error?: string;
  }>;
  captureWebview: (
    webContentsId: number,
    label?: string
  ) => Promise<{ ok: boolean; attachment?: AttachmentItem; dataUrl?: string; error?: string }>;
  openExternalUrl: (target: string) => Promise<{ ok: boolean }>;
  saveAttachment: (payload: {
    name: string;
    mimeType: string;
    base64Data: string;
  }) => Promise<AttachmentItem>;
  pickImages: () => Promise<AttachmentItem[]>;
  readAttachmentDataUrl: (filePath: string) => Promise<string | null>;
  abortMission: (missionId: string) => Promise<{ ok: boolean }>;
  abortRun: (runId: string) => Promise<{ ok: boolean }>;
  resolveApproval: (
    approvalId: string,
    selectedOption: string,
    comment?: string
  ) => Promise<{ ok: boolean }>;
  getDiff: (missionId: string) => Promise<WorktreeDiffInfo>;
  mergeWorktree: (
    missionId: string,
    commitMessage?: string
  ) => Promise<WorktreeMergeResult>;
  createPullRequest: (
    missionId: string,
    title?: string,
    body?: string
  ) => Promise<WorktreePrResult>;
  discardWorktree: (missionId: string) => Promise<{ ok: boolean; message: string }>;
  toggleAgyMcp: (enable: boolean) => Promise<{ ok: boolean; message: string }>;
  openPath: (targetPath: string) => Promise<{ ok: boolean }>;
  openCliLogin: (agent: AgentId) => Promise<{ ok: boolean; message?: string }>;
  openRunInCli: (
    missionId: string,
    runId: string
  ) => Promise<{ ok: boolean; message?: string }>;
  getMissionContext: (missionId: string) => Promise<Record<AgentId, AgentContextBreakdown>>;
  resetAgentContext: (missionId: string, agent: AgentId) => Promise<{ ok: boolean }>;
  startDotsTunnel: (provider?: 'ngrok' | 'cloudflared' | 'ssh') => Promise<{ ok: boolean; publicUrl?: string; error?: string }>;
  stopDotsTunnel: () => Promise<{ ok: boolean }>;
  configureNgrokToken: (token: string) => Promise<{ ok: boolean; error?: string }>;
  revokeDotsConnections: (scope?: 'all' | 'dots' | 'duet') => Promise<{ ok: boolean }>;
  testDuetWebhook: () => Promise<{ ok: boolean; status?: number; message: string; sessionUrl?: string }>;
  generateDuetApiKey: () => Promise<{ ok: boolean; apiKey?: string }>;
  revokeDuetApiKey: () => Promise<{ ok: boolean }>;
  onSnapshot: (callback: (snapshot: OrchestratorSnapshot) => void) => () => void;
  onStream: (callback: (event: StreamEvent) => void) => () => void;
  onFocusMission: (callback: (missionId: string) => void) => () => void;
  onZoomChanged: (callback: (zoom: number) => void) => () => void;
  onPreviewFilesChanged: (callback: (changedFile: string) => void) => () => void;
  onOpenPreview: (
    callback: (payload: {
      url: string;
      baseUrl: string;
      rootDir: string;
      htmlFiles: string[];
    }) => void
  ) => () => void;
}

declare global {
  interface Window {
    commandCenter: CommandCenterApi;
  }
}
