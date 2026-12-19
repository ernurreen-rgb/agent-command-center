import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import type {
  AgentId,
  AttachmentItem,
  CliStatus,
  EffortLevel,
  PermissionPreset,
  QuotaBucket,
  UsageMetrics,
} from './types';
import { parseClaudeRateLimitEvent, resolveNodeExe } from './cliDetect';

export interface RunAgentOptions {
  agent: AgentId;
  cliStatus: CliStatus;
  prompt: string;
  cwd: string;
  isChief: boolean;
  permissionPreset: PermissionPreset;
  model?: string;
  effort?: EffortLevel;
  sessionId?: string;
  missionId: string;
  bridgeUrl: string;
  bridgeToken: string;
  mcpScriptPath: string;
  attachments?: AttachmentItem[];
  onStreamLine: (line: string) => void;
  onSessionId?: (sessionId: string) => void;
  onQuotaUpdate?: (quotas: QuotaBucket[]) => void;
  onSpawned?: (proc: ChildProcess, killFn: () => void) => void;
}

export interface RunAgentResult {
  ok: boolean;
  aborted: boolean;
  exitCode: number | null;
  outputText: string;
  errorText?: string;
  sessionId?: string;
  usage: UsageMetrics;
}

function toTomlPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/"/g, '\\"');
}

export function killProcessTree(proc: ChildProcess): void {
  if (!proc.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    });
  } else {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

function stripShellWrapper(cmd: string): string {
  let s = cmd.trim();
  // Strip Windows PowerShell / pwsh / bash / cmd wrappers commonly emitted by Codex & Claude
  const psMatch = s.match(
    /^"?(?:[A-Za-z]:\\[^"]*\\)?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)"?\s+(?:-[A-Za-z]+\s+)*-(?:Command|c)\s+([\s\S]+)$/i
  );
  if (psMatch) {
    s = psMatch[1].trim();
  } else {
    const shMatch = s.match(
      /^"?(?:\/[^\s"]*\/)?(?:bash|sh|zsh|cmd(?:\.exe)?)"?\s+(?:-l?c|\/c)\s+([\s\S]+)$/i
    );
    if (shMatch) {
      s = shMatch[1].trim();
    }
  }
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(/\s+/g, ' ').trim();
}

function shortenPathForLog(raw: string): string {
  const clean = raw.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 3) return clean;
  return `…/${parts.slice(-3).join('/')}`;
}

