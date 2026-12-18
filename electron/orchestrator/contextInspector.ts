import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentContextBreakdown,
  AgentId,
  AppSettings,
  ContextDetailGroup,
  ContextDetailItem,
  ContextSegment,
  Mission,
  ProjectContext,
} from './types';

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.round(text.length / 3.8));
}

function roundPct(tokens: number, windowSize: number): number {
  if (!windowSize || windowSize <= 0) return 0;
  return Math.round((tokens / windowSize) * 1000) / 10;
}

function inferContextWindow(agent: AgentId, model?: string): number {
  const m = (model || '').toLowerCase();
  if (agent === 'claude') {
    if (
      m.includes('opus-5') ||
      m.includes('sonnet-5') ||
      m.includes('opus-4-6') ||
      m.includes('sonnet-4-6') ||
      m.includes('[1m]') ||
      !m
    ) {
      return 1_000_000;
    }
    return 200_000;
  }
  if (agent === 'codex') {
    if (m.includes('6.1') || m.includes('5.4') || m.includes('sol')) {
      return 828_400;
    }
    return 258_400;
  }
  // Antigravity (Gemini 4 Neon / Carbon / Hydrogen / Opus 5.5)
  if (m.includes('haiku')) return 200_000;
  return 1_000_000;
}

function collectMemoryAndInstructions(
  projectPath: string,
  projectContext?: ProjectContext
): { tokens: number; items: ContextDetailItem[] } {
  const items: ContextDetailItem[] = [];
  let total = 0;

  if (projectContext?.instructions?.trim()) {
    const t = estimateTokens(projectContext.instructions);
    total += t;
    items.push({ name: 'Общие инструкции ACC', tokens: t });
  }
  if (projectContext?.memory?.trim()) {
    const t = estimateTokens(projectContext.memory);
    total += t;
    items.push({ name: 'Общая память ACC', tokens: t });
  }

  if (projectPath && fs.existsSync(projectPath)) {
    const candidates = [
      'CLAUDE.md',
      'AGENTS.md',
      '.cursorrules',
      path.join('.github', 'copilot-instructions.md'),
    ];
    for (const rel of candidates) {
      const full = path.join(projectPath, rel);
      if (fs.existsSync(full)) {
        try {
          const content = fs.readFileSync(full, 'utf8');
          const t = estimateTokens(content);
          total += t;
          items.push({ name: rel, tokens: t });
        } catch {
          // ignore unreadable
        }
      }
    }
  }

  return { tokens: total, items };
}

function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[:\\/._]/g, '-');
}

