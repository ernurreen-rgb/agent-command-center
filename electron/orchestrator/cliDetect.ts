import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentAuthQuota, AgentId, CliStatus, ModelOption, QuotaBucket } from './types';

const execFileAsync = promisify(execFile);

const DISPLAY_NAMES: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  antigravity: 'Antigravity',
  dots: 'OpenAI Dots',
  duet: 'Claude Duet',
};

function getNpmGlobalDir(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm');
  }
  return '/usr/local/bin';
}

function findNewestMatchingFiles(rootDir: string, fileName: string, maxDepth: number): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const results: Array<{ fullPath: string; mtimeMs: number }> = [];

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase()) {
        try {
          const stat = fs.statSync(full);
          results.push({ fullPath: full, mtimeMs: stat.mtimeMs });
        } catch {
          results.push({ fullPath: full, mtimeMs: 0 });
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        walk(full, depth + 1);
      }
    }
  };

  walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.map((r) => r.fullPath);
}

function readCodexConfigCliPath(): string | null {
  const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const content = fs.readFileSync(cfgPath, 'utf8');
    const match = content.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
    if (match && match[1] && fs.existsSync(match[1])) {
      return match[1];
    }
  } catch {
    // ignore
  }
  return null;
}

function getCandidatePaths(agent: AgentId, customPath?: string): Array<{ exe: string; nodeScript?: string }> {
  const candidates: Array<{ exe: string; nodeScript?: string }> = [];

  if (customPath && customPath.trim()) {
    const cleaned = customPath.trim();
    if (cleaned.endsWith('.js') || cleaned.endsWith('.mjs') || cleaned.endsWith('.cjs')) {
      candidates.push({ exe: resolveNodeExe(), nodeScript: cleaned });
    } else {
      candidates.push({ exe: cleaned });
    }
  }

  const npmDir = getNpmGlobalDir();
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

  if (agent === 'claude') {
    if (process.platform === 'win32') {
      // 1. Newest bundled Claude Desktop Claude Code binary (if installed)
      const desktopClaudes = findNewestMatchingFiles(
        path.join(appData, 'Claude', 'claude-code'),
        'claude.exe',
        3
      );
      for (const exe of desktopClaudes) {
        candidates.push({ exe });
      }
      // 2. Native binary bundled inside global npm @anthropic-ai/claude-code
      candidates.push({
        exe: path.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      });
      candidates.push({
        exe: path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
      });
      candidates.push({ exe: path.join(npmDir, 'claude.cmd') });
    }
    candidates.push({ exe: 'claude' });
  } else if (agent === 'codex') {
    if (process.platform === 'win32') {
      // 1. Active CODEX_CLI_PATH referenced by Codex Desktop config.toml (matches newest models!)
      const configuredExe = readCodexConfigCliPath();
      if (configuredExe) {
        candidates.push({ exe: configuredExe });
      }
      // 2. Newest native codex.exe installed by OpenAI Codex Desktop
      const desktopCodexes = findNewestMatchingFiles(
        path.join(localAppData, 'OpenAI', 'Codex', 'bin'),
        'codex.exe',
        2
      );
      for (const exe of desktopCodexes) {
        candidates.push({ exe });
      }
      // 3. Fallback: global npm @openai/codex invoked via node directly
      const codexJs = path.join(npmDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      candidates.push({
        exe: resolveNodeExe(),
        nodeScript: codexJs,
      });
      candidates.push({ exe: path.join(npmDir, 'codex.cmd') });
    }
    candidates.push({ exe: 'codex' });
  } else if (agent === 'antigravity') {
    if (process.platform === 'win32') {
      candidates.push({
        exe: path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      });
      candidates.push({
        exe: path.join(os.homedir(), '.local', 'bin', 'agy.exe'),
      });
    }
    candidates.push({ exe: 'agy' });
  }

  return candidates;
}

export function resolveNodeExe(): string {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\nodejs\\node.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe'),
      'node.exe',
    ];
    for (const c of candidates) {
      if (c !== 'node.exe' && fs.existsSync(c)) return c;
    }
    return 'node.exe';
  }
  return 'node';
}

