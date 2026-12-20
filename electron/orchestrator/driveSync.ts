import fs from 'node:fs';
import path from 'node:path';
import { appendLocalAudit } from './localAudit';
import crypto from 'node:crypto';
import type {
  AgentId,
  ApprovalRequest,
  LiveAgentState,
  Mission,
  ProjectContext,
} from './types';

/**
 * Shared memory + mission journal mirrored into a Google Drive for desktop folder.
 *
 * Layout (all plain Markdown so every agent and the person can read it):
 *   ACC/
 *     README.md                 how the folder works (rewritten by ACC)
 *     MEMORY.md                 global shared memory (only ACC writes it)
 *     projects/<slug>.md        per-project instructions + memory (only ACC writes it)
 *     inbox/<agent>/*.md        new facts from one agent; each agent writes only its own folder
 *     inbox/_processed/         merged inbox files, kept for history
 *     missions/<id>/status.md   short mission state
 *     missions/<id>/feed.md     full mission feed (redacted)
 *     status.md / status.json   "what needs you" in one place
 *     remote-log/<YYYY-MM>.md   every action a cloud agent took through the bridge
 *
 * One writer per file avoids Drive sync conflicts. Conflict copies Drive creates anyway
 * ("name (1).md") are detected and listed in status.md.
 *
 * Never written here: OAuth tokens, API keys, webhook tokens, tunnel URLs. All free text
 * passes through redactSecrets() before it is written.
 */

export const INBOX_AGENTS: Array<AgentId | 'user'> = [
  'claude',
  'codex',
  'antigravity',
  'dots',
  'duet',
  'user',
];

