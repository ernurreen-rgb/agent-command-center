import crypto from 'node:crypto';
import { DEFAULT_DOTS_SYSTEM_PROMPT, DEFAULT_DUET_SYSTEM_PROMPT } from './cloudPrompts';

/**
 * Protocol metadata for the cloud MCP endpoints (/mcp for OpenAI Dots, /mcp/duet for Claude Duet).
 *
 * The tool set itself is static (see getMcpToolsForAgent in dotsBridge.ts). What used to vary was
 * everything a client uses to decide whether its cached tool list is still valid:
 *  - `instructions` came from a saved copy of the pre-PR #1 prompt that only named the old 8 tools;
 *  - every client and every app build got the same `Mcp-Session-Id: acc-duet-session`;
 *  - `serverInfo.version` was a constant '1.0.1' before and after new tools were added;
 *  - `server/discover` (MCP 2026-07-28 probe, sent by current Claude clients) failed with -32601,
 *    and clients MAY keep serving a stale cached tools/list when a refresh fails.
 * The helpers below make all of that stable and self-consistent, and tied to the actual tool set.
 */

export type CloudMcpAgent = 'dots' | 'duet';

/** Base version of the bridge protocol surface; a fingerprint of the tool set is appended. */
export const CLOUD_MCP_BASE_VERSION = '1.0.1';

/**
 * Streamable-HTTP protocol revisions this server actually implements (initialize-based).
 * 2026-07-28 (stateless, no initialize) is deliberately NOT listed, so discovering clients keep
 * using the initialize + tools/list flow that this server supports.
 */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

/** Freshness hint for cacheable results (tools/list, server/discover): MCP caching `ttlMs`. */
export const CLOUD_MCP_CACHE_TTL_MS = 60_000;

/** Results depend on the authorization context (per-user instructions), so never share caches. */
export const CLOUD_MCP_CACHE_SCOPE = 'private' as const;

/**
 * SHA-256 of earlier built-in default prompts (normalized: LF line endings, trimmed).
 * A saved prompt equal to one of these was never customized by the user, so the current default
 * replaces it. Duet: the pre-PR #1 default (also the stale Settings UI copy). Dots: an old UI default.
 */
export const LEGACY_DEFAULT_PROMPT_SHA256: Record<CloudMcpAgent, readonly string[]> = {
  duet: ['ec64e15cc34df6d2a33300f369337701281d32817d4c1d94272854ec50f463fe'],
  dots: ['44c9b64ab7be2b608f92d6ec4b36f59e776a14dcbd2296778b737f0c039b6bbb'],
};

interface ToolDef {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

function normalizePrompt(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

export function defaultPromptFor(agent: CloudMcpAgent): string {
  return agent === 'duet' ? DEFAULT_DUET_SYSTEM_PROMPT : DEFAULT_DOTS_SYSTEM_PROMPT;
}

export function isLegacyDefaultPrompt(agent: CloudMcpAgent, text: string | undefined | null): boolean {
  if (typeof text !== 'string' || !text.trim()) return false;
  const digest = crypto.createHash('sha256').update(normalizePrompt(text), 'utf8').digest('hex');
  return LEGACY_DEFAULT_PROMPT_SHA256[agent].includes(digest);
}

/** Saved prompt, unless it is missing/blank or an untouched earlier default: then the current default. */
export function resolveCloudPrompt(agent: CloudMcpAgent, saved: string | undefined | null): string {
  if (typeof saved !== 'string' || !saved.trim() || isLegacyDefaultPrompt(agent, saved)) {
    return defaultPromptFor(agent).trim();
  }
  return saved.trim();
}

/**
 * Append the authoritative tool list when the prompt does not mention every tool, so a customized
 * (or older) prompt can never tell the client that it only has a subset of the tools.
 */
export function withToolCatalogue(prompt: string, tools: readonly ToolDef[]): string {
  const missing = tools.filter((t) => !prompt.includes(t.name));
  if (missing.length === 0) return prompt;
  const names = tools.map((t) => `\`${t.name}\``).join(', ');
  const catalogue = [
    `=== ИНСТРУМЕНТЫ СЕРВЕРА (актуальный полный список: ${tools.length}) ===`,
    names,
    'Этот MCP-сервер всегда отдаёт все эти инструменты. Если какого-то не видно, обнови список (tools/list) — не считай, что он пропал.',
  ].join('\n');
  return prompt ? `${prompt}\n\n${catalogue}` : catalogue;
}

export function buildCloudInstructions(
  agent: CloudMcpAgent,
  savedPrompt: string | undefined | null,
  tools: readonly ToolDef[]
): string {
  return withToolCatalogue(resolveCloudPrompt(agent, savedPrompt), tools);
}

/** Deterministic short hash of the exact tool definitions (names, descriptions, schemas). */
export function toolsFingerprint(tools: readonly ToolDef[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(tools), 'utf8').digest('hex').slice(0, 12);
}

export function buildServerInfo(agent: CloudMcpAgent, tools: readonly ToolDef[]) {
  return {
    name: agent === 'duet' ? 'agent-command-center-duet' : 'agent-command-center',
    // Changes whenever the tool set changes, so clients that key caches on serverInfo refresh.
    version: `${CLOUD_MCP_BASE_VERSION}+tools.${toolsFingerprint(tools)}`,
  };
}

/** Same object for initialize and server/discover. */
export function buildServerCapabilities() {
  return {
    tools: { listChanged: false },
    events: {},
  };
}

/** Process-wide id: every app start gets a new one, so pre-restart session ids never match. */
const BOOT_ID = crypto.randomBytes(4).toString('hex');

/** Unique, unguessable Mcp-Session-Id minted on each initialize. */
export function newMcpSessionId(agent: CloudMcpAgent): string {
  return `acc-${agent}-${BOOT_ID}-${crypto.randomBytes(12).toString('hex')}`;
}

/** MCP `server/discover` result (2026-07-28 draft shape) describing this initialize-based server. */
export function buildDiscoverResult(agent: CloudMcpAgent, instructions: string, tools: readonly ToolDef[]) {
  const serverInfo = buildServerInfo(agent, tools);
  return {
    resultType: 'complete' as const,
    supportedVersions: [...MCP_SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: buildServerCapabilities(),
    serverInfo,
    _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
    ...(instructions ? { instructions } : {}),
    ttlMs: CLOUD_MCP_CACHE_TTL_MS,
    cacheScope: CLOUD_MCP_CACHE_SCOPE,
  };
}

/** tools/list result: the full static list plus MCP caching hints. */
export function buildToolsListResult(tools: readonly ToolDef[]) {
  return {
    tools,
    resultType: 'complete' as const,
    ttlMs: CLOUD_MCP_CACHE_TTL_MS,
    cacheScope: CLOUD_MCP_CACHE_SCOPE,
  };
}
