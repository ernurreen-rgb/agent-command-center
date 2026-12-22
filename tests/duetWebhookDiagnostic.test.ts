import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANTHROPIC_ROUTINE_BETA, ANTHROPIC_ROUTINE_VERSION, DotsBridgeServer,
} from '../electron/orchestrator/dotsBridge';
import type { DotsBridgeSettings } from '../electron/orchestrator/types';

const fixtureToken = 'fixture-bearer-value';
const routine = 'http://localhost/v1/code/routines/fixture-routine/fire?sig=fixture-query';
const generic = 'https://hooks.example.invalid/hooks/fixture-path?sig=fixture-query';
const upstream = 'private upstream fixture text';
const link = 'https://dev.claude.ai/code/session_123';

describe('testDuetWebhook desktop diagnostic (no sockets)', () => {
  let tmp: string, bridge: DotsBridgeServer | undefined;
  let settings: DotsBridgeSettings;
  const changed = vi.fn(), audit = vi.fn(), info = vi.fn(), warn = vi.fn();
  let status: number, body: string, headers: Record<string, string>, fail: boolean;
  let send: (() => void) | undefined;
  let requests: { options: http.RequestOptions; body: string }[];

  // Intercept at the transport boundary, not at the request builder or classifier.
  function transport(options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) {
    const req = Object.assign(new EventEmitter(), {
      write: (raw: string) => { requests.push({ options, body: raw }); },
      end: () => {
        send = () => {
          if (fail) { req.emit('error', new Error(upstream + ' ' + fixtureToken)); return; }
          const res = Object.assign(new EventEmitter(), { statusCode: status, headers });
          callback(res as http.IncomingMessage);
          res.emit('data', Buffer.from(body));
          res.emit('end');
        };
      },
    });
    return req as unknown as http.ClientRequest;
  }

  function make(url: string, token = fixtureToken) {
    settings = { enabled: false, port: 0, requireOAuth: true, systemPrompt: '', duetSystemPrompt: '',
      publicUrl: '', ngrokDomain: '', duetWebhookUrl: url, duetWebhookToken: token };
    bridge = new DotsBridgeServer(tmp, settings, {
      onStatusChanged: changed, onWakeAttempt: audit,
      onGetTeamStatus: vi.fn(), onGetProjectDiff: vi.fn(), onDelegateLocal: vi.fn(), onSendReport: vi.fn(),
    });
    return bridge;
  }
  function auditLine() {
    const log = fs.readFileSync(path.join(tmp, 'duet-webhook.log'), 'utf8').trim();
    expect(log.split('\n')).toHaveLength(1);
    expect(audit.mock.calls).toEqual([[log]]);
    return JSON.parse(log);
  }
  async function probe(url = routine, token = fixtureToken) {
    const pending = make(url, token).testDuetWebhook();
    send?.();
    return pending;
  }
  function checkPrivacy(result: unknown) {
    const observable = JSON.stringify([result, auditLine(), ...info.mock.calls, ...warn.mock.calls]);
    for (const needle of [fixtureToken, 'fixture-routine', 'fixture-query', 'fixture-path', upstream])
      expect(observable).not.toContain(needle);
  }
  function activity() {
    // Read only the test instance; getStatus also inspects provider installations.
    return (bridge as unknown as { duetLastActivityAt?: string }).duetLastActivityAt;
  }
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-duet-test-'));
    status = 200; body = '{}'; headers = {}; fail = false; requests = []; send = undefined;
    [changed, audit, info, warn].forEach(mock => mock.mockClear());
    vi.spyOn(http, 'request').mockImplementation(transport as typeof http.request);
    vi.spyOn(https, 'request').mockImplementation(transport as typeof https.request);
    vi.spyOn(console, 'info').mockImplementation(info);
    vi.spyOn(console, 'warn').mockImplementation(warn);
  });
  afterEach(() => {
    bridge?.shutdown(); bridge = undefined;
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each([
    ['  ', 'Укажите URL webhook-триггера в поле выше.'],
    ['http://outside.example.invalid/test', 'URL webhook должен начинаться с https:// (или http://localhost).'],
    ['not a URL', 'URL webhook должен начинаться с https:// (или http://localhost).'],
  ])('rejects bad configuration before transport: %j', async (url, message) => {
    expect(await probe(url)).toEqual({ ok: false, message });
    expect(requests).toHaveLength(0); expect(audit).not.toHaveBeenCalled();
    expect(activity()).toBeUndefined();
  });

  it.each(['', '  ', 'Bearer  '])('logs missing Routine token, without a request: %j', async token => {
    const result = await probe(routine, token);
    expect(result).toEqual({ ok: false, message: 'Для Claude Routine /fire необходимо указать Bearer-токен.' });
    expect(requests).toHaveLength(0); expect(changed).not.toHaveBeenCalled();
    expect(auditLine()).toMatchObject({
      trigger: 'wake', channel: 'webhook', event: 'webhook_test', outcome: 'missing_token',
      attempts: 0, target: 'http://localhost', anthropicRoutine: true,
    });
    checkPrivacy(result);
  });

  it('sends one strict Routine POST and exposes only a validated session URL', async () => {
    status = 202;
    body = JSON.stringify({ claude_code_session_url: link, session_url: 'https://other.invalid/',
      private_note: upstream, echo: fixtureToken });
    const result = await probe('  ' + routine + '  ', 'Bearer ' + fixtureToken);
    expect(result).toMatchObject({ ok: true, status: 202, sessionUrl: link });
    expect(result.message).toBe('Claude Routine /fire принял тестовый запрос (HTTP 202).');
    expect(requests).toHaveLength(1);
    expect(requests[0].options).toMatchObject({ hostname: 'localhost', method: 'POST',
      path: '/v1/code/routines/fixture-routine/fire?sig=fixture-query', timeout: 15_000, headers: {
        'Content-Type': 'application/json', 'anthropic-version': ANTHROPIC_ROUTINE_VERSION,
        'anthropic-beta': ANTHROPIC_ROUTINE_BETA, Authorization: 'Bearer ' + fixtureToken,
      } });
    expect(JSON.parse(requests[0].body)).toEqual({ text: expect.stringContaining('ACC') });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(new Date(activity()!).toISOString()).toBe(activity());
    const entry = auditLine();
    expect(entry).toMatchObject({ outcome: 'fired', trigger: 'wake', event: 'webhook_test', status: 202, attempts: 1 });
    expect(JSON.stringify(entry)).not.toContain(link);
    checkPrivacy(result);
  });

  it('uses generic JSON metadata without a token; honors session_url fallback', async () => {
    const genericSession = 'https://review.example.invalid/sessions/123';
    body = JSON.stringify({ claude_code_session_url: null, session_url: genericSession });
    const result = await probe(generic, '');
    expect(result).toMatchObject({ ok: true, message: 'Webhook принял тестовое сообщение (HTTP 200).', sessionUrl: genericSession });
    expect(requests).toHaveLength(1);
    const data = JSON.parse(requests[0].body);
    expect(data).toEqual({ text: expect.any(String), context: data.text, type: 'acc.webhook.test',
      channel: 'duet', timestamp: expect.any(String) });
    expect(new Date(data.timestamp).toISOString()).toBe(data.timestamp);
    expect(requests[0].options.headers).not.toHaveProperty('Authorization');
    expect(requests[0].options.headers).not.toHaveProperty('anthropic-beta');
    expect(auditLine()).toMatchObject({ target: 'https://hooks.example.invalid', anthropicRoutine: false });
    checkPrivacy(result);
  });

  it.each([
    [429, '30', true, 'rate_limited'],
    [429, upstream, false, 'rate_limited'],
    [403, '41', true, 'rate_limited'],
    [500, upstream, false, 'http_error'],
  ] as const)('classifies HTTP %s, allows numeric Retry-After only (%j)', async (code, retry, allowed, outcome) => {
    status = code;
    body = JSON.stringify({ message: (code === 403 ? 'quota ' : '') + upstream, session_url: link, echo: fixtureToken });
    headers = { 'retry-after': retry };
    const result = await probe();
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, status: code });
    expect(result.message).toContain(String(code));
    expect(result).not.toHaveProperty('sessionUrl');
    const entry = auditLine();
    expect(entry).toMatchObject({ outcome, status: code, attempts: 1 });
    if (allowed) { expect(entry.retryAfter).toBe(retry); expect(result.message).toContain(retry); }
    else expect(entry).not.toHaveProperty('retryAfter');
    expect(changed).not.toHaveBeenCalled(); expect(activity()).toBeUndefined();
    checkPrivacy(result);
  });

  it('logs a single network failure without the upstream error or a made-up HTTP status', async () => {
    fail = true;
    const result = await probe(generic);
    expect(result).toEqual({ ok: false, message: expect.any(String) });
    expect(requests).toHaveLength(1); expect(changed).not.toHaveBeenCalled();
    expect(auditLine()).toMatchObject({ outcome: 'network_error', attempts: 1 });
    checkPrivacy(result);
  });

  it.each([
    'http://claude.ai/code/s1', 'https://claude.ai.example.invalid/code/s1',
    'https://person:fixture-bearer-value@claude.ai/code/s1', 'https://claude.ai/code/s1?share=fixture-query',
    'https://claude.ai/code/s1#fixture-query', 'https://claude.ai/code/fixture-bearer-value',
    'https://claude.ai/code/fixture-routine', 'https://claude.ai/code/%66ixture-query',
    123, null,
  ])('drops an unsafe or unrecognized optional session URL (%j), without changing success', async raw => {
    body = JSON.stringify({ session_url: raw });
    const result = await probe(routine, 'Bearer ' + fixtureToken);
    expect(result).toEqual({ ok: true, status: 200, message: expect.any(String) });
    checkPrivacy(result);
  });

  it('does not require a JSON body on success', async () => {
    status = 204; body = '';
    expect(await probe()).toEqual({ ok: true, status: 204, message: expect.any(String) });
  });

  it.each(['url', 'token', 'shutdown'])('does not mark obsolete probe activity after %s', async mode => {
    const b = make(routine), pending = b.testDuetWebhook();
    if (mode === 'shutdown') b.shutdown();
    else await b.applySettings({ ...settings, ...(mode === 'url' ? { duetWebhookUrl: generic } : { duetWebhookToken: 'rotated-fixture' }) });
    changed.mockClear();
    body = JSON.stringify({ session_url: link });
    send!(); // A response already received by the transport can finish after an invalidation.
    const result = await pending;
    expect(result).not.toHaveProperty('sessionUrl');
    expect(changed).not.toHaveBeenCalled(); expect(activity()).toBeUndefined();
    expect(requests).toHaveLength(1);
    checkPrivacy(result);
  });
});
