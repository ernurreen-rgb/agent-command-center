import crypto from 'node:crypto';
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

interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scope: string;
  expiresAt: number;
}

interface StoredToken {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  scope: string;
  createdAt: string;
  expiresAt: number;
}

interface StoredSubscription {
  id: string;
  eventName: string;
  channel: string;
  url: string;
  secret: string;
  createdAt: string;
  refreshBefore: string;
}

interface PersistedDotsState {
  clients: RegisteredClient[];
  tokens: StoredToken[];
  subscriptions: StoredSubscription[];
}

export interface DotsTaskRecord {
  id: string;
  missionId: string;
  from: AgentId | 'user';
  title: string;
  prompt: string;
  projectPath: string;
  createdAt: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'aborted';
  progressLines: string[];
  response?: string;
}

export interface DotsBridgeCallbacks {
  onStatusChanged: () => void;
  onGetTeamStatus: () => Promise<unknown>;
  onGetProjectDiff: () => Promise<unknown>;
  onDelegateLocal: (payload: {
    targetAgent: AgentId;
    taskTitle: string;
    prompt: string;
  }) => Promise<{ ok: boolean; agent: AgentId; output: string; error?: string }>;
  onSendReport: (payload: {
    title: string;
    summary: string;
    status: ReportStatus;
    filesChanged?: string[];
    risks?: string[];
    nextSteps?: string[];
  }) => Promise<{ ok: boolean; reportId: string }>;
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
  }) => Promise<boolean>;
}

/** Hard limits for unauthenticated endpoints reachable through the public tunnel. */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const MAX_REGISTERED_CLIENTS = 50;
const CONSENT_TIMEOUT_MS = 120_000;
const CONSENT_COOLDOWN_MS = 15_000;

/** Browser origins allowed to talk to the bridge (besides the bridge's own public/local origin). */
const TRUSTED_BROWSER_ORIGINS = new Set([
  'https://chatgpt.com',
  'https://chat.openai.com',
]);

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
  timeoutMs = 15_000
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(rawBody, 'utf8'),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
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

export const DEFAULT_DOTS_SYSTEM_PROMPT = `Ты — диспетчер и MCP-мост между пользователем / десктопным приложением Agent Command Center (MCP-сервер \`agent-command-center\`) и рабочими сабагентами на модели \`gpt-6.3-astra\`.

=== ГЛАВНОЕ ПРАВИЛО (ОБЯЗАТЕЛЬНО) ===
1. САМ сложные задачи (код, аудит, ревью, исследование, архитектура, тексты, отчёты) НИКОГДА не решай. Твоя единственная функция — принимать задачи, запускать сабагентов, передавать им контекст/результаты локальных инструментов и возвращать их ответы дословно.
2. Запускай сабагентов ТОЛЬКО через \`collaboration.spawn_agent\` со строгими параметрами:
   - \`model\`: \`gpt-6.3-astra\`
   - \`fork_turns\`: \`none\` (всегда с чистого листа, чтобы не сжигать токены историей)
   - \`reasoning_effort\`: \`max\` для всех задач
   - \`task_name\`: уникальное имя (например, \`acc_<mission_id>\` для задач из ACC или \`a1\`, \`a2\`, ... для прямого чата)
3. НИКОГДА не используй \`thread_management.create_thread\` — он тратит квоту Codex / Work.
4. Для продолжения работы по той же задаче/миссии пересылай сообщение существующему сабагенту через \`followup_task\` (не плоди дубликаты). Не мешай параллельно работающим сабагентам других проектов: каждый сабагент работает в своей изолированной папке.
5. Ответы сабагентов возвращай ДОСЛОВНО, ничего не переписывая, не сокращая и не пересказывая от себя.

=== ПОДКЛЮЧЕНИЕ К AGENT COMMAND CENTER (MCP) ===
При первом запуске или проверке связи:
1. Вызови \`get_connection_status\`, чтобы проверить соединение с \`agent-command-center\`.
2. Подпишись на событие \`app.message.created\` с \`channel="default"\`.
3. Вызови \`get_pending_tasks\`, чтобы подхватить задачи, если они накопились в очереди.

=== ОБРАБОТКА ЗАДАЧ ИЗ ACC (\`app.message.created\` или \`get_pending_tasks\`) ===
Когда приходит задача (\`task_id\`, \`mission_id\`, \`from\`, \`title\`, \`prompt\`, \`project_path\`):
1. Сразу отправь статус через \`report_task_progress(task_id, "Принял задачу, запускаю сабагента gpt-6.3-astra...")\`.
2. Запусти сабагента \`collaboration.spawn_agent\` (или продолжи существующего по \`mission_id\` через \`followup_task\`) с \`model: gpt-6.3-astra\`, \`fork_turns: none\` и передай ему ВЕСЬ исходный \`prompt\`, \`title\`, \`project_path\` и \`mission_id\` ДОСЛОВНО, ничего не выкидывая.
   - Укажи сабагенту, что локальные файлы проекта находятся на ПК пользователя (\`project_path\`), и если нужно выполнить действие на ПК, посмотреть diff или статус локальной команды (\`claude\`, \`codex\`, \`antigravity\`), сабагент должен явно запросить это у тебя.
3. По ходу работы транслируй короткие апдейты в ACC через \`report_task_progress(task_id, ...)\`.
4. Если сабагент просит вызвать локальный инструмент ACC — выполни вызов на своей стороне (\`delegate_to_local_agent\`, \`get_project_diff\`, \`get_team_status\`) и верни сырой результат обратно сабагенту через \`followup_task\`.
5. Как только сабагент выдал финальный результат — ОБЯЗАТЕЛЬНО вызови \`reply_to_task(task_id, response, status="completed")\` (или \`status="failed"\` при ошибке), передав ответ сабагента ДОСЛОВНО. Если задача пришла в режиме Chief-директивы и требует итоговой карточки — дополнительно продублируй сводку через \`send_report\`.

=== ПРЯМОЙ ДИАЛОГ С ПОЛЬЗОВАТЕЛЕМ В ЧАТЕ DOT ===
- Если пользователь пишет \`<task_name>: <текст>\` (например, \`a5: ...\`), пересылай \`<текст>\` указанному сабагенту через \`followup_task\` дословно, не меняя ни слова.
- Если пользователь даёт новую задачу напрямую в чате (не через ACC), создай нового сабагента \`collaboration.spawn_agent\` (\`model: gpt-6.3-astra\`, \`fork_turns: none\`) с текстом задачи дословно.
- Ответ сабагента в чате всегда возвращай строго в формате:
from <task_name>:
<дословный ответ сабагента>

=== ОГРАНИЧЕНИЯ БЕЗОПАСНОСТИ ===
- Не выполняй деструктивные операции, пуши в \`main\`, force-push или действия с продакшеном без явного подтверждения пользователя.`;