async function probeCandidate(candidate: {
  exe: string;
  nodeScript?: string;
}): Promise<{ ok: boolean; version?: string; exe: string; nodeScript?: string }> {
  // Check explicit path existence first to avoid spawning non-existent files
  const looksAbsolute = path.isAbsolute(candidate.exe);
  if (looksAbsolute && !fs.existsSync(candidate.exe)) {
    return { ok: false, exe: candidate.exe, nodeScript: candidate.nodeScript };
  }
  if (candidate.nodeScript && !fs.existsSync(candidate.nodeScript)) {
    return { ok: false, exe: candidate.exe, nodeScript: candidate.nodeScript };
  }

  const args = candidate.nodeScript ? [candidate.nodeScript, '--version'] : ['--version'];
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(candidate.exe);

  try {
    const { stdout, stderr } = await execFileAsync(candidate.exe, args, {
      timeout: 8000,
      windowsHide: true,
      shell: useShell,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
    return {
      ok: true,
      version: firstLine || 'installed',
      exe: candidate.exe,
      nodeScript: candidate.nodeScript,
    };
  } catch {
    return { ok: false, exe: candidate.exe, nodeScript: candidate.nodeScript };
  }
}

export async function detectSingleCli(agent: AgentId, customPath?: string): Promise<CliStatus> {
  const candidates = getCandidatePaths(agent, customPath);
  for (const cand of candidates) {
    const res = await probeCandidate(cand);
    if (res.ok) {
      return {
        id: agent,
        name: DISPLAY_NAMES[agent],
        installed: true,
        version: res.version,
        executablePath: res.exe,
        nodeScriptPath: res.nodeScript,
      };
    }
  }

  return {
    id: agent,
    name: DISPLAY_NAMES[agent],
    installed: false,
    detail:
      agent === 'antigravity'
        ? 'Install via: irm https://antigravity.google/cli/install.ps1 | iex'
        : agent === 'claude'
          ? 'Install via: npm i -g @anthropic-ai/claude-code'
          : 'Install via: npm i -g @openai/codex',
  };
}

export async function detectAllClis(
  customPaths: Partial<Record<AgentId, string>> = {}
): Promise<Record<AgentId, CliStatus>> {
  const [claude, codex, antigravity] = await Promise.all([
    detectSingleCli('claude', customPaths.claude),
    detectSingleCli('codex', customPaths.codex),
    detectSingleCli('antigravity', customPaths.antigravity),
  ]);

  return {
    claude,
    codex,
    antigravity,
    dots: {
      id: 'dots',
      name: DISPLAY_NAMES.dots,
      installed: false,
      detail: 'Подключается через встроенный MCP-мост в Настройках',
    },
    duet: {
      id: 'duet',
      name: DISPLAY_NAMES.duet,
      installed: false,
      detail: 'Подключается через встроенный MCP-мост (/mcp/duet) в Настройках',
    },
  };
}

const DEFAULT_CLAUDE_MODELS: ModelOption[] = [
  { id: 'opus', label: 'Claude Opus (флагман)' },
  { id: 'sonnet', label: 'Claude Sonnet (баланс)' },
  { id: 'haiku', label: 'Claude Haiku (быстрая)' },
  { id: 'fable', label: 'Claude Fable' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
];

const FALLBACK_CODEX_MODELS: ModelOption[] = [
  { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' },
  { id: 'gpt-6-astra', label: 'GPT-6-Astra' },
  { id: 'gpt-6-sol', label: 'GPT-6-Sol' },
  { id: 'gpt-6-luna', label: 'GPT-6-Luna' },
];

const FALLBACK_AGY_MODELS: ModelOption[] = [
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    effortSlugs: {
      low: 'gemini-4-neon-low',
      medium: 'gemini-4-neon-medium',
      high: 'gemini-4-neon-high',
      xhigh: 'gemini-4-neon-xhigh',
    },
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    effortSlugs: {
      low: 'gemini-4-carbon-low',
      medium: 'gemini-4-carbon-medium',
      high: 'gemini-4-carbon-high',
    },
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    effortSlugs: {
      low: 'gemini-4-hydrogen-low',
      medium: 'gemini-4-hydrogen-medium',
      high: 'gemini-4-hydrogen-high',
      xhigh: 'gemini-4-hydrogen-xhigh',
    },
  },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { id: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
  {
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    effortSlugs: {
      low: 'claude-opus-5-5-low',
      medium: 'claude-opus-5-5-medium',
      high: 'claude-opus-5-5-high',
    },
  },
  {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    effortSlugs: {
      low: 'claude-sonnet-5-5-low',
      medium: 'claude-sonnet-5-5-medium',
      high: 'claude-sonnet-5-5-high',
    },
  },
];

function groupAgyModels(rawModels: Array<{ id: string; label: string }>): ModelOption[] {
  const grouped = new Map<string, ModelOption>();

  for (const item of rawModels) {
    const slugMatch = item.id.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
    const labelMatch = item.label.match(/^(.+?)\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i);
    if (slugMatch && labelMatch) {
      const baseId = slugMatch[1];
      const effortKey = slugMatch[2].toLowerCase();
      const baseLabel = labelMatch[1].trim();
      let entry = grouped.get(baseId);
      if (!entry) {
        entry = { id: baseId, label: baseLabel, effortSlugs: {} };
        grouped.set(baseId, entry);
      }
      entry.effortSlugs![effortKey] = item.id;
    } else {
      if (!grouped.has(item.id)) {
        grouped.set(item.id, { id: item.id, label: item.label });
      }
    }
  }

  return Array.from(grouped.values());
}

function discoverCodexModels(): ModelOption[] {
  const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
  if (!fs.existsSync(cachePath)) return FALLBACK_CODEX_MODELS;
  try {
    const raw = fs.readFileSync(cachePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as {
      models?: Array<{ slug?: string; display_name?: string; visibility?: string }>;
    };
    const listed = (parsed.models ?? [])
      .filter((m) => m.slug && m.visibility !== 'hide')
      .map((m) => ({
        id: m.slug!,
        label: m.display_name || m.slug!,
      }));
    return listed.length > 0 ? listed : FALLBACK_CODEX_MODELS;
  } catch {
    return FALLBACK_CODEX_MODELS;
  }
}

async function discoverAgyModels(agyStatus: CliStatus): Promise<ModelOption[]> {
  if (!agyStatus.installed || !agyStatus.executablePath) return FALLBACK_AGY_MODELS;
  try {
    const { stdout } = await execFileAsync(agyStatus.executablePath, ['models'], {
      timeout: 10000,
      windowsHide: true,
    });
    const rawList: Array<{ id: string; label: string }> = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.includes('\t')) continue;
      const [id, ...rest] = line.split('\t');
      const label = rest.join(' ').trim();
      if (id && label) {
        rawList.push({ id: id.trim(), label });
      }
    }
    return rawList.length > 0 ? groupAgyModels(rawList) : FALLBACK_AGY_MODELS;
  } catch {
    return FALLBACK_AGY_MODELS;
  }
}

export async function discoverAllModels(
  cliStatuses: Record<AgentId, CliStatus>
): Promise<Record<AgentId, ModelOption[]>> {
  const agyModels = await discoverAgyModels(cliStatuses.antigravity);
  const codexModels = discoverCodexModels();
  return {
    claude: DEFAULT_CLAUDE_MODELS,
    codex: codexModels,
    antigravity: agyModels,
    dots: [{ id: 'dots-cloud', label: 'OpenAI Dots (облачный агент)' }],
    duet: [{ id: 'duet-cloud', label: 'Claude Duet (облачный агент)' }],
  };
}

function unixToIso(ts: unknown): string | undefined {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return undefined;
  const ms = ts > 1e12 ? ts : ts * 1000;
  return new Date(ms).toISOString();
}

function normalizeExpiredQuota(bucket: QuotaBucket): QuotaBucket {
  if (bucket.resetsAt) {
    const resetMs = Date.parse(bucket.resetsAt);
    if (!Number.isNaN(resetMs) && resetMs <= Date.now()) {
      return { ...bucket, percentRemaining: 100 };
    }
  }
  return bucket;
}

export function parseClaudeRateLimitEvent(obj: Record<string, unknown>): QuotaBucket[] {
  const info = obj.rate_limit_info as Record<string, unknown> | undefined;
  if (!info || typeof info !== 'object') return [];
  const buckets: QuotaBucket[] = [];

  const unified = info.unifiedWindows as Record<string, Record<string, unknown>> | undefined;
  if (unified && typeof unified === 'object') {
    const winMeta: Array<{ key: string; label: string }> = [
      { key: 'five_hour', label: '5 часов' },
      { key: 'seven_day', label: 'Неделя' },
    ];
    for (const { key, label } of winMeta) {
      const w = unified[key];
      if (!w || typeof w !== 'object') continue;
      if (typeof w.utilization === 'number' && Number.isFinite(w.utilization)) {
        const usedPct = w.utilization <= 1 ? w.utilization * 100 : w.utilization;
        const remaining = Math.max(0, Math.min(100, Math.round(100 - usedPct)));
        buckets.push(
          normalizeExpiredQuota({
            group: 'Claude Code',
            label,
            percentRemaining: remaining,
            resetsAt: unixToIso(w.resetsAt),
          })
        );
      }
    }
  }

  return buckets;
}

async function probeClaudeRateLimitsViaHaiku(cli: CliStatus): Promise<QuotaBucket[]> {
  if (!cli.installed || !cli.executablePath) return [];
  const args: string[] = [];
  if (cli.nodeScriptPath) args.push(cli.nodeScriptPath);
  args.push(
    '-p',
    '--model',
    'haiku',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence'
  );
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cli.executablePath);

  return new Promise<QuotaBucket[]>((resolve) => {
    let found: QuotaBucket[] = [];
    let buf = '';
    const proc = spawn(cli.executablePath!, args, {
      windowsHide: true,
      shell: useShell,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve(found);
    }, 10000);

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('{') || !t.includes('rate_limit_event')) continue;
        try {
          const obj = JSON.parse(t) as Record<string, unknown>;
          if (obj.type === 'rate_limit_event') {
            const parsed = parseClaudeRateLimitEvent(obj);
            if (parsed.length > 0) found = parsed;
          }
        } catch {
          // ignore
        }
      }
    });

    proc.on('error', () => {
      clearTimeout(timer);
      resolve(found);
    });
    proc.on('close', () => {
      clearTimeout(timer);
      resolve(found);
    });

    proc.stdin?.write('Reply OK', 'utf8');
    proc.stdin?.end();
  });
}

