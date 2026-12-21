import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DOTS_SYSTEM_PROMPT,
  DEFAULT_DUET_SYSTEM_PROMPT,
  DotsBridgeServer,
  getMcpToolsForAgent,
  type DotsBridgeCallbacks,
} from '../electron/orchestrator/dotsBridge';
import {
  CLOUD_MCP_CACHE_SCOPE,
  CLOUD_MCP_CACHE_TTL_MS,
  isLegacyDefaultPrompt,
  resolveCloudPrompt,
  withToolCatalogue,
} from '../electron/orchestrator/cloudMcp';
import { CLOUD_CONTROL_TOOLS } from '../electron/orchestrator/remoteControl';
import { StateStore } from '../electron/orchestrator/store';
import type { DotsBridgeSettings } from '../electron/orchestrator/types';

/** The exact pre-PR #1 default Duet prompt: what installs from before PR #1 still have saved. */
// Normalized to LF so the test does not depend on how git checked the fixture out (core.autocrlf).
const LEGACY_DUET_PROMPT = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'legacy-duet-system-prompt.txt'), 'utf8')
  .replace(/\r\n/g, '\n');

// Verbatim built-in prompt from main after PR #6, before the standalone handoff.
const PR6_DUET_PROMPT = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'pr6-duet-system-prompt.txt'), 'utf8')
  .replace(/\r\n/g, '\n').trim();

const BASE_TOOLS = [
  'get_connection_status',
  'get_pending_tasks',
  'report_task_progress',
  'reply_to_task',
  'delegate_to_local_agent',
  'send_report',
  'get_team_status',
  'get_project_diff',
];
const ALL_TOOLS = [...BASE_TOOLS, 'get_pr_status', 'merge_queue_enqueue', 'merge_queue_list', 'merge_queue_remove', ...CLOUD_CONTROL_TOOLS];

function settingsWith(overrides: Partial<DotsBridgeSettings> = {}): DotsBridgeSettings {
  return {
    enabled: true,
    port: 0,
    requireOAuth: true,
    publicUrl: '',
    ngrokDomain: '',
    systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
    duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
    ...overrides,
  };
}

function callbacks(withCloudControl = true): DotsBridgeCallbacks {
  return {
    onStatusChanged: () => {},
    onGetTeamStatus: async () => ({}),
    onGetProjectDiff: async () => ({}),
    onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: '' }),
    onSendReport: async () => ({ ok: true, reportId: 'r' }),
    ...(withCloudControl ? { onCloudControl: async () => ({ ok: true }) } : {}),
  };
}

