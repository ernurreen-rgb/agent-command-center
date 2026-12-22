import type { AgentId, Mission, PermissionPreset } from './types';
import { redactSecrets } from './driveSync';
import { noticeText } from './missionNotice';

/**
 * Helpers for control of ACC from cloud agents (Claude Duet / OpenAI Dots) through the bridge.
 * Everything here is pure so it can be unit-tested without Electron.
 */

const PRESET_RANK: Record<PermissionPreset, number> = { safe: 0, standard: 1, autonomous: 2 };

/** The weaker of the user's preset and the cap for cloud-originated runs. */
export function capPreset(userPreset: PermissionPreset, cap: PermissionPreset): PermissionPreset {
  return PRESET_RANK[userPreset] <= PRESET_RANK[cap] ? userPreset : cap;
}

export function effectivePresetForMission(
  mission: Pick<Mission, 'remoteSource'> | undefined,
  userPreset: PermissionPreset,
  remoteCap: PermissionPreset
): PermissionPreset {
  return mission?.remoteSource ? capPreset(userPreset, remoteCap) : userPreset;
}

export const READONLY_PROJECT_TOOLS = [
  'read_project_file',
  'list_project_files',
  'search_project',
  'run_project_check',
] as const;
export const PAUSE_GATED_READONLY_TOOLS: ReadonlySet<string> = new Set(READONLY_PROJECT_TOOLS);

const selection = {
  mission_id: { type: 'string', description: 'Registered mission; does not grant access.' },
  project_path: {
    type: 'string',
    description: 'Registered project with desktop approval or validated managed worktree of an approved project. Use its path or the returned project handle; omitted selects the authorized active workspace/current project.',
  },
};
function readonlyDefs() {
  const p = { type: 'string', description: 'Project-relative path, no links or sensitive files.' };
  const g = { type: 'string', description: 'Optional bounded glob; *, **, ?, {a,b}.' };
  const max = (def: number, cap: number) => ({
    type: 'integer',
    minimum: 1,
    default: def,
    description: 'Hard cap: ' + cap,
  });
  const def = (
    name: string,
    description: string,
    props: Record<string, unknown>,
    required: string[] = []
  ) => ({
    name,
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { ...selection, ...props },
      required,
    },
  });
  return [
    def(
      'read_project_file',
      'Read allowed code and documentation as masked UTF-8 lines from an explicitly shared local project (Duet credential required).',
      { path: p, start_line: max(1, Number.MAX_SAFE_INTEGER), max_lines: max(2000, 2000) },
      ['path']
    ),
    def(
      'list_project_files',
      'List sorted project-relative files, excluding hidden, sensitive, generated and linked entries.',
      { path: p, glob: g, max_results: max(500, 1000) }
    ),
    def(
      'search_project',
      'Find literal text in allowed code and documentation after masking. Regex is disabled.',
      {
        query: { type: 'string', minLength: 1, maxLength: 500 },
        path: p,
        glob: g,
        case_sensitive: { type: 'boolean', default: false },
        regex: { type: 'boolean', enum: [false], default: false },
        max_results: max(100, 200),
      },
      ['query']
    ),
    def(
      'run_project_check',
      'Verify local Git status, log or diff statistics in a bounded detached snapshot. For typecheck, test and build, checks package metadata only and returns requires_local_approval when declared. No remote package code is executed.',
      {
        check: {
          type: 'string',
          enum: ['git_status', 'git_log', 'git_diff_stat', 'typecheck', 'test', 'build'],
        },
        base: { type: 'string', description: 'Optional local base ref for git_diff_stat.' },
      },
      ['check']
    ),
  ];
}

/** New tools exposed on /mcp/duet and /mcp beyond the original eight. */
export const CLOUD_CONTROL_TOOLS = [
  'list_missions',
  'get_mission_feed',
  'get_approvals',
  'answer_approval',
  'start_mission',
  'send_directive',
  'stop_mission',
  'read_memory',
  'remember',
  ...READONLY_PROJECT_TOOLS,
] as const;

export type CloudControlTool = (typeof CLOUD_CONTROL_TOOLS)[number];

/** Tools that start or steer local agents: blocked by the kill switch, optionally confirmed. */
export const RUN_STARTING_TOOLS: ReadonlySet<string> = new Set([
  'delegate_to_local_agent',
  'start_mission',
  'send_directive',
  'answer_approval',
]);

export function isCloudControlTool(name: string): name is CloudControlTool {
  return (CLOUD_CONTROL_TOOLS as readonly string[]).includes(name);
}

