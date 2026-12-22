import { getCloudControlToolDefs, isCloudControlTool, PAUSE_GATED_READONLY_TOOLS } from './remoteControl';
import { BridgeEventWindow, TASK_EVENT, type BridgeEvent } from './bridgeEvents';
import { redactSecrets } from './driveSync';
import {
  buildCloudInstructions,
  buildServerCapabilities,
  buildServerInfo,
  buildToolsListResult,
  buildUnsupportedProtocolVersionResponse,
  isSupportedProtocolVersion,
  negotiateProtocolVersion,
  newMcpSessionId,
  requestedProtocolVersion,
} from './cloudMcp';
import { setTimeout as sleep } from 'node:timers/promises';
import { PanelSessions, credentialBinding, type Binding } from './panelSessions';
import { statusPage, loginPage, type PanelData } from './statusPanel';
import type {Viewer} from './prBoard';
import { prStatusTool } from './prStatus';
import { isQueueTool,queueTools } from './mergeQueue';
import { FINISH_EVENTS, reportPreview, STATE_EVENTS, shortPublic } from './missionNotice';
import crypto from 'node:crypto';
import { WORKER_SCOPE, WORKER_TOOLS } from './standalone';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AgentId,
  DotsBridgeSettings,
  DotsBridgeStatus,
  ReportStatus,
} from './types';

const execFileAsync = promisify(execFile);

// Only a configured public authority or the exact bound loopback listener is valid.
// Forwarding headers do not establish a bridge's OAuth issuer or resource.
export function bridgeRequestBase(host: string | undefined, port: number, publicBase: string): string | undefined {
  const authority = host?.toLowerCase();
  if (!authority || port <= 0) return;
  const localPort = port === 80 ? '' : ':' + port;
  const loopback = ['127.0.0.1', 'localhost'].find(name =>
    authority === name + ':' + port || (port === 80 && authority === name));
  if (publicBase) {
    try {
      const publicUrl = new URL(publicBase);
      if (!['https:', 'http:'].includes(publicUrl.protocol)) return;
      const defaultPort = publicUrl.protocol === 'https:' ? ':443' : ':80';
      if (loopback || authority === publicUrl.host ||
          (!publicUrl.port && authority === publicUrl.hostname + defaultPort)) return publicBase;
    } catch { return; }
  } else if (loopback) {
    return 'http://' + loopback + localPort;
  }
}

type BridgeResource = '/mcp' | '/mcp/duet' | '/mcp/worker';

export type CloudBridgeAgent = 'dots' | 'duet';

/** Per-request hooks. Neither the hooks nor the credential enter the RPC result. */
export interface ReadonlyHttpRequest {
  credentialValid(): boolean;
  auditUnauthorized?: (bodyBytes: number) => Promise<void>;
}

interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  clientName: string;
  role?: 'worker' | 'general';
  redirectUris: string[];
  agent?: CloudBridgeAgent | 'any';
  createdAt: string;
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scope: string;
  resource: string;
  role: 'worker' | 'general';
  agent: CloudBridgeAgent;
  expiresAt: number;
}

interface StoredToken {
  resource?: string;
  role?: 'worker' | 'general';
  accessToken: string;
  refreshToken: string;
  clientId: string;
  scope: string;
  agent?: CloudBridgeAgent | 'any';
  createdAt: string;
  expiresAt: number;
}

interface StoredSubscription {
  id: string;
  agent?: CloudBridgeAgent;
  /** Was this subscription registered with a credential dedicated to its endpoint? */
  scoped?: boolean;
  /** Opaque exact access grant, not the bearer. Worker hints never contain task content. */
  worker?: string;
  owner?: string;
  binding?: string; // Exact live access grant that registered this ordinary callback.
  eventName: string;
  channel: string;
  url: string;
  secret: string;
  createdAt: string;
  refreshBefore: string;
}

interface PersistedDotsState {
  bridgeAddress?: string;
  clients: RegisteredClient[];
  tokens: StoredToken[];
  subscriptions: StoredSubscription[];
  duetApiKey?: string;
}

export interface DotsTaskRecord {
  id: string;
  targetAgent: CloudBridgeAgent;
  missionId: string;
  from: AgentId | 'user';
  title: string;
  prompt: string;
  /** The mission's project (repository root), e.g. E:\AgentCommandCenter — never a mission worktree. */
  projectPath: string;
  /** Folder the local agents work in for this mission: its git worktree, or the project itself. */
  workspacePath: string;
  createdAt: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'aborted';
  workerOnly?: boolean;
  cancelledAt?: string;
  cancelReason?: string;
  progressLines: string[];
  response?: string;
}

export interface DotsBridgeCallbacks {
  onWorkerTool?: (worker: string, name: string, args: Record<string, unknown>) => unknown;
  workerUsed?: (worker: string) => boolean;
  standaloneBusy?: () => boolean;
  onGetStatusPanel?: (viewer?:Viewer) => PanelData | Promise<PanelData>;
  onPanelBoardAllowed?: (repo:string,viewer?:Viewer)=>boolean;
  onWakeAttempt?: (safeLine: string) => void;
  onStatusChanged: () => void;
  onCloudSuccess?: (agent: CloudBridgeAgent, previous: string | undefined) => void;
  onGetTeamStatus: () => Promise<unknown>;
  onGetPrStatus?: (args: Record<string, unknown>) => Promise<unknown>;
  onGetProjectDiff: () => Promise<unknown>;
  onDelegateLocal: (payload: {
    current?: () => boolean;
    sourceAgent?: CloudBridgeAgent;
    targetAgent: AgentId;
    taskTitle: string;
    prompt: string;
  }) => Promise<{ ok: boolean; agent: AgentId; output: string; error?: string }>;
  onSendReport: (payload: {
    sourceAgent?: CloudBridgeAgent;
    title: string;
    summary: string;
    status: ReportStatus;
    filesChanged?: string[];
    risks?: string[];
    nextSteps?: string[];
  }) => Promise<{ ok: boolean; reportId: string }>;
  /** Mission/approval/memory control tools for cloud agents (see remoteControl.ts). */
  onCloudControl?: (payload: {
    current?: () => boolean;
    sourceAgent: CloudBridgeAgent;
    duetCredential: boolean;
    owner?: string;
    readonlyHttp?: ReadonlyHttpRequest;
    name: string;
    args: Record<string, unknown>;
  }) => Promise<unknown>;
  /**
   * Ask the person at the desktop to approve a new OAuth connection. The consent web page is
   * reachable by anyone who has the tunnel URL, so a click there must never be enough.
   * Missing callback = always deny.
   */
  onConfirmConnection?: (info: {
    clientName: string;
    clientId: string;
    redirectUri: string;
    scope: string;
    targetAgent?: CloudBridgeAgent | 'any';
    resource?: string;
  }) => Promise<boolean>;
}

/** Hard limits for unauthenticated endpoints reachable through the public tunnel. */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const MAX_REGISTERED_CLIENTS = 50;
const CONSENT_TIMEOUT_MS = 120_000;
const CONSENT_COOLDOWN_MS = 15_000;
const DUET_WAKE_COOLDOWN_MS = 120_000;
const DUET_WEBHOOK_LOG_MAX_BYTES = 200 * 1024;
export const ANTHROPIC_ROUTINE_VERSION = '2023-06-01';
export const ANTHROPIC_ROUTINE_BETA = 'experimental-cc-routine-2026-04-01';

export type DuetWebhookOutcome = 'fired' | 'rate_limited' | 'http_error' | 'network_error' | 'missing_token';

export interface DuetWakeResult {
  ok: boolean;
  attempts?: number;
  channel?: 'webhook' | 'mcp_event';
  targetOrigin?: string;
  status?: number;
  skipped?: string;
  rateLimited?: boolean;
  retryAfter?: string;
  error?: string;
  isAnthropicRoutine?: boolean;
}

export function isAnthropicRoutineWebhook(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    const host = parsed.hostname.toLowerCase();
    const isRoutinePath = /\/v1\/(?:claude_code|code)\/routines\/[^/]+\/fire\/?$/i.test(parsed.pathname);
    return isRoutinePath && (host === 'api.anthropic.com' || host === 'localhost' || host === '127.0.0.1');
  } catch {
    return false;
  }
}

export function buildDuetWakeRequest(
  targetUrl: string,
  rawToken: string,
  text: string,
  meta: Record<string, unknown>
): { headers: Record<string, string>; body: string; isAnthropicRoutine: boolean; hasToken: boolean } {
  const isAnthropicRoutine = isAnthropicRoutineWebhook(targetUrl);
  const headers: Record<string, string> = {};
  const cleanToken = rawToken.replace(/[\r\n]/g, '').replace(/^Bearer\s+/i, '').trim();
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
  }
  if (isAnthropicRoutine) {
    headers['anthropic-version'] = ANTHROPIC_ROUTINE_VERSION;
    headers['anthropic-beta'] = ANTHROPIC_ROUTINE_BETA;
    return {
      headers,
      body: JSON.stringify({ text: text.slice(0, 64_000) }),
      isAnthropicRoutine: true,
      hasToken: Boolean(cleanToken),
    };
  }
  return {
    headers,
    body: JSON.stringify({
      text,
      context: text,
      ...meta,
    }),
    isAnthropicRoutine: false,
    hasToken: Boolean(cleanToken),
  };
}

export function classifyDuetWebhookResponse(
  status: number,
  responseText: string
): { ok: boolean; outcome: 'fired' | 'rate_limited' | 'http_error'; rateLimited: boolean } {
  if (status >= 200 && status < 300) {
    return { ok: true, outcome: 'fired', rateLimited: false };
  }
  const isLimitBody =
    /\b(rate[_ -]?limit(?:_error)?|usage[_ -]?limit|quota|too many requests|overloaded_error)\b/i.test(
      responseText
    );
  if (status === 429 || status === 529 || (status >= 400 && status < 500 && isLimitBody)) {
    return { ok: false, outcome: 'rate_limited', rateLimited: true };
  }
  return { ok: false, outcome: 'http_error', rateLimited: false };
}

function sanitizeWebhookTarget(targetUrl: string): string {
  try {
    const parsed = new URL(targetUrl);
    return redactSecrets(parsed.origin); // Path segments as well as queries can be credentials.
  } catch {
    return '<invalid-url>';
  }
}

/** Browser origins allowed to talk to the bridge (besides the bridge's own public/local origin). */
const TRUSTED_BROWSER_ORIGINS = new Set([
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://claude.ai',
  'https://claude.com',
  'https://console.anthropic.com',
]);

function inferCloudAgentFromMetadata(opts: {
  resource?: string;
  redirectUri?: string;
  redirectUris?: string[];
  clientName?: string;
}): CloudBridgeAgent | 'any' {
  const res = (opts.resource || '').toLowerCase();
  if (res.includes('/mcp/duet')) return 'duet';
  if (/\/mcp(?:\/worker)?\/?$/.test(res)) return 'dots';

  const uris = [...(opts.redirectUris ?? []), ...(opts.redirectUri ? [opts.redirectUri] : [])];
  for (const raw of uris) {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (/(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/i.test(host)) return 'duet';
      if (/(^|\.)(chatgpt\.com|openai\.com)$/i.test(host)) return 'dots';
    } catch {
      // ignore invalid URI
    }
  }

  const name = (opts.clientName || '').toLowerCase();
  if (name.includes('claude') || name.includes('duet') || name.includes('anthropic')) return 'duet';
  if (name.includes('chatgpt') || name.includes('openai') || name.includes('dots')) return 'dots';

  return 'any';
}

function maskApiKey(key?: string): string | undefined {
  if (!key) return undefined;
  if (key.length <= 16) return `${key.slice(0, 4)}…`;
  return `${key.slice(0, 13)}…${key.slice(-4)}`;
}

function isAllowedRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function base64UrlSha256(input: string): string {
  return crypto
    .createHash('sha256')
    .update(input)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function signStandardWebhook(secret: string, webhookId: string, timestampSec: number, rawBody: string): string {
  const cleanSecret = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const keyBytes = Buffer.from(cleanSecret, 'base64');
  const toSign = `${webhookId}.${timestampSec}.${rawBody}`;
  const digest = crypto.createHmac('sha256', keyBytes).update(toSign, 'utf8').digest('base64');
  return `v1,${digest}`;
}

function postWebhookJson(
  targetUrl: string,
  headers: Record<string, string>,
  rawBody: string,
  timeoutMs = 15_000,
  signal?: AbortSignal
): Promise<{ status: number; text: string; retryAfter?: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        signal,
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(rawBody, 'utf8'),
          'User-Agent': 'AgentCommandCenter/1.0',
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let kept = 0;
        res.on('data', c => {
          if (kept >= 4096) return;
          const part = Buffer.from(c).subarray(0,4096-kept); kept += part.length; chunks.push(part);
        });
        res.on('end', () => {
          const rawRetryAfter = res.headers['retry-after'];
          const retryAfter = Array.isArray(rawRetryAfter)
            ? rawRetryAfter[0]
            : typeof rawRetryAfter === 'string'
              ? rawRetryAfter
              : undefined;
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            retryAfter,
          });
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Webhook request timed out'));
    });
    req.on('error', reject);
    req.write(rawBody, 'utf8');
    req.end();
  });
}

function normalizeNgrokDomain(raw: string | undefined): string {
  const s = (raw || '').trim();
  if (!s) return '';
  try {
    const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    return new URL(withProto).hostname.toLowerCase();
  } catch {
    return s.replace(/^https?:\/\//i, '').split('/')[0].trim().toLowerCase();
  }
}

// Only adopt an HTTPS origin on this listener. Local status can list unrelated tunnels.
function matchingNgrokUrl(payload: unknown, port: number, domain: string, expected?: string): string | undefined {
  const entries = (payload as {tunnels?: unknown} | null)?.tunnels;
  if (port <= 0 || !Array.isArray(entries)) return;
  for (const entry of entries) {
    const raw = entry?.public_url;
    const target = entry?.config?.addr;
    if (typeof raw !== 'string' || raw !== raw.trim() || typeof target !== 'string') continue;
    const listener = target.replace(/^http:\/\//i, '').replace(/\/$/, '').toLowerCase();
    if (listener !== '127.0.0.1:' + port && listener !== 'localhost:' + port) continue;
    // Check the raw shape before URL parsing can discard empty query, userinfo
    // or a normalized path. Reject authority aliases except the default port.
    const authority = /^https:\/\/([^/?#@\\\s]+)\/?$/i.exec(raw)?.[1]?.toLowerCase();
    if (!authority) continue;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
          url.pathname !== '/' || (authority !== url.host && authority !== url.host + ':443') ||
          (domain && url.hostname.toLowerCase() !== domain) || (expected && url.origin !== expected)) continue;
      return url.origin;
    } catch { /* invalid tunnel entry */ }
  }
}

function hasNgrokAuthtoken(): boolean {
  const localApp = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(localApp, 'ngrok', 'ngrok.yml'),
    path.join(process.env.APPDATA || '', 'ngrok', 'ngrok.yml'),
    path.join(os.homedir(), '.config', 'ngrok', 'ngrok.yml'),
    path.join(os.homedir(), '.ngrok2', 'ngrok.yml'),
  ];
  // Windows MSIX ngrok stores its virtualized config under %LOCALAPPDATA%\Packages\ngrok.*\LocalCache\Local\ngrok\ngrok.yml
  if (process.platform === 'win32' && localApp) {
    try {
      const pkgRoot = path.join(localApp, 'Packages');
      if (fs.existsSync(pkgRoot)) {
        for (const entry of fs.readdirSync(pkgRoot)) {
          if (entry.toLowerCase().includes('ngrok')) {
            candidates.push(path.join(pkgRoot, entry, 'LocalCache', 'Local', 'ngrok', 'ngrok.yml'));
            candidates.push(path.join(pkgRoot, entry, 'LocalCache', 'Roaming', 'ngrok', 'ngrok.yml'));
          }
        }
      }
    } catch {
      // ignore
    }
  }
  for (const file of candidates) {
    try {
      if (file && fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8');
        if (/^\s*authtoken\s*:\s*\S+/m.test(text)) return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

function findTunnelExecutable(name: 'ngrok' | 'cloudflared' | 'ssh'): string | null {
  if (process.platform === 'win32') {
    if (name === 'ssh') {
      const sysSsh = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
      if (fs.existsSync(sysSsh)) return sysSsh;
    }
    try {
      const res = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      if (res.status === 0 && res.stdout) {
        const first = res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        if (first) return first;
      }
    } catch {
      // fall through
    }
    const localApp = process.env.LOCALAPPDATA || '';
    const candidates = [
      path.join(localApp, 'Microsoft', 'WindowsApps', `${name}.exe`),
      path.join(localApp, 'Microsoft', 'WinGet', 'Links', `${name}.exe`),
      `C:\\Program Files\\${name}\\${name}.exe`,
      `C:\\Program Files (x86)\\${name}\\${name}.exe`,
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return null;
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

// Prompts live in cloudPrompts.ts (shared with the renderer); re-exported for existing importers.
export { DEFAULT_DOTS_SYSTEM_PROMPT, DEFAULT_DUET_SYSTEM_PROMPT } from './cloudPrompts';

/** The complete, static tool list for an endpoint. Never conditional: clients cache it. */
export function getMcpToolsForAgent(agent: CloudBridgeAgent) {
  const agentLabel = agent === 'duet' ? 'Claude Duet' : 'OpenAI Dots';
  return [
    {
      name: 'get_connection_status',
      description: `Verify that ${agentLabel} is connected to Agent Command Center (ACC) on the user desktop and inspect available local AI coding agents (Claude, Codex, Antigravity) and active subscriptions.`,
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_pending_tasks',
      description: `List pending tasks delegated from Agent Command Center (or the user / Claude / Codex / Antigravity) to ${agentLabel}.`,
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'report_task_progress',
      description:
        'Stream a short live progress update back to Agent Command Center while working on a delegated task.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: 'Task ID received from app.message.created or get_pending_tasks',
          },
          message: { type: 'string', description: 'Concise progress update shown live in ACC' },
        },
        required: ['task_id', 'message'],
      },
    },
    {
      name: 'reply_to_task',
      description:
        'Submit the final answer for a delegated ACC task. Always call this when finished handling an ACC task so the waiting mission in ACC receives your result.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: 'Task ID received from app.message.created or get_pending_tasks',
          },
          response: {
            type: 'string',
            description: 'Clear Markdown response/result for the user or Chief AI',
          },
          status: {
            type: 'string',
            enum: ['completed', 'failed'],
            default: 'completed',
            description: 'Completion status',
          },
        },
        required: ['task_id', 'response'],
      },
    },
    {
      name: 'delegate_to_local_agent',
      description: agent === 'duet'
        ? 'Delegate to a local ACC agent, or use dots to enqueue a standalone cloud worker. For dots, returns mission_id immediately; follow get_mission_feed. Model selection is not supported.'
        : 'Delegate a local repository coding, review, or testing task directly to a local AI harness running on the user desktop (claude, codex, or antigravity) via Agent Command Center.',
      inputSchema: {
        type: 'object',
        properties: {
          target_agent: { type: 'string', enum: agent === 'duet' ? ['claude', 'codex', 'antigravity', 'dots'] : ['claude', 'codex', 'antigravity'] },
          ...(agent === 'duet' ? {request_id:{type:'string', description:'For a Dots task, reuse this ID on retries.'}} : {}),
          task_title: { type: 'string', description: 'Short 3-8 word task title' },
          prompt: { type: 'string', description: 'Detailed instructions for the selected agent' },
        },
        required: ['target_agent', 'task_title', 'prompt'],
      },
    },
    {
      name: 'send_report',
      description:
        'Publish an executive report card directly into the active Agent Command Center mission feed.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          summary: { type: 'string' },
          status: {
            type: 'string',
            enum: ['done', 'in_progress', 'needs_approval', 'blocked', 'info'],
            default: 'done',
          },
          files_changed: { type: 'array', items: { type: 'string' } },
          risks: { type: 'array', items: { type: 'string' } },
          next_steps: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'summary'],
      },
    },
    {
      name: 'get_team_status',
      description: 'Check team installation, live state, availability, last error category and time, and known limit reset.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_project_diff',
      description: 'Inspect current Git changed files and unified diff in the active ACC mission workspace.',
      inputSchema: { type: 'object', properties: {} },
    },
    ...(agent === 'duet' ? [prStatusTool,...queueTools] : []),
    ...getCloudControlToolDefs(agentLabel),
  ];
}