export function formatToolStep(rawName: string, rawInput: unknown): string {
  const inp =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const name = rawName.trim();
  const lower = name.toLowerCase();

  // ACC orchestration MCP tools
  if (lower.endsWith('delegate_to_agent')) {
    const agent = String(inp.target_agent ?? inp.targetAgent ?? '').trim();
    const title = String(inp.task_title ?? inp.taskTitle ?? '').trim();
    return `[tool:Delegate] → ${agent || 'agent'}${title ? `: ${title.slice(0, 120)}` : ''}`;
  }
  if (lower.endsWith('delegate_parallel')) {
    const tasks = Array.isArray(inp.tasks) ? inp.tasks : [];
    const agents = tasks
      .map((t) =>
        t && typeof t === 'object'
          ? String((t as Record<string, unknown>).target_agent ?? (t as Record<string, unknown>).targetAgent ?? '')
          : ''
      )
      .filter(Boolean);
    return `[tool:Delegate] параллельно (${agents.join(', ') || tasks.length})`;
  }
  if (lower.endsWith('send_report')) {
    const title = String(inp.title ?? '').trim();
    return `[tool:Report] ${title ? title.slice(0, 140) : 'Отправка отчёта'}`;
  }
  if (lower.endsWith('request_approval')) {
    const title = String(inp.title ?? '').trim();
    return `[tool:Approval] ${title ? title.slice(0, 140) : 'Запрос подтверждения'}`;
  }
  if (lower.endsWith('get_project_diff')) {
    return '[tool:Diff] Проверка git diff';
  }
  if (lower.endsWith('get_team_status')) {
    return '[tool:Team] Проверка статуса команды';
  }
  if (lower.endsWith('open_in_browser')) {
    return `[tool:Preview] ${String(inp.target ?? '').slice(0, 120)}`;
  }

  // Shell commands
  if (
    lower === 'bash' ||
    lower === 'powershell' ||
    lower === 'run_command' ||
    lower === 'shell' ||
    lower === 'exec'
  ) {
    const desc = typeof inp.description === 'string' ? inp.description.trim() : '';
    const rawCmd =
      typeof inp.command === 'string'
        ? inp.command
        : typeof inp.CommandLine === 'string'
          ? inp.CommandLine
          : typeof inp.cmd === 'string'
            ? inp.cmd
            : '';
    const cmd = rawCmd ? stripShellWrapper(rawCmd) : '';
    const detail = desc
      ? cmd && cmd.length <= 120 && !desc.toLowerCase().includes(cmd.toLowerCase())
        ? `${desc} — ${cmd}`
        : desc
      : cmd;
    return `[tool:Bash] ${(detail || 'выполнение команды').slice(0, 220)}`;
  }

  // File read
  if (
    lower === 'read' ||
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'view_file_outline' ||
    lower === 'view_code_item'
  ) {
    const p = String(inp.file_path ?? inp.path ?? inp.Path ?? inp.AbsolutePath ?? '').trim();
    return `[tool:Read] ${p ? shortenPathForLog(p) : 'чтение файла'}`;
  }

  // File write / edit
  if (
    lower === 'edit' ||
    lower === 'multiedit' ||
    lower === 'write' ||
    lower === 'notebookedit' ||
    lower === 'edit_file' ||
    lower === 'write_file' ||
    lower === 'write_to_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content'
  ) {
    const p = String(inp.file_path ?? inp.path ?? inp.Path ?? inp.TargetFile ?? '').trim();
    return `[tool:Edit] ${p ? shortenPathForLog(p) : 'правка файла'}`;
  }

  // Search / glob / list
  if (
    lower === 'grep' ||
    lower === 'glob' ||
    lower === 'grep_search' ||
    lower === 'find_by_name' ||
    lower === 'search_files' ||
    lower === 'list_dir' ||
    lower === 'toolsearch'
  ) {
    const pat = String(inp.pattern ?? inp.query ?? inp.Query ?? inp.Pattern ?? '').trim();
    const p = String(inp.path ?? inp.SearchPath ?? inp.DirectoryPath ?? '').trim();
    const detail = [pat, p ? `в ${shortenPathForLog(p)}` : ''].filter(Boolean).join(' ');
    return `[tool:Search] ${(detail || name).slice(0, 180)}`;
  }

  // Web search / fetch
  if (
    lower === 'websearch' ||
    lower === 'webfetch' ||
    lower === 'search_web' ||
    lower === 'read_url_content'
  ) {
    const q = String(inp.query ?? inp.url ?? inp.Url ?? '').trim();
    return `[tool:Web] ${(q || name).slice(0, 180)}`;
  }

  // Subagents
  if (lower === 'agent' || lower === 'task' || lower === 'invoke_subagent') {
    const desc = String(inp.description ?? inp.Role ?? inp.prompt ?? inp.Prompt ?? '').trim();
    return `[tool:Agent] ${(desc || 'запуск субагента').replace(/\s+/g, ' ').slice(0, 180)}`;
  }

  // Generic / MCP tool — clean name without ugly JSON blob
  const cleanName = name.startsWith('mcp__')
    ? name
        .replace(/^mcp__/, '')
        .split('__')
        .filter(Boolean)
        .join('.')
    : name;
  const preferredKeys = ['query', 'path', 'file_path', 'url', 'title', 'name', 'command', 'id', 'prompt'];
  let summary = '';
  for (const k of preferredKeys) {
    const v = inp[k];
    if (typeof v === 'string' && v.trim()) {
      summary = k.includes('path') ? shortenPathForLog(v) : v.trim().replace(/\s+/g, ' ');
      break;
    }
  }
  if (!summary) {
    for (const [k, v] of Object.entries(inp)) {
      if (typeof v === 'string' && v.trim()) {
        summary = `${k}: ${v.trim().replace(/\s+/g, ' ')}`;
        break;
      }
      if (typeof v === 'number' || typeof v === 'boolean') {
        summary = `${k}=${String(v)}`;
        break;
      }
    }
  }
  return `[tool:${cleanName}]${summary ? ` ${summary.slice(0, 180)}` : ''}`;
}

export function extractAssistantBlocks(content: unknown): {
  thoughts: string[];
  texts: string[];
  tools: string[];
} {
  const thoughts: string[] = [];
  const texts: string[] = [];
  const tools: string[] = [];
  if (typeof content === 'string') {
    const cleaned = content.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
    if (cleaned) texts.push(cleaned);
    return { thoughts, texts, tools };
  }
  if (!Array.isArray(content)) return { thoughts, texts, tools };
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'thinking' && typeof b.thinking === 'string') {
      const t = b.thinking.trim();
      if (t) thoughts.push(t);
    } else if (b.type === 'text' && typeof b.text === 'string') {
      const t = b.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
      if (t) texts.push(t);
    } else if (b.type === 'tool_use' && typeof b.name === 'string') {
      tools.push(formatToolStep(b.name, b.input));
    }
  }
  return { thoughts, texts, tools };
}

