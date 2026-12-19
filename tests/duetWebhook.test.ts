import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runnerMocks = vi.hoisted(() => ({
  runCliAgent: vi.fn(),
}));

vi.mock('../electron/orchestrator/runners', () => ({
  runCliAgent: runnerMocks.runCliAgent,
}));

vi.mock('../electron/orchestrator/cliDetect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../electron/orchestrator/cliDetect')>();
  return {
    ...actual,
    resolveNodeExe: () => process.execPath,
    probeAllAuthQuotas: vi.fn(async () => ({
      claude: { agent: 'claude', checkedAt: new Date().toISOString(), loggedIn: null, quotas: [] },
      codex: { agent: 'codex', checkedAt: new Date().toISOString(), loggedIn: null, quotas: [] },
      antigravity: { agent: 'antigravity', checkedAt: new Date().toISOString(), loggedIn: null, quotas: [] },
      dots: { agent: 'dots', checkedAt: new Date().toISOString(), loggedIn: null, quotas: [] },
      duet: { agent: 'duet', checkedAt: new Date().toISOString(), loggedIn: null, quotas: [] },
    })),
  };
});

import {
  ANTHROPIC_ROUTINE_BETA,
  ANTHROPIC_ROUTINE_VERSION,
  DEFAULT_DOTS_SYSTEM_PROMPT,
  DEFAULT_DUET_SYSTEM_PROMPT,
  DotsBridgeServer,
  buildDuetWakeRequest,
  classifyDuetWebhookResponse,
  isAnthropicRoutineWebhook,
} from '../electron/orchestrator/dotsBridge';
import { OrchestratorEngine } from '../electron/orchestrator/engine';

interface CapturedWebhookCall {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  body: Record<string, unknown>;
}

