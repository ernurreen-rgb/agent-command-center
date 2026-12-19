import fs from 'node:fs/promises';
import path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
import { redactSecrets } from './driveSync';
import { isNetworkPath } from './safeOpen';
import type { AgentRunLog, DriveSyncSettings } from './types';

type Config = Pick<DriveSyncSettings, 'agentLogsEnabled' | 'agentLogsPath' | 'rootPath'>;

/** Pure path selection. Physical components are independently checked before any write. */
export function resolveAgentLogsDir(cfg: Config): string | null {
  if (cfg.agentLogsEnabled === false) return null;
  const custom = cfg.agentLogsPath?.trim();
  const p = custom || cfg.rootPath?.trim();
  if (!p || !path.isAbsolute(p) || /^[\\/]{2}/.test(p) || p.includes('\0')) return null;
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(p)) return null;
  return custom ? path.resolve(p) : path.resolve(p, 'logs');
}

function safeId(raw: string): string {
  const s = raw.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!s || s.length > 140 || /\.$/.test(s) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))
    throw new Error('Некорректный идентификатор журнала.');
  return s;
}

async function ensureLocalDir(dir: string) {
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      await fs.mkdir(current, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const st = await fs.lstat(current);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Папка журнала не может быть ссылкой.');
  }
}

interface ActiveLog {
  root: string;
  mission: string;
  run: string;
  agent: string;
  start: string;
  started: boolean;
  seq: number;
  tail: Promise<void>;
  file?: FileHandle;
  session?: string;
  task?: string;
}

/** Only whitelisted fields enter this boundary. No provider envelopes, arguments, stderr or
 * system instructions. New files are exclusive and the descriptor stays pinned until finish. */
export class RunLogger {
  private active = new Map<string, ActiveLog>();
  private pending = new Set<Promise<void>>();
  dir: string | null = null;
  lastError?: string;

  constructor(
    private readonly clean: (value: string) => string = redactSecrets,
    private readonly onError: () => void = () => {}
  ) {}

  configure(cfg: Config) {
    const next = resolveAgentLogsDir(cfg);
    if (next !== this.dir) {
      for (const [id, log] of this.active) {
        this.active.delete(id);
        this.enqueue(log, async () => {
          await log.file?.close();
        });
      }
    }
    this.dir = next;
    this.lastError =
      !next && cfg.agentLogsEnabled !== false && (cfg.agentLogsPath?.trim() || cfg.rootPath?.trim())
        ? 'Нужен абсолютный путь к локальной папке.'
        : undefined;
  }

  private enqueue(a: ActiveLog, op: () => Promise<void>) {
    const p = a.tail.then(op).catch((e: unknown) => {
      const error = this.clean(e instanceof Error ? e.message : 'Ошибка записи журнала.');
      if (this.lastError !== error) {
        this.lastError = error;
        this.onError();
      }
    });
    a.tail = p;
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  private record(a: ActiveLog, fields: Record<string, unknown>) {
    return (
      JSON.stringify({ mission_id: a.mission, run_id: a.run, agent: a.agent, ...fields }, (_key, v) =>
        typeof v === 'string' ? this.clean(v) : v
      ) + '\n'
    );
  }

  private append(a: ActiveLog, line?: string) {
    this.enqueue(a, async () => {
      if (!a.file) {
        const dir = path.join(a.root, safeId(this.clean(a.mission)));
        const file = path.join(dir, safeId(this.clean(a.run)) + '.jsonl');
        if (isNetworkPath(a.root)) throw new Error('Сетевой путь журнала запрещён.');
        await ensureLocalDir(dir);
        const relativeDir = path.relative(await fs.realpath(a.root), await fs.realpath(dir));
        if (relativeDir !== path.basename(dir)) throw new Error('Папка журнала за пределами корня.');
        a.file = await fs.open(file, 'wx', 0o600);
      }
      if (!a.started) {
        await a.file.appendFile(a.start, 'utf8');
        a.started = true;
      }
      if (line) await a.file.appendFile(line, 'utf8');
    });
  }

  start(run: AgentRunLog, publicPrompt: string) {
    if (!this.dir || this.active.has(run.id)) return;
    const a: ActiveLog = {
      root: this.dir,
      mission: run.missionId,
      run: run.id,
      agent: run.agent,
      start: '',
      started: false,
      seq: 0,
      tail: Promise.resolve(),
      session: run.sessionId,
    };
    a.start = this.record(a, {
      type: 'run_started',
      timestamp: run.startedAt,
      is_chief: run.isChief,
      task_title: run.taskTitle,
      cwd: run.cwd,
      worktree_branch: run.worktreeBranch,
      session_id: a.session,
      status: 'running',
      prompt: publicPrompt,
    });
    this.active.set(run.id, a);
    this.append(a);
  }

  session(id: string, session: string, task?: string) {
    const a = this.active.get(id);
    if (!a) return;
    a.session = session;
    a.task = task;
    this.append(
      a,
      this.record(a, {
        type: 'session',
        timestamp: new Date().toISOString(),
        session_id: session,
        task_id: task,
      })
    );
  }

  event(id: string, line: string, timestamp: string) {
    const a = this.active.get(id);
    if (!a) return;
    const tool = /^\[tool:([\w.-]+)\]/.exec(line);
    let kind: string, text: string;
    if (tool) {
      kind = 'tool_call';
      text = tool[0];
    } // No arbitrary arguments or shell/environment dumps.
    else if (
      line.startsWith('[say] ') ||
      line.startsWith('[progress] ') ||
      !line.startsWith('[') ||
      /^\[system\] Сессия /.test(line)
    ) {
      kind = 'output';
      text = line;
    } else if (/^\[(stderr|error|tool_error)\]/.test(line)) {
      kind = 'stderr';
      text = 'Агент сообщил об ошибке.'; // Raw provider diagnostics are not public output.
    } else {
      return;
    }
    this.append(a, this.record(a, { type: 'event', timestamp, seq: ++a.seq, kind, text }));
  }

  finish(
    run: Pick<
      AgentRunLog,
      'id' | 'finishedAt' | 'status' | 'outputText' | 'errorText' | 'usage' | 'sessionId'
    >
  ) {
    const a = this.active.get(run.id);
    if (!a) return;
    this.active.delete(run.id);
    const usage = Object.fromEntries(
      ['inputTokens', 'outputTokens', 'totalTokens', 'durationMs', 'costUsd'].flatMap((key) => {
        const n = run.usage?.[key as keyof typeof run.usage];
        return typeof n === 'number' && Number.isFinite(n) ? [[key, n]] : [];
      })
    );
    this.append(
      a,
      this.record(a, {
        type: 'run_finished',
        timestamp: run.finishedAt ?? new Date().toISOString(),
        session_id: run.sessionId || a.session,
        task_id: a.task,
        status: run.status,
        output: run.outputText,
        error: run.errorText,
        usage,
        total_events: a.seq,
      })
    );
    this.enqueue(a, async () => {
      await a.file?.close();
    });
  }

  async flush() {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  async shutdown() {
    for (const id of this.active.keys())
      this.finish({ id, status: 'aborted', outputText: '', errorText: 'ACC закрыт.' });
    await this.flush();
  }
}
