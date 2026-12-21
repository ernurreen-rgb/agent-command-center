import crypto from 'node:crypto';
import { DEFAULT_DOTS_SYSTEM_PROMPT, DEFAULT_DUET_SYSTEM_PROMPT } from './cloudPrompts';

/**
 * Protocol metadata for the cloud MCP endpoints (/mcp for OpenAI Dots, /mcp/duet for Claude Duet).
 *
 * The tool set itself is static (see getMcpToolsForAgent in dotsBridge.ts). What used to vary was
 * everything a client uses to decide whether its cached tool list is still valid:
 *  - `instructions` came from a saved copy of the pre-PR #1 prompt that only named the old 8 tools;
 *  - every client and every app build got the same `Mcp-Session-Id: acc-duet-session`;
 *  - `serverInfo.version` was a constant '1.0.1' before and after new tools were added.
 * The helpers below make all of that stable and self-consistent, and tied to the actual tool set.
 *
 * Protocol era. This is an initialize-based (2025-11-25 and earlier) server. Current Claude and OpenAI
 * clients first probe with the MCP 2026-07-28 `server/discover` (header `MCP-Protocol-Version: 2026-07-28`).
 * Answering that probe with a successful DiscoverResult whose `supportedVersions` omits 2026-07-28 is
 * self-contradictory (only a 2026-07-28 server implements server/discover), and the OpenAI client
 * (Dots) rejects it with "MCP server/discover response was inconsistent" and never falls back to
 * initialize. So a request that declares a revision this server does not implement gets exactly what
 * the reference TypeScript SDK's legacy servers send (HTTP 400, JSON-RPC -32000, id null). Per the
 * 2026-07-28 Streamable HTTP transport, a 400 whose body is not a modern -32022 error means
 * "legacy server": clients fall back to initialize + tools/list, which both Dots and Duet already use.
 */

export type CloudMcpAgent = 'dots' | 'duet';

/** Base version of the bridge protocol surface; a fingerprint of the tool set is appended. */
export const CLOUD_MCP_BASE_VERSION = '1.0.1';

/**
 * Protocol revisions this server implements, newest first: the initialize-based ones, the same list
 * the reference TypeScript SDK accepts. 2026-07-28 (stateless: server/discover, no initialize) is
 * deliberately NOT listed, so clients keep using the initialize + tools/list flow.
 */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
] as const;

/** JSON-RPC code the reference SDK uses for transport-level "Bad Request" errors (not the modern -32022). */
export const MCP_LEGACY_BAD_REQUEST_CODE = -32000;

export function isSupportedProtocolVersion(version: string): boolean {
  return (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

/**
 * initialize version negotiation (2025-11-25 lifecycle): the client's version if supported,
 * otherwise our latest. It used to echo any string, so a client asking for 2026-07-28 was told it
 * got 2026-07-28 while server/discover said the server does not support it.
 */
export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === 'string' && isSupportedProtocolVersion(requested)
    ? requested
    : MCP_SUPPORTED_PROTOCOL_VERSIONS[0];
}

/**
 * Protocol version a (non-initialize) request declares: the MCP-Protocol-Version header, else the
 * 2026-07-28 per-request `_meta["io.modelcontextprotocol/protocolVersion"]`. Undefined when neither
 * is present (older clients omit the header; that means the negotiated/default version).
 */
export function requestedProtocolVersion(
  header: string | string[] | undefined,
  params: unknown
): string | undefined {
  const fromHeader = (Array.isArray(header) ? header[0] : header)?.trim();
  if (fromHeader) return fromHeader;
  const meta =
    params && typeof params === 'object' ? (params as { _meta?: unknown })._meta : undefined;
  const fromMeta =
    meta && typeof meta === 'object'
      ? (meta as Record<string, unknown>)['io.modelcontextprotocol/protocolVersion']
      : undefined;
  return typeof fromMeta === 'string' && fromMeta.trim() ? fromMeta.trim() : undefined;
}

/**
 * HTTP response for a request that declares a revision this server does not implement, e.g. the
 * 2026-07-28 `server/discover` probe. Byte-for-byte the shape of the reference TypeScript SDK legacy
 * server (`validateProtocolVersion`): 400 + JSON-RPC -32000 + id null, which 2026-07-28 clients treat
 * as "legacy server, fall back to initialize".
 */
export function buildUnsupportedProtocolVersionResponse(requested: string) {
  return {
    status: 400 as const,
    body: {
      jsonrpc: '2.0' as const,
      error: {
        code: MCP_LEGACY_BAD_REQUEST_CODE,
        message: `Bad Request: Unsupported protocol version: ${requested} (supported versions: ${MCP_SUPPORTED_PROTOCOL_VERSIONS.join(', ')})`,
      },
      id: null,
    },
  };
}

/** Freshness hint for cacheable results (tools/list): MCP caching `ttlMs`. */
export const CLOUD_MCP_CACHE_TTL_MS = 60_000;

/** Results depend on the authorization context (per-user instructions), so never share caches. */
export const CLOUD_MCP_CACHE_SCOPE = 'private' as const;

/**
 * SHA-256 of earlier built-in default prompts (normalized: LF line endings, trimmed).
 * A saved prompt equal to one of these was never customized by the user, so the current default
 * replaces it. Duet includes the PR #6 default without the standalone Dots handoff. Dots: an old UI default.
 */
export const LEGACY_DEFAULT_PROMPT_SHA256: Record<CloudMcpAgent, readonly string[]> = {
  // Prior defaults from both release lines, including the two pre-merge prompts.
  duet: [
    '2cf27aa4035373c10d1decdaffa4c4f88713c412cbf92b3108cf57fd074db550',
    '0059cbbf4b03c7e33cc8a4e6d4d326096e7b9a8653af169dda5e75dd6aba574f',
    'b2a8bd96dfe394c89a851029f45ad35151ea40197101fbd686094d78c52ec590',
    '3c924851f168a08bf46a8290dced25e937ab8965d1e768cef936a415f74ff2fe',
    'ec64e15cc34df6d2a33300f369337701281d32817d4c1d94272854ec50f463fe',
    'bfca3069bda10a6341f72f85c606ed3f60cbf9270472d82f55e5212af61af3ea',
    '23cff8f106f232ec33edd53019a8bb7b580858a40f5ad98666dbbcc51be50aaf',
    'a29552732e2c98c25a714df8d6accf3d5d568e01ada44e936d6b82983e2b1a33',
    '02be94f85a144ec66f8cf75f7b0a24df573c9f9c84960e30a6fd87516a9fb141',
  ],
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

/** initialize capabilities (identical for every session and both endpoints). */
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

/** tools/list result: the full static list plus MCP caching hints. */
export function buildToolsListResult(tools: readonly ToolDef[]) {
  return {
    tools,
    resultType: 'complete' as const,
    ttlMs: CLOUD_MCP_CACHE_TTL_MS,
    cacheScope: CLOUD_MCP_CACHE_SCOPE,
  };
}
