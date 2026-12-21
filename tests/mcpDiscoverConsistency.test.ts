import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cloudTaskProjectFields,
  DEFAULT_DOTS_SYSTEM_PROMPT,
  DEFAULT_DUET_SYSTEM_PROMPT,
  DotsBridgeServer,
  projectNameFromPath,
  type CloudBridgeAgent,
  type DotsBridgeCallbacks,
} from '../electron/orchestrator/dotsBridge';
import {
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
  requestedProtocolVersion,
} from '../electron/orchestrator/cloudMcp';
import { CLOUD_CONTROL_TOOLS } from '../electron/orchestrator/remoteControl';

/**
 * Regression test for "MCP server/discover response was inconsistent" (OpenAI Dots could not call
 * get_pending_tasks). The bridge answered the MCP 2026-07-28 `server/discover` probe with a
 * successful DiscoverResult whose supportedVersions did not contain 2026-07-28 — the version the probe
 * was sent with — so the OpenAI client rejected the server and never fell back to initialize.
 * An initialize-based server must instead answer like the reference SDK's legacy servers
 * (HTTP 400 + JSON-RPC -32000), after which the client uses initialize + tools/list.
 *
 * The probe bodies below are the exact requests both clients sent (from the ngrok inspector),
 * minus auth/trace headers.
 */
const OPENAI_DOTS_PROBE = {
  jsonrpc: '2.0',
  id: 'openai-mcp-discover',
  method: 'server/discover',
  params: {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'openai-mcp', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {
        experimental: { 'openai/visibility': { enabled: true } },
        elicitation: {},
        extensions: { 'openai/elicitation': { userVerification: {} } },
      },
    },
  },
};

const CLAUDE_DUET_PROBE = {
  id: 'server-discover-probe-1',
  jsonrpc: '2.0',
  method: 'server/discover',
  params: {
    _meta: {
      'io.modelcontextprotocol/clientCapabilities': {
        elicitation: { form: {}, url: {} },
        extensions: { 'io.modelcontextprotocol/tasks': {} },
        roots: { listChanged: true },
      },
      'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.354' },
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    },
  },
};

const PROBE_HEADERS = { 'Mcp-Method': 'server/discover', 'Mcp-Protocol-Version': '2026-07-28' };

const ALL_TOOL_COUNT = 8 + CLOUD_CONTROL_TOOLS.length;

const ACC_REPO = 'E:\\AgentCommandCenter';
const ACC_WORKTREE = 'C:\\Users\\u\\.agent-command-center\\worktrees\\AgentCommandCenter-cf36c9\\mission-me91ed10';

function callbacks(): DotsBridgeCallbacks {
  return {
    onStatusChanged: () => {},
    onGetTeamStatus: async () => ({}),
    onGetProjectDiff: async () => ({}),
    onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: '' }),
    onSendReport: async () => ({ ok: true, reportId: 'r' }),
    onCloudControl: async () => ({ ok: true }),
  };
}

const ENDPOINTS: Array<{ agent: CloudBridgeAgent; path: string; probe: Record<string, unknown> }> = [
  { agent: 'dots', path: '/mcp', probe: OPENAI_DOTS_PROBE },
  { agent: 'duet', path: '/mcp/duet', probe: CLAUDE_DUET_PROBE },
];