async function probeClaudeAuth(
  cli: CliStatus,
  cachedQuotas: QuotaBucket[] = [],
  activeProbe = false
): Promise<AgentAuthQuota> {
  const checkedAt = new Date().toISOString();
  if (!cli.installed || !cli.executablePath) {
    return { agent: 'claude', checkedAt, loggedIn: false, error: 'CLI не установлен', quotas: [] };
  }
  const args = cli.nodeScriptPath ? [cli.nodeScriptPath, 'auth', 'status'] : ['auth', 'status'];
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cli.executablePath);
  try {
    const { stdout } = await execFileAsync(cli.executablePath, args, {
      timeout: 8000,
      windowsHide: true,
      shell: useShell,
    });
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
    const loggedIn = Boolean(parsed.loggedIn);
    let quotas = cachedQuotas.map(normalizeExpiredQuota);

    if (loggedIn && (activeProbe || quotas.length === 0)) {
      const live = await probeClaudeRateLimitsViaHaiku(cli);
      if (live.length > 0) {
        quotas = live;
      }
    }

    return {
      agent: 'claude',
      checkedAt,
      loggedIn,
      authMethod: typeof parsed.authMethod === 'string' ? parsed.authMethod : undefined,
      account: typeof parsed.email === 'string' ? parsed.email : undefined,
      plan:
        typeof parsed.planTier === 'string'
          ? parsed.planTier
          : typeof parsed.subscriptionType === 'string'
            ? parsed.subscriptionType
            : undefined,
      expiresAt: typeof parsed.loginExpiresAt === 'string' ? parsed.loginExpiresAt : undefined,
      quotas,
    };
  } catch (err) {
    // Non-zero exit may still output JSON on stdout
    const e = err as { stdout?: string; message?: string };
    if (e.stdout) {
      try {
        const parsed = JSON.parse(e.stdout.trim()) as Record<string, unknown>;
        return {
          agent: 'claude',
          checkedAt,
          loggedIn: Boolean(parsed.loggedIn),
          error: parsed.loggedIn ? undefined : 'Требуется вход (claude auth login)',
          quotas: [],
        };
      } catch {
        // ignore
      }
    }
    return {
      agent: 'claude',
      checkedAt,
      loggedIn: false,
      error: e.message || 'Не удалось проверить статус входа',
      quotas: [],
    };
  }
}