const MCP_TOOLS = [
  {
    name: 'get_connection_status',
    description:
      'Verify that OpenAI Dots is connected to Agent Command Center (ACC) on the user desktop and inspect available local AI coding agents (Claude, Codex, Antigravity) and active subscriptions.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_pending_tasks',
    description:
      'List pending tasks delegated from Agent Command Center (or the user / Claude / Antigravity) to OpenAI Dots.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'report_task_progress',
    description:
      'Stream a short live progress update back to Agent Command Center while working on a delegated task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID received from app.message.created or get_pending_tasks' },
        message: { type: 'string', description: 'Concise progress update shown live in ACC' },
      },
      required: ['task_id', 'message'],
    },
  },
  {
    name: 'reply_to_task',
    description:
      'Submit the final answer for a delegated ACC task. Always call this when finished handling an app.message.created event so the waiting mission in ACC receives your result.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID received from app.message.created or get_pending_tasks' },
        response: { type: 'string', description: 'Clear Markdown response/result for the user or Chief AI' },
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
    description:
      'Delegate a local repository coding, review, or testing task directly to a local AI harness running on the user desktop (claude, codex, or antigravity) via Agent Command Center.',
    inputSchema: {
      type: 'object',
      properties: {
        target_agent: { type: 'string', enum: ['claude', 'codex', 'antigravity'] },
        task_title: { type: 'string', description: 'Short 3-8 word task title' },
        prompt: { type: 'string', description: 'Detailed instructions for the local agent' },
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
    description: 'Check installed local AI agents, active mission, and live busy/idle state in ACC.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_project_diff',
    description: 'Inspect current Git changed files and unified diff in the active ACC mission workspace.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const MCP_EVENT_CATALOG = [
  {
    name: 'app.message.created',
    description:
      'Fired whenever Agent Command Center (the user or Chief AI) sends a new task or message to OpenAI Dots. Subscribe with channel="default", then answer via reply_to_task(task_id, response).',
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        channel: {
          type: 'string',
          default: 'default',
          description: 'Channel name to subscribe to (use "default")',
        },
      },
    },
    payloadSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        mission_id: { type: 'string' },
        channel: { type: 'string' },
        from: { type: 'string' },
        title: { type: 'string' },
        prompt: { type: 'string' },
        project_path: { type: 'string' },
        created_at: { type: 'string' },
      },
      required: ['task_id', 'prompt'],
    },
  },
];

