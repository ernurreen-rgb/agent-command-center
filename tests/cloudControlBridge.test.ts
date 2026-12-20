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

describe('Duet control tools over /mcp/duet', () => {
  let tmpDir: string;
  let bridge: DotsBridgeServer;
  let wakeServer: http.Server;
  let wakeCalls: Array<{ auth?: string; body: Record<string, unknown> }>;
  let controlCalls: Array<{ sourceAgent: string; name: string; args: Record<string, unknown> }>;
  let baseUrl: string;
  let apiKey: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-cc-test-'));
    wakeCalls = [];
    controlCalls = [];
    wakeServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        wakeCalls.push({
          auth: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => wakeServer.listen(0, '127.0.0.1', () => resolve()));
    const wakePort = (wakeServer.address() as { port: number }).port;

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
        duetWebhookToken: 'routine_tok_abc',
      },
      {
        onStatusChanged: () => {},
        onGetPrStatus: async args => ({ok:true, repo:args.repo, pr_number:args.pr_number}),
        onGetTeamStatus: async () => ({}),
        onGetProjectDiff: async () => ({}),
        onDelegateLocal: async () => ({ ok: true, agent: 'claude', output: '' }),
        onSendReport: async () => ({ ok: true, reportId: 'r' }),
        onCloudControl: async (payload) => {
          controlCalls.push(payload);
          return { ok: true, echoed: payload.name };
        },
      }
    );
    const port = await bridge.startServer(0);
    baseUrl = `http://127.0.0.1:${port}`;
    apiKey = bridge.generateDuetApiKey();
  });

  afterEach(async () => {
    bridge.shutdown();
    await new Promise<void>((resolve) => wakeServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const rpc = async (method: string, params: Record<string, unknown>, auth = apiKey) => {
    const res = await fetch(`${baseUrl}/mcp/duet`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  it('lists the new tools and routes calls to onCloudControl with the source agent', async () => {
    const list = await rpc('tools/list', {});
    const names = (list.json.result.tools as Array<{ name: string }>).map((t) => t.name);
    for (const n of ['list_missions', 'get_mission_feed', 'start_mission', 'answer_approval', 'remember']) {
      expect(names).toContain(n);
    }

    const call = await rpc('tools/call', { name: 'start_mission', arguments: { prompt: 'Fix tests' } });
    expect(call.status).toBe(200);
    const payload = JSON.parse(call.json.result.content[0].text);
    expect(payload).toMatchObject({ ok: true, echoed: 'start_mission' });
    expect(controlCalls).toHaveLength(1);
    expect(controlCalls[0]).toMatchObject({ sourceAgent: 'duet', name: 'start_mission', args: { prompt: 'Fix tests' } });
  });

  it('advertises and calls the read-only PR tool over the authenticated Duet endpoint', async () => {
    const list = await rpc('tools/list', {});
    expect(list.json.result.tools).toContainEqual(expect.objectContaining({name:'get_pr_status',annotations:expect.objectContaining({readOnlyHint:true})}));
    const params = {name:'get_pr_status',arguments:{repo:'ernurreen-rgb/sample',pr_number:7}};
    expect(JSON.parse((await rpc('tools/call',params)).json.result.content[0].text)).toEqual({ok:true,...params.arguments});
    expect((await rpc('tools/call',params,'invalid-fixture')).status).toBe(401);
  });

  it('rejects the tools without a valid key', async () => {
    const res = await rpc('tools/call', { name: 'list_missions', arguments: {} }, 'acc_duet_wrong');
    expect(res.status).toBe(401);
    expect(controlCalls).toHaveLength(0);
  });

  it('fires the wake webhook once per cooldown window', async () => {
    const first = await bridge.fireDuetWake('Нужен аппрув: Merge?', { mission_id: 'm1' });
    const second = await bridge.fireDuetWake('Миссия завершена', { mission_id: 'm1' });
    expect(first.ok).toBe(true);
    expect(second.skipped).toBe('cooldown');
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].auth).toBe('Bearer routine_tok_abc');
    expect(String(wakeCalls[0].body.text)).toContain('get_approvals');
    expect(wakeCalls[0].body.mission_id).toBe('m1');
  });
});