const MAX_RUN_OUTPUT_CHARS = 200_000;
const MAX_MEMORY_CHARS = 60_000;

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
  [/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder\s*>/gi, '[OMITTED]'],
  [/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '[REDACTED COOKIE]'],
  [/\b([a-z0-9_-]*(?:password|passwd|token|api[_-]?key|client[_-]?secret|private[_-]?key))["']?(\s*[:=]\s*)(["'])(?:\\.|(?!\3)[\s\S])*\3/gi, '$1$2[REDACTED]'],
  [/\bwhsec_[A-Za-z0-9+/=_-]{16,}/gi, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]'],
  [/\b(X-API-Key|x-cc-token)["']?\s*[:=]\s*["']?[^\s"',;]+/gi, '$1: [REDACTED]'],
  [/([?&](?:token|api_key|apikey|secret|access_token|key|code)=)[^&\s"'#]+/gi, '$1[REDACTED]'],
  [/\bps_[a-f0-9]{64}\b/gi, '[REDACTED]'],
  [/\bcode_[a-f0-9]{20,}\b/gi, '[REDACTED]'],
  [/\b[a-z0-9.-]+\.(?:pinggy-free\.link|pinggy\.link|pinggy\.net)\b/gi, '[tunnel-host]'],
  [/\b(?:acc_status|__Host-acc_status)=[^\s;,'"]+/gi, 'acc_status=[REDACTED]'],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, '[REDACTED]'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED]'],
  [/\bacc_(?:at|rt|sec|duet)_[a-f0-9]{16,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED]'],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, '[REDACTED]'],
  [/\b((?:proxy-)?authorization["']?\s*:\s*["']?(?:Bearer|Basic))[ \t]+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]'],
  [/\b(Bearer|Basic)[ \t]+(?:[A-Za-z0-9._~+/=-]{16,}|(?=[A-Za-z0-9._~+/=-]*[0-9_~+/=-]|[A-Za-z0-9._~+/=-]*\.[A-Za-z0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,})(?![A-Za-z0-9._~+/=-])/gi, '$1 [REDACTED]'],
  [/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/g, '$1[REDACTED]@'],
  [
    /\b([A-Za-z0-9_]*(?:api[_-]?key|secret|token|password|passwd|pwd|authtoken|client[_-]?secret|access[_-]?key)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi,
    '$1$2[REDACTED]',
  ],
  [/\b[a-z0-9-]+\.ngrok(?:-free)?\.(?:app|dev|io)\b/gi, '[tunnel-host]'],
  [/\b[a-z0-9-]+\.trycloudflare\.com\b/gi, '[tunnel-host]'],
];

export function redactSecrets(text: string): string {
  if (!text) return '';
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function projectSlug(projectPath: string): string {
  const base = projectPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'project';
  const safe = base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  const hash = crypto.createHash('sha1').update(projectPath.toLowerCase()).digest('hex').slice(0, 6);
  return `${safe}-${hash}`;
}

function fence(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}\n${text}\n${ticks}`;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [обрезано: ${text.length - max} символов]`;
}

export interface InboxEntry {
  file: string;
  author: string;
  project: string; // '' or 'global' means global memory
  text: string;
  createdAt: string;
}

/** Parse an inbox file: optional `---` front matter with `project:` / `author:`, then the fact. */
export function parseInboxFile(file: string, raw: string, fallbackAuthor: string, mtime: Date): InboxEntry | null {
  let body = raw.replace(/^\uFEFF/, '');
  let project = '';
  let author = fallbackAuthor;
  const fm = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const value = m[2].trim().replace(/^["']|["']$/g, '');
      if (key === 'project') project = value;
      if (key === 'author' && value) author = value;
    }
    body = body.slice(fm[0].length);
  }
  const text = body.trim();
  if (!text) return null;
  return { file, author, project, text, createdAt: mtime.toISOString() };
}

export function isConflictCopy(name: string): boolean {
  return /\s\(\d+\)\.(md|json)$/i.test(name) || /conflict/i.test(name);
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    const existing = await fs.promises.readFile(file, 'utf8');
    if (existing === content) return; // avoid needless Drive uploads
  } catch {
    // new file
  }
  const tmp = `${file}.acc-tmp`;
  try {
    await fs.promises.writeFile(tmp, content, 'utf8');
    await fs.promises.rename(tmp, file);
  } catch {
    await fs.promises.writeFile(file, content, 'utf8');
    try {
      await fs.promises.rm(tmp, { force: true });
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Renderers (pure, tested)
// ---------------------------------------------------------------------------

export function renderProjectFile(projectPath: string, ctx: ProjectContext): string {
  return [
    `# Проект: ${projectPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || projectPath}`,
    '',
    `Путь на ПК: \`${projectPath}\``,
    `Обновлено: ${ctx.updatedAt}`,
    '',
    '> Этот файл пишет только ACC. Чтобы добавить факт, создайте файл в inbox/<агент>/ с',
    `> \`project: ${projectPath}\` в шапке.`,
    '',
    '## Инструкции',
    '',
    redactSecrets(ctx.instructions?.trim() || '_(пусто)_'),
    '',
    '## Память',
    '',
    redactSecrets(ctx.memory?.trim() || '_(пусто)_'),
    '',
  ].join('\n');
}

export function renderMissionStatus(m: Mission): string {
  const pending = m.approvals.filter((a) => a.status === 'pending');
  const lastReport = m.reports[m.reports.length - 1];
  const lastDirective = m.directives[m.directives.length - 1];
  const lines = [
    `# ${redactSecrets(m.title)}`,
    '',
    `- **ID:** ${m.id}`,
    `- **Статус:** ${m.status}`,
    `- **Главный агент:** ${m.chiefAgent}`,
    `- **Проект:** \`${m.projectPath}\``,
    `- **Режим:** ${m.workspaceMode}${m.worktreeBranch ? ` (ветка ${m.worktreeBranch})` : ''}`,
    `- **Создана / обновлена:** ${m.createdAt} / ${m.updatedAt}`,
  ];
  if (m.remoteSource) lines.push(`- **Запущена из облака:** ${m.remoteSource}`);
  if (lastDirective) {
    lines.push('', '## Последнее задание', '', redactSecrets(truncate(lastDirective.text, 4000)));
  }
  if (pending.length) {
    lines.push('', '## Ждёт решения');
    for (const a of pending) lines.push(renderApprovalLine(a));
  }
  if (lastReport) {
    lines.push(
      '',
      '## Последний отчёт',
      '',
      `**${redactSecrets(lastReport.title)}** (${lastReport.status}, ${lastReport.author}, ${lastReport.createdAt})`,
      '',
      redactSecrets(truncate(lastReport.summary, 6000))
    );
  }
  lines.push('');
  return lines.join('\n');
}

function renderApprovalLine(a: ApprovalRequest): string {
  return `- \`${a.id}\` ${redactSecrets(a.title)} — варианты: ${a.options
    .map((o) => `«${redactSecrets(o)}»`)
    .join(', ')}${a.description ? `\n  ${redactSecrets(truncate(a.description, 800)).replace(/\n/g, '\n  ')}` : ''}`;
}

type FeedItem = { at: string; text: string };

export function renderMissionFeed(m: Mission, full: boolean): string {
  const items: FeedItem[] = [];
  for (const d of m.directives) {
    const who = d.source && d.source !== 'user' ? d.source : 'user';
    items.push({
      at: d.createdAt,
      text: `### ${d.createdAt} · задание от ${who} → ${d.targetAgent ?? d.chiefAgent}\n\n${redactSecrets(d.text)}`,
    });
  }
  for (const msg of m.messages ?? []) {
    items.push({
      at: msg.createdAt,
      text: `### ${msg.createdAt} · ${msg.from} → ${msg.to} (${msg.kind}${msg.status ? `, ${msg.status}` : ''})\n\n**${redactSecrets(msg.title)}**\n\n${redactSecrets(full ? msg.body : truncate(msg.body, 1500))}`,
    });
  }
  for (const r of m.reports) {
    const extra: string[] = [];
    if (r.filesChanged.length) extra.push(`Файлы: ${r.filesChanged.join(', ')}`);
    if (r.risks.length) extra.push(`Риски: ${r.risks.map(redactSecrets).join('; ')}`);
    if (r.nextSteps.length) extra.push(`Дальше: ${r.nextSteps.map(redactSecrets).join('; ')}`);
    items.push({
      at: r.createdAt,
      text: `### ${r.createdAt} · отчёт ${r.author} (${r.status})\n\n**${redactSecrets(r.title)}**\n\n${redactSecrets(r.summary)}${extra.length ? `\n\n${extra.join('\n')}` : ''}`,
    });
  }
  for (const a of m.approvals) {
    items.push({
      at: a.createdAt,
      text: `### ${a.createdAt} · запрос решения от ${a.author} (${a.status}${a.selectedOption ? `: «${redactSecrets(a.selectedOption)}»` : ''})\n\n${renderApprovalLine(a)}`,
    });
  }
  if (full) {
    for (const run of m.runs) {
      const body = redactSecrets(truncate(run.outputText || run.errorText || '', MAX_RUN_OUTPUT_CHARS));
      items.push({
        at: run.finishedAt || run.startedAt,
        text: `### ${run.startedAt} · запуск ${run.agent}${run.isChief ? ' (главный)' : ''}: ${redactSecrets(run.taskTitle)} — ${run.status}\n\n${body ? fence(body) : '_(нет вывода)_'}`,
      });
    }
  }
  items.sort((a, b) => a.at.localeCompare(b.at));
  return [
    `# Лента миссии: ${redactSecrets(m.title)}`,
    '',
    `ID ${m.id} · статус ${m.status} · обновлено ${m.updatedAt}`,
    '',
    ...items.map((i) => `${i.text}\n`),
  ].join('\n');
}

export interface StatusInput {
  generatedAt: string;
  missions: Mission[];
  liveAgents: Record<string, LiveAgentState>;
  remotePaused: boolean;
  conflicts: string[];
  recentRemote: string[];
}

export function buildStatusJson(input: StatusInput) {
  const active = input.missions.filter((m) => !m.archived);
  return {
    generatedAt: input.generatedAt,
    remotePaused: input.remotePaused,
    pendingApprovals: active.flatMap((m) =>
      m.approvals
        .filter((a) => a.status === 'pending')
        .map((a) => ({
          approvalId: a.id,
          missionId: m.id,
          missionTitle: redactSecrets(m.title),
          title: redactSecrets(a.title),
          options: a.options.map(redactSecrets),
          author: a.author,
          createdAt: a.createdAt,
        }))
    ),
    running: active
      .filter((m) => m.status === 'running' || m.status === 'waiting_approval')
      .map((m) => ({ missionId: m.id, title: redactSecrets(m.title), status: m.status })),
    agents: Object.values(input.liveAgents).map((a) => ({
      agent: a.agent,
      state: a.state,
      missionId: a.missionId,
      task: a.currentTask ? redactSecrets(a.currentTask) : undefined,
    })),
    recentMissions: active.slice(0, 10).map((m) => ({
      missionId: m.id,
      title: redactSecrets(m.title),
      status: m.status,
      updatedAt: m.updatedAt,
    })),
    conflicts: input.conflicts,
  };
}

export function renderStatus(input: StatusInput): string {
  const s = buildStatusJson(input);
  const lines = [
    '# ACC: что требует внимания',
    '',
    `Обновлено: ${s.generatedAt}`,
    `Удалённые задачи: ${s.remotePaused ? '⏸ на паузе' : 'разрешены'}`,
    '',
    '## Ждёт решения',
  ];
  if (s.pendingApprovals.length === 0) lines.push('', 'Ничего.');
  for (const a of s.pendingApprovals) {
    lines.push(
      `- \`${a.approvalId}\` (${a.missionTitle}, миссия \`${a.missionId}\`): ${a.title} — ${a.options.map((o) => `«${o}»`).join(', ')}`
    );
  }
  lines.push('', '## Выполняется');
  if (s.running.length === 0) lines.push('', 'Ничего.');
  for (const r of s.running) lines.push(`- \`${r.missionId}\` ${r.title} (${r.status})`);
  lines.push('', '## Агенты');
  for (const a of s.agents) {
    lines.push(`- ${a.agent}: ${a.state}${a.task ? ` — ${a.task}` : ''}`);
  }
  lines.push('', '## Последние миссии');
  for (const m of s.recentMissions) lines.push(`- \`${m.missionId}\` ${m.title} — ${m.status} (${m.updatedAt})`);
  if (s.conflicts.length) {
    lines.push('', '## ⚠ Конфликты синхронизации Drive', '');
    for (const c of s.conflicts) lines.push(`- ${c}`);
  }
  if (input.recentRemote.length) {
    lines.push('', '## Последние действия из облака', '');
    for (const r of input.recentRemote) lines.push(r);
  }
  lines.push('');
  return lines.join('\n');
}

const README = `# Agent Command Center — общая папка

Эту папку ведёт ACC на ПК. Её читают Claude Code, Codex, Antigravity, OpenAI Dots и Claude Duet.

- **MEMORY.md** — общая память для всех проектов. Пишет только ACC.
- **projects/** — инструкции и память каждого проекта. Пишет только ACC.
- **inbox/<агент>/** — сюда агент кладёт новый факт отдельным .md файлом. Каждый агент пишет только в свою папку.
  В шапке файла можно указать проект:

  \`\`\`
  ---
  project: C:\\путь\\к\\проекту   (или global)
  ---
  Факт или договорённость одной-двумя строками.
  \`\`\`

  ACC раз в несколько секунд переносит факты в память и складывает файл в inbox/_processed/.
- **missions/<id>/** — статус и полная лента каждой миссии.
- **status.md / status.json** — что сейчас ждёт решения и что выполняется.
- **logs/<mission_id>/<run_id>.jsonl** — живой журнал задания, публичных ответов и названий инструментов. Не включает скрытые рассуждения, служебные инструкции, аргументы инструментов или необработанную диагностику. Настройте папку и доступ к ней в ACC.
- **remote-log/** — каждое действие облачных агентов через мост.

Сюда никогда не пишутся токены, ключи и адрес туннеля. Не кладите их в inbox.
`;

// ---------------------------------------------------------------------------
// DriveSync
// ---------------------------------------------------------------------------

export interface DriveSyncOptions {
  rootPath: string;
  fullJournal: boolean;
}

export class DriveSync {
  private root: string;
  private fullJournal: boolean;
  private lastMissionStamp = new Map<string, string>();
  private writing: Promise<void> = Promise.resolve();
  private recentRemote: string[] = [];
  private conflicts: string[] = [];
  lastError: string | undefined;
  lastSyncAt: string | undefined;

  constructor(opts: DriveSyncOptions) {
    this.root = opts.rootPath;
    this.fullJournal = opts.fullJournal;
  }

  get rootPath(): string {
    return this.root;
  }

  inboxDir(agent: string): string {
    return path.join(this.root, 'inbox', agent);
  }

  /** Create the folder layout. Safe to call repeatedly. */
  async ensureLayout(): Promise<void> {
    if (!this.root || !path.isAbsolute(this.root)) {
      throw new Error('Drive folder path must be an absolute path.');
    }
    await fs.promises.mkdir(this.root, { recursive: true });
    for (const dir of ['projects', 'missions', 'logs', 'remote-log', path.join('inbox', '_processed')]) {
      await fs.promises.mkdir(path.join(this.root, dir), { recursive: true });
    }
    for (const agent of INBOX_AGENTS) {
      await fs.promises.mkdir(this.inboxDir(agent), { recursive: true });
    }
    await atomicWrite(path.join(this.root, 'README.md'), README);
    const memPath = path.join(this.root, 'MEMORY.md');
    if (!fs.existsSync(memPath)) {
      await atomicWrite(memPath, '# Общая память ACC\n\nФакты, которые относятся ко всем проектам.\n');
    }
  }

  async readGlobalMemory(): Promise<string> {
    try {
      return await fs.promises.readFile(path.join(this.root, 'MEMORY.md'), 'utf8');
    } catch {
      return '';
    }
  }

  /** Synchronous read for prompt building; returns '' when the folder is unavailable. */
  readGlobalMemorySync(): string {
    try {
      return truncate(fs.readFileSync(path.join(this.root, 'MEMORY.md'), 'utf8'), MAX_MEMORY_CHARS);
    } catch {
      return '';
    }
  }

  async appendGlobalMemory(entry: InboxEntry): Promise<void> {
    const current = (await this.readGlobalMemory()) || '# Общая память ACC\n';
    const line = `\n- ${entry.createdAt.slice(0, 10)} (${entry.author}): ${redactSecrets(entry.text).replace(/\n+/g, ' ')}`;
    await atomicWrite(path.join(this.root, 'MEMORY.md'), current.replace(/\s*$/, '') + line + '\n');
  }

  async writeProject(projectPath: string, ctx: ProjectContext): Promise<void> {
    await atomicWrite(path.join(this.root, 'projects', `${projectSlug(projectPath)}.md`), renderProjectFile(projectPath, ctx));
  }

  /** Read pending inbox files (does not move them). */
  async readInbox(): Promise<InboxEntry[]> {
    const entries: InboxEntry[] = [];
    for (const agent of INBOX_AGENTS) {
      const dir = this.inboxDir(agent);
      let names: string[] = [];
      try {
        names = await fs.promises.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names.sort()) {
        if (!/\.(md|txt)$/i.test(name) || name.endsWith('.acc-tmp')) continue;
        const file = path.join(dir, name);
        try {
          const stat = await fs.promises.stat(file);
          if (!stat.isFile()) continue;
          // Give Drive a moment to finish downloading a file that is still arriving.
          if (Date.now() - stat.mtimeMs < 2_000) continue;
          const raw = await fs.promises.readFile(file, 'utf8');
          const parsed = parseInboxFile(file, raw, agent, stat.mtime);
          if (parsed) entries.push(parsed);
        } catch {
          // skip unreadable
        }
      }
    }
    return entries;
  }

  async markProcessed(entry: InboxEntry): Promise<void> {
    const author = path.basename(path.dirname(entry.file));
    const dest = path.join(this.root, 'inbox', '_processed', `${author}__${path.basename(entry.file)}`);
    try {
      await fs.promises.rename(entry.file, dest);
    } catch {
      try {
        await fs.promises.copyFile(entry.file, dest);
        await fs.promises.rm(entry.file, { force: true });
      } catch {
        // leave it; next poll retries
      }
    }
  }

  async logRemote(line: string): Promise<boolean> {
    const now = new Date();
    const stamp = `- ${now.toISOString()} ${redactSecrets(line).replace(/\n+/g, ' ')}`;
    const file = path.join(this.root, 'remote-log', `${now.toISOString().slice(0, 7)}.md`);
    try {
      await appendLocalAudit(path.dirname(file), path.basename(file), stamp);
      this.recentRemote = [stamp, ...this.recentRemote].slice(0, 20);
      return true;
    } catch {
      this.lastError = 'Не удалось записать локальный журнал облачных действий.';
      return false;
    }
  }

  async scanConflicts(): Promise<string[]> {
    const found: string[] = [];
    const walk = async (dir: string, depth: number) => {
      if (depth > 3) return;
      let ents: fs.Dirent[] = [];
      try {
        ents = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === '_processed') continue;
          await walk(full, depth + 1);
        } else if (isConflictCopy(e.name)) {
          found.push(path.relative(this.root, full));
        }
      }
    };
    await walk(this.root, 0);
    this.conflicts = found;
    return found;
  }

  /** Write mission files (only for missions that changed) and the status page. */
  sync(input: { missions: Mission[]; liveAgents: Record<string, LiveAgentState>; remotePaused: boolean }): Promise<void> {
    this.writing = this.writing
      .then(async () => {
        for (const m of input.missions) {
          const stamp = `${m.updatedAt}|${m.status}|${m.runs.length}|${m.messages?.length ?? 0}`;
          if (this.lastMissionStamp.get(m.id) === stamp) continue;
          const dir = path.join(this.root, 'missions', m.id);
          await atomicWrite(path.join(dir, 'status.md'), renderMissionStatus(m));
          await atomicWrite(path.join(dir, 'feed.md'), renderMissionFeed(m, this.fullJournal));
          this.lastMissionStamp.set(m.id, stamp);
        }
        const statusInput: StatusInput = {
          generatedAt: new Date().toISOString(),
          missions: input.missions,
          liveAgents: input.liveAgents,
          remotePaused: input.remotePaused,
          conflicts: this.conflicts,
          recentRemote: this.recentRemote,
        };
        await atomicWrite(path.join(this.root, 'status.md'), renderStatus(statusInput));
        const json = buildStatusJson(statusInput);
        await atomicWrite(
          path.join(this.root, 'status.json'),
          JSON.stringify(json, null, 2)
        );
        this.lastSyncAt = statusInput.generatedAt;
        this.lastError = undefined;
      })
      .catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
      });
    return this.writing;
  }
}
