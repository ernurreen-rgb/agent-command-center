import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { OrchestratorEngine } from '../../electron/orchestrator/engine';
import { StateStore } from '../../electron/orchestrator/store';
import { DEFAULT_DOTS_SYSTEM_PROMPT, DotsBridgeServer } from '../../electron/orchestrator/dotsBridge';

export const DOTS = '/mcp', DUET = '/mcp/duet', WORKER = '/mcp/worker';
export const EVENT = 'app.message.created';
export const DAY = 86_400_000;
export const fixture = {
  dots: 'synthetic-dots-access', otherDots: 'synthetic-other-dots-access',
  duet: 'synthetic-duet-access', key: 'synthetic-duet-key', worker: 'synthetic-worker-access',
};

export async function eventBridge(withEngine = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-events-'));
  // Stable resource identity even on an ephemeral listening port. Never dial this host.
  const authority = 'https://bridge.fixture.invalid';
  const createdAt = new Date().toISOString();
  const expiresAt = Date.now() + 3 * DAY;
  const tokens = [
    [fixture.dots, DOTS], [fixture.otherDots, DOTS], [fixture.duet, DUET], [fixture.worker, WORKER],
  ].map(([accessToken, route]) => ({
    accessToken, refreshToken: accessToken + '-refresh', createdAt, expiresAt,
    clientId: accessToken + '-client', role: route === WORKER ? 'worker' : 'general',
    scope: route === WORKER ? 'acc:standalone-worker' : 'mcp:tools mcp:events offline_access',
    agent: route === DUET ? 'duet' : 'dots', resource: authority + route,
  }));
  const clients = tokens.map(t => ({clientId: t.clientId, clientName: 'Fixture', role: t.role,
    agent: t.agent, createdAt, redirectUris: ['http://localhost/test-redirect']}));
  fs.writeFileSync(path.join(dir, 'dots-bridge-state.json'),
    JSON.stringify({bridgeAddress: authority, duetApiKey: fixture.key, tokens, clients, subscriptions: []}));
  const config = {
    enabled: true, port: 0, requireOAuth: true, publicUrl: authority, ngrokDomain: '', systemPrompt: DEFAULT_DOTS_SYSTEM_PROMPT,
  };
  let engine:OrchestratorEngine|undefined;
  function makeBridge() {
    if (withEngine) {
      const store=new StateStore(dir);
      store.updateSettings({dotsBridge:config,projectPath:dir});store.flushSync();
      engine=new OrchestratorEngine(dir,dir,{onSnapshotChanged(){},onStreamEvent(){},onNotify(){}});
      return (engine as unknown as {dotsBridge:DotsBridgeServer}).dotsBridge;
    }
    return new DotsBridgeServer(dir,config,{
      onStatusChanged() {}, workerUsed: () => false,
      onGetTeamStatus: async () => ({}), onGetProjectDiff: async () => ({}),
      onDelegateLocal: async () => ({ok: true, agent: 'codex', output: ''}),
      onSendReport: async () => ({ok: true, reportId: 'report'}),
    });
  }
  let bridge=makeBridge();
  let base='http://127.0.0.1:' + await bridge.startServer(0);
  async function restart() {
    if (engine) await engine.shutdown(); else bridge.shutdown();
    bridge=makeBridge();base='http://127.0.0.1:' + await bridge.startServer(0);
  }
  const requests = new Set<http.ClientRequest>();
  const receivers: http.Server[] = [];
  let id = 0;

  function post(route: string, payload: object, key?: string) {
    const form = payload instanceof URLSearchParams;
    const body = form ? payload.toString() : JSON.stringify(payload);
    return new Promise<{status: number; json: any}>((resolve, reject) => {
      const req = http.request(new URL(route, base), {method: 'POST', agent: false, headers: {
        'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        'Content-Length': Buffer.byteLength(body), ...(key ? {Authorization: 'Bearer ' + key} : {}),
      }}, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('error', reject);
        res.once('end', () => {
          try { resolve({status: res.statusCode!, json: raw ? JSON.parse(raw) : null}); }
          catch (err) { reject(err); }
        });
      });
      requests.add(req);
      req.once('close', () => requests.delete(req));
      req.once('error', reject);
      req.end(body);
    });
  }
  async function rpc(route: string, key: string, method: string, params: object = {}) {
    const res = await post(route, {jsonrpc: '2.0', id: ++id, method, params}, key);
    expect(res.status).toBe(200);
    return res.json;
  }
  function dispatch(targetAgent: 'dots' | 'duet', label: string, workerOnly = false) {
    const projectPath = 'C:\\Synthetic\\Project-' + targetAgent;
    const workspacePath = projectPath + '-worktrees\\' + label;
    const payload = {missionId: 'mission-' + label, from: 'user' as const, title: 'Task ' + label,
      prompt: 'Prompt ' + label, projectPath, workspacePath};
    const task = bridge.dispatchTask({...payload, targetAgent, workerOnly});
    return {task, expected: {task_id: task.taskId, mission_id: payload.missionId, from: payload.from,
      title: payload.title, prompt: payload.prompt, project_path: projectPath,
      project_name: 'Project-' + targetAgent, workspace_path: workspacePath,
      channel: targetAgent === 'duet' ? 'duet' : 'default', created_at: expect.any(String)}};
  }
  function stream(route: string, key: string, lastId?:string) {
    return new Promise<{ frames: string[]; closed: Promise<void>; disconnect: () => void }>((resolve, reject) => {
      const req = http.get(new URL(route, base), {agent: false,
        headers: {Accept: 'text/event-stream', Authorization: 'Bearer ' + key,...(lastId?{'Last-Event-ID':lastId}:{})}}, res => {
        if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('text/event-stream')) {
          res.resume(); reject(new Error('Expected SSE, received HTTP ' + res.statusCode)); return;
        }
        const frames: string[] = [];
        let pending = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          pending += chunk;
          const parts = pending.split(/\r?\n\r?\n/);
          pending = parts.pop()!;
          frames.push(...parts);
        });
        // stopServer may end the socket instead of sending the HTTP terminator.
        res.on('error', err => { if (!res.aborted) reject(err); });
        const closed = new Promise<void>(ok => res.once('close', ok));
        resolve({frames, closed, disconnect: () => req.destroy()});
      });
      requests.add(req);
      req.once('close', () => requests.delete(req));
      req.once('error', reject);
    });
  }
  async function callback(onDelivery?:()=>Promise<void>) {
    const bytes = Buffer.from('test-only-webhook-signing-secret');
    const secret = 'whsec_' + bytes.toString('base64');
    const calls: Array<{body: any; signed: boolean; path: string}> = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(raw);
      const id = req.headers['webhook-id'], ts = req.headers['webhook-timestamp'];
      const expected = 'v1,' + crypto.createHmac('sha256', bytes).update([id, ts, raw].join('.')).digest('base64');
      const signed = !!id && typeof ts === 'string' && /^\d+$/.test(ts) && req.headers['webhook-signature'] === expected;
      calls.push({body, signed, path: req.url!});
      if (body.name===EVENT) await onDelivery?.();
      res.writeHead(signed ? 200 : 400, {'Content-Type': 'application/json', Connection: 'close'});
      res.end(JSON.stringify(body.type === 'verification'
        ? {challenge: req.url === '/decline' ? 'not-verified' : body.challenge} : {ok: true}));
    });
    receivers.push(server);
    await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
    const url = 'http://127.0.0.1:' + (server.address() as {port: number}).port;
    return {url, secret, calls};
  }
  async function close() {
    for (const req of requests) req.destroy();
    if (engine) await engine.shutdown(); else bridge.shutdown();
    await Promise.all(receivers.map(s => new Promise<void>(ok => { s.close(() => ok()); s.closeAllConnections(); })));
    fs.rmSync(dir, {recursive: true, force: true});
  }
  return {get bridge(){return bridge;}, restart, expiresAt, post, rpc, dispatch, stream, callback, close};
}

export function messages(frames: string[]) {
  return frames.flatMap(frame => {
    const lines = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart());
    return lines.length ? [JSON.parse(lines.join('\n'))] : [];
  });
}