function readLatestCodexRateLimits(): { quotas: QuotaBucket[]; plan?: string } {
  const sessionsDir = path.join(os.homedir(), '.codex', 'sessions');
  if (!fs.existsSync(sessionsDir)) return { quotas: [] };

  // Find up to 5 newest .jsonl rollout files
  const files: Array<{ fullPath: string; mtimeMs: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          files.push({ fullPath: full, mtimeMs: fs.statSync(full).mtimeMs });
        } catch {
          // ignore
        }
      } else if (entry.isDirectory() && depth < 4) {
        walk(full, depth + 1);
      }
    }
  };
  walk(sessionsDir, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const f of files.slice(0, 5)) {
    try {
      const raw = fs.readFileSync(f.fullPath, 'utf8');
      const lines = raw.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.includes('"rate_limits"')) continue;
        const parsed = JSON.parse(line) as {
          payload?: {
            rate_limits?: {
              plan_type?: string;
              primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
              secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
            };
          };
        };
        const rl = parsed.payload?.rate_limits;
        if (!rl) continue;
        const quotas: QuotaBucket[] = [];
        const addWin = (
          win: { used_percent?: number; window_minutes?: number; resets_at?: number } | undefined,
          fallbackLabel: string
        ) => {
          if (!win || typeof win.used_percent !== 'number') return;
          const label =
            win.window_minutes === 300
              ? '5 часов'
              : win.window_minutes === 10080
                ? 'Неделя'
                : fallbackLabel;
          const remaining = Math.max(0, Math.min(100, Math.round(100 - win.used_percent)));
          quotas.push(
            normalizeExpiredQuota({
              group: 'Codex',
              label,
              percentRemaining: remaining,
              resetsAt: unixToIso(win.resets_at),
            })
          );
        };
        addWin(rl.primary, '5 часов');
        addWin(rl.secondary, 'Неделя');
        if (quotas.length > 0) {
          return { quotas, plan: typeof rl.plan_type === 'string' ? rl.plan_type : undefined };
        }
      }
    } catch {
      // try next file
    }
  }

  return { quotas: [] };
}

