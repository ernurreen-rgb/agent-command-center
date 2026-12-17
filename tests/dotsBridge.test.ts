import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_DOTS_SYSTEM_PROMPT, DotsBridgeServer } from '../electron/orchestrator/dotsBridge';

function b64urlSha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('base64url');
}

describe('DotsBridgeServer OAuth 2.1, security, MCP instructions, and Events', () => {
  let tmpDir: string;
  let bridge: DotsBridgeServer;
  let baseUrl: string;
  let desktopApprove = true;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-dots-test-'));
    desktopApprove = true;
    bridge = new DotsBridgeServer(
      tmpDir,
      {
        enabled: true,
        port: 0,
        requireOAuth: true,
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
      },
      {
        onStatusChanged: () => {},
        onGetTeamStatus: async () => ({ agents: ['claude', 'antigravity'] }),
        onGetProjectDiff: async () => ({ changedFiles: [] }),
        onDelegateLocal: async () => ({ ok: true, output: 'local ok' }),
        onSendReport: async () => ({ ok: true, reportId: 'rep_1' }),
        onConfirmConnection: async () => desktopApprove,
      }
    );
    const port = await bridge.startServer(0);
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(() => {
    bridge.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces CORS origin allowlist and returns OAuth discovery metadata', async () => {
    const blocked = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(blocked.status).toBe(403);

    const allowed = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
      headers: { Origin: 'https://chatgpt.com' },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://chatgpt.com');
    const meta = (await allowed.json()) as { resource: string };
    expect(meta.resource).toBe(`${baseUrl}/mcp`);
  });

  it('runs full OAuth 2.1 DCR + PKCE + desktop approval + MCP initialize.instructions + webhook event roundtrip', async () => {
    // 1. Dynamic client registration
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT Test',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(regRes.status).toBe(201);
    const client = (await regRes.json()) as { client_id: string };

    // 2. Desktop denial fails closed
    desktopApprove = false;
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = b64urlSha256(verifier);
    const denyRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        state: 'st1',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        decision: 'approve',
      }),
    });
    expect(denyRes.status).toBe(302);
    expect(denyRes.headers.get('location')).toContain('error=access_denied');

    // Reset bridge to clear 15s deny cooldown cleanly and re-register for approval test
    bridge.shutdown();
    desktopApprove = true;
    bridge = new DotsBridgeServer(
      tmpDir,
      {
        enabled: true,
        port: 0,
        requireOAuth: true,
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
      },
      {
        onStatusChanged: () => {},
        onGetTeamStatus: async () => ({ agents: ['claude'] }),
        onGetProjectDiff: async () => ({ changedFiles: [] }),
        onDelegateLocal: async () => ({ ok: true, output: 'local ok' }),
        onSendReport: async () => ({ ok: true, reportId: 'rep_1' }),
        onConfirmConnection: async () => desktopApprove,
      }
    );
    const port2 = await bridge.startServer(0);
    baseUrl = `http://127.0.0.1:${port2}`;

    // 3. Approve on desktop -> receive authorization code
    const authRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        state: 'st2',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        decision: 'approve',
      }),
    });
    expect(authRes.status).toBe(302);
    const loc = new URL(authRes.headers.get('location')!);
    const code = loc.searchParams.get('code')!;
    expect(code).toMatch(/^code_/);

    // 4. Exchange code + PKCE verifier for access token
    const tokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as { access_token: string };
    expect(tok.access_token).toMatch(/^acc_at_/);

    // 5. MCP initialize returns system instructions
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tok.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2026-07-28' },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { instructions?: string } };
    expect(initJson.result.instructions).toContain('collaboration.spawn_agent');

    // 6. Start mock OpenAI webhook receiver and subscribe
    const receivedEvents: Array<Record<string, unknown>> = [];
    const webhookSecret = `whsec_${crypto.randomBytes(24).toString('base64')}`;
    const hookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (body.type === 'verification') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ challenge: body.challenge }));
          return;
        }
        receivedEvents.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', () => resolve()));
    const hookAddr = hookServer.address() as { port: number };

    try {
      const subRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tok.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'events/subscribe',
          params: {
            name: 'app.message.created',
            arguments: { channel: 'default' },
            delivery: {
              url: `http://127.0.0.1:${hookAddr.port}/hook`,
              secret: webhookSecret,
            },
          },
        }),
      });
      expect(subRes.status).toBe(200);
      const subJson = (await subRes.json()) as { result: { id: string } };
      expect(subJson.result.id).toMatch(/^sub_/);

      // 7. Dispatch task -> webhook fires -> Dot replies via reply_to_task
      const dispatched = bridge.dispatchTask({
        missionId: 'm_test',
        from: 'user',
        title: 'Ping',
        prompt: 'Say hi',
        projectPath: tmpDir,
      });

      await new Promise((r) => setTimeout(r, 200));
      expect(receivedEvents.length).toBe(1);
      const evData = (receivedEvents[0].data ?? {}) as { task_id: string };
      expect(evData.task_id).toBe(dispatched.taskId);

      const replyRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tok.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'reply_to_task',
            arguments: { task_id: dispatched.taskId, response: 'Привет из теста!' },
          },
        }),
      });
      expect(replyRes.status).toBe(200);
      const taskResult = await dispatched.promise;
      expect(taskResult.ok).toBe(true);
      expect(taskResult.outputText).toBe('Привет из теста!');
    } finally {
      hookServer.close();
    }
  });
});
