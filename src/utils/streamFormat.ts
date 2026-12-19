export type StreamEntryKind = 'thought' | 'say' | 'tool' | 'error' | 'system';

export interface ParsedStreamEntry {
  kind: StreamEntryKind;
  text: string;
  toolCategory?: string;
  raw: string;
}

export type GroupedStreamBlock =
  | {
      type: 'entry';
      id: string;
      entry: ParsedStreamEntry;
      index: number;
    }
  | {
      type: 'tool_group';
      id: string;
      summary: string;
      tools: ParsedStreamEntry[];
      startIndex: number;
    };

function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 >= 11 && mod100 <= 19) return `${n} ${many}`;
  if (mod10 === 1) return `${n} ${one}`;
  if (mod10 >= 2 && mod10 <= 4) return `${n} ${few}`;
  return `${n} ${many}`;
}

function stripShellWrapperClient(cmd: string): string {
  let s = cmd.trim();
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
  return s.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\s+/g, ' ').trim();
}

function shortenPathClient(raw: string): string {
  const clean = raw.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 3) return clean;
  return `…/${parts.slice(-3).join('/')}`;
}

function extractFieldFromPartialJson(jsonLike: string, keys: string[]): string {
  try {
    const parsed = JSON.parse(jsonLike) as Record<string, unknown>;
    for (const k of keys) {
      const v = parsed[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  } catch {
    // Legacy Tool → lines were truncated at 140 chars; extract string fields via regex
    for (const k of keys) {
      const re = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`);
      const m = jsonLike.match(re);
      if (m && m[1]?.trim()) {
        return m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\\\\/g, '\\').trim();
      }
    }
  }
  return '';
}

function normalizeLegacyToolCategory(name: string): string {
  const lower = name.toLowerCase();
  if (['bash', 'powershell', 'run_command', 'shell', 'exec'].includes(lower)) return 'Bash';
  if (['read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item'].includes(lower)) return 'Read';
  if (
    [
      'edit',
      'multiedit',
      'write',
      'notebookedit',
      'edit_file',
      'write_file',
      'write_to_file',
      'replace_file_content',
      'multi_replace_file_content',
    ].includes(lower)
  ) {
    return 'Edit';
  }
  if (['grep', 'glob', 'grep_search', 'find_by_name', 'search_files', 'list_dir', 'toolsearch'].includes(lower)) {
    return 'Search';
  }
  if (['websearch', 'webfetch', 'search_web', 'read_url_content'].includes(lower)) return 'Web';
  if (['agent', 'task', 'invoke_subagent'].includes(lower)) return 'Agent';
  if (lower.endsWith('delegate_to_agent') || lower.endsWith('delegate_parallel')) return 'Delegate';
  if (lower.endsWith('send_report')) return 'Report';
  if (lower.endsWith('request_approval')) return 'Approval';
  return name.startsWith('mcp__')
    ? name.replace(/^mcp__/, '').split('__').filter(Boolean).join('.')
    : name;
}

/**
 * Parses both new structured stream lines ([thought], [say], [tool:Cat], ...) and
 * legacy persisted lines (Tool → Bash {...}, [system:thinking_tokens], [tool_result received], etc.).
 * Returns null for low-level protocol noise that should never clutter the user-facing log.
 */
export function parseStreamLine(rawLine: string): ParsedStreamEntry | null {
  const line = rawLine.trim();
  if (!line) return null;

  // Filter out protocol/heartbeat noise (including already-persisted legacy runs)
  if (
    line === '[tool_result received]' ||
    /^\[system:(?:thinking_tokens|hook_started|hook_response|status)\b/i.test(line) ||
    /^\[(?:turn\.started|turn\.completed|item\.started|item\.completed)\]/i.test(line) ||
    /^\[cmd:done\]/i.test(line) ||
    /^\[tool_done\]/i.test(line) ||
    /^\[result:(?:success|done|ok)\]/i.test(line) ||
    /^\[codex\]\s+thread\s+/i.test(line)
  ) {
    return null;
  }

  // New structured prefixes
  if (line.startsWith('[thought]')) {
    const text = line.slice('[thought]'.length).trim();
    return text ? { kind: 'thought', text, raw: rawLine } : null;
  }
  if (line.startsWith('[reasoning]')) {
    const text = line.slice('[reasoning]'.length).trim();
    return text ? { kind: 'thought', text, raw: rawLine } : null;
  }
  if (line.startsWith('[progress]')) {
    const text = line.slice('[progress]'.length).trim();
    return text ? { kind: 'system', text, raw: rawLine } : null;
  }
  if (line.startsWith('[say]')) {
    const text = line.slice('[say]'.length).trim();
    return text ? { kind: 'say', text, raw: rawLine } : null;
  }
  const toolTagMatch = line.match(/^\[tool:([^\]]+)\]\s*([\s\S]*)$/);
  if (toolTagMatch) {
    const cat = toolTagMatch[1].trim();
    const detail = toolTagMatch[2].trim();
    return { kind: 'tool', toolCategory: cat, text: detail || cat, raw: rawLine };
  }
  if (
    line.startsWith('[error]') ||
    line.startsWith('[tool_error]') ||
    line.startsWith('[stderr]') ||
    line.startsWith('[permission_denied]')
  ) {
    const cleaned = line.replace(/^\[(?:error|tool_error|stderr|permission_denied)\]\s*/i, '').trim();
    return cleaned ? { kind: 'error', text: cleaned, raw: rawLine } : null;
  }
  if (line.startsWith('[system]') || /^\[system:init\]/i.test(line)) {
    const text = line.replace(/^\[system(?::init)?\]\s*/i, '').trim();
    if (!text || text === 'session ready') {
      return { kind: 'system', text: 'Сессия запущена', raw: rawLine };
    }
    return { kind: 'system', text, raw: rawLine };
  }
  if (line.startsWith('[antigravity]') || line.startsWith('[dots]') || line.startsWith('[duet]')) {
    const text = line.replace(/^\[(?:antigravity|dots|duet)\]\s*/i, '').trim();
    return text ? { kind: 'system', text, raw: rawLine } : null;
  }

  // Legacy Codex commands / file changes
  if (line.startsWith('[cmd:start]')) {
    const cmd = stripShellWrapperClient(line.slice('[cmd:start]'.length));
    return cmd ? { kind: 'tool', toolCategory: 'Bash', text: cmd, raw: rawLine } : null;
  }
  if (line.startsWith('[file_change]')) {
    const body = line.slice('[file_change]'.length).trim();
    const extracted = extractFieldFromPartialJson(body, ['path', 'file_path']) || body;
    return { kind: 'tool', toolCategory: 'Edit', text: shortenPathClient(extracted), raw: rawLine };
  }

  // Legacy "Tool → Name {json}" lines
  if (line.startsWith('Tool →')) {
    const rest = line.slice('Tool →'.length).trim();
    const spIdx = rest.indexOf(' ');
    const rawName = spIdx === -1 ? rest : rest.slice(0, spIdx);
    const argStr = spIdx === -1 ? '' : rest.slice(spIdx + 1).trim();
    const cat = normalizeLegacyToolCategory(rawName);
    let detail = argStr;
    if (argStr.startsWith('{')) {
      if (cat === 'Bash') {
        const desc = extractFieldFromPartialJson(argStr, ['description']);
        const cmd = extractFieldFromPartialJson(argStr, ['command', 'CommandLine', 'cmd']);
        detail = desc || (cmd ? stripShellWrapperClient(cmd) : argStr);
      } else if (cat === 'Read' || cat === 'Edit') {
        const p = extractFieldFromPartialJson(argStr, ['file_path', 'path', 'Path', 'TargetFile']);
        detail = p ? shortenPathClient(p) : rawName;
      } else if (cat === 'Search' || cat === 'Web') {
        const q = extractFieldFromPartialJson(argStr, ['pattern', 'query', 'Query', 'url']);
        detail = q || rawName;
      } else if (cat === 'Agent') {
        detail = extractFieldFromPartialJson(argStr, ['description', 'Role', 'prompt']) || rawName;
      } else {
        detail =
          extractFieldFromPartialJson(argStr, ['task_title', 'title', 'query', 'path', 'command']) ||
          argStr;
      }
    } else if (cat === 'Bash') {
      detail = stripShellWrapperClient(argStr);
    }
    return { kind: 'tool', toolCategory: cat, text: detail || cat, raw: rawLine };
  }

  // Fallback: plain intermediate text from the agent
  return { kind: 'say', text: line, raw: rawLine };
}

export function formatToolCategoryLabel(cat?: string): string {
  switch (cat) {
    case 'Bash':
      return 'Команда';
    case 'Read':
      return 'Чтение';
    case 'Edit':
      return 'Правка';
    case 'Search':
      return 'Поиск';
    case 'Web':
      return 'Веб';
    case 'Agent':
      return 'Субагент';
    case 'Delegate':
      return 'Делегирование';
    case 'Report':
      return 'Отчёт';
    case 'Approval':
      return 'Аппрув';
    case 'Diff':
      return 'Diff';
    case 'Team':
      return 'Команда AI';
    case 'Preview':
      return 'Превью';
    default:
      return cat || 'Инструмент';
  }
}

export function summarizeToolGroup(tools: ParsedStreamEntry[]): string {
  const counts = new Map<string, number>();
  for (const t of tools) {
    const key = t.toolCategory || 'Tool';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const parts: string[] = [];
  const order = ['Read', 'Search', 'Bash', 'Edit', 'Web', 'Agent', 'Delegate', 'Report', 'Approval', 'Diff', 'Team', 'Preview'];
  const allKeys = [
    ...order.filter((k) => counts.has(k)),
    ...Array.from(counts.keys()).filter((k) => !order.includes(k)),
  ];

  for (const k of allKeys) {
    const n = counts.get(k) ?? 0;
    if (n <= 0) continue;
    if (k === 'Read') {
      parts.push(`прочитал ${pluralRu(n, 'файл', 'файла', 'файлов')}`);
    } else if (k === 'Bash') {
      parts.push(`выполнил ${pluralRu(n, 'команду', 'команды', 'команд')}`);
    } else if (k === 'Edit') {
      parts.push(`изменил ${pluralRu(n, 'файл', 'файла', 'файлов')}`);
    } else if (k === 'Search') {
      parts.push(n === 1 ? 'поиск по коду' : `поиск ×${n}`);
    } else if (k === 'Web') {
      parts.push(n === 1 ? 'веб-запрос' : `веб-запросы ×${n}`);
    } else if (k === 'Agent') {
      parts.push(n === 1 ? 'запуск субагента' : `субагенты ×${n}`);
    } else if (k === 'Delegate') {
      parts.push(n === 1 ? 'делегирование' : `делегирований ×${n}`);
    } else if (k === 'Report') {
      parts.push('отправка отчёта');
    } else if (k === 'Approval') {
      parts.push('запрос аппрува');
    } else if (k === 'Diff') {
      parts.push('проверка diff');
    } else {
      parts.push(n === 1 ? k : `${k} ×${n}`);
    }
  }

  if (parts.length === 0) return `${pluralRu(tools.length, 'действие', 'действия', 'действий')}`;
  const joined = parts.join(', ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

export function groupStreamLines(rawLines: string[]): {
  blocks: GroupedStreamBlock[];
  entries: ParsedStreamEntry[];
  toolCount: number;
} {
  const entries: ParsedStreamEntry[] = [];
  let toolCount = 0;

  for (const raw of rawLines) {
    const parsed = parseStreamLine(raw);
    if (!parsed) continue;
    // Deduplicate identical consecutive system markers (e.g. legacy repeated init)
    if (
      parsed.kind === 'system' &&
      entries.length > 0 &&
      entries[entries.length - 1].kind === 'system' &&
      entries[entries.length - 1].text === parsed.text
    ) {
      continue;
    }
    if (parsed.kind === 'tool') toolCount++;
    entries.push(parsed);
  }

  const blocks: GroupedStreamBlock[] = [];
  let pendingTools: ParsedStreamEntry[] = [];
  let pendingStart = 0;

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    blocks.push({
      type: 'tool_group',
      id: `tg_${pendingStart}`,
      summary: summarizeToolGroup(pendingTools),
      tools: pendingTools,
      startIndex: pendingStart,
    });
    pendingTools = [];
  };

  entries.forEach((entry, idx) => {
    if (entry.kind === 'tool') {
      if (pendingTools.length === 0) pendingStart = idx;
      pendingTools.push(entry);
    } else {
      flushTools();
      blocks.push({
        type: 'entry',
        id: `e_${idx}`,
        entry,
        index: idx,
      });
    }
  });
  flushTools();

  return { blocks, entries, toolCount };
}

export function getLatestLiveSummary(rawLines: string[]): {
  kind: StreamEntryKind;
  text: string;
  toolCategory?: string;
} | null {
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const parsed = parseStreamLine(rawLines[i]);
    if (!parsed || parsed.kind === 'system') continue;
    const singleLine = parsed.text.replace(/\s+/g, ' ').trim();
    if (!singleLine) continue;
    return {
      kind: parsed.kind,
      toolCategory: parsed.toolCategory,
      text: singleLine.length > 150 ? `${singleLine.slice(0, 150)}…` : singleLine,
    };
  }
  return null;
}

export function countToolSteps(rawLines: string[]): number {
  let count = 0;
  for (const raw of rawLines) {
    const parsed = parseStreamLine(raw);
    if (parsed?.kind === 'tool') count++;
  }
  return count;
}