export function getCloudControlToolDefs(agentLabel: string) {
  const duet = agentLabel === 'Claude Duet';
  return [
    {
      name: 'list_missions',
      description: `List Agent Command Center missions with status, chief agent and pending approvals count (newest first). Use to see what is running for the user.`,
      inputSchema: {
        type: 'object',
        properties: {
          include_archived: { type: 'boolean', default: false },
          limit: { type: 'number', default: 20 },
        },
      },
    },
    {
      name: 'get_mission_feed',
      description:
        'Read one mission feed: directives, messages, reports, approvals, active Dots tasks with state and age, and optional run outputs, newest last. Pass since (ISO time) to get only new items.',
      inputSchema: {
        type: 'object',
        properties: {
          mission_id: { type: 'string' },
          since: { type: 'string', description: 'ISO timestamp; only items after it' },
          include_run_output: { type: 'boolean', default: false },
          max_chars: { type: 'number', default: 20000 },
        },
        required: ['mission_id'],
      },
    },
    {
      name: 'get_approvals',
      description: 'List approval requests that local agents are waiting on, across all missions.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'answer_approval',
      description: `Answer a pending approval on behalf of the user. Only call this when the user told ${agentLabel} which option to pick.`,
      inputSchema: {
        type: 'object',
        properties: {
          approval_id: { type: 'string' },
          option: { type: 'string', description: 'Exactly one of the options listed for the approval' },
          comment: { type: 'string' },
        },
        required: ['approval_id', 'option'],
      },
    },
    {
      name: 'start_mission',
      description: duet
        ? 'Start an ACC mission. chief_agent=dots queues a standalone cloud worker (no local chief or model selector). Follow the returned mission_id with get_mission_feed.'
        : 'Start a new mission in ACC: the chief agent plans and delegates to the local team. Returns mission_id and the project_path the mission works in; follow progress with get_mission_feed.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The task for the chief agent' },
          title: { type: 'string' },
          acceptanceCriteria: { type:'string', maxLength:8000, description:'Optional acceptance criteria. Pipeline reviewers judge only these criteria.' },
          maxReviewRounds: { type:'integer', minimum:1, maximum:100, default:3, description:'Maximum pipeline review rounds, including the first review.' },
          mission_mode: { type: 'string', enum: ['chief', 'pipeline'], description: 'Optional mission mode; pipeline uses the configured worker, reviewer and a separate acceptance decision.' },
          ...(duet ? {request_id:{type:'string', description:'Stable idempotency ID for standalone Dots tasks; reuse on retry.'}} : {}),
          chief_agent: { type: 'string', enum: duet ? ['claude', 'codex', 'antigravity', 'dots'] : ['claude', 'codex', 'antigravity'] },
          project_path: {
            type: 'string',
            description:
              "Absolute path of the local project (repository) folder on the user's PC, e.g. as listed by list_missions. If omitted, the project currently selected in the ACC app settings is used, which is not necessarily the Agent Command Center repo or the last mission's project; pass it whenever the task is about a specific repo.",
          },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'send_directive',
      description: 'Send a follow-up instruction to an existing mission (it must not be running right now).',
      inputSchema: {
        type: 'object',
        properties: {
          mission_id: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['mission_id', 'text'],
      },
    },
    {
      name: 'stop_mission',
      description: 'Stop a running mission, or abandon remaining Dots tasks on a finished mission. ACC rejects later results; it cannot stop remote execution or undo external actions. Allowed while remote tasks are paused.',
      inputSchema: {
        type: 'object',
        properties: { mission_id: { type: 'string' } },
        required: ['mission_id'],
      },
    },
    {
      name: 'read_memory',
      description:
        'Read the shared memory: global MEMORY.md plus the instructions and memory of one project (or the active project).',
      inputSchema: {
        type: 'object',
        properties: { project_path: { type: 'string' } },
      },
    },
    {
      name: 'remember',
      description:
        'Add one durable fact or convention to the shared memory (global or for a project). Never include secrets, tokens or keys.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          project_path: { type: 'string', description: 'Project folder, or "global"' },
        },
        required: ['text'],
      },
    },
    ...readonlyDefs(),
  ];
}

export interface MissionSummary {
  mission_id: string;
  title: string;
  status: string;
  chief_agent: AgentId;
  mission_mode?: Mission['missionMode'];
  pipeline_stage?: string;
  project_path: string;
  updated_at: string;
  pending_approvals: number;
  remote_source?: string;
}

export function summarizeMissions(missions: Mission[], includeArchived: boolean, limit: number): MissionSummary[] {
  return missions
    .filter((m) => includeArchived || !m.archived)
    .slice(0, Math.max(1, Math.min(limit || 20, 100)))
    .map((m) => ({
      mission_id: m.id,
      title: redactSecrets(m.title),
      status: m.status,
      chief_agent: m.chiefAgent,
      mission_mode: m.missionMode ?? 'chief',
      pipeline_stage: m.pipeline?.stage,
      project_path: m.projectPath,
      updated_at: m.updatedAt,
      pending_approvals: m.approvals.filter((a) => a.status === 'pending').length,
      remote_source: m.remoteSource,
    }));
}