describe('Anthropic Claude Code Routine /fire webhook', () => {
  let tmpDir: string;
  let mockServer: http.Server;
  let mockPort: number;
  let capturedCalls: CapturedWebhookCall[];
  let nextResponse: { status: number; headers?: Record<string, string>; body: string };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-duet-hook-test-'));
    capturedCalls = [];
    nextResponse = {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ claude_code_session_id: 'session_01test' }),
    };

    mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        capturedCalls.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          rawBody,
          body: parsed,
        });
        res.writeHead(nextResponse.status, {
          'Content-Type': 'application/json',
          ...(nextResponse.headers || {}),
        });
        res.end(nextResponse.body);
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    mockPort = (mockServer.address() as { port: number }).port;
    runnerMocks.runCliAgent.mockReset();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects Anthropic Routine /fire URLs accurately without misclassifying other endpoints', () => {
    expect(isAnthropicRoutineWebhook('https://api.anthropic.com/v1/claude_code/routines/rtn_123/fire')).toBe(true);
    expect(isAnthropicRoutineWebhook('https://api.anthropic.com/v1/code/routines/rtn_123/fire')).toBe(true);
    expect(isAnthropicRoutineWebhook('http://127.0.0.1:9999/v1/claude_code/routines/rtn_123/fire')).toBe(true);
    expect(isAnthropicRoutineWebhook('https://api.anthropic.com/v1/messages')).toBe(false);
    expect(isAnthropicRoutineWebhook('https://hooks.example.com/v1/claude_code/routines/rtn_123/fire')).toBe(false);
    expect(isAnthropicRoutineWebhook('http://127.0.0.1:9999/fire')).toBe(false);
  });

  it('builds strict Anthropic /fire headers and { text }-only payload, normalizing Bearer prefix', () => {
    const req = buildDuetWakeRequest(
      'https://api.anthropic.com/v1/claude_code/routines/rtn_abc/fire',
      'Bearer sk-ant-oat01-secret-token-value\r\n',
      'Mission completed',
      { mission_id: 'm1', extra: 'ignored-at-top-level' }
    );
    expect(req.isAnthropicRoutine).toBe(true);
    expect(req.hasToken).toBe(true);
    expect(req.headers.Authorization).toBe('Bearer sk-ant-oat01-secret-token-value');
    expect(req.headers['anthropic-version']).toBe(ANTHROPIC_ROUTINE_VERSION);
    expect(req.headers['anthropic-beta']).toBe(ANTHROPIC_ROUTINE_BETA);
    const parsed = JSON.parse(req.body) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['text']);
    expect(parsed.text).toBe('Mission completed');
  });

  it('classifies HTTP 429 and Anthropic usage-limit responses as expected rate_limited, not http_error', () => {
    expect(classifyDuetWebhookResponse(200, '{"ok":true}')).toEqual({
      ok: true,
      outcome: 'fired',
      rateLimited: false,
    });
    expect(
      classifyDuetWebhookResponse(
        429,
        '{"type":"error","error":{"type":"rate_limit_error","message":"Claude Code usage limit reached"}}'
      )
    ).toEqual({
      ok: false,
      outcome: 'rate_limited',
      rateLimited: true,
    });
    expect(classifyDuetWebhookResponse(400, '{"type":"error","error":{"type":"invalid_request_error"}}')).toEqual({
      ok: false,
      outcome: 'http_error',
      rateLimited: false,
    });
  });

  it('fires Anthropic Routine /fire with required headers, strict { text } body, and token-safe logging', async () => {
    const secretToken = 'sk-ant-oat01-never-log-this-secret-token-123456';
    const routineUrl = `http://127.0.0.1:${mockPort}/v1/claude_code/routines/rtn_acc_wake/fire`;
    const bridge = new DotsBridgeServer(
      tmpDir,
      {
        enabled: true,
        port: 0,
        requireOAuth: true,
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
        duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
        duetWebhookUrl: routineUrl,
        duetWebhookToken: secretToken,
      },
      {
        onStatusChanged: () => {},
        onGetTeamStatus: async () => ({}),
        onGetProjectDiff: async () => ({}),
        onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: '' }),
        onSendReport: async () => ({ ok: true, reportId: 'r' }),
      }
    );

    try {
      const res = await bridge.fireDuetWake('Миссия завершена (Antigravity)', {
        event: 'mission_completed',
        mission_id: 'm_e91ed10f1276',
        status: 'completed',
        remote_source: 'duet',
        summary: 'Moved Qarqyn MCP into mcp/',
      });
      expect(res.ok).toBe(true);
      expect(res.status).toBe(200);
      expect(res.isAnthropicRoutine).toBe(true);
      expect(capturedCalls).toHaveLength(1);

      const call = capturedCalls[0];
      expect(call.method).toBe('POST');
      expect(call.url).toBe('/v1/claude_code/routines/rtn_acc_wake/fire');
      expect(call.headers.authorization).toBe(`Bearer ${secretToken}`);
      expect(call.headers['anthropic-version']).toBe(ANTHROPIC_ROUTINE_VERSION);
      expect(call.headers['anthropic-beta']).toBe(ANTHROPIC_ROUTINE_BETA);
      expect(call.headers['content-type']).toBe('application/json');
      expect(Object.keys(call.body)).toEqual(['text']);
      const text = String(call.body.text);
      expect(text).toContain('Mission ID: m_e91ed10f1276');
      expect(text).toContain('Mission status: completed');
      expect(text).toContain('Remote source: duet');
      expect(text).toContain('Moved Qarqyn MCP into mcp/');

      const logContent = fs.readFileSync(path.join(tmpDir, 'duet-webhook.log'), 'utf8');
      expect(logContent).not.toContain(secretToken);
      const logEntry = JSON.parse(logContent.trim()) as Record<string, unknown>;
      expect(logEntry).toMatchObject({
        trigger: 'wake',
        outcome: 'fired',
        status: 200,
        anthropicRoutine: true,
        missionId: 'm_e91ed10f1276',
      });
    } finally {
      bridge.shutdown();
    }
  });

  it('sends Anthropic /fire headers and { text }-only payload when delegating a task to Duet', async () => {
    const secretToken = 'sk-ant-oat01-task-secret-token-999999';
    const routineUrl = `http://127.0.0.1:${mockPort}/v1/claude_code/routines/rtn_task/fire`;
    const bridge = new DotsBridgeServer(
      tmpDir,
      {
        enabled: true,
        port: 0,
        requireOAuth: true,
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
        duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
        duetWebhookUrl: routineUrl,
        duetWebhookToken: secretToken,
      },
      {
        onStatusChanged: () => {},
        onGetTeamStatus: async () => ({}),
        onGetProjectDiff: async () => ({}),
        onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: '' }),
        onSendReport: async () => ({ ok: true, reportId: 'r' }),
      }
    );

    try {
      const progressLines: string[] = [];
      const dispatched = bridge.dispatchTask({
        targetAgent: 'duet',
        missionId: 'm_task_1',
        from: 'antigravity',
        title: 'Webhook check',
        prompt: 'Reply via reply_to_task',
        projectPath: 'E:\\AgentCommandCenter',
        onProgress: (line) => progressLines.push(line),
      });
      // Wait for outbound webhook POST to complete
      await vi.waitFor(() => expect(capturedCalls).toHaveLength(1), { timeout: 5000 });
      dispatched.abort();
      await dispatched.promise;

      const call = capturedCalls[0];
      expect(call.headers.authorization).toBe(`Bearer ${secretToken}`);
      expect(call.headers['anthropic-version']).toBe(ANTHROPIC_ROUTINE_VERSION);
      expect(call.headers['anthropic-beta']).toBe(ANTHROPIC_ROUTINE_BETA);
      expect(Object.keys(call.body)).toEqual(['text']);
      expect(String(call.body.text)).toContain('Webhook check');
      expect(String(call.body.text)).toContain('reply_to_task');
      expect(progressLines.some((l) => l.includes('HTTP 200'))).toBe(true);

      const logContent = fs.readFileSync(path.join(tmpDir, 'duet-webhook.log'), 'utf8');
      expect(logContent).not.toContain(secretToken);
      expect(logContent).toContain('"trigger":"task"');
      expect(logContent).toContain('"outcome":"fired"');
    } finally {
      bridge.shutdown();
    }
  });

  it('handles HTTP 429 cleanly as expected rate_limited, logs retry-after without token, and respects cooldown', async () => {
    const secretToken = 'sk-ant-oat01-rate-limit-secret-777777';
    const routineUrl = `http://127.0.0.1:${mockPort}/v1/claude_code/routines/rtn_limit/fire`;
    nextResponse = {
      status: 429,
      headers: { 'Retry-After': '10800' },
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'Claude Code usage limit reached; resets at 08:00 Asia/Almaty',
        },
      }),
    };

    const bridge = new DotsBridgeServer(
      tmpDir,
      {
        enabled: true,
        port: 0,
        requireOAuth: true,
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
        duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
        duetWebhookUrl: routineUrl,
        duetWebhookToken: secretToken,
      },
      {
        onStatusChanged: () => {},
        onGetTeamStatus: async () => ({}),
        onGetProjectDiff: async () => ({}),
        onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: '' }),
        onSendReport: async () => ({ ok: true, reportId: 'r' }),
      }
    );

    try {
      const first = await bridge.fireDuetWake('Mission completed', { mission_id: 'm_limit' });
      expect(first.ok).toBe(false);
      expect(first.status).toBe(429);
      expect(first.rateLimited).toBe(true);
      expect(first.retryAfter).toBe('10800');

      // Cooldown remains active even after resetDuetWakeCooldownIfNotRateLimited when rate-limited
      bridge.resetDuetWakeCooldownIfNotRateLimited();
      const second = await bridge.fireDuetWake('Mission completed again', { mission_id: 'm_limit' });
      expect(second.skipped).toBe('cooldown');
      expect(capturedCalls).toHaveLength(1);

      const logContent = fs.readFileSync(path.join(tmpDir, 'duet-webhook.log'), 'utf8');
      expect(logContent).not.toContain(secretToken);
      const entry = JSON.parse(logContent.trim()) as Record<string, unknown>;
      expect(entry).toMatchObject({
        outcome: 'rate_limited',
        status: 429,
        retryAfter: '10800',
        missionId: 'm_limit',
      });
    } finally {
      bridge.shutdown();
    }
  });

  it('does not lock out cooldown after a 400/500 HTTP error and skips unauthenticated Anthropic calls', async () => {
    const routineUrl = `http://127.0.0.1:${mockPort}/v1/claude_code/routines/rtn_err/fire`;
    const bridge = new DotsBridgeServer(
      tmpDir,
      {
        enabled: true,
        port: 0,
        requireOAuth: true,
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
        duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
        duetWebhookUrl: routineUrl,
        duetWebhookToken: '',
      },
      {
        onStatusChanged: () => {},
        onGetTeamStatus: async () => ({}),
        onGetProjectDiff: async () => ({}),
        onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: '' }),
        onSendReport: async () => ({ ok: true, reportId: 'r' }),
      },
      { backoffMs: [0, 0] }
    );

    try {
      const noTok = await bridge.fireDuetWake('No token check', { mission_id: 'm_err' });
      expect(noTok.ok).toBe(false);
      expect(noTok.skipped).toBe('missing webhook token');
      expect(capturedCalls).toHaveLength(0);

      await bridge.applySettings({
        enabled: false,
        port: 0,
        requireOAuth: true,
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
        duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
        duetWebhookUrl: routineUrl,
        duetWebhookToken: 'tok_valid',
      });

      nextResponse = { status: 500, body: '{"error":"internal"}' };
      const errRes = await bridge.fireDuetWake('First attempt', { mission_id: 'm_err' });
      expect(errRes.ok).toBe(false);
      expect(errRes.status).toBe(500);
      expect(errRes.rateLimited).toBeUndefined();

      // Next wake should NOT be suppressed by cooldown after a 500 error
      nextResponse = { status: 200, body: '{"ok":true}' };
      const retryRes = await bridge.fireDuetWake('Second attempt', { mission_id: 'm_err' });
      expect(retryRes.ok).toBe(true);
      expect(retryRes.status).toBe(200);
      expect(capturedCalls).toHaveLength(4);
    } finally {
      bridge.shutdown();
    }
  });

  it('wakes Claude Duet AFTER a remote_source="duet" directive completes (even when send_report was called mid-turn)', async () => {
    const routineUrl = `http://127.0.0.1:${mockPort}/v1/claude_code/routines/rtn_engine/fire`;
    const secretToken = 'sk-ant-oat01-engine-test-token-555555';
    const engine = new OrchestratorEngine(tmpDir, process.cwd(), {
      onSnapshotChanged: () => {},
      onStreamEvent: () => {},
      onNotify: () => {},
    });

    try {
      engine.updateSettings({
        projectPath: tmpDir,
        chiefAgent: 'antigravity',
        workspaceMode: 'direct',
        dotsBridge: {
          enabled: false,
          port: 0,
          requireOAuth: true,
          publicUrl: '',
          ngrokDomain: '',
          systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
          duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
          duetWebhookUrl: routineUrl,
          duetWebhookToken: secretToken,
        },
        remoteControl: {
          paused: false,
          requireDesktopConfirm: false,
          maxPreset: 'autonomous',
          wakeDuetOnEvents: true,
        },
      });

      // Mark antigravity as installed in the test engine without spawning real CLIs
      (engine as unknown as { cliStatuses: Record<string, { id: string; name: string; installed: boolean }> }).cliStatuses.antigravity = {
        id: 'antigravity',
        name: 'Antigravity',
        installed: true,
      };

      let sawStatusDuringReport: string | undefined;
      runnerMocks.runCliAgent.mockImplementationOnce(async (opts: { missionId: string }) => {
        // Simulate Chief submitting an executive report before exiting the turn
        await (
          engine as unknown as {
            handleReport: (p: {
              missionId: string;
              author: 'antigravity';
              title: string;
              summary: string;
              status: 'done';
            }) => Promise<{ ok: boolean; reportId: string }>;
          }
        ).handleReport({
          missionId: opts.missionId,
          author: 'antigravity',
          title: 'Qarqyn MCP Deployed',
          summary: 'All checks passed',
          status: 'done',
        });
        const snap = engine.getSnapshot();
        sawStatusDuringReport = snap.missions.find((m) => m.id === opts.missionId)?.status;
        // Webhook must NOT have fired yet while mission is still running
        expect(capturedCalls).toHaveLength(0);
        return {
          ok: true,
          outputText: 'Done',
        };
      });

      const started = await engine.sendDirective({
        text: 'Finish Qarqyn MCP deploy',
        chiefAgent: 'antigravity',
        workspaceMode: 'direct',
        projectPath: tmpDir,
        source: 'duet',
      });
      expect(started.ok).toBe(true);

      await vi.waitFor(() => expect(capturedCalls).toHaveLength(1), { timeout: 5000 });

      expect(sawStatusDuringReport).toBe('running');
      const finalMission = engine.getSnapshot().missions.find((m) => m.id === started.missionId);
      expect(finalMission?.status).toBe('completed');
      expect(finalMission?.remoteSource).toBe('duet');

      const call = capturedCalls[0];
      expect(call.headers['anthropic-version']).toBe(ANTHROPIC_ROUTINE_VERSION);
      expect(call.headers['anthropic-beta']).toBe(ANTHROPIC_ROUTINE_BETA);
      expect(call.headers.authorization).toBe(`Bearer ${secretToken}`);
      expect(Object.keys(call.body)).toEqual(['text']);
      const text = String(call.body.text);
      expect(text).toContain(`Mission ID: ${started.missionId}`);
      expect(text).toContain('Mission status: completed');
      expect(text).toContain('Remote source: duet');
      expect(text).toContain('Qarqyn MCP Deployed');

      // A report authored by Duet itself must not self-wake Duet
      await (
        engine as unknown as {
          handleReport: (p: {
            missionId: string;
            author: 'duet';
            title: string;
            summary: string;
            status: 'info';
          }) => Promise<{ ok: boolean; reportId: string }>;
        }
      ).handleReport({
        missionId: started.missionId,
        author: 'duet',
        title: 'Duet self report',
        summary: 'Should not trigger wake',
        status: 'info',
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(capturedCalls).toHaveLength(1);

      // Urgent approval_needed should fire immediately even within the 2-minute cooldown window
      const approvalPromise = (
        engine as unknown as {
          handleRequestApproval: (p: {
            missionId: string;
            author: 'antigravity';
            title: string;
            description: string;
            options: string[];
          }) => Promise<unknown>;
        }
      ).handleRequestApproval({
        missionId: started.missionId,
        author: 'antigravity',
        title: 'Merge fix/duet-webhook-fire?',
        description: 'Ready to merge after tests pass.',
        options: ['Approve', 'Cancel'],
      });

      await vi.waitFor(() => expect(capturedCalls).toHaveLength(2), { timeout: 5000 });
      expect(String(capturedCalls[1].body.text)).toContain('Event: approval_needed');
      expect(String(capturedCalls[1].body.text)).toContain('Mission status: waiting_approval');

      // Resolve pending approval cleanly before shutdown
      const pendingApproval = engine
        .getSnapshot()
        .missions.find((m) => m.id === started.missionId)
        ?.approvals.find((a) => a.status === 'pending');
      expect(pendingApproval).toBeTruthy();
      engine.resolveApproval(pendingApproval!.id, 'Approve');
      await approvalPromise;
    } finally {
      engine.shutdown();
    }
  });
});