function extractToolResultErrors(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const errs: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'tool_result' && b.is_error === true) {
      let msg = '';
      if (typeof b.content === 'string') {
        msg = b.content;
      } else if (Array.isArray(b.content)) {
        msg = b.content
          .map((c) => (c && typeof c === 'object' ? String((c as Record<string, unknown>).text ?? '') : ''))
          .filter(Boolean)
          .join(' ');
      }
      const clean = msg.replace(/\s+/g, ' ').trim();
      if (clean) errs.push(clean.slice(0, 260));
    }
  }
  return errs;
}

export async function runCliAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
  if (!opts.cliStatus.installed || !opts.cliStatus.executablePath) {
    return {
      ok: false,
      aborted: false,
      exitCode: -1,
      outputText: '',
      errorText: `${opts.cliStatus.name} CLI is not installed. ${opts.cliStatus.detail ?? ''}`.trim(),
      usage: { durationMs: 0 },
    };
  }

  const tempFilesToCleanup: string[] = [];
  const tmpDir = path.join(os.tmpdir(), 'agent-command-center');
  const nodeExe = resolveNodeExe();
  const exe = opts.cliStatus.executablePath;
  const args: string[] = [];
  let feedPromptOnStdin = true;
  if (opts.cliStatus.nodeScriptPath) {
    args.push(opts.cliStatus.nodeScriptPath);
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CC_BRIDGE_URL: opts.bridgeUrl,
    CC_BRIDGE_TOKEN: opts.bridgeToken,
    CC_MISSION_ID: opts.missionId,
    CC_CHIEF_AGENT: opts.isChief ? opts.agent : '',
    CC_AGENT_ID: opts.agent,
    ...(opts.agent === 'claude' && opts.isChief ? { MCP_TOOL_TIMEOUT: '1800000' } : {}),
  };

  if (opts.agent === 'claude') {
    args.push('-p', '--output-format', 'stream-json', '--verbose');

    if (opts.sessionId) {
      args.push('--resume', opts.sessionId);
    }
    if (opts.model && opts.model.trim()) {
      args.push('--model', opts.model.trim());
    }
    if (opts.effort) {
      args.push('--effort', opts.effort);
    }
    if (opts.attachments && opts.attachments.length > 0) {
      const attachDirs = Array.from(new Set(opts.attachments.map((a) => path.dirname(a.path))));
      for (const dir of attachDirs) {
        if (fs.existsSync(dir)) {
          args.push('--add-dir', dir);
        }
      }
    }

    if (opts.isChief) {
      fs.mkdirSync(tmpDir, { recursive: true });
      const mcpConfigPath = path.join(tmpDir, `mcp-${opts.missionId}-${Date.now()}.json`);
      const mcpConfig = {
        mcpServers: {
          command_center: {
            command: nodeExe,
            args: [opts.mcpScriptPath],
            env: {
              CC_BRIDGE_URL: opts.bridgeUrl,
              CC_BRIDGE_TOKEN: opts.bridgeToken,
              CC_MISSION_ID: opts.missionId,
              CC_CHIEF_AGENT: 'claude',
            },
          },
        },
      };
      fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
      tempFilesToCleanup.push(mcpConfigPath);
      args.push('--mcp-config', mcpConfigPath);
    }

    const mcpToolsList =
      'mcp__command_center__delegate_to_agent,mcp__command_center__delegate_parallel,mcp__command_center__send_report,mcp__command_center__request_approval,mcp__command_center__get_team_status,mcp__command_center__get_project_diff,mcp__command_center__open_in_browser,mcp__command_center__*';

    if (opts.permissionPreset === 'autonomous') {
      args.push('--dangerously-skip-permissions');
    } else if (opts.permissionPreset === 'safe') {
      args.push('--permission-mode', 'plan');
      if (opts.isChief) {
        args.push('--allowedTools', `${mcpToolsList},Read,Glob,Grep,ToolSearch`);
      }
    } else {
      args.push('--permission-mode', 'acceptEdits');
      const allowed = opts.isChief
        ? `${mcpToolsList},Read,Edit,Write,Glob,Grep,Bash,PowerShell,ToolSearch`
        : 'Read,Edit,Write,Glob,Grep,Bash,PowerShell,ToolSearch';
      args.push('--allowedTools', allowed);
    }
  } else if (opts.agent === 'codex') {
    if (opts.sessionId) {
      args.push('exec', 'resume', '--json', '--skip-git-repo-check');
    } else {
      args.push('exec', '--json', '--skip-git-repo-check', '-C', opts.cwd);
    }

    if (opts.model && opts.model.trim()) {
      args.push('-m', opts.model.trim());
    }
    if (opts.effort) {
      const codexEffort = opts.effort === 'max' ? 'xhigh' : opts.effort;
      args.push('-c', `model_reasoning_effort="${codexEffort}"`);
    }
    if (opts.attachments && opts.attachments.length > 0) {
      for (const att of opts.attachments) {
        if (att.path && fs.existsSync(att.path)) {
          args.push('-i', att.path);
        }
      }
    }

    if (opts.permissionPreset === 'autonomous') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (opts.permissionPreset === 'safe') {
      args.push('-c', 'sandbox_mode="read-only"');
      args.push('-c', 'approval_policy="never"');
    } else {
      args.push('-c', 'sandbox_mode="workspace-write"');
      args.push('-c', 'approval_policy="never"');
    }

    if (opts.isChief) {
      args.push('-c', `mcp_servers.command_center.command="${toTomlPath(nodeExe)}"`);
      args.push('-c', `mcp_servers.command_center.args=["${toTomlPath(opts.mcpScriptPath)}"]`);
      args.push('-c', 'mcp_servers.command_center.tool_timeout_sec=1800');
      args.push('-c', 'mcp_servers.command_center.tools.delegate_to_agent.approval_mode="approve"');
      args.push('-c', 'mcp_servers.command_center.tools.delegate_parallel.approval_mode="approve"');
      args.push('-c', 'mcp_servers.command_center.tools.send_report.approval_mode="approve"');
      args.push('-c', 'mcp_servers.command_center.tools.request_approval.approval_mode="approve"');
      args.push('-c', 'mcp_servers.command_center.tools.get_team_status.approval_mode="approve"');
      args.push('-c', 'mcp_servers.command_center.tools.get_project_diff.approval_mode="approve"');
      args.push('-c', 'mcp_servers.command_center.tools.open_in_browser.approval_mode="approve"');
      args.push(
        '-c',
        `mcp_servers.command_center.env={CC_BRIDGE_URL="${opts.bridgeUrl}",CC_BRIDGE_TOKEN="${opts.bridgeToken}",CC_MISSION_ID="${opts.missionId}",CC_CHIEF_AGENT="codex"}`
      );
    }

    if (opts.sessionId) {
      args.push(opts.sessionId, '-');
    } else {
      args.push('-');
    }
  } else if (opts.agent === 'antigravity') {
    feedPromptOnStdin = false;
    let agyPromptArg = opts.prompt;
    if (agyPromptArg.length > 22000) {
      fs.mkdirSync(tmpDir, { recursive: true });
      const promptFile = path.join(tmpDir, `agy-prompt-${opts.missionId}-${Date.now()}.txt`);
      fs.writeFileSync(promptFile, opts.prompt, 'utf8');
      tempFilesToCleanup.push(promptFile);
      agyPromptArg = `Read and follow all instructions in the file: ${promptFile}`;
    }

    args.push('-p', agyPromptArg, '--output-format', 'stream-json');

    if (opts.sessionId) {
      args.push('--resume', opts.sessionId);
    }
    if (opts.model && opts.model.trim()) {
      args.push('--model', opts.model.trim());
    }
    if (opts.effort) {
      args.push('--effort', opts.effort);
    }
    if (opts.attachments && opts.attachments.length > 0) {
      const attachDirs = Array.from(new Set(opts.attachments.map((a) => path.dirname(a.path))));
      for (const dir of attachDirs) {
        if (fs.existsSync(dir)) {
          args.push('--add-dir', dir);
        }
      }
    }

    if (opts.permissionPreset === 'autonomous') {
      args.push('--dangerously-skip-permissions');
    } else if (opts.permissionPreset === 'safe') {
      args.push('--mode', 'plan');
    } else {
      // In headless mode, agy cannot prompt for command approval unless allowed via --settings
      args.push('--mode', 'accept-edits');
      fs.mkdirSync(tmpDir, { recursive: true });
      const settingsFile = path.join(tmpDir, `agy-settings-${opts.missionId}-${Date.now()}.json`);
      fs.writeFileSync(
        settingsFile,
        JSON.stringify(
          {
            permissions: {
              allow: ['command(*)', 'mcp(*)'],
            },
          },
          null,
          2
        ),
        'utf8'
      );
      tempFilesToCleanup.push(settingsFile);
      args.push('--settings', settingsFile);
    }
  }

  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);

  return new Promise<RunAgentResult>((resolve) => {
    const startedWallMs = Date.now();
    let aborted = false;
    let capturedSessionId: string | undefined = opts.sessionId;
    const textParts: string[] = [];
    let finalResultText = '';
    const stderrLines: string[] = [];
    let stdoutBuf = '';
    let stderrBuf = '';
    let agyResponseBuf = '';
    let agyThoughtBuf = '';
    let claudeInitEmitted = false;
    const usage: UsageMetrics = {};

    const proc = spawn(exe, args, {
      cwd: opts.cwd,
      env: childEnv,
      windowsHide: true,
      shell: useShell,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const killFn = () => {
      aborted = true;
      killProcessTree(proc);
    };
    opts.onSpawned?.(proc, killFn);

    const handleSession = (sid: unknown) => {
      if (typeof sid === 'string' && sid.trim() && sid !== capturedSessionId) {
        capturedSessionId = sid.trim();
        opts.onSessionId?.(capturedSessionId);
      }
    };

    const parseJsonLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;

      let obj: Record<string, unknown> | null = null;
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          obj = null;
        }
      }

      if (!obj) {
        opts.onStreamLine(trimmed);
        textParts.push(trimmed);
        return;
      }

      // Common session/thread/conversation id fields across all 3 CLIs
      handleSession(obj.session_id ?? obj.sessionId ?? obj.thread_id ?? obj.conversation_id ?? obj.conversationId);

      const evType = typeof obj.type === 'string' ? obj.type : '';

      // 1. Claude Code stream-json
      if (opts.agent === 'claude') {
        if (evType === 'system') {
          const subtype = typeof obj.subtype === 'string' ? obj.subtype : '';
          if (subtype === 'init') {
            if (!claudeInitEmitted) {
              claudeInitEmitted = true;
              opts.onStreamLine('[system] Сессия запущена');
            }
          } else if (subtype === 'compact_boundary') {
            opts.onStreamLine('[system] Контекст автоматически сжат');
          } else if (subtype === 'task_started' || subtype === 'task_notification') {
            const desc = String(obj.description ?? obj.summary ?? '').trim();
            if (desc) {
              opts.onStreamLine(`[tool:Agent] ${desc.replace(/\s+/g, ' ').slice(0, 200)}`);
            }
          }
          // Ignore noisy thinking_tokens / hook_started / hook_response ticks
          return;
        }
        if (evType === 'assistant' && obj.message && typeof obj.message === 'object') {
          const msg = obj.message as Record<string, unknown>;
          const { thoughts, texts, tools } = extractAssistantBlocks(msg.content);
          for (const th of thoughts) {
            opts.onStreamLine(`[thought] ${th.length > 1600 ? `${th.slice(0, 1600)}…` : th}`);
          }
          for (const t of texts) {
            textParts.push(t);
            opts.onStreamLine(`[say] ${t.length > 2400 ? `${t.slice(0, 2400)}…` : t}`);
          }
          for (const tl of tools) {
            opts.onStreamLine(tl);
          }
          return;
        }
        if (evType === 'result') {
          if (typeof obj.result === 'string' && obj.result.trim()) {
            finalResultText = obj.result.trim();
          }
          if (typeof obj.duration_ms === 'number') {
            usage.durationMs = obj.duration_ms;
          }
          if (typeof obj.total_cost_usd === 'number') {
            usage.costUsd = obj.total_cost_usd;
          }
          if (obj.usage && typeof obj.usage === 'object') {
            const u = obj.usage as Record<string, unknown>;
            const inp =
              Number(u.input_tokens || 0) +
              Number(u.cache_creation_input_tokens || 0) +
              Number(u.cache_read_input_tokens || 0);
            const out = Number(u.output_tokens || 0);
            if (inp > 0 || out > 0) {
              usage.inputTokens = inp;
              usage.outputTokens = out;
              usage.totalTokens = inp + out;
            }
          }
          if (obj.is_error === true && typeof obj.result === 'string' && obj.result.trim()) {
            opts.onStreamLine(`[error] ${obj.result.trim().slice(0, 300)}`);
          }
          return;
        }
        if (evType === 'rate_limit_event') {
          const parsedQuotas = parseClaudeRateLimitEvent(obj);
          if (parsedQuotas.length > 0) {
            opts.onQuotaUpdate?.(parsedQuotas);
          }
          return;
        }
        if (evType === 'user') {
          // Only surface actual tool errors; never spam [tool_result received]
          const msg = obj.message && typeof obj.message === 'object'
            ? (obj.message as Record<string, unknown>)
            : null;
          if (msg) {
            for (const errText of extractToolResultErrors(msg.content)) {
              opts.onStreamLine(`[tool_error] ${errText}`);
            }
          }
          return;
        }
        return;
      }

      // 2. Codex CLI --json
      if (opts.agent === 'codex') {
        if (evType === 'thread.started') {
          opts.onStreamLine('[system] Сессия Codex запущена');
          return;
        }
        if (evType === 'turn.started') {
          return;
        }
        if ((evType === 'item.started' || evType === 'item.completed') && obj.item && typeof obj.item === 'object') {
          const item = obj.item as Record<string, unknown>;
          const itemType = String(item.type ?? '');
          if (itemType === 'agent_message' && typeof item.text === 'string') {
            if (evType === 'item.completed') {
              const t = item.text.trim();
              if (t) {
                textParts.push(t);
                finalResultText = t;
                opts.onStreamLine(`[say] ${t.length > 2400 ? `${t.slice(0, 2400)}…` : t}`);
              }
            }
            return;
          }
          if (itemType === 'reasoning' && typeof item.text === 'string') {
            if (evType === 'item.completed') {
              const t = item.text.trim();
              if (t) {
                opts.onStreamLine(`[thought] ${t.length > 1600 ? `${t.slice(0, 1600)}…` : t}`);
              }
            }
            return;
          }
          if (itemType === 'command_execution') {
            const cmd = typeof item.command === 'string' ? stripShellWrapper(item.command) : '';
            if (evType === 'item.started' && cmd) {
              opts.onStreamLine(`[tool:Bash] ${cmd.slice(0, 220)}`);
            } else if (evType === 'item.completed') {
              const exitCode = typeof item.exit_code === 'number' ? item.exit_code : 0;
              if (exitCode !== 0) {
                opts.onStreamLine(`[tool_error] Команда завершилась с кодом ${exitCode}: ${cmd.slice(0, 120)}`);
              }
            }
            return;
          }
          if (itemType === 'web_search') {
            const q = typeof item.query === 'string' ? item.query.trim() : '';
            if (evType === 'item.completed' && q) {
              opts.onStreamLine(`[tool:Web] ${q.slice(0, 180)}`);
            }
            return;
          }
          if (itemType === 'mcp_tool_call') {
            if (evType === 'item.started') {
              const toolName = String(item.tool ?? item.name ?? 'mcp');
              opts.onStreamLine(formatToolStep(toolName, item.arguments));
            }
            return;
          }
          if (itemType === 'file_change') {
            if (evType === 'item.completed') {
              const changes = Array.isArray(item.changes) ? item.changes : [];
              const paths = changes
                .map((c) =>
                  c && typeof c === 'object' ? shortenPathForLog(String((c as Record<string, unknown>).path ?? '')) : ''
                )
                .filter(Boolean);
              const label = paths.length > 0 ? paths.join(', ') : shortenPathForLog(String(item.path ?? 'файлы'));
              opts.onStreamLine(`[tool:Edit] ${label.slice(0, 180)}`);
            }
            return;
          }
          // Ignore internal wrapper items (e.g. item.type === 'tool_call') so raw JSON never leaks into logs
          return;
        }
        if (evType === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
          const u = obj.usage as Record<string, unknown>;
          const inp = Number(u.input_tokens || 0);
          const out = Number(u.output_tokens || 0);
          if (inp > 0 || out > 0) {
            usage.inputTokens = (usage.inputTokens ?? 0) + inp;
            usage.outputTokens = (usage.outputTokens ?? 0) + out;
            usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
          }
          return;
        }
        if (evType === 'error' || evType === 'turn.failed') {
          let errMsg =
            typeof obj.message === 'string'
              ? obj.message
              : typeof (obj.error as Record<string, unknown> | undefined)?.message === 'string'
                ? String((obj.error as Record<string, unknown>).message)
                : JSON.stringify(obj.error ?? obj).slice(0, 300);
          // Unwrap nested JSON error strings emitted by Codex
          try {
            const nested = JSON.parse(errMsg) as Record<string, unknown>;
            const inner = (nested.error as Record<string, unknown> | undefined)?.message ?? nested.message;
            if (typeof inner === 'string') errMsg = inner;
          } catch {
            // keep original
          }
          stderrLines.push(errMsg);
          opts.onStreamLine(`[error] ${errMsg}`);
          return;
        }
        return;
      }

      // 3. Antigravity (agy) stream-json protocol ("event": "init" | "step_update" | "result")
      if (opts.agent === 'antigravity' && typeof obj.event === 'string') {
        const agyEvent = obj.event;
        if (agyEvent === 'init') {
          opts.onStreamLine('[system] Сессия Antigravity запущена');
          return;
        }
        if (agyEvent === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
          const step = obj.step_update as Record<string, unknown>;
          handleSession(step.conversation_id);
          const stepType = String(step.step_type ?? '');
          const state = String(step.state ?? '');
          if (stepType === 'thought' || stepType === 'thinking' || stepType === 'reasoning') {
            const delta =
              typeof step.text_delta === 'string'
                ? step.text_delta
                : typeof step.thought === 'string'
                  ? step.thought
                  : typeof step.text === 'string'
                    ? step.text
                    : '';
            if (delta) agyThoughtBuf += delta;
            if (state === 'DONE' && agyThoughtBuf.trim()) {
              const t = agyThoughtBuf.trim();
              opts.onStreamLine(`[thought] ${t.length > 1600 ? `${t.slice(0, 1600)}…` : t}`);
              agyThoughtBuf = '';
            }
            return;
          }
          if (stepType === 'agent_response') {
            if (typeof step.text_delta === 'string') {
              textParts.push(step.text_delta);
              agyResponseBuf += step.text_delta;
              if (agyResponseBuf.includes('\n\n')) {
                const paras = agyResponseBuf.split(/\n{2,}/);
                agyResponseBuf = paras.pop() ?? '';
                for (const p of paras) {
                  const t = p.trim();
                  if (t) opts.onStreamLine(`[say] ${t.length > 2400 ? `${t.slice(0, 2400)}…` : t}`);
                }
              }
            }
            if (state === 'DONE' && agyResponseBuf.trim()) {
              const t = agyResponseBuf.trim();
              opts.onStreamLine(`[say] ${t.length > 2400 ? `${t.slice(0, 2400)}…` : t}`);
              agyResponseBuf = '';
            }
            return;
          }
          if (stepType === 'tool') {
            const toolName = String(step.tool_name ?? 'tool');
            const toolInfo = (step.tool_info ?? {}) as Record<string, unknown>;
            if (state === 'ACTIVE') {
              // Flush any buffered intermediate commentary before the tool call
              if (agyResponseBuf.trim()) {
                const t = agyResponseBuf.trim();
                opts.onStreamLine(`[say] ${t.length > 2400 ? `${t.slice(0, 2400)}…` : t}`);
                agyResponseBuf = '';
              }
              if (agyThoughtBuf.trim()) {
                const th = agyThoughtBuf.trim();
                opts.onStreamLine(`[thought] ${th.length > 1600 ? `${th.slice(0, 1600)}…` : th}`);
                agyThoughtBuf = '';
              }
              opts.onStreamLine(formatToolStep(toolName, toolInfo.parameters));
            } else if (state === 'ERROR') {
              const toolErr = (toolInfo.error as Record<string, unknown> | undefined)?.message;
              const errStr = typeof toolErr === 'string' ? toolErr.slice(0, 220) : 'tool error';
              opts.onStreamLine(`[tool_error] ${toolName}: ${errStr}`);
            }
            return;
          }
          return;
        }
        if (agyEvent === 'result' && obj.result && typeof obj.result === 'object') {
          if (agyResponseBuf.trim()) {
            const t = agyResponseBuf.trim();
            opts.onStreamLine(`[say] ${t.length > 2400 ? `${t.slice(0, 2400)}…` : t}`);
            agyResponseBuf = '';
          }
          if (agyThoughtBuf.trim()) {
            const th = agyThoughtBuf.trim();
            opts.onStreamLine(`[thought] ${th.length > 1600 ? `${th.slice(0, 1600)}…` : th}`);
            agyThoughtBuf = '';
          }
          const res = obj.result as Record<string, unknown>;
          handleSession(res.conversation_id);
          if (typeof res.response === 'string' && res.response.trim()) {
            finalResultText = res.response.trim();
          }
          if (typeof res.duration_seconds === 'number') {
            usage.durationMs = Math.round(res.duration_seconds * 1000);
          }
          if (res.usage && typeof res.usage === 'object') {
            const u = res.usage as Record<string, unknown>;
            const inp = Number(u.input_tokens || 0);
            const out = Number(u.output_tokens || 0);
            const tot = Number(u.total_tokens || inp + out);
            if (tot > 0) {
              usage.inputTokens = inp;
              usage.outputTokens = out;
              usage.totalTokens = tot;
            }
          }
          if (Array.isArray(res.denied_actions) && res.denied_actions.length > 0) {
            const denied = res.denied_actions
              .map((d) => (d && typeof d === 'object' ? String((d as Record<string, unknown>).display_name ?? (d as Record<string, unknown>).action ?? '') : ''))
              .filter(Boolean)
              .join(', ');
            opts.onStreamLine(`[tool_error] Отклонено политикой прав: ${denied}`);
          }
          return;
        }
        return;
      }

      // 4. Generic stream-json fallback
      if (typeof obj.result === 'string' && obj.result.trim()) {
        finalResultText = obj.result.trim();
        opts.onStreamLine(`[say] ${finalResultText.length > 2400 ? `${finalResultText.slice(0, 2400)}…` : finalResultText}`);
        return;
      }
      if (typeof obj.response === 'string' && obj.response.trim()) {
        finalResultText = obj.response.trim();
        opts.onStreamLine(`[say] ${finalResultText.length > 2400 ? `${finalResultText.slice(0, 2400)}…` : finalResultText}`);
        return;
      }
      if (typeof obj.text === 'string' && obj.text.trim()) {
        textParts.push(obj.text);
        opts.onStreamLine(`[say] ${obj.text.length > 2400 ? `${obj.text.slice(0, 2400)}…` : obj.text}`);
        return;
      }
      if (typeof obj.delta === 'string' && obj.delta.trim()) {
        textParts.push(obj.delta);
        return;
      }
      if (obj.message && typeof obj.message === 'object') {
        const msg = obj.message as Record<string, unknown>;
        const { thoughts, texts, tools } = extractAssistantBlocks(msg.content);
        for (const th of thoughts) {
          opts.onStreamLine(`[thought] ${th.length > 1600 ? `${th.slice(0, 1600)}…` : th}`);
        }
        for (const t of texts) {
          textParts.push(t);
          opts.onStreamLine(`[say] ${t.length > 2400 ? `${t.slice(0, 2400)}…` : t}`);
        }
        for (const tl of tools) opts.onStreamLine(tl);
        return;
      }
    };

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        parseJsonLine(line);
      }
    });

    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      stderrBuf += chunk;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        const t = line.trim();
        if (t) {
          stderrLines.push(t);
          opts.onStreamLine(`[stderr] ${t.slice(0, 240)}`);
        }
      }
    });

    const cleanupTempFiles = () => {
      for (const f of tempFilesToCleanup) {
        try {
          fs.unlinkSync(f);
        } catch {
          // ignore
        }
      }
    };

    proc.on('error', (err) => {
      cleanupTempFiles();
      if (!usage.durationMs) usage.durationMs = Date.now() - startedWallMs;
      resolve({
        ok: false,
        aborted,
        exitCode: -1,
        outputText: finalResultText || textParts.join('').trim(),
        errorText: err.message,
        sessionId: capturedSessionId,
        usage,
      });
    });

    proc.on('close', (code) => {
      if (stdoutBuf.trim()) parseJsonLine(stdoutBuf);
      if (stderrBuf.trim()) stderrLines.push(stderrBuf.trim());

      cleanupTempFiles();
      if (!usage.durationMs) usage.durationMs = Date.now() - startedWallMs;

      const joinedText = opts.agent === 'antigravity' ? textParts.join('') : textParts.join('\n');
      const combinedOutput = (finalResultText || joinedText).trim();
      const ok = !aborted && code === 0;
      resolve({
        ok,
        aborted,
        exitCode: code,
        outputText: combinedOutput,
        errorText: ok ? undefined : stderrLines.slice(-6).join('\n') || `Process exited with code ${String(code)}`,
        sessionId: capturedSessionId,
        usage,
      });
    });

    // Feed prompt cleanly over UTF-8 stdin when CLI reads from stdin
    if (proc.stdin) {
      if (feedPromptOnStdin) {
        proc.stdin.write(opts.prompt, 'utf8');
      }
      proc.stdin.end();
    }
  });
}