export interface FeedEntry {
  at: string;
  kind: 'directive' | 'message' | 'report' | 'approval' | 'run' | 'webhook_delivery' | 'dots_task';
  text: string;
}

export interface ActiveDotsTask {
  task_id: string; mission_id: string; state: 'pending' | 'in_progress' | 'running';
  started_at: string; age_ms: number; title: string;
}

export function taskAge(start: string, end = Date.now()) {
  const ms = end - Date.parse(start);
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

export function buildFeedEntries(
  m: Mission,
  opts: { activeDotsTasks?: ActiveDotsTask[]; since?: string; includeRunOutput?: boolean; maxChars?: number; clean?: (s:string)=>string }
): { entries: FeedEntry[]; truncated: boolean } {
  const entries: FeedEntry[] = [];
  for (const t of opts.activeDotsTasks ?? []) {
    entries.push({at:t.started_at, kind:'dots_task', text:`[dots ${t.task_id}, ${t.state}] started_at: ${t.started_at}; age_ms: ${t.age_ms}; ${t.title}`});
  }
  if (m.dotsWorkerOnly && m.standalone) {
    const start = m.runs[0]?.startedAt ?? m.createdAt;
    entries.push({at:m.updatedAt, kind:'dots_task', text:`[standalone dots, ${m.standalone.phase}] started_at: ${start}; age_ms: ${taskAge(start, m.runs[0]?.finishedAt ? Date.parse(m.runs[0].finishedAt) : undefined)}`});
  }
  for (const d of m.webhookDeliveries ?? []) {
    const http = d.httpStatus === undefined ? '' : ' HTTP ' + d.httpStatus;
    entries.push({at:d.at, kind:'webhook_delivery',
      text:`[delivery ${d.event} / ${d.status}] ${d.outcome}${http}; attempts: ${d.attempts}` +
        (d.channel ? '; ' + d.channel : '') + (d.targetOrigin ? '; ' + d.targetOrigin : '') + (d.detail ? '; ' + d.detail : '')});
  }
  for (const d of m.directives) {
    entries.push({ at: d.createdAt, kind: 'directive', text: `[${d.source ?? 'user'} → ${d.targetAgent ?? d.chiefAgent}] ${d.text}` });
  }
  for (const msg of m.messages ?? []) {
    entries.push({
      at: msg.createdAt,
      kind: 'message',
      text: `[${msg.from} → ${msg.to}, ${msg.kind}${msg.status ? `, ${msg.status}` : ''}] ${msg.title}\n${msg.body}`,
    });
  }
  for (const r of m.reports) {
    entries.push({ at: r.createdAt, kind: 'report', text: `[report ${r.author}, ${r.status}] ${r.title}\n${r.summary}` });
  }
  for (const a of m.approvals) {
    entries.push({
      at: a.createdAt,
      kind: 'approval',
      text: `[approval ${a.id}, ${a.status}${a.selectedOption ? `: ${a.selectedOption}` : ''}] ${a.title}\n${a.description}\nOptions: ${a.options.join(' | ')}`,
    });
  }
  for (const run of m.runs) {
    if (m.dotsWorkerOnly) {
      for (const progress of run.publicProgress ?? []) entries.push({ at: progress.at, kind: 'run', text: '[progress dots] ' + progress.text });
    }
    const clock = run.agent === 'dots' && run.status === 'running' ? `; age_ms: ${taskAge(run.startedAt)}` : '';
    const head = `[run ${run.id} ${run.agent}${run.isChief ? ' chief' : ''}, ${run.status}${clock}] ${run.taskTitle}`;
    entries.push({
      at: run.finishedAt || run.startedAt,
      kind: 'run',
      text: opts.includeRunOutput ? `${head}\n${run.outputText || run.errorText || ''}` : head,
    });
  }
  let list = entries
    .filter((e) => !opts.since || e.at > opts.since)
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((e) => ({ ...e, text: noticeText(e.text, opts.clean ?? redactSecrets) }));

  const max = Math.max(1000, Math.min(opts.maxChars || 20_000, 200_000));
  let total = 0;
  let truncated = false;
  // Keep the newest entries that fit.
  const kept: FeedEntry[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const len = list[i].text.length;
    if (total + len > max) {
      truncated = true;
      if (kept.length === 0) {
        kept.push({ ...list[i], text: list[i].text.slice(-max) });
      }
      break;
    }
    total += len;
    kept.push(list[i]);
  }
  list = kept.reverse();
  return { entries: list, truncated };
}

/** Resolve the option text the cloud agent sent against the approval's real options. */
export function matchApprovalOption(options: string[], requested: string): string | null {
  const want = requested.trim().toLowerCase();
  if (!want) return null;
  const exact = options.find((o) => o.trim().toLowerCase() === want);
  if (exact) return exact;
  const partial = options.filter((o) => o.toLowerCase().includes(want));
  return partial.length === 1 ? partial[0] : null;
}