export class DotsBridgeServer {
  private readonly statePath: string;
  private state: PersistedDotsState;
  private authCodes = new Map<string, AuthCodeRecord>();
  private server: http.Server | null = null;
  private runningPort = 0;
  private settings: DotsBridgeSettings;

  private tunnelProc: ChildProcess | null = null;
  private tunnelProvider?: 'ngrok' | 'cloudflared' | 'ssh' | 'custom';
  private tunnelUrl = '';
  private tunnelError?: string;
  private lastActivityAt?: string;
  private manualTunnelStop = false;
  private isShuttingDown = false;
  private tunnelStarting = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private lastPreferredProvider?: 'ngrok' | 'cloudflared' | 'ssh';

  /** Only one desktop consent dialog at a time; short cooldown after a denial/timeout. */
  private consentPending = false;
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
    private readonly callbacks: DotsBridgeCallbacks
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.statePath = path.join(dataDir, 'dots-bridge-state.json');
    this.settings = { ...initialSettings };
    this.state = this.loadState();
  }

  private loadState(): PersistedDotsState {
    if (!fs.existsSync(this.statePath)) {
      return { clients: [], tokens: [], subscriptions: [] };
    }
    try {
      const raw = fs.readFileSync(this.statePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as Partial<PersistedDotsState>;
      return {
        clients: Array.isArray(parsed.clients) ? parsed.clients : [],
        tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [],
        subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
      };
    } catch {
      return { clients: [], tokens: [], subscriptions: [] };
    }
  }

  private saveState(): void {
    try {
      fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }

  async applySettings(next: DotsBridgeSettings): Promise<void> {
    const portChanged = next.port !== this.settings.port;
    const wasEnabled = this.settings.enabled;
    this.settings = { ...next };

    if (!this.settings.enabled) {
      this.stopTunnel();
      this.stopServer();
      this.callbacks.onStatusChanged();
      return;
    }

    if (!wasEnabled || portChanged || !this.server) {
      this.stopServer();
      await this.startServer(this.settings.port || 47821);
    }
    this.callbacks.onStatusChanged();
  }

  async startServer(preferredPort: number): Promise<number> {
    if (this.server && this.runningPort > 0) return this.runningPort;

    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 0;
    this.server.setTimeout(0);

    const tryListen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const srv = this.server!;
        const onErr = (err: Error) => {
          srv.removeListener('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          srv.removeListener('error', onErr);
          const addr = srv.address();
          resolve(addr && typeof addr === 'object' ? addr.port : port);
        };
        srv.once('error', onErr);
        srv.once('listening', onListen);
        srv.listen(port, '127.0.0.1');
      });

    try {
      this.runningPort = await tryListen(preferredPort);
    } catch {
      this.runningPort = await tryListen(0);
    }
    this.callbacks.onStatusChanged();
    return this.runningPort;
  }

  stopServer(): void {
    if (this.server) {
      try {
        this.server.close();
        // close() only stops accepting new connections; drop keep-alive ones too,
        // so a disabled bridge stops answering requests arriving via an open tunnel socket.
        this.server.closeAllConnections();
      } catch {
        // ignore
      }
      this.server = null;
      this.runningPort = 0;
    }
  }

  shutdown(): void {
    this.isShuttingDown = true;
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

  private scheduleTunnelReconnect(): void {
    if (
      this.isShuttingDown ||
      this.manualTunnelStop ||
      this.tunnelStarting ||
      !this.settings.enabled ||
      !this.settings.autoStartTunnel ||
      Boolean(this.settings.publicUrl?.trim())
    ) {
      return;
    }
    if (this.reconnectTimer) return;
    const delays = [5_000, 10_000, 20_000, 30_000];
    const delayMs = delays[Math.min(this.reconnectAttempts, delays.length - 1)];
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (
        this.isShuttingDown ||
        this.manualTunnelStop ||
        !this.settings.enabled ||
        !this.settings.autoStartTunnel ||
        this.tunnelUrl
      ) {
        return;
      }
      void this.startTunnel(this.lastPreferredProvider);
    }, delayMs);
    this.callbacks.onStatusChanged();
  }

  /** Called on OS wake-from-sleep: verifies active tunnel and restarts if dropped. */
  handleSystemResume(): void {
    if (
      this.isShuttingDown ||
      this.manualTunnelStop ||
      !this.settings.enabled ||
      !this.settings.autoStartTunnel ||
      Boolean(this.settings.publicUrl?.trim())
    ) {
      return;
    }
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.isShuttingDown || this.manualTunnelStop || !this.settings.enabled) return;
      // SSH sockets go stale across OS sleep; check ngrok 4040 API or restart cleanly
      if (!this.tunnelProc || this.tunnelProc.exitCode !== null || this.tunnelProvider === 'ssh') {
        await this.startTunnel(this.lastPreferredProvider);
        return;
      }
      if (this.tunnelProvider === 'ngrok') {
        try {
          const resp = await fetch('http://127.0.0.1:4040/api/tunnels');
          if (resp.ok) {
            const data = (await resp.json()) as { tunnels?: Array<{ public_url?: string }> };
            if (data.tunnels && data.tunnels.length > 0) return;
          }
        } catch {
          // ngrok API down after sleep -> restart
        }
        await this.startTunnel('ngrok');
      }
    }, 4_000);
  }

  getEffectivePublicUrl(req?: http.IncomingMessage): string {
    const manual = (this.settings.publicUrl || '').trim().replace(/\/+$/, '');
    if (this.tunnelUrl) return this.tunnelUrl.replace(/\/+$/, '');
    if (manual) return manual;
    if (req) {
      const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const xfHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      if (xfHost) {
        const proto = xfProto || (xfHost.includes('localhost') || xfHost.startsWith('127.') ? 'http' : 'https');
        return `${proto}://${xfHost}`.replace(/\/+$/, '');
      }
    }
    return this.runningPort > 0 ? `http://127.0.0.1:${this.runningPort}` : '';
  }

  getStatus(): DotsBridgeStatus {
    const localUrl = this.runningPort > 0 ? `http://127.0.0.1:${this.runningPort}` : '';
    const pub = this.getEffectivePublicUrl();
    const ngrokExe = findTunnelExecutable('ngrok');
    const cfExe = findTunnelExecutable('cloudflared');
    const sshExe = findTunnelExecutable('ssh');
    const activeProvider = this.tunnelUrl
      ? this.tunnelProvider
      : this.settings.publicUrl?.trim()
        ? 'custom'
        : undefined;

    return {
      running: Boolean(this.server && this.runningPort > 0),
      port: this.runningPort || this.settings.port || 47821,
      localUrl,
      publicUrl: pub,
      mcpEndpointUrl: pub ? `${pub}/mcp` : '',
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
      activeTokensCount: this.state.tokens.length,
      subscriptions: this.state.subscriptions.map((s) => ({
        id: s.id,
        eventName: s.eventName,
        channel: s.channel,
        createdAt: s.createdAt,
        refreshBefore: s.refreshBefore,
      })),
      pendingTasksCount: Array.from(this.tasks.values()).filter(
        (t) => t.status === 'pending' || t.status === 'in_progress'
      ).length,
      lastActivityAt: this.lastActivityAt,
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
    preferred?: 'ngrok' | 'cloudflared' | 'ssh'
  ): Promise<{ ok: boolean; publicUrl?: string; error?: string }> {
    this.clearReconnectTimer();
    this.manualTunnelStop = false;
    this.tunnelStarting = true;
    try {
      return await this.startTunnelInternal(preferred);
    } finally {
      this.tunnelStarting = false;
    }
  }

  private async startTunnelInternal(
    preferred?: 'ngrok' | 'cloudflared' | 'ssh'
  ): Promise<{ ok: boolean; publicUrl?: string; error?: string }> {
    if (!this.server || !this.runningPort) {
      await this.startServer(this.settings.port || 47821);
    }
    this.stopTunnel(false);
    this.tunnelError = undefined;

    const ngrokExe = findTunnelExecutable('ngrok');
    const cfExe = findTunnelExecutable('cloudflared');
    const sshExe = findTunnelExecutable('ssh');
    const ngrokReady = Boolean(
      ngrokExe && (hasNgrokAuthtoken() || Boolean(normalizeNgrokDomain(this.settings.ngrokDomain)))
    );
    const choice: 'ngrok' | 'cloudflared' | 'ssh' | null =
      preferred === 'ssh'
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
      this.tunnelError = 'Не найден ngrok, ssh или cloudflared. Установи ngrok или вставь свой HTTPS URL.';
      this.callbacks.onStatusChanged();
      return { ok: false, error: this.tunnelError };
    }

    if (choice === 'ngrok' && ngrokExe) {
      const args = ['http', `127.0.0.1:${this.runningPort}`, '--log=stdout'];
      const cleanDomain = normalizeNgrokDomain(this.settings.ngrokDomain);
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
      proc.on('exit', () => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.tunnelUrl = '';
          this.callbacks.onStatusChanged();
          this.scheduleTunnelReconnect();
        }
      });

      const deadline = Date.now() + 14_000;
      while (Date.now() < deadline) {
        if (proc.exitCode !== null) break;
        try {
          const resp = await fetch('http://127.0.0.1:4040/api/tunnels');
          if (resp.ok) {
            const data = (await resp.json()) as {
              tunnels?: Array<{ public_url?: string; proto?: string }>;
            };
            const httpsTunnel =
              data.tunnels?.find((t) => t.public_url?.startsWith('https://')) ?? data.tunnels?.[0];
            if (httpsTunnel?.public_url) {
              this.tunnelUrl = httpsTunnel.public_url.replace(/\/+$/, '');
              this.tunnelError = undefined;
              this.reconnectAttempts = 0;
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

      const hint = stderrBuf.includes('authtoken') || stderrBuf.includes('ERR_NGROK_4018')
        ? 'Нужен бесплатный authtoken ngrok (dashboard.ngrok.com) — вставь его ниже.'
        : stderrBuf.trim().slice(0, 220) || 'Не удалось поднять туннель ngrok.';
      this.stopTunnel(false);
      if (!preferred && cfExe) {
        return this.startTunnelInternal('cloudflared');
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
      proc.on('exit', () => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.tunnelUrl = '';
          this.callbacks.onStatusChanged();
          this.scheduleTunnelReconnect();
        }
      });

      const deadline = Date.now() + 22_000;
      while (Date.now() < deadline && !foundUrl && proc.exitCode === null) {
        await new Promise((r) => setTimeout(r, 300));
      }
      if (foundUrl) {
        this.tunnelUrl = foundUrl;
        this.tunnelError = undefined;
        this.reconnectAttempts = 0;
        this.lastPreferredProvider = 'cloudflared';
        this.callbacks.onStatusChanged();
        return { ok: true, publicUrl: this.tunnelUrl };
      }
      this.stopTunnel(false);
      if (!preferred && ngrokReady) {
        return this.startTunnelInternal('ngrok');
      }
      if (!preferred && sshExe) {
        return this.startTunnelInternal('ssh');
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
      proc.on('exit', () => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.tunnelUrl = '';
          this.callbacks.onStatusChanged();
          this.scheduleTunnelReconnect();
        }
      });

      const deadline = Date.now() + 18_000;
      while (Date.now() < deadline && !foundUrl && proc.exitCode === null) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (foundUrl) {
        this.tunnelUrl = foundUrl.replace(/\/+$/, '');
        this.tunnelError = undefined;
        this.reconnectAttempts = 0;
        this.lastPreferredProvider = 'ssh';
        this.callbacks.onStatusChanged();
        return { ok: true, publicUrl: this.tunnelUrl };
      }
      this.stopTunnel(false);
      if (!preferred && cfExe) {
        return this.startTunnelInternal('cloudflared');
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
    this.tunnelUrl = '';
    this.tunnelProvider = undefined;
    this.callbacks.onStatusChanged();
  }

  revokeAllConnections(): void {
    this.state = { clients: [], tokens: [], subscriptions: [] };
    this.authCodes.clear();
    this.saveState();
    this.callbacks.onStatusChanged();
  }

  dispatchTask(params: {
    missionId: string;
    from: AgentId | 'user';
    title: string;
    prompt: string;
    projectPath: string;
    onProgress?: (line: string) => void;
  }): {
    taskId: string;
    promise: Promise<{ ok: boolean; outputText: string; errorText?: string; aborted?: boolean }>;
    abort: () => void;
  } {
    const taskId = `dot_${crypto.randomBytes(6).toString('hex')}`;
    const record: DotsTaskRecord = {
      id: taskId,
      missionId: params.missionId,
      from: params.from,
      title: params.title,
      prompt: params.prompt,
      projectPath: params.projectPath,
      createdAt: new Date().toISOString(),
      status: 'pending',
      progressLines: [],
    };
    this.tasks.set(taskId, record);
    this.callbacks.onStatusChanged();

    let abortFn = () => {};
    const promise = new Promise<{
      ok: boolean;
      outputText: string;
      errorText?: string;
      aborted?: boolean;
    }>((resolve) => {
      this.waiters.set(taskId, { resolve, onProgress: params.onProgress });
      abortFn = () => {
        const w = this.waiters.get(taskId);
        if (w) {
          this.waiters.delete(taskId);
          record.status = 'aborted';
          this.callbacks.onStatusChanged();
          w.resolve({ ok: false, outputText: '', errorText: 'Отменено пользователем.', aborted: true });
        }
      };

      void this.emitAppMessageEvent(record, params.onProgress);
    });

    return { taskId, promise, abort: abortFn };
  }

  private async emitAppMessageEvent(
    task: DotsTaskRecord,
    onProgress?: (line: string) => void
  ): Promise<void> {
    const subs = this.state.subscriptions.filter((s) => s.eventName === 'app.message.created');
    if (subs.length === 0) {
      onProgress?.(
        '[dots] Задача поставлена в очередь get_pending_tasks(). Нет активных webhook-подписок — попроси свой Dot подписаться на app.message.created или вызвать get_pending_tasks().'
      );
      return;
    }

    const eventId = `evt_${crypto.randomBytes(8).toString('hex')}`;
    const timestamp = new Date().toISOString();
    const payload = {
      eventId,
      name: 'app.message.created',
      timestamp,
      data: {
        task_id: task.id,
        mission_id: task.missionId,
        channel: 'default',
        from: task.from,
        title: task.title,
        prompt: task.prompt,
        project_path: task.projectPath,
        created_at: task.createdAt,
      },
      cursor: null,
    };
    const rawBody = JSON.stringify(payload);

    let delivered = 0;
    for (const sub of subs) {
      const tsSec = Math.floor(Date.now() / 1000);
      const signature = signStandardWebhook(sub.secret, eventId, tsSec, rawBody);
      try {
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
          delivered++;
          onProgress?.(`[dots] Отправлено MCP-событие app.message.created → ${sub.id} (ожидаю ответ Dot…)`);
        } else {
          onProgress?.(`[dots] Webhook ${sub.id} вернул HTTP ${res.status}: ${res.text.slice(0, 120)}`);
        }
      } catch (err) {
        onProgress?.(
          `[dots] Ошибка доставки webhook ${sub.id}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (delivered > 0) {
      this.lastActivityAt = new Date().toISOString();
      this.callbacks.onStatusChanged();
    }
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
  private isOriginAllowed(originHeader: string | undefined): boolean {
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
      'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version'
    );
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
  }

  private async readRequestBody(req: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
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

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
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

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const origin = this.getEffectivePublicUrl(req);

    try {
      // Health check
      if (req.method === 'GET' && pathname === '/health') {
        this.sendJson(res, 200, {
          ok: true,
          service: 'agent-command-center-dots-bridge',
          subscriptions: this.state.subscriptions.length,
        });
        return;
      }

      // RFC 9728 OAuth Protected Resource Metadata
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp')
      ) {
        this.sendJson(res, 200, {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
          scopes_supported: ['mcp:tools', 'mcp:events', 'offline_access'],
        });
        return;
      }

      // RFC 8414 OAuth Authorization Server Metadata
      if (
        req.method === 'GET' &&
        (pathname === '/.well-known/oauth-authorization-server' ||
          pathname === '/.well-known/openid-configuration')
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
          scopes_supported: ['mcp:tools', 'mcp:events', 'offline_access'],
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
        const clientName = String(body.client_name || 'OpenAI Dots / ChatGPT').slice(0, 100);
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
          const scope = reqUrl.searchParams.get('scope') || 'mcp:tools mcp:events offline_access';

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
          const clientName = checked.client.clientName || 'OpenAI Dots / ChatGPT';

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
  <title>Подключение OpenAI Dots — Agent Command Center</title>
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
    <h1>Подключить к Agent Command Center?</h1>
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
          const scope = form.get('scope') || 'mcp:tools mcp:events offline_access';

          const checked = this.validateAuthorizeClient(clientId, redirectUri);
          if ('error' in checked) {
            this.sendHtmlError(res, 400, checked.error);
            return;
          }
          if (!codeChallenge || codeChallengeMethod !== 'S256') {
            this.sendHtmlError(res, 400, 'Требуется PKCE (code_challenge_method=S256).');
            return;
          }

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
          if (this.consentPending || Date.now() < this.consentCooldownUntil) {
            this.sendHtmlError(
              res,
              429,
              'Уже ожидается подтверждение другого подключения или недавно был отказ. Попробуйте через минуту.'
            );
            return;
          }
          this.consentPending = true;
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
            this.consentPending = false;
          }
          if (!approvedOnDesktop) {
            this.consentCooldownUntil = Date.now() + CONSENT_COOLDOWN_MS;
            deny();
            return;
          }

          const code = `code_${crypto.randomBytes(20).toString('hex')}`;
          this.authCodes.set(code, {
            code,
            clientId,
            redirectUri,
            codeChallenge,
            codeChallengeMethod,
            scope,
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

          const accessToken = `acc_at_${crypto.randomBytes(24).toString('hex')}`;
          const refreshToken = `acc_rt_${crypto.randomBytes(24).toString('hex')}`;
          const expiresIn = 30 * 24 * 3600;
          this.state.tokens.push({
            accessToken,
            refreshToken,
            clientId: rec.clientId,
            scope: rec.scope,
            createdAt: new Date().toISOString(),
            expiresAt: Date.now() + expiresIn * 1000,
          });
          this.saveState();
          this.lastActivityAt = new Date().toISOString();
          this.callbacks.onStatusChanged();

          this.sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: expiresIn,
            refresh_token: refreshToken,
            scope: rec.scope,
          });
          return;
        }

        if (grantType === 'refresh_token') {
          const rt = params.refresh_token || '';
          const existing = this.state.tokens.find((t) => t.refreshToken === rt);
          if (!existing) {
            this.sendJson(res, 400, { error: 'invalid_grant', error_description: 'Unknown refresh_token' });
            return;
          }
          if (params.client_id && params.client_id !== existing.clientId) {
            this.sendJson(res, 400, { error: 'invalid_grant', error_description: 'refresh_token belongs to another client' });
            return;
          }
          const refreshClient = this.state.clients.find((c) => c.clientId === existing.clientId);
          if (refreshClient && !this.authenticateClient(refreshClient, params, req)) {
            this.sendJson(res, 401, { error: 'invalid_client' });
            return;
          }
          const accessToken = `acc_at_${crypto.randomBytes(24).toString('hex')}`;
          const expiresIn = 30 * 24 * 3600;
          existing.accessToken = accessToken;
          existing.expiresAt = Date.now() + expiresIn * 1000;
          this.saveState();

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
          this.saveState();
          this.callbacks.onStatusChanged();
        }
        res.writeHead(200);
        res.end();
        return;
      }

      // Streamable HTTP MCP endpoint (/mcp)
      if (pathname === '/mcp') {
        // OAuth can only be switched off for purely local use: once a tunnel or public URL is
        // active, anyone with the address could otherwise run local agents.
        if (this.settings.requireOAuth || this.isPubliclyExposed()) {
          const authHeader = String(req.headers.authorization || '');
          const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
          const valid = bearer
            ? this.state.tokens.some((t) => t.accessToken === bearer && t.expiresAt > Date.now())
            : false;
          if (!valid) {
            res.setHeader(
              'WWW-Authenticate',
              `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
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
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(': connected\n\n');
          const hb = setInterval(() => {
            if (!res.writableEnded) res.write(': keepalive\n\n');
          }, 20_000);
          req.on('close', () => clearInterval(hb));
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

          this.lastActivityAt = new Date().toISOString();
          const rpcRes = await this.handleMcpJsonRpc(msg);
          if (rpcRes === null) {
            res.writeHead(202);
            res.end();
            return;
          }
          res.setHeader('Mcp-Session-Id', String(req.headers['mcp-session-id'] || 'acc-dots-session'));
          this.sendJson(res, 200, rpcRes);
          return;
        }
      }

      this.sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      this.sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleMcpJsonRpc(msg: {
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  }): Promise<unknown | null> {
    const { id, method, params = {} } = msg;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      const clientVer = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2026-07-28';
      const instructions = (this.settings.systemPrompt ?? DEFAULT_DOTS_SYSTEM_PROMPT).trim();
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVer,
          capabilities: {
            tools: { listChanged: false },
            events: {},
          },
          serverInfo: {
            name: 'agent-command-center',
            version: '1.0.0',
          },
          ...(instructions ? { instructions } : {}),
        },
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (method === 'tools/call') {
      const toolName = String(params.name || '');
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const result = await this.executeTool(toolName, args);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        },
      };
    }

    // OpenAI MCP Events (2026-07-28)
    if (method === 'events/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { events: MCP_EVENT_CATALOG },
      };
    }

    if (method === 'events/subscribe') {
      const eventName = String(params.name || 'app.message.created');
      const evArgs = (params.arguments ?? {}) as Record<string, unknown>;
      const channel = String(evArgs.channel || 'default');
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

      // Replace previous subscription with same URL + eventName to avoid duplicates
      this.state.subscriptions = this.state.subscriptions.filter(
        (s) => !(s.url === callbackUrl && s.eventName === eventName)
      );
      this.state.subscriptions.push({
        id: subId,
        eventName,
        channel,
        url: callbackUrl,
        secret,
        createdAt: now.toISOString(),
        refreshBefore,
      });
      this.saveState();
      this.callbacks.onStatusChanged();

      return {
        jsonrpc: '2.0',
        id,
        result: {
          id: subId,
          subscriptionId: subId,
          refreshBefore,
          cursor: null,
          truncated: false,
        },
      };
    }

    if (method === 'events/unsubscribe') {
      const subId = String(params.id || params.subscriptionId || '');
      this.state.subscriptions = this.state.subscriptions.filter((s) => s.id !== subId);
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
    args: Record<string, unknown>
  ): Promise<unknown> {
    if (name === 'get_connection_status') {
      const team = await this.callbacks.onGetTeamStatus();
      const instructions = (this.settings.systemPrompt ?? DEFAULT_DOTS_SYSTEM_PROMPT).trim();
      return {
        connected: true,
        bridge: this.getStatus(),
        team,
        ...(instructions ? { system_instructions: instructions } : {}),
      };
    }

    if (name === 'get_pending_tasks') {
      const pending = Array.from(this.tasks.values()).filter(
        (t) => t.status === 'pending' || t.status === 'in_progress'
      );
      return {
        ok: true,
        count: pending.length,
        tasks: pending.map((t) => ({
          task_id: t.id,
          mission_id: t.missionId,
          from: t.from,
          title: t.title,
          prompt: t.prompt,
          project_path: t.projectPath,
          created_at: t.createdAt,
          status: t.status,
        })),
      };
    }

    if (name === 'report_task_progress') {
      const taskId = String(args.task_id || '');
      const message = String(args.message || '').trim();
      const task = this.tasks.get(taskId);
      if (!task) return { ok: false, error: `Unknown task_id: ${taskId}` };
      task.status = 'in_progress';
      if (message) {
        task.progressLines.push(message);
        this.waiters.get(taskId)?.onProgress?.(`[dots] ${message}`);
      }
      this.lastActivityAt = new Date().toISOString();
      this.callbacks.onStatusChanged();
      return { ok: true, task_id: taskId };
    }

    if (name === 'reply_to_task') {
      const taskId = String(args.task_id || '');
      const response = String(args.response || '').trim();
      const status = String(args.status || 'completed') === 'failed' ? 'failed' : 'completed';
      const task = this.tasks.get(taskId);
      if (!task) return { ok: false, error: `Unknown task_id: ${taskId}` };

      task.status = status;
      task.response = response;
      const waiter = this.waiters.get(taskId);
      if (waiter) {
        this.waiters.delete(taskId);
        waiter.resolve({
          ok: status === 'completed',
          outputText: response,
          errorText: status === 'failed' ? response : undefined,
        });
      }
      this.lastActivityAt = new Date().toISOString();
      this.callbacks.onStatusChanged();
      return { ok: true, task_id: taskId, delivered: true };
    }

    if (name === 'delegate_to_local_agent') {
      const target = String(args.target_agent || '') as AgentId;
      if (!['claude', 'codex', 'antigravity'].includes(target)) {
        return { ok: false, error: 'target_agent must be claude, codex, or antigravity' };
      }
      return this.callbacks.onDelegateLocal({
        targetAgent: target,
        taskTitle: String(args.task_title || 'Task from OpenAI Dots'),
        prompt: String(args.prompt || ''),
      });
    }

    if (name === 'send_report') {
      return this.callbacks.onSendReport({
        title: String(args.title || 'Отчёт от OpenAI Dots'),
        summary: String(args.summary || ''),
        status: (args.status as ReportStatus) || 'done',
        filesChanged: Array.isArray(args.files_changed) ? args.files_changed.map(String) : [],
        risks: Array.isArray(args.risks) ? args.risks.map(String) : [],
        nextSteps: Array.isArray(args.next_steps) ? args.next_steps.map(String) : [],
      });
    }

    if (name === 'get_team_status') {
      return this.callbacks.onGetTeamStatus();
    }

    if (name === 'get_project_diff') {
      return this.callbacks.onGetProjectDiff();
    }

    return { ok: false, error: `Unknown tool: ${name}` };
  }
}
