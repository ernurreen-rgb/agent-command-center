export type AgentId = 'claude' | 'codex' | 'antigravity' | 'dots' | 'duet';

export type MissionMode = 'chief' | 'pipeline';
export type PipelineStage = 'ready' | 'worker' | 'reviewer' | 'duet_acceptance' | 'completed' | 'failed' | 'aborted';

export interface PipelineRoles {
  workerAgent: AgentId;
  reviewerAgent: AgentId;
}
export interface MissionPipeline extends PipelineRoles {
  reviewRound?: number;
  stage: PipelineStage;
  directiveId?: string;
  approvalId?: string;
  detail?: string;
}

export type WorkspaceMode = 'worktree' | 'direct';

export type PermissionPreset = 'safe' | 'standard' | 'autonomous';

export type ThemeMode = 'light' | 'dark';

export type EffortLevel = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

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
  prReview?: import('./prBoard').ReviewEvidence;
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
  publicProgress?: { at: string; text: string }[];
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
  /** Never expose this mission's free-text cards in the phone projection. */
  privateBoardMission?:boolean;
  acceptanceCriteria?: string;
  maxReviewRounds?: number;
  /** Last normal sync push; lets the checked-out branch stay untouched across subsequent main updates. */
  prSyncProof?: {number:number;branch:string;localHead:string;lastPushed:string};
  /** Only written for a verified conflict on this mission's ACC-owned remote PR. */
  prSyncConflict?: { key:string; dispatchKey?:string; notified:boolean; dispatched:boolean; finished?:boolean };
  /** Standalone Duet → Dots turn; never continue it through a local chief. */
  dotsWorkerOnly?: boolean;
  standalone?: import('./standalone').StandaloneLease;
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
  /** Set only when ACC created both the worktree and branch, never inferred from their names. */
  worktreeOwned?: boolean;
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