describe.each(ENDPOINTS)('$path: server/discover is consistent with initialize and tools/list', ({ agent, path: mcpPath, probe }) => {
  let tmpDir: string;
  let bridge: DotsBridgeServer;
  let baseUrl: string;
  let apiKey = '';

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `acc-discover-${agent}-`));
    bridge = new DotsBridgeServer(
      tmpDir,
      {
        enabled: true,
        port: 0,
        // Dots auth is the OAuth flow (covered in dotsBridge.test.ts); local-only bridge here.
        // Duet keeps auth on and uses its API key, so the 401 ordering is covered too.
        requireOAuth: agent === 'duet',
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
        duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
      },
      callbacks()
    );
    baseUrl = `http://127.0.0.1:${await bridge.startServer(0)}`;
    apiKey = agent === 'duet' ? bridge.generateDuetApiKey() : '';
  });

  afterEach(() => {
    bridge.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const post = async (
    body: Record<string, unknown>,
    opts: { headers?: Record<string, string>; sessionId?: string; auth?: boolean } = {}
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(opts.headers ?? {}),
    };
    if (apiKey && opts.auth !== false) headers.Authorization = `Bearer ${apiKey}`;
    if (opts.sessionId) headers['Mcp-Session-Id'] = opts.sessionId;
    const res = await fetch(`${baseUrl}${mcpPath}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await res.text();
    return {
      status: res.status,
      sessionId: res.headers.get('mcp-session-id'),
      json: (text ? JSON.parse(text) : null) as Record<string, any> | null,
    };
  };

  const rpc = (method: string, params: Record<string, unknown>, opts: Parameters<typeof post>[1] = {}) =>
    post({ jsonrpc: '2.0', id: 1, method, params }, opts);

  it('answers the 2026-07-28 probe as a legacy server, then the initialize flow reaches get_pending_tasks', async () => {
    // 1. The real probe: no successful (and self-contradictory) DiscoverResult any more.
    const disc = await post(probe, { headers: PROBE_HEADERS });
    expect(disc.status).toBe(400);
    expect(disc.json).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32000,
        message: `Bad Request: Unsupported protocol version: 2026-07-28 (supported versions: ${MCP_SUPPORTED_PROTOCOL_VERSIONS.join(', ')})`,
      },
    });
    expect(disc.json).not.toHaveProperty('result');
    expect(disc.sessionId).toBeNull();
    // Not the modern UnsupportedProtocolVersionError (-32022), which would tell the client to retry
    // in a modern revision instead of falling back to initialize.
    expect(disc.json!.error.code).not.toBe(-32022);

    // 2. Fallback: initialize negotiates an initialize-era version and mints a session.
    const init = await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: agent === 'dots' ? 'openai-mcp' : 'claude-code', version: '1' },
    });
    expect(init.status).toBe(200);
    expect(init.json!.result.protocolVersion).toBe('2025-11-25');
    expect(MCP_SUPPORTED_PROTOCOL_VERSIONS).toContain(init.json!.result.protocolVersion);
    expect(MCP_SUPPORTED_PROTOCOL_VERSIONS).not.toContain('2026-07-28');
    expect(init.json!.result.serverInfo.name).toBe(
      agent === 'duet' ? 'agent-command-center-duet' : 'agent-command-center'
    );
    expect(typeof init.json!.result.instructions).toBe('string');
    const sessionId = init.sessionId!;
    expect(sessionId).toMatch(new RegExp(`^acc-${agent}-`));

    const v = { 'Mcp-Protocol-Version': init.json!.result.protocolVersion as string };
    const notified = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { headers: v, sessionId });
    expect(notified.status).toBe(202);

    // 3. tools/list in the negotiated version: the full static tool set.
    const list = await rpc('tools/list', {}, { headers: v, sessionId });
    expect(list.status).toBe(200);
    const names = (list.json!.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain('get_pending_tasks');
    expect(names.filter(n=>n.startsWith('merge_queue_'))).toEqual(agent==='duet' ? ['merge_queue_enqueue','merge_queue_list','merge_queue_remove'] : []);
    expect(names).toHaveLength(ALL_TOOL_COUNT + (agent === 'duet' ? 4 : 0));

    // 4. get_pending_tasks: the task names the mission's repo as its project, not the worktree.
    const dispatched = bridge.dispatchTask({
      targetAgent: agent,
      missionId: 'm_acc',
      from: 'antigravity',
      title: 'Implement pipeline mode in ACC',
      prompt: 'do it',
      projectPath: ACC_REPO,
      workspacePath: ACC_WORKTREE,
    });
    try {
      const call = await rpc('tools/call', { name: 'get_pending_tasks', arguments: {} }, { headers: v, sessionId });
      expect(call.status).toBe(200);
      const payload = JSON.parse(call.json!.result.content[0].text);
      expect(payload.ok).toBe(true);
      expect(payload.tasks).toHaveLength(1);
      expect(payload.tasks[0]).toMatchObject({
        task_id: dispatched.taskId,
        mission_id: 'm_acc',
        project_path: ACC_REPO,
        project_name: 'AgentCommandCenter',
        workspace_path: ACC_WORKTREE,
      });
    } finally {
      dispatched.abort();
    }
  });

  it('never claims a protocol version that it rejects elsewhere', async () => {
    // initialize negotiates; it no longer echoes 2026-07-28 (which discover/tools reject) or junk.
    for (const [asked, expected] of [
      ['2026-07-28', '2025-11-25'],
      ['2099-01-01', '2025-11-25'],
      [undefined, '2025-11-25'],
      ['2025-06-18', '2025-06-18'],
      ['2025-03-26', '2025-03-26'],
    ] as const) {
      const init = await rpc('initialize', { ...(asked ? { protocolVersion: asked } : {}), capabilities: {} });
      expect(init.status).toBe(200);
      expect(init.json!.result.protocolVersion).toBe(expected);
    }

    // Every version initialize can negotiate is accepted on later requests...
    for (const version of MCP_SUPPORTED_PROTOCOL_VERSIONS) {
      const list = await rpc('tools/list', {}, { headers: { 'Mcp-Protocol-Version': version } });
      expect(list.status).toBe(200);
      expect(list.json!.result.tools).toHaveLength(ALL_TOOL_COUNT + (agent === 'duet' ? 4 : 0));
    }
    // ...older clients that omit the header keep working...
    expect((await rpc('tools/list', {})).status).toBe(200);

    // ...and a request in the stateless revision is rejected the same way as the discover probe,
    // whether the version comes in the header or only in the per-request _meta.
    const viaHeader = await rpc('tools/list', {}, { headers: { 'Mcp-Protocol-Version': '2026-07-28' } });
    expect(viaHeader.status).toBe(400);
    expect(viaHeader.json!.error.code).toBe(-32000);
    const viaMeta = await rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
    expect(viaMeta.status).toBe(400);
    expect(viaMeta.json!.error.code).toBe(-32000);

    // server/discover without a modern version is just an unknown method of the older revisions.
    const legacyDiscover = await rpc('server/discover', {}, { headers: { 'Mcp-Protocol-Version': '2025-11-25' } });
    expect(legacyDiscover.status).toBe(200);
    expect(legacyDiscover.json!.error.code).toBe(-32601);
    expect(legacyDiscover.json).not.toHaveProperty('result');
  });

  if (agent === 'duet') {
    it('still requires auth before anything else (401, not 400, for an unauthenticated probe)', async () => {
      const unauth = await post(probe, { headers: PROBE_HEADERS, auth: false });
      expect(unauth.status).toBe(401);
    });
  }
});

describe('protocol version helpers', () => {
  it('reads the version from the header first, then from the 2026-07-28 _meta', () => {
    expect(requestedProtocolVersion('2026-07-28', {})).toBe('2026-07-28');
    expect(requestedProtocolVersion(['2025-11-25'], { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } })).toBe('2025-11-25');
    expect(requestedProtocolVersion(undefined, { _meta: { 'io.modelcontextprotocol/protocolVersion': ' 2026-07-28 ' } })).toBe('2026-07-28');
    expect(requestedProtocolVersion('  ', undefined)).toBeUndefined();
    expect(requestedProtocolVersion(undefined, { _meta: 'x' })).toBeUndefined();
    expect(requestedProtocolVersion(undefined, null)).toBeUndefined();
  });

  it('negotiates only versions the server implements', () => {
    expect(negotiateProtocolVersion('2025-06-18')).toBe('2025-06-18');
    expect(negotiateProtocolVersion('2026-07-28')).toBe(MCP_SUPPORTED_PROTOCOL_VERSIONS[0]);
    expect(negotiateProtocolVersion(42)).toBe(MCP_SUPPORTED_PROTOCOL_VERSIONS[0]);
  });
});

describe('cloud task project fields', () => {
  it('use the mission repo as the project and keep the worktree as the workspace', () => {
    expect(cloudTaskProjectFields({ projectPath: ACC_REPO, workspacePath: ACC_WORKTREE })).toEqual({
      project_path: ACC_REPO,
      project_name: 'AgentCommandCenter',
      workspace_path: ACC_WORKTREE,
    });
    // No worktree (workspace mode "project"): the workspace is the project itself.
    expect(cloudTaskProjectFields({ projectPath: ACC_REPO, workspacePath: '' })).toMatchObject({
      workspace_path: ACC_REPO,
    });
  });

  it('derives the project name from Windows and POSIX paths', () => {
    expect(projectNameFromPath('E:\\AgentCommandCenter\\')).toBe('AgentCommandCenter');
    expect(projectNameFromPath('E:/CursorMathbot')).toBe('CursorMathbot');
    expect(projectNameFromPath('/work/qarqyn/')).toBe('qarqyn');
  });
});