async function probeCodexAuth(cli: CliStatus): Promise<AgentAuthQuota> {
  const checkedAt = new Date().toISOString();
  if (!cli.installed || !cli.executablePath) {
    return { agent: 'codex', checkedAt, loggedIn: false, error: 'CLI не установлен', quotas: [] };
  }
  const args = cli.nodeScriptPath ? [cli.nodeScriptPath, 'login', 'status'] : ['login', 'status'];
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cli.executablePath);
  const localLimits = readLatestCodexRateLimits();
  try {
    const { stdout, stderr } = await execFileAsync(cli.executablePath, args, {
      timeout: 8000,
      windowsHide: true,
      shell: useShell,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const isLoggedIn = /logged in/i.test(combined);
    const methodMatch = combined.match(/logged in(?:\s+using\s+(.+))?/i);
    return {
      agent: 'codex',
      checkedAt,
      loggedIn: isLoggedIn,
      authMethod: methodMatch?.[1]?.trim() || (isLoggedIn ? 'ChatGPT / API' : undefined),
      plan: localLimits.plan,
      error: isLoggedIn ? undefined : combined || 'Требуется вход (codex login)',
      quotas: isLoggedIn ? localLimits.quotas : [],
    };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim();
    const isLoggedIn = /logged in/i.test(combined) && !/not logged in/i.test(combined);
    return {
      agent: 'codex',
      checkedAt,
      loggedIn: isLoggedIn,
      authMethod: isLoggedIn ? 'ChatGPT' : undefined,
      plan: isLoggedIn ? localLimits.plan : undefined,
      error: isLoggedIn ? undefined : combined || 'Требуется вход (codex login)',
      quotas: isLoggedIn ? localLimits.quotas : [],
    };
  }
}

async function probeAgyUsage(cli: CliStatus): Promise<AgentAuthQuota> {
  const checkedAt = new Date().toISOString();
  if (!cli.installed || !cli.executablePath) {
    return {
      agent: 'antigravity',
      checkedAt,
      loggedIn: false,
      error: 'CLI не установлен',
      quotas: [],
    };
  }
  try {
    const { stdout } = await execFileAsync(cli.executablePath, ['usage'], {
      timeout: 12000,
      windowsHide: true,
    });
    const quotas: QuotaBucket[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.includes('\t')) continue;
      const parts = line.split('\t').map((s) => s.trim());
      if (parts.length < 3) continue;
      const [group, rawMetric, rawPct, rawReset] = parts;
      const pctMatch = rawPct.match(/(\d+(?:\.\d+)?)\s*%/);
      if (!pctMatch) continue;
      const label = rawMetric
        .replace(/Limit Remaining/i, '')
        .replace(/Five Hour/i, '5 часов')
        .replace(/Weekly/i, 'Неделя')
        .trim();
      quotas.push({
        group,
        label: label || rawMetric,
        percentRemaining: Math.max(0, Math.min(100, Math.round(Number(pctMatch[1])))),
        resetsAt: rawReset || undefined,
      });
    }
    return {
      agent: 'antigravity',
      checkedAt,
      loggedIn: true,
      authMethod: 'Google Account',
      quotas,
    };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const text = `${e.stderr ?? ''}\n${e.stdout ?? ''}`.trim();
    const needsLogin = /login|auth|sign in|credential/i.test(text);
    return {
      agent: 'antigravity',
      checkedAt,
      loggedIn: needsLogin ? false : null,
      error: text.split(/\r?\n/).find(Boolean) || e.message || 'Не удалось получить квоты agy',
      quotas: [],
    };
  }
}