/** Folder name of a Windows or POSIX path ("E:\\AgentCommandCenter\\" -> "AgentCommandCenter"). */
export function projectNameFromPath(p: string): string {
  const trimmed = String(p || '').trim().replace(/[\\/]+$/, '');
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

/**
 * Project fields of a cloud task, shared by get_pending_tasks, the app.message.created event and
 * the Duet wake webhook. project_path / project_name are the mission's repository (what a task
 * card shows as the project); workspace_path is the mission worktree the local agents edit, whose
 * folder name ("<Project>-<hash>\\mission-…") must not be mistaken for the project.
 */
export function cloudTaskProjectFields(task: Pick<DotsTaskRecord, 'projectPath' | 'workspacePath'>) {
  return {
    project_path: task.projectPath,
    project_name: projectNameFromPath(task.projectPath),
    workspace_path: task.workspacePath || task.projectPath,
  };
}

function getMcpEventCatalogForAgent(agent: CloudBridgeAgent, worker: boolean) {
  const agentLabel = agent === 'duet' ? 'Claude Duet' : 'OpenAI Dots';
  const defaultChannel = agent === 'duet' ? 'duet' : 'default';
  return [
    {
      name: 'app.message.created',
      description: `Fired whenever Agent Command Center (the user or Chief AI) sends a new task or message to ${agentLabel}. Subscribe with channel="${defaultChannel}", then answer via reply_to_task(task_id, response).`,
      delivery: worker ? ['webhook'] : ['webhook', 'poll'],
      inputSchema: {
        type: 'object',
        properties: {
          channel: {
            type: 'string',
            default: defaultChannel,
            description: `Channel name to subscribe to (use "${defaultChannel}")`,
          },
        },
      },
      payloadSchema: {
        type: 'object',
        properties: {
          ...(agent === 'duet' ? {
            event: { type: 'string', description: 'mission_finished is informational; it has no task_id and needs no reply.' },
            status: { type: 'string' }, remote_source: { type: 'string' }, last_report_summary: { type: 'string' },
          } : {}),
          task_id: { type: 'string' },
          mission_id: { type: 'string' },
          channel: { type: 'string' },
          from: { type: 'string' },
          title: { type: 'string' },
          prompt: { type: 'string' },
          project_path: { type: 'string', description: "The mission's project (repository root) on the user's PC" },
          project_name: { type: 'string', description: 'Folder name of project_path (show this as the project)' },
          workspace_path: { type: 'string', description: 'Git worktree / folder the local agents work in for this mission' },
          created_at: { type: 'string' },
        },
        required: ['prompt'], // Informational status notices are not executable tasks.
      },
    },
  ];
}

type SseClient = {
  binding?: string;
  current(): boolean;
  cleanup(): void;
  send(frame: string): void;
  seen: WeakSet<BridgeEvent>;
  lastReplay?:number;
};

type PendingNotice = {
  task: DotsTaskRecord; event: BridgeEvent; replayBudget: number;
  receipts: Map<string,{attempts:number; last:number; sending:boolean}>;
};
const REPLAY_COOLDOWN = 30_000;
const MAX_ATTEMPTS_PER_RECIPIENT = 3;
const MAX_EXTRA_SENDS_PER_TASK = 64; // A churn of fresh subscriptions/connections must not create an endless wake loop.

export class DotsBridgeServer {
  // Only actually published, still-pending ordinary tasks are eligible. Receipt-only
  // notices and standalone leases never enter this index. IDs/cursors are not reissued.
  private readonly pendingNotices = new Map<string,PendingNotice>();
  private readonly replaying = new WeakSet<StoredSubscription>();
  private readonly lastSweep = new WeakMap<StoredSubscription,number>();
  private readonly recipientKey = new WeakMap<StoredSubscription,string>();
  private readonly eventWindows = { dots: new BridgeEventWindow(), duet: new BridgeEventWindow() };
  private readonly sseClients = { dots: new Set<SseClient>(), duet: new Set<SseClient>() };
  private readonly statePath: string;
  private readonly webhookLogPath: string;
  private state: PersistedDotsState;
  private authCodes = new Map<string, AuthCodeRecord>();
  private server: http.Server | null = null;
  private serverStarting?: Promise<number>;
  private runningPort = 0;
  private addressEpoch = 0;
  private tunnelConfigEpoch = 0;
  private settings: DotsBridgeSettings;

  private tunnelProc: ChildProcess | null = null;
  private tunnelProvider?: 'ngrok' | 'cloudflared' | 'ssh' | 'custom';
  private tunnelUrl = '';
  private tunnelError?: string;
  private lastActivityAt?: string;
  private duetLastActivityAt?: string;
  private manualTunnelStop = false;
  private tunnelRequested = false;
  private isShuttingDown = false;
  private tunnelStart?: {epoch: number};
  private pendingPortRestart?: {preferred?: 'ngrok' | 'cloudflared' | 'ssh'};
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private static readonly reconnectDelays = [5_000, 10_000, 20_000, 30_000] as const;
  private static readonly manualRetryLimit = 3;
  private lastPreferredProvider?: 'ngrok' | 'cloudflared' | 'ssh';

  /** Only one desktop consent dialog at a time; short cooldown after a denial/timeout. */
  private consentPending?: { agent: CloudBridgeAgent; clientId: string; cancelled: boolean };
  private readonly panelSessions = new PanelSessions();
  private readonly wakeAbort = new AbortController();
  private readonly wakeInFlight = new Set<string>();
  private readonly recentlyWoken = new Map<string,number>();
  private rateLimitedUntil = 0;
  private lastDuetWakeAt = 0;
  private lastDuetWakeRateLimited = false;
  private consentCooldownUntil = 0;

  private tasks = new Map<string, DotsTaskRecord>();
  private waiters = new Map<
    string,
    {
      resolve: (res: { ok: boolean; outputText: string; errorText?: string; aborted?: boolean }) => void;
      onProgress?: (line: string) => void;
    }
  >();

  constructor(
    dataDir: string,
    initialSettings: DotsBridgeSettings,
    private readonly callbacks: DotsBridgeCallbacks,
    private readonly wakeOptions: { backoffMs?: readonly number[] } = {}
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.statePath = path.join(dataDir, 'dots-bridge-state.json');
    this.webhookLogPath = path.join(dataDir, 'duet-webhook.log');
    this.settings = { ...initialSettings };
    this.state = this.loadState();
  }

  /** These timestamps describe verified, non-worker traffic only, never a credential or task. */
  getVerifiedSuccess(agent: CloudBridgeAgent): string | undefined {
    return agent === 'duet' ? this.duetLastActivityAt : this.lastActivityAt;
  }

  private recordVerifiedSuccess(agent: CloudBridgeAgent) {
    const at = new Date().toISOString();
    const previous = this.getVerifiedSuccess(agent);
    if (previous && at <= previous) return;
    if (agent === 'duet') this.duetLastActivityAt = at;
    else this.lastActivityAt = at;
    this.callbacks.onCloudSuccess?.(agent, previous);
  }

  private appendDuetWebhookLog(entry: {
    trigger: 'wake' | 'task';
    outcome: DuetWebhookOutcome;
    targetUrl: string;
    isAnthropicRoutine: boolean;
    status?: number;
    retryAfter?: string;
    reason?: string;
    missionId?: string;
    detail?: string;
    channel?: 'webhook' | 'mcp_event';
    event?: string;
    attempts?: number;
  }): void {
    const safeTarget = this.redactForSharing(sanitizeWebhookTarget(entry.targetUrl));
    const safeDetail = entry.detail ? this.redactForSharing(entry.detail).replace(/\s+/g, ' ').trim().slice(0, 300) : undefined;
    const safeReason = entry.reason ? this.redactForSharing(entry.reason).replace(/\s+/g, ' ').trim().slice(0, 160) : undefined;
    const record = {
      at: new Date().toISOString(),
      trigger: entry.trigger,
      channel: entry.channel ?? 'webhook',
      event: entry.event || 'task',
      attempts: entry.attempts ?? 1,
      outcome: entry.outcome,
      target: safeTarget,
      anthropicRoutine: entry.isAnthropicRoutine,
      ...(entry.status !== undefined ? { status: entry.status } : {}),
      ...(entry.retryAfter ? { retryAfter: entry.retryAfter } : {}),
      ...(entry.missionId ? { missionId: this.redactForSharing(entry.missionId) } : {}),
      ...(safeReason ? { reason: safeReason } : {}),
      ...(safeDetail ? { detail: safeDetail } : {}),
    };
    const line = JSON.stringify(record);
    if (entry.trigger === 'wake') this.callbacks.onWakeAttempt?.(line);
    if (entry.outcome === 'fired') {
      console.info(`[duet-webhook] fired HTTP ${entry.status} (${entry.trigger}) -> ${safeTarget}`);
    } else if (entry.outcome === 'rate_limited') {
      console.info(
        `[duet-webhook] expected Claude Code rate/usage limit HTTP ${entry.status} (${entry.trigger}) -> ${safeTarget}` +
          (entry.retryAfter ? ` retry-after=${entry.retryAfter}` : '') +
          (safeDetail ? `: ${safeDetail}` : '')
      );
    } else {
      console.warn(
        `[duet-webhook] ${entry.outcome}${entry.status !== undefined ? ` HTTP ${entry.status}` : ''} (${entry.trigger}) -> ${safeTarget}` +
          (safeDetail ? `: ${safeDetail}` : '')
      );
    }
    try {
      fs.appendFileSync(this.webhookLogPath, `${line}\n`, 'utf8');
      const stat = fs.statSync(this.webhookLogPath);
      if (stat.size > DUET_WEBHOOK_LOG_MAX_BYTES) {
        const content = fs.readFileSync(this.webhookLogPath, 'utf8');
        const cut = content.indexOf('\n', Math.floor(content.length / 2));
        fs.writeFileSync(this.webhookLogPath, cut >= 0 ? content.slice(cut + 1) : content.slice(-Math.floor(DUET_WEBHOOK_LOG_MAX_BYTES / 2)), 'utf8');
      }
    } catch {
      // Never fail webhook handling because of local log rotation
    }
  }

  /** Internal redaction policy only. Never include these values in a result, log or IPC to a renderer. */
  readonlyRedactionValues(): string[] {
    return [this.settings.duetWebhookToken, this.settings.duetWebhookUrl, this.settings.publicUrl, this.tunnelUrl,
      this.state.duetApiKey, ...this.state.subscriptions.flatMap(s => [s.url, s.secret]),
      ...this.state.clients.map(c => c.clientSecret), ...this.state.tokens.flatMap(t => [t.accessToken, t.refreshToken])]
      .filter((v): v is string => !!v);
  }

  /** Remove configured opaque credentials even when quoted without a recognizable prefix. */
  redactForSharing(value: string): string {
    return redactSecrets(this.redactOpaqueForSharing(value));
  }

  /** A notification may quote just a webhook path or query value, without its URL. */
  redactWakeText(value: string): string {
    let safe = this.redactForSharing(value);
    for (const raw of [this.settings.duetWebhookUrl, ...this.state.subscriptions.map(s => s.url)]) {
      if (!raw) continue;
      try {
        const url = new URL(raw);
        const fragments = [url.pathname + url.search, ...url.searchParams.values(),
          ...url.pathname.split('/').filter(s => s && !/^(?:v\d+|code|claude_code|routines|fire|hooks?|webhooks?|events?)$/i.test(s))];
        for (const fragment of fragments) {
          if (!fragment || fragment === '/') continue;
          if (fragment.length > 3) safe = safe.split(fragment).join('[REDACTED]');
          else safe = safe.replace(/[^\s/,;?&#=]+/g, word => word === fragment ? '[REDACTED]' : word);
        }
      } catch { /* an invalid URL is never a delivery destination */ }
    }
    return safe;
  }

  redactOpaqueForSharing(value: string): string {
    for (const opaque of this.readonlyRedactionValues()) {
      if (opaque) value=value.split(opaque).join('[REDACTED]');
    }
    return value;
  }

  private loadState(): PersistedDotsState {
    if (!fs.existsSync(this.statePath)) {
      return { clients: [], tokens: [], subscriptions: [] };
    }
    try {
      const raw = fs.readFileSync(this.statePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as Partial<PersistedDotsState>;
      return {
        bridgeAddress: typeof parsed.bridgeAddress === 'string' ? parsed.bridgeAddress : undefined,
        clients: Array.isArray(parsed.clients) ? parsed.clients : [],
        tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [],
        subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
        duetApiKey: typeof parsed.duetApiKey === 'string' && parsed.duetApiKey ? parsed.duetApiKey : undefined,
      };
    } catch {
      return { clients: [], tokens: [], subscriptions: [] };
    }
  }

  private saveState(candidate = this.state): void {
    try {
      const tmp = this.statePath + '.' + crypto.randomUUID() + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify(candidate, null, 2), {mode:0o600,flag:'wx',flush:true});
        fs.renameSync(tmp, this.statePath);
      } finally { fs.rmSync(tmp, {force:true}); }
    } catch {
      throw new Error('Cannot persist bridge authorization state.');
    }
  }

  async applySettings(next: DotsBridgeSettings): Promise<void> {
    const portChanged = next.port !== this.settings.port;
    const wasEnabled = this.settings.enabled;
    const wasAutoStart = Boolean(this.settings.autoStartTunnel);
    const wasWaiting = this.waitingForStaticTunnel();
    const routeChanged = next.publicUrl?.trim() !== this.settings.publicUrl?.trim() ||
      normalizeNgrokDomain(next.ngrokDomain) !== normalizeNgrokDomain(this.settings.ngrokDomain);
    // The listener can be between ports with no process or retry timer. Carry the
    // restart request (and provider) forward if another port edit supersedes it.
    const restart = portChanged && next.enabled && !next.publicUrl?.trim() &&
      !this.manualTunnelStop && (this.pendingPortRestart || this.tunnelUrl || this.tunnelProc ||
        this.startingTunnel() || this.reconnectTimer || (wasAutoStart && this.tunnelRequested))
      ? {preferred: routeChanged ? undefined : this.pendingPortRestart?.preferred ?? this.lastPreferredProvider}
      : undefined;
    this.settings = { ...next };
    if (wasWaiting !== this.waitingForStaticTunnel()) this.clearTransientGrants();

    if (routeChanged || portChanged || !next.enabled) {
      this.pendingPortRestart = restart;
      this.tunnelConfigEpoch++;
      this.tunnelRequested = false;
      this.reconnectAttempts = 0;
      this.lastPreferredProvider = undefined;
      this.clearReconnectTimer();
    } else if (wasAutoStart && !next.autoStartTunnel) {
      // A compatible launch may finish, but do not continue the old retry chain.
      this.tunnelRequested = false;
      this.reconnectAttempts = 0;
      this.clearReconnectTimer();
    }
    const epoch = this.tunnelConfigEpoch;

    if (!next.enabled) {
      this.stopServer();
      this.stopTunnel(false);
      this.recordBridgeAddress(routeChanged);
      this.callbacks.onStatusChanged();
      return;
    }

    if (routeChanged || portChanged) this.stopTunnel(false);
    this.recordBridgeAddress();

    if (!wasEnabled || portChanged || !this.server) {
      this.stopServer();
      await this.startServer(next.port || 47821);
    }
    if (restart && this.pendingPortRestart === restart && this.tunnelRunCurrent(epoch) && this.runningPort) {
      this.pendingPortRestart = undefined;
      // The old attempt may still be awaiting provider status. Its epoch can no
      // longer publish a URL or clear the new attempt's lock.
      void this.startTunnel(restart.preferred);
    }
    this.callbacks.onStatusChanged();
  }

  async startServer(preferredPort: number): Promise<number> {
    if (this.server && this.runningPort > 0) return this.runningPort;
    if (this.serverStarting) return this.serverStarting;

    const srv = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.server = srv;
    srv.requestTimeout = 0;
    srv.headersTimeout = 0;
    srv.setTimeout(0);

    const tryListen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const clean = () => {
          srv.removeListener('listening', onListen);
          srv.removeListener('error', onErr);
          srv.removeListener('close', onClose);
        };
        const onErr = (err: Error) => { clean(); reject(err); };
        const onClose = () => onErr(new Error('Bridge listener stopped.'));
        const onListen = () => {
          clean();
          const addr = srv.address();
          resolve(addr && typeof addr === 'object' ? addr.port : port);
        };
        srv.once('error', onErr);
        srv.once('listening', onListen);
        srv.once('close', onClose);
        srv.listen(port, '127.0.0.1');
      });

    const opening = (async () => {
      let port: number;
      try {
        port = await tryListen(preferredPort);
      } catch {
        if (this.server !== srv) return 0;
        try { port = await tryListen(0); }
        catch (error) { if (this.server !== srv) return 0; throw error; }
      }
      if (this.server !== srv) return 0;
      this.runningPort = port;
      this.recordBridgeAddress();
      this.callbacks.onStatusChanged();
      return port;
    })();
    this.serverStarting = opening;
    try { return await opening; }
    finally { if (this.serverStarting === opening) this.serverStarting = undefined; }
  }

  stopServer(): void {
    const srv = this.server;
    if (!srv) return;
    this.server = null;
    this.serverStarting = undefined;
    this.runningPort = 0;
    this.clearTransientGrants();
    this.closeSseClients('all');
    try {
      srv.close();
      // close() only stops accepting new connections; drop keep-alive too.
      srv.closeAllConnections();
    } catch { /* already closed */ }
  }

  shutdown(): void {
    this.isShuttingDown = true;
    this.pendingPortRestart = undefined;
    this.wakeAbort.abort();
    this.pendingNotices.clear();
    this.panelSessions.clear();
    this.clearReconnectTimer();
    for (const [taskId, waiter] of Array.from(this.waiters.entries())) {
      waiter.resolve({ ok: false, outputText: '', errorText: 'App closed', aborted: true });
      this.waiters.delete(taskId);
    }
    this.stopTunnel(false);
    this.stopServer();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startingTunnel(): boolean {
    return this.tunnelStart?.epoch === this.tunnelConfigEpoch;
  }

  // Changing the retry policy does not invalidate an admitted provider launch.
  private tunnelRunCurrent(epoch: number): boolean {
    return epoch === this.tunnelConfigEpoch && !this.isShuttingDown && !this.manualTunnelStop && this.settings.enabled;
  }

  private canRecoverTunnel(epoch = this.tunnelConfigEpoch): boolean {
    return this.tunnelRunCurrent(epoch) && (this.settings.autoStartTunnel || this.tunnelRequested) &&
      !this.settings.publicUrl?.trim();
  }

  private retryTunnel(epoch: number, source: 'timer' | 'wake', preferred = this.lastPreferredProvider) {
    if (!this.canRecoverTunnel(epoch) || this.startingTunnel()) return;
    // Charge an actual launch, never a scheduled timer that a wake can replace.
    // With auto-start on, a wake probe does not advance the backoff ladder.
    if (!this.settings.autoStartTunnel || source === 'timer') {
      this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, DotsBridgeServer.reconnectDelays.length);
    }
    return this.startTunnel(preferred, true);
  }

  private scheduleTunnelReconnect(): void {
    const epoch = this.tunnelConfigEpoch;
    if (!this.canRecoverTunnel(epoch) || this.startingTunnel() || this.tunnelUrl || this.reconnectTimer) return;
    if (!this.settings.autoStartTunnel && this.reconnectAttempts >= DotsBridgeServer.manualRetryLimit) {
      this.tunnelRequested = false;
      this.callbacks.onStatusChanged();
      return;
    }
    const delays = DotsBridgeServer.reconnectDelays;
    const delayMs = delays[Math.min(this.reconnectAttempts, delays.length - 1)];
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.tunnelUrl) void this.retryTunnel(epoch, 'timer');
    }, delayMs);
    this.reconnectTimer.unref();
    this.callbacks.onStatusChanged();
  }

  /** Called on OS wake-from-sleep: verifies the same tunnel or starts a guarded retry. */
  handleSystemResume(): void {
    const epoch = this.tunnelConfigEpoch;
    if (!this.canRecoverTunnel(epoch) || this.startingTunnel()) return;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (!this.canRecoverTunnel(epoch)) return;
      const proc = this.tunnelProc;
      // SSH sockets go stale across sleep; ngrok health needs our active URL.
      if (!proc || proc.exitCode !== null || this.tunnelProvider === 'ssh') {
        await this.retryTunnel(epoch, 'wake');
        return;
      }
      if (this.tunnelProvider === 'ngrok') {
        const expected = this.tunnelUrl;
        const domain = normalizeNgrokDomain(this.settings.ngrokDomain);
        const port = this.runningPort;
        try {
          const resp = await fetch('http://127.0.0.1:4040/api/tunnels', {signal: AbortSignal.timeout(1500)});
          if (resp.ok) {
            if (expected && matchingNgrokUrl(await resp.json(), port, domain, expected)) return;
          }
        } catch {
          // ngrok API down after sleep -> restart
        }
        if (this.tunnelProc === proc) await this.retryTunnel(epoch, 'wake', 'ngrok');
      }
    }, 4_000);
    this.reconnectTimer.unref();
  }

  private configuredBase(): string {
    try {
      const u = new URL((this.tunnelUrl || this.settings.publicUrl || '').trim());
      if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash)
        return u.origin + u.pathname.replace(/\/+$/, '');
    } catch { /* no valid configured address */ }
    return '';
  }

  getEffectivePublicUrl(): string {
    return this.configuredBase() || bridgeRequestBase(
      '127.0.0.1:' + this.runningPort, this.runningPort, ''
    ) || '';
  }

  // An explicitly configured static tunnel has an identity even while its transport
  // is down. Never infer this identity from a request, forwarding header, or old grant.
  private pendingStaticBase(): string {
    if (this.tunnelUrl || this.settings.publicUrl?.trim() || this.manualTunnelStop) return '';
    const domain = normalizeNgrokDomain(this.settings.ngrokDomain);
    return domain && /^[a-z0-9.-]+$/.test(domain) ? 'https://' + domain : '';
  }

  waitingForStaticTunnel(): boolean {
    return Boolean(this.pendingStaticBase());
  }

  private resourceMatches(resource: string | undefined, endpoint: BridgeResource): boolean {
    const pending = this.pendingStaticBase();
    if (pending) return resource === pending + endpoint;
    const base = this.getEffectivePublicUrl();
    if (base && resource === base + endpoint) return true;
    // The two standard names are equivalent only on the actual local listener.
    if (this.configuredBase()) return false;
    const local = bridgeRequestBase('localhost:' + this.runningPort, this.runningPort, '');
    return !!local && resource === local + endpoint;
  }

  private generalResource(t: Pick<StoredToken, 'resource' | 'agent'>, agent?: CloudBridgeAgent): boolean {
    return ((!agent || agent === 'dots') && (t.agent === undefined || t.agent === 'dots' || t.agent === 'any') &&
      this.resourceMatches(t.resource, '/mcp')) ||
      ((!agent || agent === 'duet') && (t.agent === 'duet' || t.agent === 'any') &&
      this.resourceMatches(t.resource, '/mcp/duet'));
  }

  private recordBridgeAddress(checkOfflineConfig = false): void {
    if (this.isShuttingDown || (!this.runningPort && !checkOfflineConfig)) return;
    const address = (this.pendingStaticBase() || this.getEffectivePublicUrl()) || undefined;
    if (this.state.bridgeAddress === address) return;
    if (this.state.bridgeAddress) {
      // Persist revocation so reverting the URL won't restore previous grants.
      this.clearTransientGrants();
      this.state.tokens = [];
      this.state.subscriptions = [];
    } else {
      // Older records without a verifiable resource must reconnect.
      this.state.tokens = this.state.tokens.filter(t => t.scope === WORKER_SCOPE
        ? this.resourceMatches(t.resource, '/mcp/worker') : this.generalResource(t));
    }
    this.state.bridgeAddress = address;
    this.saveState();
  }

  private clearTransientGrants(): void {
    this.addressEpoch++;
    if (this.consentPending) this.consentPending.cancelled = true;
    this.authCodes.clear();
    this.panelSessions.clear();
  }

  private setTunnelUrl(url: string): void {
    const wasWaiting = this.waitingForStaticTunnel();
    this.tunnelUrl = url.replace(/\/+$/, '');
    if (wasWaiting !== this.waitingForStaticTunnel()) this.clearTransientGrants();
    this.recordBridgeAddress();
  }

  // Only the authenticated phone panel uses forwarded metadata for cookie origin.
  // This is intentionally not available to MCP, OAuth or grant validation.
  private statusPanelBase(req: http.IncomingMessage): string {
    const configured = this.configuredBase();
    if (configured) return configured;
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return host ? (proto || 'http') + '://' + host : this.getEffectivePublicUrl();
  }

  /**
   * MCP `instructions` for an endpoint (initialize, server/discover, get_connection_status).
   * An untouched earlier default prompt resolves to the current default, and the full tool list is
   * appended whenever the prompt does not name every tool.
   */
  private getInstructions(cloudAgent: CloudBridgeAgent): string {
    const saved = cloudAgent === 'duet' ? this.settings.duetSystemPrompt : this.settings.systemPrompt;
    return buildCloudInstructions(cloudAgent, saved, getMcpToolsForAgent(cloudAgent));
  }

  getStatus(): DotsBridgeStatus {
    const localUrl = this.runningPort > 0 ? `http://127.0.0.1:${this.runningPort}` : '';
    const pub = this.pendingStaticBase() || this.getEffectivePublicUrl();
    let statusPanelUrl = '';
    try {
      const u = new URL(pub);
      if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash)
        statusPanelUrl = u.origin + '/status';
    } catch {
      /* no configured origin */
    }
    const ngrokExe = findTunnelExecutable('ngrok');
    const cfExe = findTunnelExecutable('cloudflared');
    const sshExe = findTunnelExecutable('ssh');
    const activeProvider = this.tunnelUrl
      ? this.tunnelProvider
      : this.settings.publicUrl?.trim()
        ? 'custom'
        : undefined;

    const allSubs = this.state.subscriptions.filter(s => this.deliverable(s, s.agent ?? 'dots')).map((s) => ({
      id: s.id,
      agent: (s.agent ?? 'dots') as CloudBridgeAgent,
      eventName: s.eventName,
      channel: s.channel,
      createdAt: s.createdAt,
      refreshBefore: s.refreshBefore,
    }));
    const dotsSubs = allSubs.filter((s) => s.agent === 'dots');
    const duetSubs = allSubs.filter((s) => s.agent === 'duet');
    const nowMs = Date.now();
    const validTokens = !this.runningPort || this.waitingForStaticTunnel() ? [] : this.state.tokens.filter(t =>
      t.scope !== WORKER_SCOPE && t.expiresAt > nowMs && this.generalResource(t));
    const dotsTokensCount = validTokens.filter(t => this.generalResource(t, 'dots')).length;
    const duetTokensCount = validTokens.filter(t => this.generalResource(t, 'duet')).length;
    const allTasks = Array.from(this.tasks.values());

    return {
      running: Boolean(this.server && this.runningPort > 0),
      port: this.runningPort || this.settings.port || 47821,
      localUrl,
      publicUrl: pub,
      statusPanelUrl,
      mcpEndpointUrl: pub ? `${pub}/mcp` : '',
      duetEndpointUrl: pub ? `${pub}/mcp/duet` : '',
      tunnelActive: Boolean(this.tunnelUrl || this.settings.publicUrl?.trim()),
      tunnelProvider: activeProvider,
      tunnelAvailable: {
        ngrok: Boolean(ngrokExe),
        cloudflared: Boolean(cfExe),
        ssh: Boolean(sshExe),
      },
      ngrokConfigured: hasNgrokAuthtoken(),
      reconnecting: Boolean(this.reconnectTimer),
      tunnelError: this.tunnelError,
      oauthClientsCount: this.state.clients.length,
      activeTokensCount: validTokens.length,
      dotsTokensCount,
      duetTokensCount,
      subscriptions: allSubs,
      dotsSubscriptions: dotsSubs,
      duetSubscriptions: duetSubs,
      pendingTasksCount: allTasks.filter(
        (t) => !t.workerOnly && t.targetAgent === 'dots' && (t.status === 'pending' || t.status === 'in_progress')
      ).length,
      duetPendingTasksCount: allTasks.filter(
        (t) => !t.workerOnly && t.targetAgent === 'duet' && (t.status === 'pending' || t.status === 'in_progress')
      ).length,
      duetApiKeySet: Boolean(this.state.duetApiKey),
      duetWebhookConfigured: isAllowedRedirectUri((this.settings.duetWebhookUrl || '').trim()),
      dotsSseClientsCount: [...this.sseClients.dots].filter(c=>c.current()).length,
      duetSseClientsCount: [...this.sseClients.duet].filter(c=>c.current()).length,
      duetApiKeyPreview: maskApiKey(this.state.duetApiKey),
      lastActivityAt: this.lastActivityAt,
      duetLastActivityAt: this.duetLastActivityAt,
    };
  }

  async configureNgrokToken(token: string): Promise<{ ok: boolean; error?: string }> {
    const ngrokExe = findTunnelExecutable('ngrok');
    if (!ngrokExe) {
      return { ok: false, error: 'ngrok не найден в системе.' };
    }
    const clean = token.trim();
    if (!clean) return { ok: false, error: 'Пустой токен.' };
    try {
      await execFileAsync(ngrokExe, ['config', 'add-authtoken', clean], {
        timeout: 10_000,
        windowsHide: true,
      });
      this.tunnelError = undefined;
      this.callbacks.onStatusChanged();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async startTunnel(
    preferred?: 'ngrok' | 'cloudflared' | 'ssh',
    recovering = false
  ): Promise<{ ok: boolean; publicUrl?: string; error?: string }> {
    if (this.startingTunnel() || this.isShuttingDown || !this.settings.enabled) {
      return {ok:false, error:'Tunnel is already starting or the bridge is disabled.'};
    }
    const start = {epoch: this.tunnelConfigEpoch};
    this.clearReconnectTimer();
    if (!recovering) {
      this.manualTunnelStop = false;
      this.tunnelRequested = true;
      this.reconnectAttempts = 0;
    }
    this.lastPreferredProvider = preferred;
    this.tunnelStart = start;
    let result: { ok: boolean; publicUrl?: string; error?: string } | undefined;
    try {
      result = await this.startTunnelInternal(start.epoch, preferred);
      return result;
    } finally {
      if (this.tunnelStart === start) {
        this.tunnelStart = undefined;
        if (start.epoch === this.tunnelConfigEpoch) {
          if (result?.ok) this.reconnectAttempts = 0;
          else if (result?.ok === false) this.scheduleTunnelReconnect();
        }
      }
    }
  }

  private async startTunnelInternal(
    epoch: number,
    preferred?: 'ngrok' | 'cloudflared' | 'ssh'
  ): Promise<{ ok: boolean; publicUrl?: string; error?: string }> {
    const cancelled = () => !this.tunnelRunCurrent(epoch);
    const stopped = {ok:false, error:'Tunnel configuration changed or stopped.'};
    if (!this.server || !this.runningPort) {
      await this.startServer(this.settings.port || 47821);
    }
    if (cancelled() || !this.runningPort) return stopped;
    this.stopTunnel(false);
    this.tunnelError = undefined;

    const cleanDomain = normalizeNgrokDomain(this.settings.ngrokDomain);
    const staticOnly = Boolean(cleanDomain) && (preferred === undefined || preferred === 'ngrok');
    const ngrokExe = findTunnelExecutable('ngrok');
    const cfExe = staticOnly ? null : findTunnelExecutable('cloudflared');
    const sshExe = staticOnly ? null : findTunnelExecutable('ssh');
    const ngrokReady = Boolean(ngrokExe && (cleanDomain || hasNgrokAuthtoken()));
    const choice: 'ngrok' | 'cloudflared' | 'ssh' | null =
      staticOnly ? (ngrokExe ? 'ngrok' : null) : preferred === 'ssh'
        ? sshExe
          ? 'ssh'
          : cfExe
            ? 'cloudflared'
            : ngrokExe
              ? 'ngrok'
              : null
        : preferred === 'cloudflared'
          ? cfExe
            ? 'cloudflared'
            : sshExe
              ? 'ssh'
              : ngrokExe
                ? 'ngrok'
                : null
          : preferred === 'ngrok'
            ? ngrokExe
              ? 'ngrok'
              : sshExe
                ? 'ssh'
                : cfExe
                  ? 'cloudflared'
                  : null
            : ngrokReady
              ? 'ngrok'
              : sshExe
                ? 'ssh'
                : cfExe
                  ? 'cloudflared'
                  : ngrokExe
                    ? 'ngrok'
                    : null;

    if (!choice) {
      this.tunnelError = staticOnly ? 'Для заданного домена нужен ngrok. Другой туннель не запускается.' :
        'Не найден ngrok, ssh или cloudflared. Установи ngrok или вставь свой HTTPS URL.';
      this.callbacks.onStatusChanged();
      return { ok: false, error: this.tunnelError };
    }

    if (choice === 'ngrok' && ngrokExe) {
      const listenerPort = this.runningPort;
      const args = ['http', '127.0.0.1:' + listenerPort, '--log=stdout'];
      if (cleanDomain) {
        args.push(`--domain=${cleanDomain}`);
      }
      const proc = spawn(ngrokExe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.tunnelProc = proc;
      this.tunnelProvider = 'ngrok';
      let stderrBuf = '';
      proc.stdout?.on('data', (d) => {
        const txt = d.toString('utf8');
        if (txt.includes('ERR_NGROK_') || txt.includes('authentication failed')) {
          stderrBuf += txt;
        }
      });
      proc.stderr?.on('data', (d) => {
        stderrBuf += d.toString('utf8');
      });
      const onStopped = () => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.setTunnelUrl('');
          this.callbacks.onStatusChanged();
          this.scheduleTunnelReconnect();
        }
      };
      proc.once('exit', onStopped);
      proc.once('error', onStopped);

      const deadline = Date.now() + 14_000;
      while (Date.now() < deadline) {
        if (cancelled()) return stopped;
        if (this.tunnelProc !== proc || proc.exitCode !== null) break;
        try {
          const resp = await fetch('http://127.0.0.1:4040/api/tunnels', {signal: AbortSignal.timeout(1500)});
          if (resp.ok) {
            const url = matchingNgrokUrl(await resp.json(), listenerPort, cleanDomain);
            if (cancelled()) return stopped;
            if (url && this.tunnelProc === proc) {
              this.setTunnelUrl(url);
              this.tunnelError = undefined;
              this.lastPreferredProvider = 'ngrok';
              this.callbacks.onStatusChanged();
              return { ok: true, publicUrl: this.tunnelUrl };
            }
          }
        } catch {
          // ngrok API not up yet
        }
        await new Promise((r) => setTimeout(r, 350));
      }

      if (cancelled()) return stopped;
      const hint = stderrBuf.includes('authtoken') || stderrBuf.includes('ERR_NGROK_4018')
        ? 'Нужен бесплатный authtoken ngrok (dashboard.ngrok.com) — вставь его ниже.'
        : stderrBuf.trim().slice(0, 220) || 'Не удалось поднять туннель ngrok.';
      this.stopTunnel(false);
      if (!staticOnly && !preferred && cfExe) {
        return this.startTunnelInternal(epoch, 'cloudflared');
      }
      this.tunnelError = hint;
      this.callbacks.onStatusChanged();
      return { ok: false, error: hint };
    }

    if (choice === 'cloudflared' && cfExe) {
      const proc = spawn(cfExe, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.runningPort}`], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.tunnelProc = proc;
      this.tunnelProvider = 'cloudflared';
      let foundUrl = '';
      let cfLog = '';
      const onOut = (d: Buffer) => {
        const txt = d.toString('utf8');
        cfLog = (cfLog + txt).slice(-1200);
        const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m) foundUrl = m[0];
      };
      proc.stdout?.on('data', onOut);
      proc.stderr?.on('data', onOut);
      const onStopped = () => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.setTunnelUrl('');
          this.callbacks.onStatusChanged();
          this.scheduleTunnelReconnect();
        }
      };
      proc.once('exit', onStopped);
      proc.once('error', onStopped);

      const deadline = Date.now() + 22_000;
      while (!cancelled() && Date.now() < deadline && !foundUrl && this.tunnelProc === proc && proc.exitCode === null) {
        await new Promise((r) => setTimeout(r, 300));
      }
      if (cancelled()) return stopped;
      if (foundUrl && this.tunnelProc === proc) {
        this.setTunnelUrl(foundUrl);
        this.tunnelError = undefined;
        this.lastPreferredProvider = 'cloudflared';
        this.callbacks.onStatusChanged();
        return { ok: true, publicUrl: this.tunnelUrl };
      }
      this.stopTunnel(false);
      if (!preferred && ngrokReady) {
        return this.startTunnelInternal(epoch, 'ngrok');
      }
      if (!preferred && sshExe) {
        return this.startTunnelInternal(epoch, 'ssh');
      }
      this.tunnelError = cfLog.includes('429')
        ? 'Cloudflare временно ограничил бесплатные туннели (429). Вставь бесплатный ngrok token ниже — он работает стабильно.'
        : cfLog.trim().slice(-200) || 'Не удалось получить URL от cloudflared.';
      this.callbacks.onStatusChanged();
      return { ok: false, error: this.tunnelError };
    }

    if (choice === 'ssh' && sshExe) {
      const knownHosts = process.platform === 'win32' ? 'NUL' : '/dev/null';
      const proc = spawn(
        sshExe,
        [
          '-p',
          '443',
          '-o',
          'StrictHostKeyChecking=no',
          '-o',
          `UserKnownHostsFile=${knownHosts}`,
          '-o',
          'ConnectTimeout=10',
          '-o',
          'ServerAliveInterval=30',
          '-o',
          'ServerAliveCountMax=3',
          '-T',
          `-R0:127.0.0.1:${this.runningPort}`,
          'free.pinggy.io',
        ],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      this.tunnelProc = proc;
      this.tunnelProvider = 'ssh';
      let foundUrl = '';
      let sshLog = '';
      const onOut = (d: Buffer) => {
        const txt = d.toString('utf8');
        sshLog = (sshLog + txt).slice(-1200);
        const m = txt.match(/https:\/\/[a-z0-9.-]+\.(?:pinggy-free\.link|pinggy\.link|pinggy\.net)/i);
        if (m) {
          foundUrl = m[0];
        }
      };
      proc.stdout?.on('data', onOut);
      proc.stderr?.on('data', onOut);
      const onStopped = () => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.setTunnelUrl('');
          this.callbacks.onStatusChanged();
          this.scheduleTunnelReconnect();
        }
      };
      proc.once('exit', onStopped);
      proc.once('error', onStopped);

      const deadline = Date.now() + 18_000;
      while (!cancelled() && Date.now() < deadline && !foundUrl && this.tunnelProc === proc && proc.exitCode === null) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (cancelled()) return stopped;
      if (foundUrl && this.tunnelProc === proc) {
        this.setTunnelUrl(foundUrl);
        this.tunnelError = undefined;
        this.lastPreferredProvider = 'ssh';
        this.callbacks.onStatusChanged();
        return { ok: true, publicUrl: this.tunnelUrl };
      }
      this.stopTunnel(false);
      if (!preferred && cfExe) {
        return this.startTunnelInternal(epoch, 'cloudflared');
      }
      this.tunnelError = sshLog.trim().slice(-200) || 'Не удалось поднять SSH-туннель pinggy.io.';
      this.callbacks.onStatusChanged();
      return { ok: false, error: this.tunnelError };
    }

    return { ok: false, error: 'Туннель недоступен.' };
  }

  stopTunnel(byUser = false): void {
    this.clearReconnectTimer();
    if (byUser) {
      this.pendingPortRestart = undefined;
      this.tunnelConfigEpoch++;
      this.tunnelRequested = false;
      this.reconnectAttempts = 0;
      this.manualTunnelStop = true;
    }
    if (this.tunnelProc && this.tunnelProc.exitCode === null) {
      try {
        this.tunnelProc.kill();
      } catch {
        // ignore
      }
    }
    this.tunnelProc = null;
    this.setTunnelUrl('');
    this.tunnelProvider = undefined;
    this.callbacks.onStatusChanged();
  }

  generateDuetApiKey(): string {
    const key = `acc_duet_${crypto.randomBytes(24).toString('hex')}`;
    this.state.duetApiKey = key;
    this.closeSseClients();
    this.saveState();
    this.callbacks.onStatusChanged();
    return key;
  }

  revokeDuetApiKey(): void {
    delete this.state.duetApiKey;
    this.closeSseClients();
    this.saveState();
    this.callbacks.onStatusChanged();
  }

  revokeAllConnections(scope: 'all' | 'dots' | 'duet' = 'all'): void {
    const pending = this.consentPending;
    if (pending && (scope === 'all' || pending.agent === scope)) pending.cancelled = true;
    if (scope === 'all') {
      this.state = { bridgeAddress: this.state.bridgeAddress, clients: [], tokens: [], subscriptions: [] };
      this.authCodes.clear();
    } else {
      const other = scope === 'dots' ? 'duet' : 'dots';
      // Registration names/redirects are display hints, not the approved audience.
      // Drop shared or ambiguous legacy grants on either selective disconnect.
      this.state.tokens = this.state.tokens.filter(t => {
        if (t.agent !== other) return false;
        if (!t.resource) return true; // Old but explicitly single-agent, never 'any'.
        try {
          const route = new URL(t.resource).pathname;
          return other === 'duet' ? route.endsWith('/mcp/duet') : /\/mcp(?:\/worker)?$/.test(route);
        } catch { return false; }
      });
      for (const [code, grant] of this.authCodes) {
        if (grant.agent !== other) this.authCodes.delete(code);
      }
      const keep = new Set(this.state.tokens.map(t => t.clientId));
      for (const grant of this.authCodes.values()) keep.add(grant.clientId);
      if (pending?.agent === other && !pending.cancelled) keep.add(pending.clientId);
      this.state.clients = this.state.clients.filter(c => keep.has(c.clientId));
      this.state.subscriptions = this.state.subscriptions.filter(s =>
        (s.agent ?? 'dots') === other && (s.worker ? this.retainsWorkerLease(s.worker) : this.liveCallback(s.binding, other)));
      if (scope === 'duet') delete this.state.duetApiKey;
    }
    this.closeSseClients(scope);
    this.saveState();
    this.callbacks.onStatusChanged();
  }

  hasReverseDelegation(): boolean {
    return Array.from(this.tasks.values()).some(t => t.targetAgent === 'duet' && t.from === 'dots' && this.waiters.has(t.id));
  }

  private fingerprint(t: StoredToken): string { return credentialBinding('oauth', t.accessToken).fingerprint; }

  private dedicatedDuet(t: StoredToken): boolean {
    return t.agent === 'duet' && t.role === 'general' && t.scope !== WORKER_SCOPE &&
      this.resourceMatches(t.resource, '/mcp/duet') &&
      this.state.clients.some(c => c.clientId === t.clientId && c.role === 'general');
  }

  private liveCallback(binding: string | undefined, agent: CloudBridgeAgent): boolean {
    if (!binding) return false; // Old unbound subscriptions must reconnect.
    if (binding.startsWith('key:')) return agent === 'duet' && this.validOwner(binding);
    return this.state.tokens.some(t => t.scope !== WORKER_SCOPE && t.expiresAt > Date.now() &&
      this.generalResource(t, agent) &&
      binding === 'oauth:' + this.fingerprint(t));
  }

  private deliverable(sub: StoredSubscription, agent: CloudBridgeAgent): boolean {
    return !this.isShuttingDown && !this.waitingForStaticTunnel() && !sub.worker && this.state.subscriptions.includes(sub) &&
      (sub.agent ?? 'dots') === agent && Date.parse(sub.refreshBefore) > Date.now() &&
      this.liveCallback(sub.binding, agent);
  }

  validOwner(owner?: string): boolean {
    if (!owner) return false;
    if (owner.startsWith('key:')) return !!this.state.duetApiKey &&
      owner === 'key:' + credentialBinding('duet', this.state.duetApiKey).fingerprint;
    return this.state.tokens.some(t => this.dedicatedDuet(t) &&
      t.expiresAt > Date.now() && owner === 'oauth:' + this.fingerprint(t));
  }

  private workerGrant(t: StoredToken): boolean {
    return t.agent === 'dots' && t.role === 'worker' && this.resourceMatches(t.resource, '/mcp/worker') && t.scope === WORKER_SCOPE && t.expiresAt > Date.now() &&
      this.state.clients.some(c => c.clientId === t.clientId && c.role === 'worker') &&
      !this.state.tokens.some(other => other.clientId === t.clientId && other.scope !== WORKER_SCOPE);
  }

  acceptsWorker(worker: string): boolean {
    return !!this.server && this.settings.enabled && !this.waitingForStaticTunnel() && this.retainsWorkerLease(worker);
  }

  /** A suspended static route may retain a lease, but it is never an authenticated transport. */
  retainsWorkerLease(worker: string): boolean {
    return !this.isShuttingDown && this.settings.requireOAuth &&
      (this.waitingForStaticTunnel() || (!!this.server && this.settings.enabled)) &&
      this.state.tokens.some(t => this.workerGrant(t) && this.fingerprint(t) === worker);
  }

  inviteWorker(): string | undefined {
    const usable = this.state.tokens.filter(t => this.workerGrant(t)).map(t => this.fingerprint(t))
      .filter(w => !this.callbacks.workerUsed?.(w));
    return usable.length === 1 && this.acceptsWorker(usable[0]) ? usable[0] : undefined;
  }

  /** Only a wake hint goes over the callback. Only an authenticated claim_task acknowledges execution. */
  async wakeWorker(worker: string, current: () => boolean): Promise<void> {
    const sub = this.state.subscriptions.find(s => s.worker === worker && s.eventName === 'app.message.created' &&
      Date.parse(s.refreshBefore) > Date.now());
    if (!sub || !this.acceptsWorker(worker) || !current()) return;
    const eventId = 'evt_' + crypto.randomUUID(), ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({eventId, name: 'app.message.created', timestamp: new Date().toISOString(),
      data: {channel: sub.channel, message: 'Poll get_pending_tasks on the worker connection.'}, cursor: null});
    try {
      await postWebhookJson(sub.url, {'webhook-id': eventId, 'webhook-timestamp': String(ts),
        'webhook-signature': signStandardWebhook(sub.secret, eventId, ts, body), 'X-MCP-Subscription-Id': sub.id}, body, 1500);
    } catch { /* Poll remains authoritative; the durable scheduler bounds retries. */ }
  }

  /** Safe metadata only; never export prompts, progress, or standalone leases. */
  getActiveTasks(targetAgent?: CloudBridgeAgent, missionId?: string, clean = (s:string) => this.redactWakeText(s)) {
    return [...this.tasks.values()].flatMap(t =>
      !t.workerOnly && (!targetAgent || t.targetAgent === targetAgent) &&
      (missionId === undefined || t.missionId === missionId) && (t.status === 'pending' || t.status === 'in_progress')
        ? [{ taskId:t.id, missionId:t.missionId, targetAgent:t.targetAgent, status:t.status, createdAt:t.createdAt,
             ageMs:Math.max(0, Date.now() - Date.parse(t.createdAt)), title:shortPublic(t.title, 200, clean) }]
        : []);
  }

  /** Closes ACC's side only: remote execution and prior external effects cannot be cancelled. */
  cancelTask(id: string, reason: string): boolean {
    const t = this.tasks.get(id);
    if (!t || t.workerOnly || (t.status !== 'pending' && t.status !== 'in_progress')) return false;
    this.pendingNotices.delete(id);
    t.status = 'aborted';
    t.cancelledAt = new Date().toISOString();
    t.cancelReason = shortPublic(reason, 200, s => this.redactWakeText(s));
    const waiter = this.waiters.get(id);
    this.waiters.delete(id);
    waiter?.resolve({ok:false, outputText:'', errorText:t.cancelReason, aborted:true});
    this.callbacks.onStatusChanged();
    return true;
  }

  cancelMissionTasks(missionId: string, reason: string) {
    return this.getActiveTasks('dots', missionId).filter(t => this.cancelTask(t.taskId, reason))
      .map(t => ({...t, previousStatus:t.status}));
  }

  dispatchTask(params: {
    /** Internal stable key for a saved conflict task; never taken from a cloud tool argument. */
    conflictKey?: string;
    targetAgent?: CloudBridgeAgent;
    missionId: string;
    from: AgentId | 'user';
    title: string;
    prompt: string;
    /** The mission's project (repository root). */
    projectPath: string;
    /** Where the local agents work for this mission (its worktree); defaults to projectPath. */
    workspacePath?: string;
    workerOnly?: boolean;
    receiptOnly?: boolean;
    onProgress?: (line: string) => void;
  }): {
    taskId: string;
    promise: Promise<{ ok: boolean; outputText: string; errorText?: string; aborted?: boolean }>;
    abort: () => void;
    /** Close an informational notice after the separate, authoritative decision was recorded. */
    dismiss: () => void;
  } {
    const targetAgent: CloudBridgeAgent = params.targetAgent ?? 'dots';
    if (params.workerOnly || ((targetAgent === 'dots' || (targetAgent === 'duet' && params.from === 'dots'))
        && this.callbacks.standaloneBusy?.())) {
      return {taskId: '', promise: Promise.resolve({ok:false, outputText:'', errorText:'Dots slot is reserved.'}), abort:()=>{}, dismiss:()=>{}};
    }
    const prefix = targetAgent === 'duet' ? 'duet' : 'dot';
    const taskId = params.conflictKey && targetAgent==='dots'
      ? 'dot_sync_'+crypto.createHash('sha256').update(JSON.stringify([params.missionId,params.conflictKey])).digest('hex').slice(0,24)
      : `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
    // A saved conflict may be resumed after restart, never reopen a live or closed ID in this process.
    if (this.tasks.has(taskId)) {
      return {taskId:'', promise:Promise.resolve({ok:false, outputText:'', errorText:'Task ID already issued.'}), abort:()=>{}, dismiss:()=>{}};
    }
    const record: DotsTaskRecord = {
      id: taskId,
      targetAgent,
      missionId: params.missionId,
      from: params.from,
      title: params.title,
      prompt: params.prompt,
      projectPath: params.projectPath,
      workspacePath: params.workspacePath || params.projectPath,
      createdAt: new Date().toISOString(),
      status: 'pending',
      workerOnly: params.workerOnly,
      progressLines: [],
    };
    this.tasks.set(taskId, record);

    const promise = new Promise<{
      ok: boolean;
      outputText: string;
      errorText?: string;
      aborted?: boolean;
    }>((resolve) => {
      this.waiters.set(taskId, { resolve, onProgress: params.onProgress });
      this.callbacks.onStatusChanged();
      if (!params.receiptOnly && this.waiters.has(taskId)) {
        void this.emitAppMessageEvent(record, line => {
          if (this.waiters.has(taskId) && this.tasks.get(taskId) === record) params.onProgress?.(line);
        });
      }
    });

    const dismiss = () => {
      const waiter = this.waiters.get(taskId);
      if (!waiter) return;
      this.waiters.delete(taskId);
      this.pendingNotices.delete(taskId);
      record.status = 'completed';
      waiter.resolve({ ok: true, outputText: 'Уведомление закрыто.' });
      this.callbacks.onStatusChanged();
    };
    return { taskId, promise, abort: () => { if (this.tasks.get(taskId) === record) this.cancelTask(taskId, 'Отменено пользователем.'); }, dismiss };
  }

  private async emitAppMessageEvent(
    task: DotsTaskRecord,
    onProgress?: (line: string) => void
  ): Promise<void> {
    if (task.workerOnly || this.isShuttingDown) return;
    const data = {
      task_id: task.id, mission_id: task.missionId, channel: task.targetAgent === 'duet' ? 'duet' : 'default',
      from: task.from, title: task.title, prompt: task.prompt, ...cloudTaskProjectFields(task), created_at: task.createdAt,
    };
    const event = this.eventWindows[task.targetAgent].append(Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, this.redactForSharing(value)])
    ));
    const notice: PendingNotice = {task,event,receipts:new Map(),replayBudget:MAX_EXTRA_SENDS_PER_TASK};
    this.pendingNotices.set(task.id,notice);
    const clients = this.sseClients[task.targetAgent];
    if (clients.size) {
      for (const client of clients) this.sendStreamNotice(client,notice);
    }
    const tag = task.targetAgent === 'duet' ? '[duet]' : '[dots]';
    const subs = this.state.subscriptions.filter(
      (s) => s.eventName === 'app.message.created' && this.deliverable(s, task.targetAgent)
    );
    if (subs.length === 0) {
      // Optional outbound wake-up webhook for Claude Duet (e.g. Claude Code Routine /fire trigger)
      const duetHookUrl =
        task.targetAgent === 'duet' ? (this.settings.duetWebhookUrl || '').trim() : '';
      if (duetHookUrl && isAllowedRedirectUri(duetHookUrl)) {
        const hookTok = (this.settings.duetWebhookToken || '').trim();
        const project = cloudTaskProjectFields(task);
        const wakeText = [
          `New task from Agent Command Center (task_id: ${task.id}, mission_id: ${task.missionId}).`,
          `Connect to MCP server agent-command-center-duet, call get_pending_tasks(), handle the task, and call reply_to_task(task_id="${task.id}", response=...).`,
          '',
          `Title: ${task.title}`,
          `Project: ${project.project_name} (${project.project_path})`,
          ...(project.workspace_path !== project.project_path ? [`Workspace: ${project.workspace_path}`] : []),
          `Prompt:\n${task.prompt}`,
        ].join('\n');
        const reqSpec = buildDuetWakeRequest(duetHookUrl, hookTok, wakeText, {
          task_id: task.id,
          mission_id: task.missionId,
          from: task.from,
          title: task.title,
          prompt: task.prompt,
          ...project,
          created_at: task.createdAt,
        });
        if (reqSpec.isAnthropicRoutine && !reqSpec.hasToken) {
          this.appendDuetWebhookLog({
            trigger: 'task',
            outcome: 'missing_token',
            targetUrl: duetHookUrl,
            isAnthropicRoutine: true,
            missionId: task.missionId,
            reason: task.title,
            detail: 'Anthropic Routine /fire requires a Bearer token',
          });
          onProgress?.(
            `${tag} Webhook пробуждения не отправлен: для Claude Routine /fire не задан Bearer-токен (задача остаётся в get_pending_tasks())`
          );
          return;
        }
        try {
          const res = await postWebhookJson(duetHookUrl, reqSpec.headers, reqSpec.body, 15_000);
          const verdict = classifyDuetWebhookResponse(res.status, res.text);
          this.appendDuetWebhookLog({
            trigger: 'task',
            outcome: verdict.outcome,
            targetUrl: duetHookUrl,
            isAnthropicRoutine: reqSpec.isAnthropicRoutine,
            status: res.status,
            retryAfter: res.retryAfter,
            missionId: task.missionId,
            reason: task.title,
            detail: verdict.ok ? undefined : 'HTTP ' + res.status,
          });
          if (verdict.ok) {
            if (!task.workerOnly && !this.isShuttingDown && this.settings.duetWebhookUrl?.trim() === duetHookUrl &&
                (this.settings.duetWebhookToken || '').trim() === hookTok) this.recordVerifiedSuccess('duet');
            onProgress?.(
              `${tag} Отправлен webhook-триггер пробуждения (HTTP ${res.status}) — ожидаю ответ Claude Duet через reply_to_task…`
            );
            return;
          }
          if (verdict.rateLimited) {
            onProgress?.(
              `${tag} Webhook пробуждения получил ожидаемый лимит Claude Code (HTTP ${res.status}${res.retryAfter ? `, Retry-After: ${res.retryAfter}` : ''}) — задача остаётся в get_pending_tasks()`
            );
            return;
          }
          onProgress?.(
            `${tag} Webhook пробуждения вернул HTTP ${res.status} (задача остаётся в get_pending_tasks())`
          );
          return;
        } catch {
          this.appendDuetWebhookLog({
            trigger: 'task',
            outcome: 'network_error',
            targetUrl: duetHookUrl,
            isAnthropicRoutine: reqSpec.isAnthropicRoutine,
            missionId: task.missionId,
            reason: task.title,
            detail: 'network or timeout',
          });
          onProgress?.(
            `${tag} Ошибка сети при пробуждении (задача остаётся в get_pending_tasks())`
          );
          return;
        }
      }

      onProgress?.(
        task.targetAgent === 'duet'
          ? `${tag} Задача поставлена в очередь get_pending_tasks() для Claude Duet. Проверь задачи в Duet или укажи Routine Webhook в Настройках для мгновенного пробуждения.`
          : this.getPushReadiness('dots').sse_clients > 0
            ? `${tag} Задача передана через SSE; доступна в get_pending_tasks().`
            : `${tag} Нет активной подписки или SSE. Задача в get_pending_tasks(); переподключи Dots или проверь очередь вручную.`
      );
      return;
    }

    for (const sub of subs) await this.sendTaskCallback(notice,sub,false,onProgress);
  }

  getPushReadiness(agent: CloudBridgeAgent) {
    if (!this.runningPort || !this.settings.enabled || this.isShuttingDown || this.waitingForStaticTunnel())
      return {webhook_subscriptions:0,sse_clients:0,ready:false};
    const webhook_subscriptions = this.state.subscriptions.filter(s=>s.eventName===TASK_EVENT && this.deliverable(s,agent)).length;
    const sse_clients = [...this.sseClients[agent]].filter(c=>c.current()).length;
    return {webhook_subscriptions,sse_clients,ready:webhook_subscriptions+sse_clients>0};
  }

  private pending(notice:PendingNotice) {
    const t = notice.task;
    return !this.isShuttingDown && this.runningPort>0 && this.settings.enabled && !t.workerOnly && t.status==='pending' &&
      this.pendingNotices.get(t.id)===notice && this.waiters.has(t.id);
  }

  private sendStreamNotice(client:SseClient, notice:PendingNotice) {
    if (!client.current()) { client.cleanup(); return; }
    if (!this.pending(notice) || client.seen.has(notice.event)) return;
    const event = notice.event;
    client.seen.add(event);
    const frame = {jsonrpc:'2.0',method:'notifications/message',params:{level:'info',logger:'agent-command-center',data:event}};
    client.send(`event: message\nid: ${event.eventId}\ndata: ${JSON.stringify(frame)}\n\n`);
  }

  private replayStream(agent:CloudBridgeAgent,client:SseClient,lastId?:string) {
    if (!client.binding || !client.current()) return;
    if (client.lastReplay!==undefined && Date.now()-client.lastReplay<REPLAY_COOLDOWN) return;
    client.lastReplay=Date.now();
    const window = this.eventWindows[agent];
    let after = lastId && window.sequenceOf(lastId) || 0;
    if (lastId && !after) for (const {task,event} of this.pendingNotices.values()) {
      if (task.targetAgent===agent && event.eventId===lastId) {after=Number(event.cursor.split('_').at(-1));break;}
    }
    for (const n of this.pendingNotices.values()) if (n.task.targetAgent===agent) {
      // Retain the resume boundary for later tool calls on this connection, too.
      if (Number(n.event.cursor.split('_').at(-1))<=after) client.seen.add(n.event);
      else if (!client.seen.has(n.event) && this.pending(n)) {
        const attempt=this.admitDelivery(n,'sse:'+client.binding,true);
        if (attempt) {
          this.sendStreamNotice(client,n);
          attempt.sending=false;
        }
      }
    }
  }

  private async replaySubscription(agent:CloudBridgeAgent,sub:StoredSubscription) {
    if (this.replaying.has(sub) || !this.deliverable(sub,agent)) return;
    const last=this.lastSweep.get(sub);
    if (last!==undefined && Date.now()-last<REPLAY_COOLDOWN) return;
    this.lastSweep.set(sub,Date.now());
    this.replaying.add(sub);
    try {
      // Snapshot the finite backlog. New tasks follow the live dispatch path.
      for (const n of [...this.pendingNotices.values()]) {
        if (!this.deliverable(sub,agent)) return;
        if (n.task.targetAgent===agent) await this.sendTaskCallback(n,sub,true);
      }
    } finally { this.replaying.delete(sub); }
  }

  private admitDelivery(notice:PendingNotice,key:string,replay:boolean) {
    const prior=notice.receipts.get(key), now=Date.now();
    if (prior && (prior.sending || prior.attempts>=MAX_ATTEMPTS_PER_RECIPIENT || now-prior.last<REPLAY_COOLDOWN)) return;
    if (replay && notice.replayBudget<=0) return;
    if (replay) notice.replayBudget--;
    const attempt={attempts:(prior?.attempts ?? 0)+1,last:now,sending:true};
    notice.receipts.set(key,attempt);
    return attempt;
  }

  private async sendTaskCallback(notice:PendingNotice,sub:StoredSubscription,replay:boolean,onProgress?:(line:string)=>void) {
    const {task,event}=notice;
    if (!this.pending(notice) || !this.deliverable(sub,task.targetAgent)) return;
    const attempt=this.admitDelivery(notice,this.recipientKey.get(sub) ?? sub.id,replay);
    if (!attempt) return;
    const {eventId,timestamp}=event;
    const tag=task.targetAgent==='dots'?'[dots]':'[duet]';
    const payload = {
      eventId,
      name: 'app.message.created',
      timestamp,
      data: {
        task_id: task.id,
        mission_id: task.missionId,
        channel: sub.channel || (task.targetAgent === 'duet' ? 'duet' : 'default'),
        from: task.from,
        title: task.title,
        prompt: task.prompt,
        ...cloudTaskProjectFields(task),
        created_at: task.createdAt,
      },
      cursor: event.cursor,
    };
    const rawBody = JSON.stringify(payload);
    const tsSec = Math.floor(Date.now() / 1000);
    try {
      const signature = signStandardWebhook(sub.secret, eventId, tsSec, rawBody);
      const res = await postWebhookJson(
        sub.url,
        {
          'webhook-id': eventId,
          'webhook-timestamp': String(tsSec),
          'webhook-signature': signature,
          'X-MCP-Subscription-Id': sub.id,
        },
        rawBody
      );
      if (res.status >= 200 && res.status < 300) {
        if (!task.workerOnly && this.deliverable(sub, task.targetAgent)) this.recordVerifiedSuccess(task.targetAgent);
        const agentLabel = task.targetAgent === 'duet' ? 'Duet' : 'Dot';
        onProgress?.(`${tag} Отправлено MCP-событие app.message.created → ${sub.id} (ожидаю ответ ${agentLabel}…)`);
      } else {
        onProgress?.(`${tag} Webhook ${sub.id} вернул HTTP ${res.status}`);
      }
    } catch {
      onProgress?.(`${tag} Ошибка сети при доставке webhook ${sub.id}.`);
    } finally { attempt.sending=false; }
  }

  /** True when the bridge is reachable from the internet (tunnel running or public URL set). */
  private isPubliclyExposed(): boolean {
    return Boolean(this.tunnelProc || this.tunnelUrl || (this.settings.publicUrl || '').trim());
  }

  /**
   * Requests without an Origin header come from servers/CLIs (ChatGPT's backend, curl) and are
   * allowed. Browser requests must come from ChatGPT, the bridge's own public origin (the consent
   * form) or the local origin. This blocks drive-by requests from arbitrary websites and DNS
   * rebinding (MCP spec: servers MUST validate the Origin header).
   */
  private isOriginAllowed(originHeader: string | undefined, req?: http.IncomingMessage): boolean {
    if (!originHeader) return true;
    const origin = originHeader.trim().replace(/\/+$/, '').toLowerCase();
    if (TRUSTED_BROWSER_ORIGINS.has(origin)) return true;
    const own = [this.tunnelUrl, this.settings.publicUrl || '']
      .map((u) => {
        try {
          return u.trim() ? new URL(u.trim()).origin.toLowerCase() : '';
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    if (own.includes(origin)) return true;
    // Only panel callers supply req for forwarded-origin comparison. They require bridge auth
    // independently of Host/forwarded headers; do not grant this exception to anonymous local MCP.
    if (req && req.headers['x-forwarded-host'] && this.panelHttps(req)) {
      try {
        if (new URL(this.statusPanelBase(req)).origin.toLowerCase() === origin) return true;
      } catch {
        return false;
      }
    }
    if (this.runningPort > 0) {
      return (
        origin === `http://127.0.0.1:${this.runningPort}` ||
        origin === `http://localhost:${this.runningPort}`
      );
    }
    return false;
  }

  private setCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (origin && this.isOriginAllowed(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Key, Accept, Mcp-Session-Id, MCP-Protocol-Version'
    );
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
  }

  private async readRequestBody(req: http.IncomingMessage, limit = MAX_REQUEST_BODY_BYTES): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > limit) {
        throw new Error('Request body too large');
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /** Exact redirect_uri match against the client's registration (RFC 6749 §3.1.2, OAuth 2.1). */
  private validateAuthorizeClient(
    clientId: string,
    redirectUri: string
  ): { client: RegisteredClient } | { error: string } {
    const client = this.state.clients.find((c) => c.clientId === clientId);
    if (!client) return { error: 'Неизвестный client_id. Клиент должен сначала зарегистрироваться.' };
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return { error: 'redirect_uri не совпадает с зарегистрированным для этого клиента.' };
    }
    if (!isAllowedRedirectUri(redirectUri)) {
      return { error: 'redirect_uri должен быть https:// (или http://localhost).' };
    }
    return { client };
  }

  /** Confidential clients must present their secret (client_secret_post or client_secret_basic). */
  private authenticateClient(
    client: RegisteredClient | undefined,
    params: Record<string, string>,
    req: http.IncomingMessage
  ): boolean {
    if (!client) return false;
    if (!client.clientSecret) return true; // public client: PKCE protects the code
    let presented = params.client_secret || '';
    const authHeader = String(req.headers.authorization || '');
    if (!presented && authHeader.startsWith('Basic ')) {
      try {
        const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        if (sep > 0 && decodeURIComponent(decoded.slice(0, sep)) === client.clientId) {
          presented = decodeURIComponent(decoded.slice(sep + 1));
        }
      } catch {
        return false;
      }
    }
    return Boolean(presented) && safeEqual(presented, client.clientSecret);
  }

  private sendHtmlError(res: http.ServerResponse, status: number, message: string): void {
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html lang="ru"><head><meta charset="utf-8" /><title>Agent Command Center</title></head>` +
        `<body style="font-family:-apple-system,Segoe UI,sans-serif;padding:40px;color:#1f1f1e">` +
        `<h2 style="font-size:17px">Подключение отклонено</h2><p style="font-size:14px;color:#5c5b57">${esc(message)}</p></body></html>`
    );
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }

  private panelHttps(req: http.IncomingMessage): boolean {
    return Boolean(
      (req.socket as import('node:tls').TLSSocket).encrypted ||
        String(req.headers['x-forwarded-proto'] || '')
          .split(',')[0]
          .trim()
          .toLowerCase() === 'https'
    );
  }

  private panelCredential(raw: string): Binding | undefined {
    if (!raw || raw.length > 2048) return undefined;
    if (this.state.duetApiKey && safeEqual(this.state.duetApiKey, raw)) return credentialBinding('duet', raw);
    if (this.state.tokens.some((t) => t.scope !== WORKER_SCOPE && this.generalResource(t) && t.expiresAt > Date.now() && safeEqual(t.accessToken, raw)))
      return credentialBinding('oauth', raw);
  }

  private activePanelBinding = (binding: Binding) => {
    const matches = (token: string) =>
      safeEqual(credentialBinding(binding.kind, token).fingerprint, binding.fingerprint);
    return binding.kind === 'duet'
      ? !!this.state.duetApiKey && matches(this.state.duetApiKey)
      : this.state.tokens.some((t) => t.scope !== WORKER_SCOPE && this.generalResource(t) && t.expiresAt > Date.now() && matches(t.accessToken));
  };

  private async handleStatus(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const api = url.pathname === '/api/status',
      login = url.pathname === '/status/auth';
    const nonce = crypto.randomBytes(18).toString('base64');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" +
        nonce +
        "'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    );
    const html = (code: number, body: string) => {
      res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    const unauthorized = (limited = false) => {
      res.setHeader('WWW-Authenticate', 'Bearer');
      if (limited) res.setHeader('Retry-After', '60');
      if (api) this.sendJson(res, limited ? 429 : 401, { error: limited ? 'rate_limited' : 'unauthorized' });
      else {
        const form = this.panelSessions.form(origin, secure);
        res.setHeader('Set-Cookie',form.cookie);
        html(limited ? 429 : 401, loginPage(limited, form.proof));
      }
    };
    if (req.method !== (login ? 'POST' : 'GET')) {
      res.setHeader('Allow', login ? 'POST' : 'GET');
      this.sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const forwarded = Boolean(
      req.headers.forwarded ||
        req.headers['x-forwarded-host'] ||
        req.headers['x-forwarded-proto'] ||
        req.headers['x-forwarded-for']
    );
    const loopbackHost = /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(req.headers.host || '');
    const peer = req.socket.remoteAddress || '';
    const loopbackPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer);
    const required =
      this.settings.requireOAuth || this.isPubliclyExposed() || forwarded || !loopbackHost || !loopbackPeer;
    const external = this.statusPanelBase(req);
    const localRequest = !forwarded && loopbackHost && loopbackPeer;
    const secure = this.panelHttps(req) || (!localRequest && external.startsWith('https://'));
    let origin: string;
    try {
      const u = new URL(localRequest ? (secure ? 'https://' : 'http://') + req.headers.host : external);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password)
        throw new Error('Invalid origin');
      origin = u.origin.toLowerCase();
    } catch {
      this.sendJson(res, 400, { error: 'invalid_origin' });
      return;
    }
    // No accepted query parameters. In particular a valid header/cookie does not rescue a token URL.
    if (url.search) {
      unauthorized();
      return;
    }
    const from = req.headers.origin;
    const opaqueForm = login && from === 'null';
    if ((login && req.headers['sec-fetch-site'] === 'cross-site') ||
        (from && !opaqueForm && (!this.isOriginAllowed(from, req) || from.toLowerCase() !== origin))) {
      this.sendJson(res, 403, { error: 'forbidden_origin' });
      return;
    }
    if (login) {
      if (this.panelSessions.locked(peer)) {
        unauthorized(true);
        return;
      }
      if ((req.headers['content-type'] || '').split(';')[0].trim() !== 'application/x-www-form-urlencoded') {
        this.sendJson(res, 415, { error: 'unsupported_media_type' });
        return;
      }
      let form: URLSearchParams;
      try {
        form = new URLSearchParams(await this.readRequestBody(req, 8192));
      } catch {
        this.sendJson(res, 413, { error: 'request_too_large' });
        return;
      }
      if (opaqueForm && !this.panelSessions.validForm(req.headers.cookie, form.get('proof') || '', origin, secure)) {
        this.sendJson(res,403,{error:'invalid_form'});return;
      }
      const values = form.getAll('token');
      const binding = values.length === 1 && this.panelCredential(values[0].trim());
      if (!binding) {
        this.panelSessions.fail(peer);
        unauthorized();
        return;
      }
      this.panelSessions.success(peer);
      res.setHeader('Set-Cookie', this.panelSessions.issue(binding, origin, secure));
      res.writeHead(303, { Location: '/status' });
      res.end();
      return;
    }
    const bearer = /^Bearer\s+([^\s]+)$/i.exec(String(req.headers.authorization || ''))?.[1] || '';
    const binding =
      this.panelCredential(bearer) || this.panelCredential(String(req.headers['x-api-key'] || '').trim());
    if (this.state.tokens.some(t => t.scope === WORKER_SCOPE && safeEqual(t.accessToken, bearer))) {
      unauthorized(); return;
    }
    const session = this.panelSessions.valid(req.headers.cookie, origin, secure, this.activePanelBinding);
    if (required && !binding && !session) {
      unauthorized();
      return;
    }
    if (!this.callbacks.onGetStatusPanel) {
      this.sendJson(res, 503, { error: 'status_unavailable' });
      return;
    }
    // Authenticate first; unauthorized requests must not even obtain the snapshot.
    const who=()=>this.panelSessions.viewer(req.headers.cookie,origin,secure,this.activePanelBinding);
    const initial=who();
    // Private rows are bound to this precise cookie session, not just to its reusable bridge key.
    const same=()=>{const s=who();return !!initial && s?.tag===initial.tag &&
      (!binding || (binding.kind===s.binding.kind && binding.fingerprint===s.binding.fingerprint));};
    const viewer:Viewer|undefined=initial && same()?{tag:initial.tag,current:same}:
      binding?{current:()=>this.activePanelBinding(binding)}:undefined;
    const data = await this.callbacks.onGetStatusPanel(viewer);
    if(data.board){
      const allow=(r:string)=>this.callbacks.onPanelBoardAllowed?.(r,viewer)===true;
      data.board.rows=data.board.rows.filter(row=>allow(row.repo));data.board.unavailable=data.board.unavailable.filter(allow);
      if(!viewer?.current())delete data.board;
    }
    // Credentials can be revoked while an asynchronous snapshot is being prepared.
    if (
      required &&
      !(binding && this.activePanelBinding(binding)) &&
      !this.panelSessions.valid(req.headers.cookie, origin, secure, this.activePanelBinding)
    ) {
      unauthorized();
      return;
    }
    if (binding && !api && !session)
      res.setHeader('Set-Cookie', this.panelSessions.issue(binding, origin, secure));
    if (api) this.sendJson(res, 200, data);
    else html(200, statusPage(data, nonce));
  }

  /** Revocation drops only the affected audience/grants, including ambiguous grants removed by selective revoke. */
  private closeSseClients(scope?: CloudBridgeAgent | 'all'): void {
    for (const agent of ['dots', 'duet'] as const) {
      for (const client of this.sseClients[agent]) {
        if (scope === 'all' || scope === agent || !client.current()) client.cleanup();
      }
    }
  }

  private openEventStream(req: http.IncomingMessage, res: http.ServerResponse, agent: CloudBridgeAgent,
      workerRoute: boolean, binding: string | undefined, current: () => boolean): void {
    if (!current()) { this.sendJson(res, 401, {error:'unauthorized'}); return; }
    // Workers retain their idle transport, but never join an ordinary audience.
    const clients = workerRoute ? undefined : this.sseClients[agent];
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clients?.delete(client);
      if (!res.destroyed && !res.writableEnded) {
        if (res.writableNeedDrain) res.destroy();
        else res.end();
      }
      if (clients) this.callbacks.onStatusChanged();
    };
    const send = (frame: string) => {
      if (closed) return;
      // Do not accumulate frames on a stalled socket. An ordinary client can recover with poll.
      if (res.destroyed || res.writableEnded || res.writableNeedDrain) { cleanup(); return; }
      try { res.write(frame); } catch { cleanup(); }
    };
    const client = { binding, current, cleanup, send, seen:new WeakSet<BridgeEvent>() };
    const heartbeat = setInterval(() => {
      if (current()) send(': keepalive\n\n');
      else cleanup();
    }, 20_000);
    heartbeat.unref();
    for (const connection of [req, res]) {
      connection.once('close', cleanup);
      connection.once('error', cleanup);
    }
    clients?.add(client);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive',
    });
    send(': connected\n\n');
    if (clients && !closed) {
      const last=req.headers['last-event-id'];
      this.replayStream(agent,client,typeof last==='string' ? last : undefined);
      this.callbacks.onStatusChanged();
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      this.sendJson(res, 400, { error: 'invalid_url' });
      return;
    }
    const addressEpoch = this.addressEpoch;
    const origin = bridgeRequestBase(req.headers.host, this.runningPort, this.configuredBase());
    if (!origin) {
      this.sendJson(res, 403, { error: 'forbidden_host' });
      return;
    }
    // Do not authorize either the suspended public grants or temporary loopback
    // grants before the tunnel actually reports its address. Host checks stay live.
    if (this.waitingForStaticTunnel()) {
      this.sendJson(res, 503, {error:'tunnel_unavailable'});
      return;
    }
    if (['/status', '/status/', '/api/status', '/status/auth'].includes(reqUrl.pathname)) {
      try {
        await this.handleStatus(req, res, reqUrl);
      } catch {
        if (!res.headersSent) this.sendJson(res, 503, { error: 'status_unavailable' });
        else res.end();
      }
      return;
    }
    const addressCurrent = () => !this.isShuttingDown && this.addressEpoch === addressEpoch;
    this.setCorsHeaders(req, res);
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!this.isOriginAllowed(originHeader)) {
      this.sendJson(res, 403, { error: 'forbidden_origin' });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const pathname = reqUrl.pathname;

    try {
      // Health check
      if (req.method === 'GET' && pathname === '/health') {
        const dotsSubs = this.state.subscriptions.filter((s) => (s.agent ?? 'dots') === 'dots').length;
        const duetSubs = this.state.subscriptions.filter((s) => s.agent === 'duet').length;
        this.sendJson(res, 200, {
          ok: true,
          service: 'agent-command-center-cloud-bridge',
          endpoints: ['/mcp', '/mcp/duet'],
          subscriptions: this.state.subscriptions.length,
          dotsSubscriptions: dotsSubs,
          duetSubscriptions: duetSubs,
        });
        return;
      }

      // RFC 9728 OAuth Protected Resource Metadata (Dots /mcp and Claude Duet /mcp/duet)
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp' ||
          pathname === '/.well-known/oauth-protected-resource/mcp/worker' ||
          pathname === '/.well-known/oauth-protected-resource/mcp/duet')
      ) {
        const isDuetMeta = pathname.endsWith('/mcp/duet');
        this.sendJson(res, 200, {
          resource: pathname.endsWith('/worker') ? origin + '/mcp/worker' : isDuetMeta ? `${origin}/mcp/duet` : `${origin}/mcp`,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
          scopes_supported: pathname.endsWith('/worker') ? [WORKER_SCOPE] : ['mcp:tools', 'mcp:events', 'offline_access'],
        });
        return;
      }

      // RFC 8414 OAuth Authorization Server Metadata (root & path-inserted variants)
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-authorization-server' ||
          pathname === '/.well-known/oauth-authorization-server/mcp' ||
          pathname === '/.well-known/oauth-authorization-server/mcp/worker' ||
          pathname === '/.well-known/openid-configuration/mcp/worker' ||
          pathname === '/.well-known/oauth-authorization-server/mcp/duet' ||
          pathname === '/.well-known/openid-configuration' ||
          pathname === '/.well-known/openid-configuration/mcp' ||
          pathname === '/.well-known/openid-configuration/mcp/duet')
      ) {
        this.sendJson(res, 200, {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          revocation_endpoint: `${origin}/oauth/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
          scopes_supported: pathname.endsWith('/worker') ? [WORKER_SCOPE] : ['mcp:tools', 'mcp:events', 'offline_access'],
        });
        return;
      }

      // RFC 7591 Dynamic Client Registration
      if (req.method === 'POST' && pathname === '/oauth/register') {
        const raw = await this.readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const clientId = `acc_cli_${crypto.randomBytes(12).toString('hex')}`;
        const clientSecret = `acc_sec_${crypto.randomBytes(18).toString('hex')}`;
        const redirectUris = Array.isArray(body.redirect_uris)
          ? body.redirect_uris.map(String)
          : [];
        if (redirectUris.length === 0 || redirectUris.length > 10 || !redirectUris.every(isAllowedRedirectUri)) {
          this.sendJson(res, 400, {
            error: 'invalid_redirect_uri',
            error_description: 'redirect_uris must be 1-10 https:// (or http://localhost) URLs',
          });
          return;
        }
        const inferredAgent = inferCloudAgentFromMetadata({
          redirectUris,
          clientName: typeof body.client_name === 'string' ? body.client_name : undefined,
        });
        const fallbackName =
          inferredAgent === 'duet' ? 'Claude Duet' : 'OpenAI Dots / ChatGPT';
        const clientName = String(body.client_name || fallbackName).slice(0, 100);
        const authMethod = String(body.token_endpoint_auth_method || 'none');

        // Registration is unauthenticated: cap stored clients, evicting the oldest without tokens.
        while (this.state.clients.length >= MAX_REGISTERED_CLIENTS) {
          const idx = this.state.clients.findIndex(
            (c) => !this.state.tokens.some((t) => t.clientId === c.clientId)
          );
          this.state.clients.splice(idx === -1 ? 0 : idx, 1);
        }

        this.state.clients.push({
          clientId,
          clientSecret: authMethod === 'none' ? undefined : clientSecret,
          clientName,
          redirectUris,
          agent: inferredAgent,
          createdAt: new Date().toISOString(),
        });
        this.saveState();
        this.callbacks.onStatusChanged();

        this.sendJson(res, 201, {
          client_id: clientId,
          ...(authMethod === 'none' ? {} : { client_secret: clientSecret }),
          client_name: clientName,
          redirect_uris: redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: authMethod,
        });
        return;
      }

      // OAuth 2.1 Authorization Screen (GET + POST)
      if (pathname === '/oauth/authorize') {
        if (req.method === 'GET') {
          const clientId = reqUrl.searchParams.get('client_id') || '';
          const redirectUri = reqUrl.searchParams.get('redirect_uri') || '';
          const state = reqUrl.searchParams.get('state') || '';
          const codeChallenge = reqUrl.searchParams.get('code_challenge') || '';
          const codeChallengeMethod = reqUrl.searchParams.get('code_challenge_method') || 'S256';
          const resource = reqUrl.searchParams.get('resource') || '';
          const scope = resource === origin + '/mcp/worker' ? WORKER_SCOPE : reqUrl.searchParams.get('scope') || 'mcp:tools mcp:events offline_access';

          // Never redirect to an unvalidated redirect_uri: show the error here instead.
          const checked = this.validateAuthorizeClient(clientId, redirectUri);
          if ('error' in checked) {
            this.sendHtmlError(res, 400, checked.error);
            return;
          }
          if (!codeChallenge || codeChallengeMethod !== 'S256') {
            this.sendHtmlError(res, 400, 'Требуется PKCE (code_challenge_method=S256).');
            return;
          }
          // An omitted resource selects only ordinary Dots. Branding is not authority.
          const audience = resource || origin + '/mcp';
          if (![origin + '/mcp', origin + '/mcp/duet', origin + '/mcp/worker'].includes(audience) ||
              (scope === WORKER_SCOPE && audience !== origin + '/mcp/worker')) {
            this.sendHtmlError(res, 400, 'Неизвестный ресурс или область доступа.'); return;
          }
          const targetAgent = audience === origin + '/mcp/duet' ? 'duet' : 'dots';
          const agentBrand = targetAgent === 'duet' ? 'Claude Duet' : 'OpenAI Dots';
          const clientName = checked.client.clientName || agentBrand;

          const esc = (s: string) =>
            s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Frame-Options': 'DENY',
            // No form-action: Chrome applies it to the post-submit redirect to the client's redirect_uri
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          });
          res.end(`<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Подключение ${esc(agentBrand)} — Agent Command Center</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f7f7f5; color: #1f1f1e; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 420px; background: #fff; border: 1px solid #eaeae6; border-radius: 16px; padding: 28px; box-shadow: 0 10px 30px rgba(0,0,0,0.06); }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13.5px; color: #5c5b57; line-height: 1.55; margin: 0 0 18px; }
    .meta { background: #f7f7f5; border: 1px solid #eaeae6; border-radius: 10px; padding: 10px 12px; font-size: 12px; color: #4b4a46; margin-bottom: 18px; }
    .actions { display: flex; gap: 10px; }
    button { flex: 1; padding: 10px 14px; border-radius: 10px; font-size: 13px; font-weight: 500; cursor: pointer; border: 1px solid #e2e1dc; background: #fff; color: #1f1f1e; }
    button.primary { background: #1f1f1e; color: #fff; border-color: #1f1f1e; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Подключить ${esc(agentBrand)} к ACC?</h1>
    <p>Клиент <strong>${esc(clientName)}</strong> запрашивает доступ к MCP-инструментам и событиям твоего Agent Command Center (Claude, Codex, Antigravity).</p>
    <div class="meta">Права: ${esc(scope)}<br />Возврат на: ${esc(new URL(redirectUri).host)}</div>
    <p>После нажатия «Разрешить» подтвердите подключение в окне Agent Command Center на своём компьютере.</p>
    <form method="POST" action="/oauth/authorize" class="actions">
      <input type="hidden" name="client_id" value="${esc(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${esc(redirectUri)}" />
      <input type="hidden" name="state" value="${esc(state)}" />
      <input type="hidden" name="code_challenge" value="${esc(codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${esc(codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${esc(scope)}" />
      <input type="hidden" name="resource" value="${esc(resource)}" />
      <button type="submit" name="decision" value="deny">Отмена</button>
      <button type="submit" name="decision" value="approve" class="primary">Разрешить подключение</button>
    </form>
  </div>
</body>
</html>`);
          return;
        }

        if (req.method === 'POST') {
          const raw = await this.readRequestBody(req);
          const form = new URLSearchParams(raw);
          const decision = form.get('decision') || '';
          const redirectUri = form.get('redirect_uri') || '';
          const state = form.get('state') || '';
          const clientId = form.get('client_id') || '';
          const codeChallenge = form.get('code_challenge') || '';
          const codeChallengeMethod = form.get('code_challenge_method') || 'S256';
          const resource = form.get('resource') || '';
          const scope = resource === origin + '/mcp/worker' ? WORKER_SCOPE : form.get('scope') || 'mcp:tools mcp:events offline_access';

          const checked = this.validateAuthorizeClient(clientId, redirectUri);
          if ('error' in checked) {
            this.sendHtmlError(res, 400, checked.error);
            return;
          }
          if (!codeChallenge || codeChallengeMethod !== 'S256') {
            this.sendHtmlError(res, 400, 'Требуется PKCE (code_challenge_method=S256).');
            return;
          }

          // An omitted resource selects only ordinary Dots. Branding is not authority.
          const audience = resource || origin + '/mcp';
          if (![origin + '/mcp', origin + '/mcp/duet', origin + '/mcp/worker'].includes(audience) ||
              (scope === WORKER_SCOPE && audience !== origin + '/mcp/worker')) {
            this.sendHtmlError(res, 400, 'Неизвестный ресурс или область доступа.'); return;
          }
          const targetAgent = audience === origin + '/mcp/duet' ? 'duet' : 'dots';

          const target = new URL(redirectUri);
          const deny = () => {
            target.searchParams.set('error', 'access_denied');
            if (state) target.searchParams.set('state', state);
            res.writeHead(302, { Location: target.toString() });
            res.end();
          };
          if (decision !== 'approve') {
            deny();
            return;
          }

          // The web click is not enough: the person at the desktop must confirm in the app.
          if (!addressCurrent()) { deny(); return; }
          if (this.consentPending || Date.now() < this.consentCooldownUntil) {
            this.sendHtmlError(
              res,
              429,
              'Уже ожидается подтверждение другого подключения или недавно был отказ. Попробуйте через минуту.'
            );
            return;
          }
          const pending = this.consentPending = { agent: targetAgent, clientId, cancelled: false };
          let approvedOnDesktop = false;
          let consentTimer: NodeJS.Timeout | undefined;
          try {
            approvedOnDesktop = this.callbacks.onConfirmConnection
              ? await Promise.race([
                  this.callbacks.onConfirmConnection({
                    clientName: checked.client.clientName,
                    clientId,
                    redirectUri,
                    scope,
                    targetAgent, resource: audience,
                  }),
                  new Promise<boolean>((resolve) => {
                    consentTimer = setTimeout(() => resolve(false), CONSENT_TIMEOUT_MS);
                  }),
                ])
              : false;
          } catch {
            approvedOnDesktop = false;
          } finally {
            if (consentTimer) clearTimeout(consentTimer);
            this.consentPending = undefined;
          }
          if (!addressCurrent()) { deny(); return; }
          if (!approvedOnDesktop || pending.cancelled) {
            this.consentCooldownUntil = Date.now() + CONSENT_COOLDOWN_MS;
            deny();
            return;
          }

          const role = scope === WORKER_SCOPE ? 'worker' : 'general';
          // A worker connection cannot double as a control connection. Recheck after consent.
          const liveClient = this.state.clients.find(c => c.clientId === clientId);
          if (liveClient !== checked.client || (liveClient.role && liveClient.role !== role) ||
              (role === 'worker' && (targetAgent !== 'dots' || !this.resourceMatches(audience, '/mcp/worker') ||
                this.state.tokens.some(t => t.clientId === clientId && t.scope !== WORKER_SCOPE)))) {
            deny(); return;
          }
          liveClient.role = role;
          this.saveState();
          const code = `code_${crypto.randomBytes(20).toString('hex')}`;
          this.authCodes.set(code, {
            code,
            clientId,
            redirectUri,
            codeChallenge,
            codeChallengeMethod,
            scope,
            resource: audience, role,
            agent: targetAgent,
            expiresAt: Date.now() + 5 * 60_000,
          });
          target.searchParams.set('code', code);
          if (state) target.searchParams.set('state', state);
          res.writeHead(302, { Location: target.toString() });
          res.end();
          return;
        }
      }

      // OAuth 2.1 Token Endpoint (Authorization Code + PKCE & Refresh Token)
      if (req.method === 'POST' && pathname === '/oauth/token') {
        const raw = await this.readRequestBody(req);
        const contentType = String(req.headers['content-type'] || '');
        let params: Record<string, string> = {};
        if (contentType.includes('application/json')) {
          params = JSON.parse(raw || '{}') as Record<string, string>;
        } else {
          const usp = new URLSearchParams(raw);
          usp.forEach((v, k) => {
            params[k] = v;
          });
        }

        const grantType = params.grant_type;
        if (grantType === 'authorization_code') {
          const code = params.code || '';
          const rec = this.authCodes.get(code);
          // Codes are single-use: burn on any redemption attempt (also stops brute-forcing PKCE)
          this.authCodes.delete(code);
          if (!rec || rec.expiresAt < Date.now()) {
            this.sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired code' });
            return;
          }
          if (
            (params.client_id && params.client_id !== rec.clientId) ||
            (params.redirect_uri && params.redirect_uri !== rec.redirectUri)
          ) {
            this.sendJson(res, 400, { error: 'invalid_grant', error_description: 'Code was issued to another client' });
            return;
          }
          const codeClient = this.state.clients.find((c) => c.clientId === rec.clientId);
          if (!this.authenticateClient(codeClient, params, req)) {
            this.sendJson(res, 401, { error: 'invalid_client' });
            return;
          }
          const verifier = params.code_verifier || '';
          if (!rec.codeChallenge || !verifier || !safeEqual(base64UrlSha256(verifier), rec.codeChallenge)) {
            this.sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
            return;
          }

          const currentResource = rec.role === 'worker'
            ? this.resourceMatches(rec.resource, '/mcp/worker') : this.generalResource(rec);
          if (!addressCurrent() || !codeClient || rec.role !== codeClient.role || !currentResource ||
              (params.resource !== undefined && params.resource !== rec.resource) ||
              (params.scope !== undefined && params.scope !== rec.scope)) {
            this.sendJson(res, 400, {error:'invalid_grant'}); return;
          }
          const tokenAgent = rec.agent;

          const accessToken = `acc_at_${crypto.randomBytes(24).toString('hex')}`;
          const refreshToken = `acc_rt_${crypto.randomBytes(24).toString('hex')}`;
          const expiresIn = rec.scope === WORKER_SCOPE ? 2 * 3600 : 30 * 24 * 3600;
          const nowIso = new Date().toISOString();
          this.state.tokens.push({
            accessToken,
            refreshToken,
            clientId: rec.clientId,
            scope: rec.scope,
            agent: tokenAgent, resource: rec.resource, role: rec.role,
            createdAt: nowIso,
            expiresAt: Date.now() + expiresIn * 1000,
          });
          this.saveState();
          this.callbacks.onStatusChanged();

          this.sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: expiresIn,
            ...(rec.scope === WORKER_SCOPE ? {} : {refresh_token: refreshToken}),
            scope: rec.scope,
          });
          return;
        }

        if (grantType === 'refresh_token') {
          const rt = params.refresh_token || '';
          const existing = this.state.tokens.find((t) => t.refreshToken === rt);
          if (!addressCurrent() || !existing || existing.scope === WORKER_SCOPE || existing.role === 'worker' || !this.generalResource(existing) ||
              (params.resource !== undefined && params.resource !== existing.resource) || (params.scope !== undefined && params.scope !== existing.scope)) {
            this.sendJson(res, 400, { error: 'invalid_grant', error_description: 'Unknown refresh_token' });
            return;
          }
          if (params.client_id && params.client_id !== existing.clientId) {
            this.sendJson(res, 400, { error: 'invalid_grant', error_description: 'refresh_token belongs to another client' });
            return;
          }
          const refreshClient = this.state.clients.find((c) => c.clientId === existing.clientId);
          if (!refreshClient || !this.authenticateClient(refreshClient, params, req)) {
            this.sendJson(res, 401, { error: 'invalid_client' });
            return;
          }
          const accessToken = `acc_at_${crypto.randomBytes(24).toString('hex')}`;
          const expiresIn = 30 * 24 * 3600;
          const oldBinding = 'oauth:' + this.fingerprint(existing);
          const rotated = {...existing,accessToken,expiresAt:Date.now()+expiresIn*1000};
          const newBinding = 'oauth:' + this.fingerprint(rotated);
          const next = {...this.state,tokens:this.state.tokens.map(t=>t===existing ? rotated : t),
            subscriptions:this.state.subscriptions.map(sub=>{
              if (sub.worker || sub.binding!==oldBinding || (sub.owner && sub.owner!==oldBinding) ||
                  !this.generalResource(existing,sub.agent ?? 'dots') || !(Date.parse(sub.refreshBefore)>Date.now())) return sub;
              const replacement = {...sub,binding:newBinding,...(sub.owner ? {owner:newBinding} : {})};
              this.recipientKey.set(replacement,this.recipientKey.get(sub) ?? sub.id);
              return replacement;
            })};
          // A failed write must not leave a half-migrated live grant. Old in-flight
          // callbacks reference the replaced object and fail the membership check.
          this.saveState(next);
          this.state = next;
          this.closeSseClients();
          this.callbacks.onStatusChanged();

          this.sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: expiresIn,
            refresh_token: existing.refreshToken,
            scope: existing.scope,
          });
          return;
        }

        this.sendJson(res, 400, { error: 'unsupported_grant_type' });
        return;
      }

      if (req.method === 'POST' && pathname === '/oauth/revoke') {
        const raw = await this.readRequestBody(req);
        const usp = new URLSearchParams(raw);
        const tok = usp.get('token') || '';
        if (tok) {
          this.state.tokens = this.state.tokens.filter(
            (t) => t.accessToken !== tok && t.refreshToken !== tok
          );
          this.closeSseClients();
          this.saveState();
          this.callbacks.onStatusChanged();
        }
        res.writeHead(200);
        res.end();
        return;
      }

      // Streamable HTTP MCP endpoints (/mcp for OpenAI Dots, /mcp/duet for Claude Duet)
      if (pathname === '/mcp' || pathname === '/mcp/worker' || pathname === '/mcp/duet') {
        const cloudAgent: CloudBridgeAgent = pathname === '/mcp/duet' ? 'duet' : 'dots';

        // OAuth (or Duet static API key) can only be switched off for purely local use:
        // once a tunnel or public URL is active, anyone with the address could otherwise run local agents.
        const authHeader = String(req.headers.authorization || '');
        const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const apiKeyHeader = String(req.headers['x-api-key'] || '').trim();
        const nowMs = Date.now();
        const oauth = bearer ? this.state.tokens.find((t) => {
          const scope = t.agent ?? 'dots';
          return t.expiresAt > nowMs && this.resourceMatches(t.resource, pathname) &&
            (scope === 'any' || scope === cloudAgent) && safeEqual(t.accessToken, bearer);
        }) : undefined;
        const duetKeyValid = cloudAgent === 'duet' && Boolean(this.state.duetApiKey) &&
          ((Boolean(bearer) && safeEqual(bearer, this.state.duetApiKey!)) ||
            (Boolean(apiKeyHeader) && safeEqual(apiKeyHeader, this.state.duetApiKey!)));
        // A final pipeline decision requires a Duet-specific credential, including on a local-only bridge.
        const duetCredential = cloudAgent === 'duet' && (duetKeyValid || (!!oauth && this.dedicatedDuet(oauth)));
        const workerRoute = pathname === '/mcp/worker';
        const worker = oauth?.scope === WORKER_SCOPE && this.workerGrant(oauth) ? this.fingerprint(oauth) : undefined;
        const owner = !duetCredential ? undefined : duetKeyValid && this.state.duetApiKey
          ? 'key:' + credentialBinding('duet', this.state.duetApiKey).fingerprint : 'oauth:' + this.fingerprint(oauth!);
        const binding = duetKeyValid && this.state.duetApiKey ? 'key:' + credentialBinding('duet', this.state.duetApiKey).fingerprint
          : oauth ? 'oauth:' + this.fingerprint(oauth) : undefined;
        const current = () => addressCurrent() && (worker ? this.acceptsWorker(worker)
          : binding ? this.liveCallback(binding, cloudAgent) : !this.settings.requireOAuth && !this.isPubliclyExposed());
        if ((oauth?.scope === WORKER_SCOPE && (!workerRoute || !worker)) || (workerRoute && (!worker || !this.acceptsWorker(worker)))) {
          res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/worker"`);
          this.sendJson(res, 401, {error:'unauthorized'}); return;
        }
        if (this.settings.requireOAuth || this.isPubliclyExposed() || bearer || apiKeyHeader) {
          if (!oauth && !duetKeyValid) {
            const metaPath =
              cloudAgent === 'duet'
                ? '/.well-known/oauth-protected-resource/mcp/duet'
                : '/.well-known/oauth-protected-resource';
            res.setHeader(
              'WWW-Authenticate',
              `Bearer resource_metadata="${origin}${metaPath}"`
            );
            this.sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
        }

        if (req.method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method === 'GET') {
          this.openEventStream(req, res, cloudAgent, workerRoute, binding, current);
          return;
        }

        if (req.method === 'POST') {
          const raw = await this.readRequestBody(req);
          const msg = JSON.parse(raw || '{}') as {
            jsonrpc?: string;
            id?: string | number | null;
            method?: string;
            params?: Record<string, unknown>;
          };

          // A request that declares a protocol revision we do not implement — in practice the
          // MCP 2026-07-28 `server/discover` probe (`MCP-Protocol-Version: 2026-07-28`) that OpenAI Dots
          // and Claude send first — gets the reference SDK's legacy-server answer (400 / -32000), so
          // the client falls back to initialize + tools/list. initialize itself negotiates instead.
          if (msg.method !== 'initialize') {
            const requested = requestedProtocolVersion(req.headers['mcp-protocol-version'], msg.params);
            if (requested && !isSupportedProtocolVersion(requested)) {
              const rejection = buildUnsupportedProtocolVersionResponse(requested);
              this.sendJson(res, rejection.status, rejection.body);
              return;
            }
          }

          if (!current()) {
            this.sendJson(res, 401, {error:'unauthorized'}); return;
          }
          const isProjectRead = msg.method === 'tools/call' && PAUSE_GATED_READONLY_TOOLS.has(String(msg.params?.name));
          // Re-evaluate the exact presented credential (including rotation, revoke or expiry)
          // after reading the body and again immediately before writing the response.
          const credentialStillValid = () => duetCredential && current();
          const readonlyHttp: ReadonlyHttpRequest | undefined = isProjectRead ? { credentialValid: credentialStillValid } : undefined;
          let toolSucceeded = false;
          const rpcRes = await this.handleMcpJsonRpc(msg, cloudAgent,
            isProjectRead ? credentialStillValid() : duetCredential,
            Boolean(oauth && cloudAgent === 'dots' && (oauth.agent ?? 'dots') === 'dots'),
            owner, worker, binding, current, readonlyHttp, () => {toolSucceeded = true;});
          if (readonlyHttp && duetCredential && !credentialStillValid()) {
            const denial = { error: 'unauthorized' };
            // A failed audit sink must never replace this denial with a tool response or an error detail.
            try { await readonlyHttp.auditUnauthorized?.(Buffer.byteLength(JSON.stringify(denial))); }
            catch { /* even the fallback sink was unavailable */ }
            this.sendJson(res, 401, denial);
            return;
          }
          if (rpcRes === null) {
            res.writeHead(202);
            res.end();
            return;
          }
          // A fresh, unique session id per initialize (it used to be the constant 'acc-duet-session'
          // for every client and every app build, so clients could never tell a new server/tool set
          // from an old session). Other requests only echo the client's id. Unknown or pre-restart ids
          // are still accepted: the server is stateless, and answering 404 would break clients that
          // do not re-initialize on 404.
          const sessionId =
            msg.method === 'initialize'
              ? newMcpSessionId(cloudAgent)
              : String(req.headers['mcp-session-id'] || '').trim();
          if (sessionId) res.setHeader('Mcp-Session-Id', sessionId);
          this.sendJson(res, 200, rpcRes);
          // Tool rejections are JSON-RPC results too. Neither those, notifications, a local
          // auth bypass nor a grant revoked during the call prove that an agent is available.
          if (!workerRoute && binding && current() && msg?.jsonrpc === '2.0' &&
              (typeof msg.id === 'number' || typeof msg.id === 'string') &&
              typeof rpcRes === 'object' && 'result' in rpcRes &&
              (msg.method !== 'tools/call' || toolSucceeded)) {
            this.recordVerifiedSuccess(cloudAgent);
          }
          return;
        }
      }

      this.sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        this.sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  private async handleMcpJsonRpc(
    msg: {
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    },
    cloudAgent: CloudBridgeAgent,
    duetCredential: boolean,
    dotsCredential: boolean,
    owner?: string,
    worker?: string,
    binding?: string,
    current: () => boolean = () => false,
    readonlyHttp?: ReadonlyHttpRequest,
    onToolSuccess?: () => void
  ): Promise<unknown | null> {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) ||
        (msg.params !== undefined && (!msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params)))) {
      return {jsonrpc:'2.0',id:msg?.id ?? null,error:{code:-32602,message:'Invalid request parameters.'}};
    }
    const { id, method, params = {} } = msg;

    const baseTools = getMcpToolsForAgent(cloudAgent);
    const catalogue = !worker ? baseTools : [...baseTools.filter(t => WORKER_TOOLS.includes(t.name)), {
      name:'claim_task', description:'Acknowledge a received offer before executing. Use a unique attempt_id; retry only the same attempt if its response is lost.',
      inputSchema:{type:'object',properties:{task_id:{type:'string'},attempt_id:{type:'string'}},required:['task_id','attempt_id']}
    }];
    const canSubscribe = () => !!worker && this.acceptsWorker(worker) && this.callbacks.workerUsed?.(worker) === false;
    if (worker && !(method === 'initialize' || method === 'ping' || method === 'tools/list' ||
        method === 'tools/call' || method === 'notifications/initialized' || method === 'events/list' ||
        ((method === 'events/subscribe' || method === 'events/unsubscribe') && canSubscribe()))) {
      return {jsonrpc:'2.0', id, error:{code:-32601, message:'Worker method not available.'}};
    }
    if (
      method === 'notifications/initialized' ||
      method === 'notifications/cancelled' ||
      (id === undefined && typeof method === 'string' && method.startsWith('notifications/'))
    ) {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      const instructions = worker ? 'One task only. Poll get_pending_tasks; an offer may repeat. Before working, call claim_task with its task_id and a fresh unique attempt_id. Start only after success. Retry a lost claim response with the same attempt_id. Never execute twice. Report progress and reply. Do not delegate.' : this.getInstructions(cloudAgent);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: buildServerCapabilities(),
          serverInfo: buildServerInfo(cloudAgent, catalogue),
          ...(instructions ? { instructions } : {}),
        },
      };
    }

    // No `server/discover` handler on purpose: it only exists in MCP 2026-07-28, which this
    // initialize-based server does not implement. A 2026-07-28 probe is rejected with 400 before it
    // gets here (see the protocol-version check in handleHttp); a discover without a modern version
    // is an unknown method in the older revisions and falls through to -32601 below.

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: buildToolsListResult(catalogue),
      };
    }

    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    }

    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    }

    if (method === 'tools/call') {
      const input = params.arguments === undefined ? {} : params.arguments;
      if (typeof params.name !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) {
        return {jsonrpc:'2.0', id, error:{code:-32602,message:'Invalid tool parameters.'}};
      }
      const toolName = params.name;
      const args = input as Record<string, unknown>;
      if (!worker && toolName==='get_connection_status' && binding && current()) {
        for (const sub of this.state.subscriptions) if (sub.binding===binding) void this.replaySubscription(cloudAgent,sub);
        for (const client of this.sseClients[cloudAgent]) if (client.binding===binding) this.replayStream(cloudAgent,client);
      }
      const result = await (worker ? (WORKER_TOOLS.includes(toolName) && this.acceptsWorker(worker) ?
        this.callbacks.onWorkerTool?.(worker, toolName, args) ?? {ok:false} : {ok:false, error:'Worker tool not available.'}) :
        this.executeTool(toolName, args, cloudAgent, duetCredential, owner, current, readonlyHttp));
      const content = JSON.stringify(result, null, 2);
      if (result && typeof result === 'object' && !(('ok' in result && result.ok === false) ||
          ('success' in result && result.success === false) || ('error' in result && result.error) ||
          (toolName === 'reply_to_task' && args.status === 'failed'))) onToolSuccess?.();
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: content }],
        },
      };
    }

    // MCP Events (OpenAI 2026-07-28 / SEP-3415)
    if (method === 'events/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { events: getMcpEventCatalogForAgent(cloudAgent, !!worker) },
      };
    }

    if (method === 'events/subscribe') {
      const eventName = params.name === undefined ? TASK_EVENT : params.name;
      const evArgs = (params.arguments ?? {}) as Record<string, unknown>;
      const defaultChannel = cloudAgent === 'duet' ? 'duet' : 'default';
      const channel = String(evArgs.channel || defaultChannel);
      const delivery = (params.delivery ?? {}) as Record<string, unknown>;
      const callbackUrl = String(delivery.url || delivery.callbackUrl || '').trim();
      const secret = String(delivery.secret || '').trim();

      if (!callbackUrl || !secret) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: 'events/subscribe requires delivery.url and delivery.secret',
          },
        };
      }

      if (eventName !== TASK_EVENT || !isAllowedRedirectUri(callbackUrl)) {
        return {jsonrpc:'2.0', id, error:{code:-32602,message:'Unsupported event name or callback URL.'}};
      }
      if (!worker && !this.liveCallback(binding,cloudAgent)) return {jsonrpc:'2.0',id,error:{code:-32001,message:'Reconnect with an active credential to subscribe.'}};
      // Mandatory Standard Webhooks verification challenge handshake
      const challenge = crypto.randomBytes(24).toString('hex');
      const verifyId = `msg_verify_${crypto.randomBytes(6).toString('hex')}`;
      const tsSec = Math.floor(Date.now() / 1000);
      const rawVerifyBody = JSON.stringify({ type: 'verification', challenge });
      const sig = signStandardWebhook(secret, verifyId, tsSec, rawVerifyBody);

      try {
        const verifyRes = await postWebhookJson(
          callbackUrl,
          {
            'webhook-id': verifyId,
            'webhook-timestamp': String(tsSec),
            'webhook-signature': sig,
            'X-MCP-Subscription-Id': 'pending',
          },
          rawVerifyBody,
          10_000
        );

        let echoed = '';
        try {
          const parsed = JSON.parse(verifyRes.text) as { challenge?: string };
          echoed = String(parsed.challenge || '');
        } catch {
          echoed = '';
        }

        const expectedBuf = Buffer.from(challenge, 'utf8');
        const actualBuf = Buffer.from(echoed, 'utf8');
        const matched =
          verifyRes.status >= 200 &&
          verifyRes.status < 300 &&
          expectedBuf.length === actualBuf.length &&
          crypto.timingSafeEqual(expectedBuf, actualBuf);

        if (!matched) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32015,
              message: 'CallbackEndpointError: challenge_failed',
              data: { category: 'challenge_failed', status: verifyRes.status },
            },
          };
        }
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32015,
            message: `CallbackEndpointError: ${err instanceof Error ? err.message : String(err)}`,
            data: { category: 'challenge_failed' },
          },
        };
      }

      const subId = `sub_${crypto.randomBytes(8).toString('hex')}`;
      const now = new Date();
      const refreshBefore = new Date(now.getTime() + 24 * 3600_000).toISOString();

      if (!current() || (owner && !this.validOwner(owner)) || (worker && !canSubscribe())) return {jsonrpc:'2.0', id, error:{code:-32001, message:'Worker grant unavailable.'}};
      // Replace previous subscription with same agent + URL + eventName to avoid duplicates
      const same=(s:StoredSubscription)=>(s.agent ?? 'dots') === cloudAgent &&
            s.binding === binding && s.owner === owner && s.worker === worker && (worker || s.url === callbackUrl) &&
            s.eventName === eventName;
      const previous=this.state.subscriptions.find(same);
      const sub:StoredSubscription = {id:subId,agent:cloudAgent,scoped:duetCredential || dotsCredential,
        worker,owner,binding,eventName,channel,url:callbackUrl,secret,createdAt:now.toISOString(),refreshBefore};
      if (previous) this.recipientKey.set(sub,this.recipientKey.get(previous) ?? previous.id);
      const next={...this.state,subscriptions:[...this.state.subscriptions.filter(s=>!same(s)),sub]};
      this.saveState(next);
      this.state=next;
      this.callbacks.onStatusChanged();
      if (!worker) void this.replaySubscription(cloudAgent,sub);

      return {
        jsonrpc: '2.0',
        id,
        result: {
          id: subId,
          subscriptionId: subId,
          refreshBefore,
          cursor: worker ? null : this.eventWindows[cloudAgent].latestCursor,
          truncated: false,
        },
      };
    }

    if (method === 'events/refresh') {
      const subId = params.id ?? params.subscriptionId;
      const sub = this.state.subscriptions.find(s => s.id === subId && (s.agent ?? 'dots') === cloudAgent &&
        s.binding === binding && !s.worker && (!s.owner || s.owner === owner));
      if (!sub || !current() || !this.liveCallback(sub.binding, cloudAgent) || !(Date.parse(sub.refreshBefore) > Date.now())) {
        return {jsonrpc:'2.0', id, error:{code:-32602,message:'Subscription unavailable.'}};
      }
      sub.refreshBefore = new Date(Date.now() + 24 * 3600_000).toISOString();
      this.saveState();
      this.callbacks.onStatusChanged();
      return { jsonrpc: '2.0', id, result: { id: sub.id, subscriptionId: sub.id, refreshBefore: sub.refreshBefore } };
    }

    if (method === 'events/poll') {
      const { name = TASK_EVENT, cursor, maxEvents = 20 } = params;
      const args = params.arguments;
      const invalidArgs = args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args));
      const channel = (args as Record<string, unknown> | null)?.channel;
      if (!current() || name !== TASK_EVENT || invalidArgs || (channel !== undefined && typeof channel !== 'string') ||
          (cursor != null && typeof cursor !== 'string') || typeof maxEvents !== 'number' || !Number.isFinite(maxEvents)) {
        return {jsonrpc:'2.0', id, error:{code:-32602,message:'Invalid event poll.'}};
      }
      const limit = Math.max(1, Math.min(50, Math.trunc(maxEvents)));
      return { jsonrpc: '2.0', id, result: this.eventWindows[cloudAgent].poll(cursor, channel, limit) };
    }

    if (method === 'events/unsubscribe') {
      const subId = params.id ?? params.subscriptionId;
      const delivery = params.delivery as Record<string, unknown> | undefined;
      const url = delivery?.url ?? delivery?.callbackUrl;
      this.state.subscriptions = this.state.subscriptions.filter(s => {
        if (s.binding !== binding || s.worker !== worker || (s.owner && s.owner !== owner) || (s.agent ?? 'dots') !== cloudAgent) return true;
        if (subId !== undefined) return s.id !== subId;
        return s.url !== url || (params.name !== undefined && s.eventName !== params.name);
      });
      this.saveState();
      this.callbacks.onStatusChanged();
      return {
        jsonrpc: '2.0',
        id,
        result: { ok: true },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    cloudAgent: CloudBridgeAgent,
    duetCredential: boolean,
    owner?: string,
    current: () => boolean = () => false,
    readonlyHttp?: ReadonlyHttpRequest
  ): Promise<unknown> {
    const tag = cloudAgent === 'duet' ? '[duet]' : '[dots]';
    const agentDisplay = cloudAgent === 'duet' ? 'Claude Duet' : 'OpenAI Dots';

    if (name === 'get_connection_status') {
      const team = await this.callbacks.onGetTeamStatus();
      const instructions = this.getInstructions(cloudAgent);
      return {
        connected: true,
        agent: cloudAgent,
        pending_tasks_count: [...this.pendingNotices.values()].filter(n=>n.task.targetAgent===cloudAgent && this.pending(n)).length,
        push: this.getPushReadiness(cloudAgent),
        pending_tasks_tool: 'get_pending_tasks',
        bridge: this.getStatus(),
        team,
        ...(instructions ? { system_instructions: instructions } : {}),
      };
    }

    if (name === 'get_pending_tasks') {
      const pending = Array.from(this.tasks.values()).filter(
        (t) =>
          t.targetAgent === cloudAgent && !t.workerOnly &&
          (t.status === 'pending' || t.status === 'in_progress')
      );
      return {
        ok: true,
        agent: cloudAgent,
        count: pending.length,
        tasks: pending.map((t) => ({
          task_id: t.id,
          mission_id: t.missionId,
          from: t.from,
          title: t.title,
          prompt: t.prompt,
          ...cloudTaskProjectFields(t),
          created_at: t.createdAt,
          status: t.status,
        })),
      };
    }

    if (name === 'report_task_progress' || name === 'reply_to_task') {
      const task = this.tasks.get(String(args.task_id || ''));
      if (task?.targetAgent === cloudAgent && !task.workerOnly && task.status === 'aborted') {
        return {ok:false, cancelled:true, error:'Task abandoned by ACC; no further results accepted.'};
      }
    }

    if (name === 'report_task_progress') {
      const taskId = String(args.task_id || '');
      const message = String(args.message || '').trim();
      const task = this.tasks.get(taskId);
      if (!task || task.targetAgent !== cloudAgent || !this.waiters.has(taskId) || task.workerOnly) {
        return { ok: false, error: `Unknown task_id: ${taskId}` };
      }
      this.pendingNotices.delete(taskId);
      task.status = 'in_progress';
      if (message) {
        if (!task.workerOnly) task.progressLines.push(message);
        this.waiters.get(taskId)?.onProgress?.(`[progress] ${message}`);
      }
      this.callbacks.onStatusChanged();
      return { ok: true, task_id: taskId };
    }

    if (name === 'reply_to_task') {
      const taskId = String(args.task_id || '');
      const response = String(args.response || '').trim();
      const status = String(args.status || 'completed') === 'failed' ? 'failed' : 'completed';
      const task = this.tasks.get(taskId);
      if (!task || task.targetAgent !== cloudAgent || !this.waiters.has(taskId) || task.workerOnly) {
        return { ok: false, error: `Unknown task_id: ${taskId}` };
      }

      this.pendingNotices.delete(taskId);
      task.status = status;
      if (!task.workerOnly) task.response = response;
      const waiter = this.waiters.get(taskId);
      if (waiter) {
        this.waiters.delete(taskId);
        waiter.resolve({
          ok: status === 'completed',
          outputText: response,
          errorText: status === 'failed' ? response : undefined,
        });
      }
      this.callbacks.onStatusChanged();
      return { ok: true, task_id: taskId, delivered: true };
    }

    if (name === 'delegate_to_local_agent') {
      if (typeof args.target_agent !== 'string' || typeof args.prompt !== 'string' ||
          (args.task_title !== undefined && typeof args.task_title !== 'string')) return {ok:false,error:'Invalid delegation arguments.'};
      const target = args.target_agent as AgentId;
      if (target === 'dots') {
        if (!duetCredential || !this.callbacks.onCloudControl) return { ok: false, error: 'A Duet-specific credential is required for a direct Dots task.' };
        return this.callbacks.onCloudControl({ sourceAgent: cloudAgent, duetCredential, owner, name, args, current });
      }
      if (!['claude', 'codex', 'antigravity'].includes(target)) {
        return { ok: false, error: 'target_agent must be claude, codex, or antigravity' };
      }
      return this.callbacks.onDelegateLocal({
        sourceAgent: cloudAgent,
        targetAgent: target, current,
        taskTitle: String(args.task_title || `Task from ${agentDisplay}`),
        prompt: String(args.prompt || ''),
      });
    }

    if (name === 'send_report') {
      return this.callbacks.onSendReport({
        sourceAgent: cloudAgent,
        title: String(args.title || `Отчёт от ${agentDisplay}`),
        summary: String(args.summary || ''),
        status: (args.status as ReportStatus) || 'done',
        filesChanged: Array.isArray(args.files_changed) ? args.files_changed.map(String) : [],
        risks: Array.isArray(args.risks) ? args.risks.map(String) : [],
        nextSteps: Array.isArray(args.next_steps) ? args.next_steps.map(String) : [],
      });
    }

    if (name === 'get_pr_status' && cloudAgent === 'duet') {
      if (!duetCredential || !this.callbacks.onGetPrStatus) return { ok: false, error: 'Requires an authenticated Duet connection and a configured PR reader.' };
      return this.callbacks.onGetPrStatus(args);
    }
    if (name === 'get_team_status') {
      return this.callbacks.onGetTeamStatus();
    }

    if (name === 'get_project_diff') {
      return this.callbacks.onGetProjectDiff();
    }

    if (isCloudControlTool(name) || (cloudAgent==='duet' && isQueueTool(name))) {
      if (!this.callbacks.onCloudControl) {
        return { ok: false, error: `Tool ${name} is not available in this ACC build.` };
      }
      return this.callbacks.onCloudControl({ sourceAgent: cloudAgent, duetCredential, owner, name, args, current, ...(readonlyHttp ? { readonlyHttp } : {}) });
    }

    return { ok: false, error: `Unknown tool: ${name}` };
  }

  /**
   * Clear the dedup cooldown when Duet itself starts new work (unless we recently hit a
   * rate/usage limit), so a fast follow-up directive still wakes Duet on completion.
   */
  resetDuetWakeCooldownIfNotRateLimited(): void {
    if (!this.lastDuetWakeRateLimited) {
      this.lastDuetWakeAt = 0;
      this.recentlyWoken.clear();
    }
  }

  /** Desktop diagnostic: one explicit POST, independent of mission delivery and its cooldown. */
  async testDuetWebhook(): Promise<{ ok: boolean; status?: number; message: string; sessionUrl?: string }> {
    const url = (this.settings.duetWebhookUrl ?? '').trim();
    if (!url) return { ok: false, message: 'Укажите URL webhook-триггера в поле выше.' };
    if (!isAllowedRedirectUri(url)) {
      return { ok: false, message: 'URL webhook должен начинаться с https:// (или http://localhost).' };
    }
    if (this.isShuttingDown) return { ok: false, message: 'ACC завершает работу. Проверка не запущена.' };

    const token = this.settings.duetWebhookToken ?? '';
    const text = 'ACC: проверка webhook Duet. Это тест связи, выполнять задания не нужно.';
    const spec = buildDuetWakeRequest(url, token.trim().replace(/^Bearer$/i, ''), text, {
      type: 'acc.webhook.test', channel: 'duet', timestamp: new Date().toISOString(),
    });
    const log = {
      trigger: 'wake' as const, event: 'webhook_test', targetUrl: url, isAnthropicRoutine: spec.isAnthropicRoutine,
    };
    if (spec.isAnthropicRoutine && !spec.hasToken) {
      this.appendDuetWebhookLog({ ...log, outcome: 'missing_token', attempts: 0 });
      return { ok: false, message: 'Для Claude Routine /fire необходимо указать Bearer-токен.' };
    }

    let response: Awaited<ReturnType<typeof postWebhookJson>>;
    try {
      response = await postWebhookJson(url, spec.headers, spec.body, 15_000,
        AbortSignal.any([this.wakeAbort.signal, AbortSignal.timeout(15_000)]));
    } catch {
      this.appendDuetWebhookLog({ ...log, outcome: 'network_error', attempts: 1 });
      return { ok: false, message: 'Нет ответа от webhook. Проверьте адрес и сетевое соединение.' };
    }

    const { status } = response;
    const verdict = classifyDuetWebhookResponse(status, response.text);
    const retryAfter = verdict.rateLimited && response.retryAfter && /^\d{1,9}$/.test(response.retryAfter)
      ? response.retryAfter : undefined;
    this.appendDuetWebhookLog({ ...log, outcome: verdict.outcome, attempts: 1, status, retryAfter });
    if (verdict.rateLimited) {
      return { ok: false, status, message: `Лимит запросов (HTTP ${status}). ` +
        (retryAfter ? `Повторите через ${retryAfter} с.` : 'Повторите позже.') };
    }
    if (!verdict.ok) return { ok: false, status, message: `Webhook вернул ошибку HTTP ${status}.` };

    const message = spec.isAnthropicRoutine
      ? `Claude Routine /fire принял тестовый запрос (HTTP ${status}).`
      : `Webhook принял тестовое сообщение (HTTP ${status}).`;
    if (this.isShuttingDown || (this.settings.duetWebhookUrl ?? '').trim() !== url ||
        (this.settings.duetWebhookToken ?? '') !== token) {
      return { ok: true, status, message };
    }
    let sessionUrl: string | undefined;
    // The receiver controls the response. Only an ordinary, credential-free HTTPS link may reach the UI.
    // A query or fragment may contain a share/access token; omit these links instead of trying to fix them.
    try {
      const data = JSON.parse(response.text);
      const raw = data?.claude_code_session_url ?? data?.session_url;
      if (typeof raw === 'string' && /^https:\/\//i.test(raw) && !/[?#\s\\]/.test(raw)) {
        const session = new URL(raw);
        const target = new URL(url);
        const privateParts = [spec.headers.Authorization?.slice('Bearer '.length),
          decodeURIComponent(target.username), decodeURIComponent(target.password)];
        if (session.protocol === 'https:' && !session.username && !session.password && !session.search && !session.hash &&
            /^\/[a-zA-Z0-9._~/-]*$/.test(session.pathname) &&
            (!spec.isAnthropicRoutine || /(^|\.)(claude\.ai|claude\.com)$/i.test(session.hostname)) &&
            !privateParts.some(part => part && session.href.includes(part)) &&
            this.redactWakeText(session.href) === session.href) {
          sessionUrl = session.href;
        }
      }
    } catch { /* A link is optional, even for a successful response. */ }
    this.duetLastActivityAt = new Date().toISOString();
    this.callbacks.onStatusChanged();
    return { ok: true, status, message, ...(sessionUrl ? { sessionUrl } : {}) };
  }

  /**
   * Wake Claude Duet through the configured Routine /fire webhook when something needs
   * attention (approval requested, mission finished). Coalesced to one call per 2 minutes
   * unless `options.force` is set (e.g. urgent approval request).
   */
  async fireDuetWake(
    reason: string,
    details: Record<string, unknown> = {},
    options?: { force?: boolean; transition?: string; owner?: string; current?: () => boolean }
  ): Promise<DuetWakeResult> {
    const clean = (v: unknown, n = 200) => shortPublic(v, n, (s) => this.redactWakeText(s));
    const event = typeof details.event === 'string' && STATE_EVENTS.has(details.event) ? details.event : clean(details.event, 64) || 'attention';
    const id = clean(details.mission_id, 140);
    const finishing = FINISH_EVENTS.has(event) && details.status !== 'aborted';
    const enabled = () => (!finishing || this.settings.notifyOnMissionFinish !== false) && (options?.current?.() ?? true);
    if (!enabled()) return {ok:false, skipped:'disabled'};
    const ownerOK = () => !options?.owner || (this.validOwner(options.owner) && options.current?.() === true);
    if (!ownerOK()) return {ok:false,skipped:'revoked'};
    const stateEvent = STATE_EVENTS.has(event);
    const key = JSON.stringify([id, stateEvent ? event : '', options?.transition || '']);
    const now = Date.now();
    const cooldown = { ok: false, skipped: 'cooldown' };
    if (this.isShuttingDown) return { ok: false, skipped: 'shutdown' };
    if (now < this.rateLimitedUntil) return {...cooldown, rateLimited:true};
    if (this.wakeInFlight.has(key)) return cooldown;
    for (const [k, at] of this.recentlyWoken)
      if (now - at >= DUET_WAKE_COOLDOWN_MS) this.recentlyWoken.delete(k);
    if (
      !options?.force &&
      (this.recentlyWoken.has(key) || (!stateEvent && now - this.lastDuetWakeAt < DUET_WAKE_COOLDOWN_MS))
    )
      return cooldown;
    const preview = (value: unknown) => reportPreview(typeof value === 'string' ? value : '', s => this.redactWakeText(s));
    const lastReport = preview(details.last_report_summary ?? details.summary);
    const info = {
      event,
      mission_id: id,
      title: clean(details.title),
      status: typeof details.status === 'string' && ['running','completed','failed','blocked','waiting_approval','aborted','idle'].includes(details.status)
        ? details.status : clean(details.status, 80),
      summary: preview(details.summary) || lastReport,
      last_report_summary: lastReport,
      ...(details.report_title ? { report_title: clean(details.report_title) } : {}),
      ...(details.approval_id ? { approval_id: clean(details.approval_id, 140) } : {}),
      ...(details.approval_title ? { approval_title: clean(details.approval_title, 160) } : {}),
      ...(details.approval_description ? { approval_description: clean(details.approval_description, 360) } : {}),
      ...(details.remote_source ? { remote_source: clean(details.remote_source, 32) } : {}),
      ...(details.task_id ? { task_id: clean(details.task_id, 140) } : {}),
    };
    const text = [
      clean(reason),
      'Event: ' + info.event,
      'Mission ID: ' + id,
      'Mission title: ' + info.title,
      'Mission status: ' + info.status,
      'Last report summary: ' + info.last_report_summary,
      ...(info.report_title ? ['Report: ' + info.report_title] : []),
      ...(info.approval_id ? ['Approval ID: ' + info.approval_id] : []),
      ...(info.approval_title ? ['Approval: ' + info.approval_title] : []),
      ...(info.approval_description ? ['Approval details: ' + info.approval_description] : []),
      ...(info.remote_source ? ['Remote source: ' + info.remote_source] : []),
      'Read get_approvals() and list_missions() for details.',
    ].join('\n');
    const created_at = new Date(now).toISOString();
    const eventId = 'evt_' + crypto.randomBytes(12).toString('hex');
    const signal = this.wakeAbort.signal;
    let attempts = 0;
    const accepted = (r: DuetWakeResult) => {
      this.recentlyWoken.set(key, Date.now());
      this.lastDuetWakeAt = Date.now();
      if (Date.now() >= this.rateLimitedUntil) this.lastDuetWakeRateLimited = false;
      this.callbacks.onStatusChanged();
      return r;
    };
    const deliver = async (
      url: string,
      channel: 'mcp_event' | 'webhook',
      spec: () => { headers: Record<string, string>; body: string },
      permitted: () => boolean
    ): Promise<DuetWakeResult> => {
      const isAnthropicRoutine = channel === 'webhook' && isAnthropicRoutineWebhook(url);
      const targetOrigin = this.redactForSharing(sanitizeWebhookTarget(url));
      const stopped = (skipped:string): DuetWakeResult => ({ok:false, skipped, attempts, channel, targetOrigin});
      const delays = this.wakeOptions.backoffMs ?? [1000, 3000];
      for (let i = 0; i < 3; i++) {
        if (signal.aborted) return stopped('shutdown');
        if (!enabled()) return stopped('disabled');
        if (!ownerOK() || !permitted()) return stopped('revoked');
        if (Date.now() < this.rateLimitedUntil) return {...cooldown, rateLimited:true, attempts};
        const req = spec();
        attempts++;
        let result: DuetWakeResult, outcome: DuetWebhookOutcome;
        try {
          const res = await postWebhookJson(
            url,
            req.headers,
            req.body,
            15_000,
            AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          );
          const verdict = classifyDuetWebhookResponse(res.status, res.text);
          outcome = verdict.outcome;
          const retryAfter = res.retryAfter && /^\d{1,9}$/.test(res.retryAfter) ? res.retryAfter : undefined;
          result = {
            ok: verdict.ok,
            status: res.status,
            isAnthropicRoutine,
            ...(!verdict.ok ? { error: 'HTTP ' + res.status } : {}),
            ...(verdict.rateLimited ? { rateLimited: true, retryAfter } : {}),
          };
          if (verdict.rateLimited) {
            this.lastDuetWakeRateLimited = true;
            this.rateLimitedUntil = Math.max(
              this.rateLimitedUntil,
              Date.now() + Math.max(DUET_WAKE_COOLDOWN_MS, Math.min(86400, Number(retryAfter) || 0) * 1000)
            );
          }
        } catch {
          if (signal.aborted) return stopped('shutdown');
          result = { ok: false, isAnthropicRoutine, error: 'network or timeout' };
          outcome = 'network_error';
        }
        Object.assign(result, { attempts, channel, targetOrigin });
        this.appendDuetWebhookLog({
          trigger: 'wake',
          channel,
          event,
          missionId: id,
          outcome,
          attempts: i + 1,
          targetUrl: url,
          isAnthropicRoutine,
          status: result.status,
          retryAfter: result.retryAfter,
          detail: result.error || 'delivered',
        });
        // A private standalone notification is deliberately not a general Duet health sample.
        if (result.ok && !options?.owner && enabled() && permitted() && !signal.aborted) this.recordVerifiedSuccess('duet');
        if (
          result.ok ||
          result.rateLimited ||
          (result.status !== undefined && result.status < 500) ||
          i === 2 ||
          signal.aborted
        )
          return result;
        try {
          await sleep(Math.max(0, delays[i] ?? 0), undefined, { signal });
        } catch {
          return stopped('shutdown');
        }
      }
      return { ok: false };
    };
    this.wakeInFlight.add(key);
    try {
      const subs = stateEvent
        ? this.state.subscriptions.filter(
            (s) =>
              s.agent === 'duet' && (!options?.owner || s.owner === options.owner) &&
              this.deliverable(s,'duet') &&
              s.eventName === 'app.message.created' &&
              (event !== 'mission_finished' || s.channel === 'duet') &&
              Date.parse(s.refreshBefore) > Date.now() &&
              isAllowedRedirectUri(s.url)
          )
        : [];
      let success: DuetWakeResult | undefined, last: DuetWakeResult | undefined;
      for (const sub of subs) {
        const body = JSON.stringify({
          eventId,
          name: 'app.message.created',
          timestamp: created_at,
          cursor: null,
          data: { ...info, channel: clean(sub.channel, 80) || 'duet', from: 'acc', prompt: text, created_at },
        });
        last = await deliver(
          sub.url,
          'mcp_event',
          () => {
            const ts = Math.floor(Date.now() / 1000);
            return {
              body,
              headers: {
                'webhook-id': eventId,
                'webhook-timestamp': String(ts),
                'webhook-signature': signStandardWebhook(sub.secret, eventId, ts, body),
                'X-MCP-Subscription-Id': sub.id,
              },
            };
          },
          () => this.deliverable(sub,'duet')
        );
        if (last.ok) {
          success = last;
          if (finishing) break;
        }
      }
      if (success) return accepted(success);
      // The general Routine URL is not bound to this mission's originating credential.
      if (options?.owner) return last ?? {ok:false,skipped:'no owner-bound subscription'};
      const url = (this.settings.duetWebhookUrl || '').trim();
      if (!url || !isAllowedRedirectUri(url) || signal.aborted)
        return last ?? { ok: false, skipped: signal.aborted ? 'shutdown' : 'no webhook configured' };
      if (Date.now() < this.rateLimitedUntil) return last ?? cooldown;
      const token = (this.settings.duetWebhookToken || '').trim();
      const spec = buildDuetWakeRequest(url, token, text, { ...info, created_at });
      if (spec.isAnthropicRoutine && !spec.hasToken) {
        this.appendDuetWebhookLog({
          trigger: 'wake',
          channel: 'webhook',
          event,
          missionId: id,
          outcome: 'missing_token',
          attempts: 0,
          targetUrl: url,
          isAnthropicRoutine: true,
          detail: 'No webhook credential configured',
        });
        return { ok: false, skipped: 'missing webhook token', isAnthropicRoutine: true,
          attempts, channel:'webhook', targetOrigin:this.redactForSharing(sanitizeWebhookTarget(url)) };
      }
      const res = await deliver(
        url,
        'webhook',
        () => ({ ...spec, headers: { ...spec.headers, ...(!spec.isAnthropicRoutine && finishing ? { 'Idempotency-Key': eventId } : {}) } }),
        () =>
          this.settings.duetWebhookUrl?.trim() === url &&
          (this.settings.duetWebhookToken || '').trim() === token
      );
      return res.ok ? accepted(res) : res;
    } finally {
      this.wakeInFlight.delete(key);
    }
  }
}
