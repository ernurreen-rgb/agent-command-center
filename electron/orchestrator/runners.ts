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

function extractTextFromContentBlocks(content: unknown): { texts: string[]; tools: string[] } {
  const texts: string[] = [];
  const tools: string[] = [];
  if (typeof content === 'string') {
    texts.push(content);
    return { texts, tools };
  }
  if (!Array.isArray(content)) return { texts, tools };
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      texts.push(b.text);
    } else if (b.type === 'tool_use' && typeof b.name === 'string') {
      const inputStr = b.input ? JSON.stringify(b.input).slice(0, 140) : '';
      tools.push(`Tool → ${b.name}${inputStr ? ` ${inputStr}` : ''}`);
    }
  }
  return { texts, tools };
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
    let agyDeltaLineBuf = '';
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
          const subtype = typeof obj.subtype === 'string' ? obj.subtype : 'init';
          opts.onStreamLine(`[system:${subtype}] session ready`);
          return;
        }
        if (evType === 'assistant' && obj.message && typeof obj.message === 'object') {
          const msg = obj.message as Record<string, unknown>;
          const { texts, tools } = extractTextFromContentBlocks(msg.content);
          for (const t of tools) opts.onStreamLine(t);
          for (const t of texts) {
            textParts.push(t);
            opts.onStreamLine(t.length > 320 ? `${t.slice(0, 320)}…` : t);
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
          opts.onStreamLine(`[result:${String(obj.subtype ?? 'done')}]`);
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
          // Tool result echo
          opts.onStreamLine('[tool_result received]');
          return;
        }
      }

      // 2. Codex CLI --json
      if (opts.agent === 'codex') {
        if (evType === 'thread.started') {
          opts.onStreamLine(`[codex] thread ${String(obj.thread_id ?? '')}`);
          return;
        }
        if ((evType === 'item.started' || evType === 'item.completed') && obj.item && typeof obj.item === 'object') {
          const item = obj.item as Record<string, unknown>;
          const itemType = String(item.type ?? '');
          if (itemType === 'agent_message' && typeof item.text === 'string') {
            if (evType === 'item.completed') {
              textParts.push(item.text);
              finalResultText = item.text;
            }
            opts.onStreamLine(item.text.length > 320 ? `${item.text.slice(0, 320)}…` : item.text);
            return;
          }
          if (itemType === 'command_execution') {
            const cmd = typeof item.command === 'string' ? item.command : '';
            opts.onStreamLine(`[cmd:${evType === 'item.started' ? 'start' : 'done'}] ${cmd.slice(0, 140)}`);
            return;
          }
          if (itemType === 'mcp_tool_call') {
            const toolName = String(item.tool ?? item.name ?? 'mcp');
            opts.onStreamLine(`Tool → ${toolName} (${evType === 'item.started' ? 'calling' : 'done'})`);
            return;
          }
          if (itemType === 'file_change') {
            opts.onStreamLine(`[file_change] ${JSON.stringify(item.changes ?? item.path ?? '').slice(0, 140)}`);
            return;
          }
          if (itemType === 'reasoning' && typeof item.text === 'string') {
            opts.onStreamLine(`[reasoning] ${item.text.slice(0, 200)}`);
            return;
          }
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
      }

      // 3. Antigravity (agy) stream-json protocol ("event": "init" | "step_update" | "result")
      if (opts.agent === 'antigravity' && typeof obj.event === 'string') {
        const agyEvent = obj.event;
        if (agyEvent === 'init') {
          opts.onStreamLine('[antigravity] session initialized');
          return;
        }
        if (agyEvent === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
          const step = obj.step_update as Record<string, unknown>;
          handleSession(step.conversation_id);
          const stepType = String(step.step_type ?? '');
          const state = String(step.state ?? '');
          if (stepType === 'agent_response' && typeof step.text_delta === 'string') {
            textParts.push(step.text_delta);
            agyDeltaLineBuf += step.text_delta;
            if (agyDeltaLineBuf.includes('\n')) {
              const parts = agyDeltaLineBuf.split(/\r?\n/);
              agyDeltaLineBuf = parts.pop() ?? '';
              for (const line of parts) {
                const t = line.trim();
                if (t) opts.onStreamLine(t.length > 320 ? `${t.slice(0, 320)}…` : t);
              }
            }
            if (state === 'DONE' && agyDeltaLineBuf.trim()) {
              opts.onStreamLine(agyDeltaLineBuf.trim().slice(0, 320));
              agyDeltaLineBuf = '';
            }
            return;
          }
          if (stepType === 'tool') {
            const toolName = String(step.tool_name ?? 'tool');
            const toolInfo = (step.tool_info ?? {}) as Record<string, unknown>;
            const params = toolInfo.parameters ? JSON.stringify(toolInfo.parameters).slice(0, 140) : '';
            if (state === 'ACTIVE') {
              opts.onStreamLine(`Tool → ${toolName}${params ? ` ${params}` : ''}`);
            } else if (state === 'ERROR') {
              const toolErr = (toolInfo.error as Record<string, unknown> | undefined)?.message;
              const errStr = typeof toolErr === 'string' ? toolErr.slice(0, 220) : 'tool error';
              opts.onStreamLine(`[tool_error] ${toolName}: ${errStr}`);
            } else if (state === 'DONE') {
              opts.onStreamLine(`[tool_done] ${toolName}`);
            }
            return;
          }
          return;
        }
        if (agyEvent === 'result' && obj.result && typeof obj.result === 'object') {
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
            opts.onStreamLine(`[permission_denied] ${denied}`);
          }
          opts.onStreamLine(`[result:${String(res.status ?? 'done')}]`);
          return;
        }
      }

      // 4. Generic stream-json fallback
      if (typeof obj.result === 'string' && obj.result.trim()) {
        finalResultText = obj.result.trim();
        opts.onStreamLine(finalResultText.length > 320 ? `${finalResultText.slice(0, 320)}…` : finalResultText);
        return;
      }
      if (typeof obj.response === 'string' && obj.response.trim()) {
        finalResultText = obj.response.trim();
        opts.onStreamLine(finalResultText.length > 320 ? `${finalResultText.slice(0, 320)}…` : finalResultText);
        return;
      }
      if (typeof obj.text === 'string' && obj.text.trim()) {
        textParts.push(obj.text);
        opts.onStreamLine(obj.text.length > 320 ? `${obj.text.slice(0, 320)}…` : obj.text);
        return;
      }
      if (typeof obj.delta === 'string' && obj.delta.trim()) {
        textParts.push(obj.delta);
        return;
      }
      if (obj.message && typeof obj.message === 'object') {
        const msg = obj.message as Record<string, unknown>;
        const { texts, tools } = extractTextFromContentBlocks(msg.content);
        for (const t of tools) opts.onStreamLine(t);
        for (const t of texts) {
          textParts.push(t);
          opts.onStreamLine(t.length > 320 ? `${t.slice(0, 320)}…` : t);
        }
        return;
      }
      if (evType) {
        opts.onStreamLine(`[${evType}] ${trimmed.slice(0, 180)}`);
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