function findClaudeSessionFile(sessionId: string, preferredCwds: string[]): string | null {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(projectsDir)) return null;

  for (const cwd of preferredCwds) {
    if (!cwd) continue;
    const candidate = path.join(projectsDir, encodeClaudeProjectDir(cwd), `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }

  try {
    const dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const candidate = path.join(projectsDir, d.name, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

function findCodexSessionFile(sessionId: string): string | null {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  if (!fs.existsSync(root)) return null;

  let found: string | null = null;
  const walk = (dir: string, depth: number) => {
    if (found || depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Walk newest directories first
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name.endsWith('.jsonl') && e.name.includes(sessionId)) {
        found = full;
        return;
      } else if (e.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  };
  walk(root, 0);
  return found;
}

function extractTextFromClaudeContent(content: unknown): {
  textChars: number;
  toolChars: number;
  thinkingChars: number;
  toolCounts: Map<string, { calls: number; chars: number }>;
} {
  let textChars = 0;
  let toolChars = 0;
  let thinkingChars = 0;
  const toolCounts = new Map<string, { calls: number; chars: number }>();

  if (typeof content === 'string') {
    textChars += content.length;
    return { textChars, toolChars, thinkingChars, toolCounts };
  }
  if (!Array.isArray(content)) {
    return { textChars, toolChars, thinkingChars, toolCounts };
  }

  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    const pType = String(p.type || '');
    if (pType === 'text' && typeof p.text === 'string') {
      textChars += p.text.length;
    } else if (pType === 'thinking' && typeof p.thinking === 'string') {
      thinkingChars += p.thinking.length;
    } else if (pType === 'tool_use') {
      const name = String(p.name || 'tool');
      const len = JSON.stringify(p.input ?? '').length + name.length;
      toolChars += len;
      const cur = toolCounts.get(name) ?? { calls: 0, chars: 0 };
      cur.calls += 1;
      cur.chars += len;
      toolCounts.set(name, cur);
    } else if (pType === 'tool_result') {
      const c = p.content;
      const len = typeof c === 'string' ? c.length : JSON.stringify(c ?? '').length;
      toolChars += len;
    }
  }
  return { textChars, toolChars, thinkingChars, toolCounts };
}

function buildEmptyBreakdown(
  agent: AgentId,
  model: string | undefined,
  memoryInfo: { tokens: number; items: ContextDetailItem[] }
): AgentContextBreakdown {
  const contextWindow = inferContextWindow(agent, model);
  const autocompactBuffer =
    agent === 'claude' ? (contextWindow >= 500_000 ? 33_000 : Math.round(contextWindow * 0.16)) : 0;
  const freeTokens = Math.max(0, contextWindow - autocompactBuffer);
  const details: ContextDetailGroup[] = [];
  if (memoryInfo.items.length > 0) {
    details.push({
      id: 'memory',
      label: 'Файлы памяти и инструкции',
      count: memoryInfo.items.length,
      items: memoryInfo.items,
    });
  }

  return {
    agent,
    model,
    hasSession: false,
    source: 'empty',
    contextWindow,
    usedTokens: 0,
    usedPercent: 0,
    autocompactBuffer,
    freeTokens,
    freePercent: roundPct(freeTokens, contextWindow),
    segments: [],
    details,
    updatedAt: new Date().toISOString(),
  };
}

interface ClaudeRequestShape {
  system?: Array<{ text?: string }>;
  tools?: Array<{ name?: string; description?: string; input_schema?: unknown }>;
}

function inspectClaudeContext(
  mission: Mission,
  settings: AppSettings,
  projectContext?: ProjectContext
): AgentContextBreakdown {
  const sessionId =
    mission.sessions.claude ||
    [...mission.runs].reverse().find((r) => r.agent === 'claude' && r.sessionId)?.sessionId;
  const configuredModel = settings.agents.claude.model || undefined;
  const memoryInfo = collectMemoryAndInstructions(mission.projectPath, projectContext);

  if (!sessionId) {
    return buildEmptyBreakdown('claude', configuredModel, memoryInfo);
  }

  const preferredCwds = [mission.worktreePath || '', mission.projectPath].filter(Boolean);
  const jsonlPath = findClaudeSessionFile(sessionId, preferredCwds);
  if (!jsonlPath) {
    return buildEmptyBreakdown('claude', configuredModel, memoryInfo);
  }

  let detectedModel = configuredModel;
  let usedTokens = 0;
  let lastShape: ClaudeRequestShape | null = null;
  let msgTextChars = 0;
  let toolIoChars = 0;
  let thinkingChars = 0;
  let compactionCount = 0;
  let lastCompactedAt: string | undefined;
  const toolUsageMap = new Map<string, { calls: number; chars: number }>();

  try {
    const raw = fs.readFileSync(jsonlPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const t = String(obj.type || '');
      if (t === 'api-request-shape' && obj.shape && typeof obj.shape === 'object') {
        lastShape = obj.shape as ClaudeRequestShape;
      } else if (
        t === 'compact_boundary' ||
        String(obj.subtype || '') === 'compact_boundary'
      ) {
        compactionCount += 1;
        if (typeof obj.timestamp === 'string') lastCompactedAt = obj.timestamp;
        // Reset pre-compaction message estimates so post-compaction proportions stay accurate
        msgTextChars = 0;
        toolIoChars = 0;
        thinkingChars = 0;
      } else if ((t === 'assistant' || t === 'user') && obj.message && typeof obj.message === 'object') {
        const msg = obj.message as Record<string, unknown>;
        if (t === 'assistant') {
          if (typeof msg.model === 'string' && !msg.model.includes('haiku')) {
            detectedModel = msg.model;
          }
          if (msg.usage && typeof msg.usage === 'object') {
            const u = msg.usage as Record<string, unknown>;
            const turnTotal =
              Number(u.input_tokens || 0) +
              Number(u.cache_creation_input_tokens || 0) +
              Number(u.cache_read_input_tokens || 0) +
              Number(u.output_tokens || 0);
            if (turnTotal > 0) {
              usedTokens = turnTotal;
            }
          }
        }
        const extracted = extractTextFromClaudeContent(msg.content);
        msgTextChars += extracted.textChars;
        toolIoChars += extracted.toolChars;
        thinkingChars += extracted.thinkingChars;
        for (const [k, v] of extracted.toolCounts.entries()) {
          const cur = toolUsageMap.get(k) ?? { calls: 0, chars: 0 };
          cur.calls += v.calls;
          cur.chars += v.chars;
          toolUsageMap.set(k, cur);
        }
      }
    }
  } catch {
    return buildEmptyBreakdown('claude', configuredModel, memoryInfo);
  }

  const contextWindow = inferContextWindow('claude', detectedModel);
  const autocompactBuffer =
    contextWindow >= 500_000 ? 33_000 : Math.round(contextWindow * 0.16);

  // Measure real overhead blocks from api-request-shape
  let systemPromptEst = 0;
  if (lastShape?.system && Array.isArray(lastShape.system)) {
    for (const blk of lastShape.system) {
      if (blk?.text) systemPromptEst += estimateTokens(blk.text);
    }
  }

  const mcpToolItems: ContextDetailItem[] = [];
  const sysToolItems: ContextDetailItem[] = [];
  let mcpToolsEst = 0;
  let sysToolsEst = 0;
  if (lastShape?.tools && Array.isArray(lastShape.tools)) {
    for (const tool of lastShape.tools) {
      const name = String(tool?.name || 'tool');
      const tok = estimateTokens(JSON.stringify(tool));
      if (name.startsWith('mcp__')) {
        mcpToolsEst += tok;
        mcpToolItems.push({ name: name.replace(/^mcp__/, ''), tokens: tok });
      } else {
        sysToolsEst += tok;
        sysToolItems.push({ name, tokens: tok });
      }
    }
  }

  const memoryEst = memoryInfo.tokens;
  const msgEst = estimateTokens('a'.repeat(msgTextChars + thinkingChars));
  const toolIoEst = estimateTokens('a'.repeat(toolIoChars));

  // If JSONL had shape/messages but no usage yet, use estimated sum
  if (usedTokens <= 0) {
    usedTokens = systemPromptEst + mcpToolsEst + sysToolsEst + memoryEst + msgEst + toolIoEst;
  }

  // Normalize segments cleanly so their sum matches actual Claude API usedTokens
  const rawOverhead = systemPromptEst + mcpToolsEst + sysToolsEst + memoryEst;
  const overheadScale =
    rawOverhead > usedTokens * 0.85 && rawOverhead > 0
      ? (usedTokens * 0.85) / rawOverhead
      : 1;

  const sysPromptTokens = Math.round(systemPromptEst * overheadScale);
  const mcpTokens = Math.round(mcpToolsEst * overheadScale);
  const sysToolsTokens = Math.round(sysToolsEst * overheadScale);
  const memoryTokens = Math.round(memoryEst * overheadScale);

  const remainingForHistory = Math.max(
    0,
    usedTokens - (sysPromptTokens + mcpTokens + sysToolsTokens + memoryTokens)
  );
  const rawHistory = msgEst + toolIoEst;
  const messagesTokens =
    rawHistory > 0
      ? Math.round(remainingForHistory * (msgEst / rawHistory))
      : remainingForHistory;
  const toolOutputTokens = Math.max(0, remainingForHistory - messagesTokens);

  const segments: ContextSegment[] = [];
  const pushSeg = (id: string, label: string, tokens: number, color: string) => {
    if (tokens <= 0) return;
    segments.push({
      id,
      label,
      tokens,
      percent: roundPct(tokens, contextWindow),
      color,
    });
  };

  pushSeg('messages', 'Сообщения', messagesTokens, '#2563EB');
  pushSeg('tool_io', 'Вывод инструментов', toolOutputTokens, '#0EA5E9');
  pushSeg('mcp_tools', 'Инструменты MCP', mcpTokens, '#EA580C');
  pushSeg('sys_tools', 'Системные инструменты', sysToolsTokens, '#10B981');
  pushSeg('sys_prompt', 'Системный промпт', sysPromptTokens, '#EAB308');
  pushSeg('memory', 'Память и инструкции', memoryTokens, '#78716C');

  const details: ContextDetailGroup[] = [];
  if (mcpToolItems.length > 0) {
    mcpToolItems.sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0));
    details.push({
      id: 'mcp_tools',
      label: 'Инструменты MCP',
      count: mcpToolItems.length,
      items: mcpToolItems,
    });
  }
  if (sysToolItems.length > 0) {
    sysToolItems.sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0));
    details.push({
      id: 'sys_tools',
      label: 'Системные инструменты',
      count: sysToolItems.length,
      items: sysToolItems,
    });
  }
  if (memoryInfo.items.length > 0) {
    details.push({
      id: 'memory',
      label: 'Файлы памяти и инструкции',
      count: memoryInfo.items.length,
      items: memoryInfo.items,
    });
  }
  if (toolUsageMap.size > 0) {
    const usedItems: ContextDetailItem[] = Array.from(toolUsageMap.entries())
      .map(([name, st]) => ({
        name: name.replace(/^mcp__/, ''),
        tokens: Math.round(st.chars / 3.8),
        detail: `${st.calls}×`,
      }))
      .sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0));
    details.push({
      id: 'used_tools',
      label: 'Вызванные инструменты',
      count: usedItems.length,
      items: usedItems,
    });
  }

  const freeTokens = Math.max(0, contextWindow - usedTokens - autocompactBuffer);

  return {
    agent: 'claude',
    model: detectedModel,
    sessionId,
    hasSession: true,
    source: 'claude_jsonl',
    contextWindow,
    usedTokens,
    usedPercent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    autocompactBuffer,
    freeTokens,
    freePercent: roundPct(freeTokens, contextWindow),
    segments,
    details,
    lastCompactedAt,
    compactionCount,
    updatedAt: new Date().toISOString(),
  };
}

function inspectCodexContext(
  mission: Mission,
  settings: AppSettings,
  projectContext?: ProjectContext
): AgentContextBreakdown {
  const sessionId =
    mission.sessions.codex ||
    [...mission.runs].reverse().find((r) => r.agent === 'codex' && r.sessionId)?.sessionId;
  const configuredModel = settings.agents.codex.model || undefined;
  const memoryInfo = collectMemoryAndInstructions(mission.projectPath, projectContext);

  if (!sessionId) {
    return buildEmptyBreakdown('codex', configuredModel, memoryInfo);
  }

  const jsonlPath = findCodexSessionFile(sessionId);
  if (!jsonlPath) {
    return buildEmptyBreakdown('codex', configuredModel, memoryInfo);
  }

  let detectedModel = configuredModel;
  let contextWindow = inferContextWindow('codex', configuredModel);
  let usedTokens = 0;
  let reasoningTokens = 0;
  let msgChars = 0;
  let toolChars = 0;
  const toolCounts = new Map<string, { calls: number; chars: number }>();

  try {
    const raw = fs.readFileSync(jsonlPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const t = String(obj.type || '');
      const payload = (obj.payload ?? {}) as Record<string, unknown>;

      if (t === 'turn_context' && typeof payload.model === 'string') {
        detectedModel = payload.model;
      } else if (t === 'event_msg' && payload.type === 'token_count' && payload.info && typeof payload.info === 'object') {
        const info = payload.info as Record<string, unknown>;
        if (typeof info.model_context_window === 'number' && info.model_context_window > 0) {
          contextWindow = info.model_context_window;
        }
        const lastU = info.last_token_usage as Record<string, unknown> | undefined;
        if (lastU) {
          const tot = Number(lastU.total_tokens || 0);
          if (tot > 0) usedTokens = tot;
          reasoningTokens = Number(lastU.reasoning_output_tokens || 0);
        }
      } else if (t === 'response_item') {
        const pt = String(payload.type || '');
        if (pt === 'message') {
          msgChars += JSON.stringify(payload.content ?? '').length;
        } else if (
          pt === 'function_call' ||
          pt === 'function_call_output' ||
          pt === 'custom_tool_call' ||
          pt === 'custom_tool_call_output'
        ) {
          const len = JSON.stringify(payload.arguments ?? payload.output ?? payload.input ?? '').length;
          toolChars += len;
          const name = String(payload.name || pt);
          if (pt.includes('call') && !pt.includes('output')) {
            const cur = toolCounts.get(name) ?? { calls: 0, chars: 0 };
            cur.calls += 1;
            cur.chars += len;
            toolCounts.set(name, cur);
          }
        }
      }
    }
  } catch {
    return buildEmptyBreakdown('codex', configuredModel, memoryInfo);
  }

  const msgEst = Math.round(msgChars / 3.8);
  const toolEst = Math.round(toolChars / 3.8);
  const memEst = memoryInfo.tokens;
  if (usedTokens <= 0) {
    usedTokens = msgEst + toolEst + memEst + reasoningTokens;
  }

  const sysEst = Math.max(0, usedTokens - (msgEst + toolEst + memEst + reasoningTokens));
  const rawTotal = msgEst + toolEst + memEst + reasoningTokens + sysEst;
  const scale = rawTotal > 0 ? usedTokens / rawTotal : 1;

  const segments: ContextSegment[] = [];
  const pushSeg = (id: string, label: string, tokens: number, color: string) => {
    const val = Math.round(tokens * scale);
    if (val <= 0) return;
    segments.push({ id, label, tokens: val, percent: roundPct(val, contextWindow), color });
  };

  pushSeg('messages', 'Сообщения', msgEst, '#2563EB');
  pushSeg('tool_io', 'Инструменты и вывод', toolEst, '#0EA5E9');
  pushSeg('reasoning', 'Мышление (Reasoning)', reasoningTokens, '#8B5CF6');
  pushSeg('sys_prompt', 'Системный промпт и MCP', sysEst, '#EAB308');
  pushSeg('memory', 'Память и инструкции', memEst, '#78716C');

  const details: ContextDetailGroup[] = [];
  if (toolCounts.size > 0) {
    const items = Array.from(toolCounts.entries())
      .map(([name, st]) => ({ name, tokens: Math.round(st.chars / 3.8), detail: `${st.calls}×` }))
      .sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0));
    details.push({ id: 'used_tools', label: 'Вызванные инструменты', count: items.length, items });
  }
  if (memoryInfo.items.length > 0) {
    details.push({
      id: 'memory',
      label: 'Файлы памяти и инструкции',
      count: memoryInfo.items.length,
      items: memoryInfo.items,
    });
  }

  const freeTokens = Math.max(0, contextWindow - usedTokens);
  return {
    agent: 'codex',
    model: detectedModel,
    sessionId,
    hasSession: true,
    source: 'codex_jsonl',
    contextWindow,
    usedTokens,
    usedPercent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    autocompactBuffer: 0,
    freeTokens,
    freePercent: roundPct(freeTokens, contextWindow),
    segments,
    details,
    updatedAt: new Date().toISOString(),
  };
}

function inspectAgyContext(
  mission: Mission,
  settings: AppSettings,
  projectContext?: ProjectContext
): AgentContextBreakdown {
  const agyRuns = mission.runs.filter((r) => r.agent === 'antigravity');
  const sessionId =
    mission.sessions.antigravity ||
    [...agyRuns].reverse().find((r) => r.sessionId)?.sessionId;
  const configuredModel = settings.agents.antigravity.model || undefined;
  const memoryInfo = collectMemoryAndInstructions(mission.projectPath, projectContext);

  if (!sessionId && agyRuns.length === 0) {
    return buildEmptyBreakdown('antigravity', configuredModel, memoryInfo);
  }

  const contextWindow = inferContextWindow('antigravity', configuredModel);
  const lastWithUsage = [...agyRuns].reverse().find((r) => r.usage?.totalTokens || r.usage?.inputTokens);
  let usedTokens = lastWithUsage?.usage?.totalTokens || lastWithUsage?.usage?.inputTokens || 0;

  let msgChars = 0;
  const toolCounts = new Map<string, number>();
  for (const r of agyRuns) {
    msgChars += (r.prompt?.length ?? 0) + (r.outputText?.length ?? 0);
    for (const line of r.streamLines ?? []) {
      if (line.startsWith('Tool →')) {
        const toolName = line.replace(/^Tool →\s*/, '').split(/\s+/)[0] || 'tool';
        toolCounts.set(toolName, (toolCounts.get(toolName) ?? 0) + 1);
      }
    }
  }

  const msgEst = Math.round(msgChars / 3.8);
  const memEst = memoryInfo.tokens;
  if (usedTokens <= 0) {
    usedTokens = msgEst + memEst;
  }
  usedTokens = Math.min(usedTokens, contextWindow);

  const memoryTokens = Math.min(memEst, Math.round(usedTokens * 0.35));
  const messagesTokens = Math.min(msgEst, Math.max(0, usedTokens - memoryTokens));
  const filesAndToolsTokens = Math.max(0, usedTokens - memoryTokens - messagesTokens);

  const segments: ContextSegment[] = [];
  const pushSeg = (id: string, label: string, tokens: number, color: string) => {
    if (tokens <= 0) return;
    segments.push({ id, label, tokens, percent: roundPct(tokens, contextWindow), color });
  };

  pushSeg('messages', 'Сообщения и ответы', messagesTokens, '#2563EB');
  pushSeg('tool_io', 'Файлы, инструменты и системный контекст', filesAndToolsTokens, '#10B981');
  pushSeg('memory', 'Память и инструкции', memoryTokens, '#78716C');

  const details: ContextDetailGroup[] = [];
  if (toolCounts.size > 0) {
    const items: ContextDetailItem[] = Array.from(toolCounts.entries())
      .map(([name, calls]) => ({ name, detail: `${calls}×` }))
      .sort((a, b) => parseInt(b.detail || '0', 10) - parseInt(a.detail || '0', 10));
    details.push({ id: 'used_tools', label: 'Вызванные инструменты', count: items.length, items });
  }
  if (memoryInfo.items.length > 0) {
    details.push({
      id: 'memory',
      label: 'Файлы памяти и инструкции',
      count: memoryInfo.items.length,
      items: memoryInfo.items,
    });
  }

  const freeTokens = Math.max(0, contextWindow - usedTokens);
  return {
    agent: 'antigravity',
    model: configuredModel,
    sessionId,
    hasSession: Boolean(sessionId || agyRuns.length > 0),
    source: 'agy_runs',
    contextWindow,
    usedTokens,
    usedPercent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    autocompactBuffer: 0,
    freeTokens,
    freePercent: roundPct(freeTokens, contextWindow),
    segments,
    details,
    updatedAt: new Date().toISOString(),
  };
}

function inspectCloudAgentContext(
  agent: 'dots' | 'duet',
  mission: Mission,
  settings: AppSettings,
  projectContext?: ProjectContext
): AgentContextBreakdown {
  const isDuet = agent === 'duet';
  const defaultLabel = isDuet ? 'Claude Duet' : 'OpenAI Dots';
  const accentColor = isDuet ? '#B25480' : '#6F5FD6';
  const agentRuns = mission.runs.filter((r) => r.agent === agent);
  const memoryInfo = collectMemoryAndInstructions(mission.projectPath, projectContext);
  if (agentRuns.length === 0) {
    return buildEmptyBreakdown(agent, settings.agents[agent]?.model || defaultLabel, memoryInfo);
  }
  const contextWindow = 1_000_000;
  let msgChars = 0;
  for (const r of agentRuns) {
    msgChars += (r.prompt?.length ?? 0) + (r.outputText?.length ?? 0);
  }
  const msgTokens = Math.round(msgChars / 3.8);
  const usedTokens = Math.min(contextWindow, msgTokens + memoryInfo.tokens);
  const segments: ContextSegment[] = [];
  if (msgTokens > 0) {
    segments.push({
      id: 'messages',
      label: 'Обмен сообщениями через MCP',
      tokens: msgTokens,
      percent: roundPct(msgTokens, contextWindow),
      color: accentColor,
    });
  }
  if (memoryInfo.tokens > 0) {
    segments.push({
      id: 'memory',
      label: 'Память и инструкции',
      tokens: memoryInfo.tokens,
      percent: roundPct(memoryInfo.tokens, contextWindow),
      color: '#78716C',
    });
  }
  const freeTokens = Math.max(0, contextWindow - usedTokens);
  return {
    agent,
    model: `${defaultLabel} (Cloud)`,
    sessionId: mission.sessions[agent] || agentRuns[agentRuns.length - 1]?.id,
    hasSession: true,
    source: 'agy_runs',
    contextWindow,
    usedTokens,
    usedPercent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    autocompactBuffer: 0,
    freeTokens,
    freePercent: roundPct(freeTokens, contextWindow),
    segments,
    details: memoryInfo.items.length
      ? [{ id: 'memory', label: 'Файлы памяти и инструкции', count: memoryInfo.items.length, items: memoryInfo.items }]
      : [],
    updatedAt: new Date().toISOString(),
  };
}

export function inspectMissionContext(
  mission: Mission,
  settings: AppSettings,
  projectContext?: ProjectContext
): Record<AgentId, AgentContextBreakdown> {
  return {
    claude: inspectClaudeContext(mission, settings, projectContext),
    codex: inspectCodexContext(mission, settings, projectContext),
    antigravity: inspectAgyContext(mission, settings, projectContext),
    dots: inspectCloudAgentContext('dots', mission, settings, projectContext),
    duet: inspectCloudAgentContext('duet', mission, settings, projectContext),
  };
}