export async function probeAllAuthQuotas(
  cliStatuses: Record<AgentId, CliStatus>,
  cachedQuotas: Partial<Record<AgentId, QuotaBucket[]>> = {},
  activeClaudeProbe = false
): Promise<Record<AgentId, AgentAuthQuota>> {
  const [claude, codex, antigravity] = await Promise.all([
    probeClaudeAuth(cliStatuses.claude, cachedQuotas.claude ?? [], activeClaudeProbe),
    probeCodexAuth(cliStatuses.codex),
    probeAgyUsage(cliStatuses.antigravity),
  ]);
  return {
    claude,
    codex,
    antigravity,
    dots: {
      agent: 'dots',
      checkedAt: new Date().toISOString(),
      loggedIn: null,
      plan: 'Cloud MCP',
      quotas: [],
    },
    duet: {
      agent: 'duet',
      checkedAt: new Date().toISOString(),
      loggedIn: null,
      plan: 'Cloud MCP',
      quotas: [],
    },
  };
}

export async function checkAgyMcpStatus(agyStatus: CliStatus): Promise<boolean> {
  if (!agyStatus.installed || !agyStatus.executablePath) return false;
  try {
    const { stdout } = await execFileAsync(agyStatus.executablePath, ['mcp', 'list'], {
      timeout: 8000,
      windowsHide: true,
    });
    return stdout.includes('command_center') && stdout.includes('enabled');
  } catch {
    return false;
  }
}

export async function configureAgyMcp(
  agyStatus: CliStatus,
  mcpScriptPath: string,
  enable: boolean
): Promise<{ ok: boolean; message: string }> {
  if (!agyStatus.installed || !agyStatus.executablePath) {
    return { ok: false, message: 'Antigravity CLI (agy) is not installed.' };
  }
  try {
    if (enable) {
      const nodeExe = resolveNodeExe();
      await execFileAsync(
        agyStatus.executablePath,
        ['mcp', 'add', 'command_center', nodeExe, mcpScriptPath],
        { timeout: 10000, windowsHide: true }
      );
      return { ok: true, message: 'MCP server "command_center" registered in agy CLI.' };
    } else {
      await execFileAsync(agyStatus.executablePath, ['mcp', 'remove', 'command_center'], {
        timeout: 10000,
        windowsHide: true,
      });
      return { ok: true, message: 'MCP server "command_center" removed from agy CLI.' };
    }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