describe('Duet /mcp/duet tool list is stable', () => {
  let tmpDir: string;
  let bridge: DotsBridgeServer;
  let baseUrl: string;
  let apiKey: string;

  const start = async (overrides: Partial<DotsBridgeSettings> = {}, withCloudControl = true) => {
    bridge = new DotsBridgeServer(tmpDir, settingsWith(overrides), callbacks(withCloudControl));
    const port = await bridge.startServer(0);
    baseUrl = `http://127.0.0.1:${port}`;
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-duet-stable-'));
    await start();
    apiKey = bridge.generateDuetApiKey();
  });

  afterEach(() => {
    bridge.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const rpc = async (
    method: string,
    params: Record<string, unknown> = {},
    opts: { auth?: 'bearer' | 'x-api-key' | 'none'; sessionId?: string; key?: string } = {}
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const key = opts.key ?? apiKey;
    if ((opts.auth ?? 'bearer') === 'bearer') headers.Authorization = `Bearer ${key}`;
    if (opts.auth === 'x-api-key') headers['X-API-Key'] = key;
    if (opts.sessionId) headers['Mcp-Session-Id'] = opts.sessionId;
    const res = await fetch(`${baseUrl}/mcp/duet`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return {
      status: res.status,
      sessionId: res.headers.get('mcp-session-id'),
      json: (await res.json()) as Record<string, any>,
    };
  };

  const initialize = (opts: { sessionId?: string } = {}) =>
    rpc(
      'initialize',
      { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      opts
    );

  it('returns the identical full tool set across repeated calls, sessions, auth styles and restarts', async () => {
    const seen: string[] = [];
    const record = async (opts: Parameters<typeof rpc>[2]) => {
      const res = await rpc('tools/list', {}, opts);
      expect(res.status).toBe(200);
      seen.push(JSON.stringify(res.json.result.tools));
      return res;
    };

    // Several independent client sessions, each initializing and listing repeatedly.
    const sessions: string[] = [];
    for (let i = 0; i < 3; i++) {
      const init = await initialize();
      expect(init.status).toBe(200);
      sessions.push(String(init.sessionId));
      for (let j = 0; j < 3; j++) await record({ sessionId: init.sessionId! });
    }
    // No session header, the constant id older builds handed out, an unknown id, X-API-Key auth.
    await record({});
    await record({ sessionId: 'acc-duet-session' });
    await record({ sessionId: 'acc-duet-unknown-0000' });
    const last = await record({ auth: 'x-api-key' });

    // 8 base tools + the Duet-only PR reader + 13 cloud-control tools.
    const names = (last.json.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual(ALL_TOOLS);
    expect(new Set(names).size).toBe(25);
    expect(new Set(seen).size).toBe(1);
    expect(last.json.result).toMatchObject({
      resultType: 'complete',
      ttlMs: CLOUD_MCP_CACHE_TTL_MS,
      cacheScope: CLOUD_MCP_CACHE_SCOPE,
    });

    // Unique session id per initialize (it used to be 'acc-duet-session' for everyone).
    expect(new Set(sessions).size).toBe(3);
    for (const s of sessions) {
      expect(s).toMatch(/^acc-duet-[0-9a-f]{8}-[0-9a-f]{24}$/);
    }
    // Other requests echo the client's id and never mint the old constant.
    expect((await rpc('tools/list', {}, { sessionId: sessions[0] })).sessionId).toBe(sessions[0]);
    expect((await rpc('tools/list', {})).sessionId).toBeNull();

    // App restart with the same data dir (and even without the cloud-control callback wired):
    // the list must not change.
    const beforeRestart = seen[0];
    const serverInfoBefore = (await initialize()).json.result.serverInfo;
    bridge.shutdown();
    await start({}, false);
    const after = await rpc('tools/list', {});
    expect(after.status).toBe(200);
    expect(JSON.stringify(after.json.result.tools)).toBe(beforeRestart);
    expect((await initialize()).json.result.serverInfo).toEqual(serverInfoBefore);
  });

  it('serverInfo is identical for every session and carries a fingerprint of the tool set', async () => {
    const a = await initialize();
    const b = await initialize({ sessionId: 'acc-duet-session' });
    expect(a.json.result.serverInfo).toEqual(b.json.result.serverInfo);
    expect(a.json.result.serverInfo.name).toBe('agent-command-center-duet');
    expect(a.json.result.serverInfo.version).toMatch(/^1\.0\.1\+tools\.[0-9a-f]{12}$/);
    expect(a.json.result.capabilities).toEqual({ tools: { listChanged: false }, events: {} });
    expect(a.json.result.protocolVersion).toBe('2025-11-25');
  });

  // server/discover (MCP 2026-07-28 probe) is covered for both endpoints in
  // mcpDiscoverConsistency.test.ts: answered as a legacy server (400 / -32000) so clients fall back
  // to initialize + tools/list, instead of a DiscoverResult that contradicted the probe's version.

  it('instructions name every tool, even when the saved prompt is the pre-PR #1 default or custom', async () => {
    const instructionsFor = async (duetSystemPrompt: string | undefined) => {
      bridge.shutdown();
      await start({ duetSystemPrompt });
      const init = await initialize();
      const status = await rpc('tools/call', { name: 'get_connection_status', arguments: {} });
      const statusPayload = JSON.parse(status.json.result.content[0].text);
      expect(statusPayload.system_instructions).toBe(init.json.result.instructions);
      return String(init.json.result.instructions);
    };

    // An untouched saved default upgrades to the combined Duet catalogue.
    const legacy = await instructionsFor(LEGACY_DUET_PROMPT);
    expect(legacy).toBe(DEFAULT_DUET_SYSTEM_PROMPT.trim());
    // Same with Windows line endings, as it can come back from the settings file.
    expect(await instructionsFor(LEGACY_DUET_PROMPT.replace(/\n/g, '\r\n'))).toBe(DEFAULT_DUET_SYSTEM_PROMPT.trim());
    // Missing prompt -> current default.
    expect(await instructionsFor(undefined)).toBe(DEFAULT_DUET_SYSTEM_PROMPT.trim());
    // Customized prompt is kept, and the authoritative tool list is appended.
    const custom = await instructionsFor('Мой собственный промпт для Duet.');
    expect(custom.startsWith('Мой собственный промпт для Duet.')).toBe(true);

    for (const text of [legacy, custom]) {
      for (const name of ALL_TOOLS) expect(text).toContain(name);
    }
  });
});

describe('cloud MCP prompt helpers', () => {
  it('recognizes only untouched earlier defaults as legacy', () => {
    expect(isLegacyDefaultPrompt('duet', LEGACY_DUET_PROMPT)).toBe(true);
    expect(isLegacyDefaultPrompt('duet', `${LEGACY_DUET_PROMPT}\nМоя правка.`)).toBe(false);
    expect(isLegacyDefaultPrompt('duet', DEFAULT_DUET_SYSTEM_PROMPT)).toBe(false);
    expect(isLegacyDefaultPrompt('dots', LEGACY_DUET_PROMPT)).toBe(false);
    expect(resolveCloudPrompt('duet', '   ')).toBe(DEFAULT_DUET_SYSTEM_PROMPT.trim());
  });

  it('the current default prompts already name every tool of their endpoint, or get the catalogue', () => {
    const duetTools = getMcpToolsForAgent('duet');
    expect(withToolCatalogue(DEFAULT_DUET_SYSTEM_PROMPT, duetTools)).toBe(DEFAULT_DUET_SYSTEM_PROMPT);
    const dotsInstructions = withToolCatalogue(DEFAULT_DOTS_SYSTEM_PROMPT, getMcpToolsForAgent('dots'));
    expect(dotsInstructions).not.toContain('get_pr_status');
    for (const name of [...BASE_TOOLS, ...CLOUD_CONTROL_TOOLS]) expect(dotsInstructions).toContain(name);
  });

  it('Settings UI has no inline copy of the prompts (single shared source)', () => {
    const ui = fs.readFileSync(path.join(__dirname, '..', 'src', 'components', 'SettingsModal.tsx'), 'utf8');
    expect(ui).toContain("from '../../electron/orchestrator/cloudPrompts'");
    expect(ui).not.toContain('Ты — Claude Duet');
    expect(ui).not.toContain('Ты — диспетчер');
  });
});

describe('StateStore upgrades an untouched pre-PR #1 Duet prompt', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-store-prompt-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeState = (dotsBridge: Partial<DotsBridgeSettings>) => {
    fs.writeFileSync(
      path.join(tmpDir, 'command-center-state.json'),
      JSON.stringify({ version: 1, settings: { dotsBridge }, missions: [] }),
      'utf8'
    );
  };

  it('replaces the legacy default and keeps custom prompts', () => {
    writeState({ enabled: true, duetSystemPrompt: LEGACY_DUET_PROMPT, systemPrompt: 'Custom Dots prompt' });
    const settings = new StateStore(tmpDir).getSettings();
    expect(settings.dotsBridge.duetSystemPrompt).toBe(DEFAULT_DUET_SYSTEM_PROMPT);
    expect(settings.dotsBridge.systemPrompt).toBe('Custom Dots prompt');
    expect(settings.dotsBridge.enabled).toBe(true);
  });

  it('recognizes and migrates the exact PR #6 Duet default, including CRLF', () => {
    const saved = PR6_DUET_PROMPT.replace(/\n/g, '\r\n');
    expect(isLegacyDefaultPrompt('duet', saved)).toBe(true);
    expect(resolveCloudPrompt('duet', saved)).toBe(DEFAULT_DUET_SYSTEM_PROMPT.trim());
    writeState({duetSystemPrompt:saved});
    expect(new StateStore(tmpDir).getSettings().dotsBridge.duetSystemPrompt).toBe(DEFAULT_DUET_SYSTEM_PROMPT);
  });

  it('does not migrate a customized PR #6 Duet prompt', () => {
    const saved = PR6_DUET_PROMPT + '\nCustom instruction.';
    expect(isLegacyDefaultPrompt('duet', saved)).toBe(false);
    expect(resolveCloudPrompt('duet', saved)).toBe(saved);
    writeState({duetSystemPrompt:saved});
    expect(new StateStore(tmpDir).getSettings().dotsBridge.duetSystemPrompt).toBe(saved);
  });

  it('keeps a customized Duet prompt untouched', () => {
    writeState({ duetSystemPrompt: `${LEGACY_DUET_PROMPT}\nДоп. правило пользователя.` });
    const settings = new StateStore(tmpDir).getSettings();
    expect(settings.dotsBridge.duetSystemPrompt).toBe(`${LEGACY_DUET_PROMPT}\nДоп. правило пользователя.`);
  });
});
