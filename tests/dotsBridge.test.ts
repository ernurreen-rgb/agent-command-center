import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DOTS_SYSTEM_PROMPT,
  DEFAULT_DUET_SYSTEM_PROMPT,
  DotsBridgeServer,
} from '../electron/orchestrator/dotsBridge';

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
        onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: 'local ok' }),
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
        onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: 'local ok' }),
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

  it('supports Claude Duet /mcp/duet OAuth 2.1, Bearer API key, isolated task queue, wake webhook, and selective revoke', async () => {
    // 1. CORS & RFC 9728/8414 discovery for claude.ai on /mcp/duet
    const metaRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp/duet`, {
      headers: { Origin: 'https://claude.ai' },
    });
    expect(metaRes.status).toBe(200);
    expect(metaRes.headers.get('access-control-allow-origin')).toBe('https://claude.ai');
    const meta = (await metaRes.json()) as { resource: string; authorization_servers: string[] };
    expect(meta.resource).toBe(`${baseUrl}/mcp/duet`);
    expect(meta.authorization_servers).toEqual([baseUrl]);

    // 401 on /mcp/duet advertises /mcp/duet resource_metadata
    const unauth = await fetch(`${baseUrl}/mcp/duet`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp/duet');

    // 2. Register BOTH a Dots client and a Duet client
    const confirmCalls: Array<{ targetAgent?: string }> = [];
    const wakePayloads: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    const wakeServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        wakePayloads.push({
          auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => wakeServer.listen(0, '127.0.0.1', () => resolve()));
    const wakePort = (wakeServer.address() as { port: number }).port;

    bridge.shutdown();
    bridge = new DotsBridgeServer(
      tmpDir,
      {
        enabled: true,
        port: 0,
        requireOAuth: true,
        publicUrl: '',
        ngrokDomain: '',
        systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
        duetSystemPrompt: DEFAULT_DUET_SYSTEM_PROMPT,
        duetWebhookUrl: `http://127.0.0.1:${wakePort}/fire`,
        duetWebhookToken: 'routine_tok_123',
      },
      {
        onStatusChanged: () => {},
        onGetTeamStatus: async () => ({ agents: ['claude', 'codex', 'antigravity'] }),
        onGetProjectDiff: async () => ({ changedFiles: [] }),
        onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: 'local ok' }),
        onSendReport: async () => ({ ok: true, reportId: 'rep_duet' }),
        onConfirmConnection: async (info) => {
          confirmCalls.push({ targetAgent: info.targetAgent });
          return true;
        },
      }
    );
    const port = await bridge.startServer(0);
    baseUrl = `http://127.0.0.1:${port}`;

    try {
      const oauthFlow = async (clientName: string, redirectUri: string, resource: string) => {
        const reg = await fetch(`${baseUrl}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: clientName,
            redirect_uris: [redirectUri],
            token_endpoint_auth_method: 'none',
          }),
        });
        expect(reg.status).toBe(201);
        const { client_id } = (await reg.json()) as { client_id: string };
        const verifier = crypto.randomBytes(32).toString('base64url');
        const challenge = b64urlSha256(verifier);
        const auth = await fetch(`${baseUrl}/oauth/authorize`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id,
            redirect_uri: redirectUri,
            state: 's1',
            code_challenge: challenge,
            code_challenge_method: 'S256',
            resource,
            decision: 'approve',
          }),
        });
        expect(auth.status).toBe(302);
        const code = new URL(auth.headers.get('location')!).searchParams.get('code')!;
        const tok = await fetch(`${baseUrl}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            client_id,
            redirect_uri: redirectUri,
            code_verifier: verifier,
            resource,
          }),
        });
        expect(tok.status).toBe(200);
        return ((await tok.json()) as { access_token: string }).access_token;
      };

      const dotsToken = await oauthFlow(
        'ChatGPT Dots',
        'https://chatgpt.com/connector_platform_oauth_redirect',
        `${baseUrl}/mcp`
      );
      const duetToken = await oauthFlow(
        'Claude',
        'https://claude.ai/api/mcp/auth_callback',
        `${baseUrl}/mcp/duet`
      );
      expect(confirmCalls.map((c) => c.targetAgent)).toEqual(['dots', 'duet']);

      // Scope isolation: Duet OAuth token rejected on /mcp; Dots OAuth token rejected on /mcp/duet
      const duetOnDots = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${duetToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(duetOnDots.status).toBe(401);

      const dotsOnDuet = await fetch(`${baseUrl}/mcp/duet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dotsToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(dotsOnDuet.status).toBe(401);

      // Duet initialize returns Duet serverInfo & instructions
      const duetInit = await fetch(`${baseUrl}/mcp/duet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${duetToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(duetInit.status).toBe(200);
      const duetInitJson = (await duetInit.json()) as {
        result: { serverInfo: { name: string }; instructions?: string };
      };
      expect(duetInitJson.result.serverInfo.name).toBe('agent-command-center-duet');
      expect(duetInitJson.result.instructions).toContain('Claude Duet');

      // 3. Static Duet API key works on /mcp/duet (Bearer & X-API-Key) and is rejected on /mcp
      const apiKey = bridge.generateDuetApiKey();
      expect(apiKey).toMatch(/^acc_duet_/);
      expect(bridge.getStatus().duetApiKeySet).toBe(true);

      const keyOnDuet = await fetch(`${baseUrl}/mcp/duet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      expect(keyOnDuet.status).toBe(200);

      const keyOnDots = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      expect(keyOnDots.status).toBe(401);

      // 4. Dispatch Duet task -> fires wake webhook -> visible ONLY on /mcp/duet -> reply resolves promise
      const dispatched = bridge.dispatchTask({
        targetAgent: 'duet',
        missionId: 'm_duet_1',
        from: 'user',
        title: 'Duet check',
        prompt: 'Analyze repo status',
        projectPath: tmpDir,
      });
      expect(dispatched.taskId).toMatch(/^duet_/);

      await new Promise((r) => setTimeout(r, 150));
      expect(wakePayloads.length).toBe(1);
      expect(wakePayloads[0].auth).toBe('Bearer routine_tok_123');
      expect(wakePayloads[0].body.task_id).toBe(dispatched.taskId);
      expect(String(wakePayloads[0].body.context)).toContain(dispatched.taskId);

      // Dots cannot see Duet's pending task
      const dotsPendingRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dotsToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'get_pending_tasks', arguments: {} },
        }),
      });
      const dotsPendingJson = JSON.parse(
        ((await dotsPendingRes.json()) as { result: { content: Array<{ text: string }> } }).result
          .content[0].text
      ) as { count: number };
      expect(dotsPendingJson.count).toBe(0);

      // Duet sees its task and replies
      const duetPendingRes = await fetch(`${baseUrl}/mcp/duet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${duetToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'get_pending_tasks', arguments: {} },
        }),
      });
      const duetPendingJson = JSON.parse(
        ((await duetPendingRes.json()) as { result: { content: Array<{ text: string }> } }).result
          .content[0].text
      ) as { count: number; tasks: Array<{ task_id: string }> };
      expect(duetPendingJson.count).toBe(1);
      expect(duetPendingJson.tasks[0].task_id).toBe(dispatched.taskId);

      const duetReplyRes = await fetch(`${baseUrl}/mcp/duet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'reply_to_task',
            arguments: { task_id: dispatched.taskId, response: 'Готово от Claude Duet!' },
          },
        }),
      });
      expect(duetReplyRes.status).toBe(200);
      const taskResult = await dispatched.promise;
      expect(taskResult.ok).toBe(true);
      expect(taskResult.outputText).toBe('Готово от Claude Duet!');

      // 5. Selective revoke('duet') clears Duet OAuth + API key while keeping Dots token active
      bridge.revokeAllConnections('duet');
      expect(bridge.getStatus().duetTokensCount).toBe(0);
      expect(bridge.getStatus().duetApiKeySet).toBe(false);
      expect(bridge.getStatus().dotsTokensCount).toBe(1);

      const dotsStillWorks = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dotsToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
      });
      expect(dotsStillWorks.status).toBe(200);

      const duetRevoked = await fetch(`${baseUrl}/mcp/duet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${duetToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
      });
      expect(duetRevoked.status).toBe(401);
    } finally {
      wakeServer.close();
    }
  });
});
