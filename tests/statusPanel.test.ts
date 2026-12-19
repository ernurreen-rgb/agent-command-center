import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import { DotsBridgeServer } from '../electron/orchestrator/dotsBridge';
import { credentialBinding, PanelSessions } from '../electron/orchestrator/panelSessions';

describe('phone panel: real loopback HTTP and engine snapshot, no tunnel', () => {
  let dir: string, e: OrchestratorEngine, b: DotsBridgeServer, base: string, key: string, missionId: string;
  const access = 'acc_at_' + 'a'.repeat(48),
    expired = 'acc_at_' + 'b'.repeat(48),
    marker = 'fixture-hidden-assignment';
  const title = 'Обычная <b>метка</b>',
    approval = 'Fixture approval';
  const get = (route: string, headers: Record<string, string> = {}) =>
    fetch(base + route, { headers: { Connection: 'close', ...headers }, redirect: 'manual' });
  const login = (token: string, headers: Record<string, string> = {}) =>
    fetch(base + '/status/auth', {
      method: 'POST',
      body: new URLSearchParams({ token }),
      redirect: 'manual',
      headers: { Connection: 'close', ...headers },
    });
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-panel-'));
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    fs.writeFileSync(
      path.join(dir, 'dots-bridge-state.json'),
      JSON.stringify({
        clients: [],
        subscriptions: [],
        tokens: [
          {
            agent: 'dots',
            accessToken: access,
            refreshToken: 'refresh-fixture',
            expiresAt: Date.now() + 60000,
          },
          { agent: 'dots', accessToken: expired, refreshToken: 'old-fixture', expiresAt: Date.now() - 60000 },
        ],
      })
    );
    e = new OrchestratorEngine(dir, process.cwd(), {
      onNotify() {},
      onStreamEvent() {},
      onSnapshotChanged() {},
    });
    b = (e as any).dotsBridge;
    const archived = e.createMission({ title: 'archived-fixture' });
    e.updateMission(archived.id, { archived: true });
    const m = e.createMission({
      title,
      chiefAgent: 'codex',
      missionMode: 'pipeline',
      projectPath: dir,
      workspaceMode: 'direct',
    });
    missionId = m.id;
    m.status = 'waiting_approval';
    m.directives.push({
      id: 'd_fixture',
      missionId: m.id,
      createdAt: m.createdAt,
      text: marker,
      chiefAgent: 'codex',
      workspaceMode: 'direct',
    });
    m.approvals.push({
      id: 'a_fixture',
      missionId: m.id,
      author: 'claude',
      title: approval,
      description: 'Use X-API-Key: fixture-secret-value',
      options: ['Keep', 'Review'],
      createdAt: m.updatedAt,
      status: 'pending',
    });
    m.reports.push({
      id: 'r_fixture',
      missionId: m.id,
      author: 'claude',
      title: 'First report',
      summary: marker,
      status: 'info',
      createdAt: m.updatedAt,
      filesChanged: [],
      risks: [],
      workersUsed: [],
      nextSteps: [],
    });
    const live = e.getSnapshot().liveAgents;
    live.codex = {
      agent: 'codex',
      state: 'working',
      missionId: m.id,
      currentTask: 'Checking sample',
      startedAt: m.createdAt,
    };
    const other = e.createMission({ title: 'Older mission' });
    other.updatedAt = '2000-01-01T00:00:00.000Z';
    base = 'http://127.0.0.1:' + (await b.startServer(0));
    key = e.generateDuetApiKey().apiKey;
  });
  afterEach(async () => {
    await e.shutdown();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it.each(['/status', '/status/', '/api/status'])('rejects anonymous %s without data', async (route) => {
    const r = await get(route),
      body = await r.text();
    expect(r.status).toBe(401);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('www-authenticate')).toBe('Bearer');
    for (const x of [missionId, approval, 'Checking sample', 'First report', marker, 'Older mission'])
      expect(body).not.toContain(x);
    if (route === '/api/status') expect(JSON.parse(body)).toEqual({ error: 'unauthorized' });
    else expect(body).toMatch(/<input type="password" name="token"/);
  });
  it('rejects query credentials even with a valid header, and rejects expired access or a refresh token', async () => {
    for (const route of ['/status', '/api/status'])
      expect((await get(route + '?token=' + access, { 'X-API-Key': key })).status).toBe(401);
    for (const token of [expired, 'refresh-fixture'])
      expect((await get('/api/status', { Authorization: 'Bearer ' + token })).status).toBe(401);
  });
  it.each(['oauth', 'duet'] as const)(
    'supports %s via either header and excludes private fields',
    async (type) => {
      for (const name of ['Authorization', 'X-API-Key']) {
        const v = type === 'oauth' ? access : key;
        const r = await get('/api/status', { [name]: name === 'Authorization' ? 'Bearer ' + v : v });
        expect(r.status).toBe(200);
        const raw = await r.text(),
          s = JSON.parse(raw);
        expect(s.agents.map((a: any) => a.id)).toEqual(['claude', 'codex', 'antigravity', 'dots', 'duet']);
        expect(s.missions.map((m: any) => m.title)).toEqual([title, 'Older mission']);
        expect(s.missions[0]).toMatchObject({
          id: missionId,
          status: 'waiting_approval',
          chiefAgent: 'codex',
          missionMode: 'pipeline',
          pipelineStage: 'ready',
          updatedAt: expect.any(String),
          pendingApprovalsCount: 1,
          lastReport: { title: 'First report' },
        });
        expect(s.agents[1]).toMatchObject({ state: 'working', currentTask: 'Checking sample', missionId });
        expect(s.pendingApprovals[0]).toMatchObject({
          id: 'a_fixture',
          title: approval,
          description: 'Use X-API-Key: [REDACTED]',
          options: ['Keep', 'Review'],
        });
        for (const x of [
          key,
          access,
          marker,
          'archived-fixture',
          'fixture-secret-value',
          'projectPath',
          'worktreePath',
          'refreshToken',
        ])
          expect(raw).not.toContain(x);
      }
    }
  );
  it('server-renders escaped HTML, nonce CSP and mobile refresh without actions, credentials or dynamic markup', async () => {
    const r = await get('/status', { Authorization: 'Bearer ' + access }),
      html = await r.text();
    expect(r.status).toBe(200);
    expect(html).toContain('&lt;b&gt;метка&lt;/b&gt;');
    expect(html).not.toContain('<b>метка</b>');
    const nonce = r.headers.get('content-security-policy')!.match(/script-src 'nonce-([^']+)'/)![1];
    expect(html).toContain('nonce="' + nonce + '"');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(html).toContain('viewport-fit=cover');
    expect(html).toContain("fetch('/api/status'");
    expect(html).toContain("credentials:'same-origin'");
    expect(html).toContain('setTimeout(poll,5000)');
    expect(html).toContain(approval);
    for (const x of ['innerHTML', '<form', '<button', access, marker, 'fixture-secret-value'])
      expect(html).not.toContain(x);
    expect(r.headers.get('set-cookie')).toContain('HttpOnly');
    for (const route of ['/status', '/api/status'])
      expect((await fetch(base + route, { method: 'POST' })).status).toBe(405);
  });
  it.each(['duet', 'oauth'] as const)(
    'cookie for %s is read-only, revocable, and bound to an active credential',
    async (type) => {
      const r = await login(type === 'duet' ? key : access);
      expect(r.status).toBe(303);
      expect(r.headers.get('location')).toBe('/status');
      const raw = r.headers.get('set-cookie')!;
      for (const x of ['HttpOnly', 'SameSite=Strict', 'Path=/']) expect(raw).toContain(x);
      expect(raw).not.toMatch(/Domain=/);
      expect(raw).not.toContain(access);
      expect(raw).not.toContain(key);
      const Cookie = raw.split(';')[0];
      for (const route of ['/status', '/api/status']) expect((await get(route, { Cookie })).status).toBe(200);
      expect((await get('/mcp', { Cookie })).status).toBe(401);
      expect((await get('/mcp/duet', { Cookie })).status).toBe(401);
      if (type === 'duet') e.revokeDuetApiKey();
      else
        await fetch(base + '/oauth/revoke', { method: 'POST', body: new URLSearchParams({ token: access }) });
      for (const route of ['/status', '/api/status']) expect((await get(route, { Cookie })).status).toBe(401);
    }
  );
  it('throttles repeated bad form logins without consulting forwarded-for', async () => {
    for (let i = 0; i < 5; i++) expect((await login('not-a-key')).status).toBe(401);
    const r = await login('still-invalid', { 'X-Forwarded-For': '127.0.0.3' });
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBeTruthy();
  });
  it('requires auth for forwarded requests even in local mode; accepts matching forwarded HTTPS login only', async () => {
    const settings = e.getSnapshot().settings.dotsBridge;
    // Keep the existing managed ephemeral port; no public URL and no tunnel process.
    await b.applySettings({
      ...settings,
      port: Number(new URL(base).port),
      enabled: true,
      requireOAuth: false,
      autoStartTunnel: false,
    });
    const state = b.getStatus();
    base = state.localUrl;
    expect(state.statusPanelUrl).toBe(base + '/status');
    expect((await get('/api/status')).status).toBe(200);
    const forwarded = { 'X-Forwarded-Host': 'phone.fixture.test', 'X-Forwarded-Proto': 'https' };
    expect((await get('/api/status', forwarded)).status).toBe(401);
    expect((await login(key, { ...forwarded, Origin: 'https://other.fixture.test' })).status).toBe(403);
    const r = await login(key, { ...forwarded, Origin: 'https://phone.fixture.test' });
    expect(r.status).toBe(303);
    const cookie = r.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^__Host-acc_status=/);
    expect(cookie).toContain('; Secure');
    expect((await get('/api/status', { ...forwarded, Cookie: cookie.split(';')[0] })).status).toBe(200);
    expect(
      (
        await get('/api/status', {
          ...forwarded,
          'X-Forwarded-Host': 'other.fixture.test',
          Cookie: cookie.split(';')[0],
        })
      ).status
    ).toBe(401);
  });
  it('omits generated labels and acceptance bodies that copy an assignment; does not reveal a truncated key', async () => {
    const m = e.getSnapshot().missions.find((x) => x.id === missionId)!;
    const directive = 'Task: ' + key + ' private instructions';
    m.directives[0].text = directive;
    m.title = directive.slice(0, 32) + '…';
    m.approvals[0].kind = 'pipeline_acceptance';
    m.approvals[0].description = directive;
    e.getSnapshot().liveAgents.codex.currentTask = 'Прямой диалог: ' + directive.slice(0, 28);
    const r = await get('/api/status', { 'X-API-Key': key }),
      raw = await r.text();
    expect(r.status).toBe(200);
    expect(raw).not.toContain(key.slice(0, 20));
    expect(raw).not.toContain('private instructions');
    expect(JSON.parse(raw).missions[0].title).toBe('Миссия ' + m.id);
  });
  it('accepts a no-referrer browser form with Origin:null only when its cookie-bound proof matches', async () => {
    const page = await get('/status');
    const cookie = page.headers.get('set-cookie')!.split(';')[0];
    const proof = /name="proof" value="([^"]+)"/.exec(await page.text())![1];
    const post = (headers: Record<string, string>, someProof: string) =>
      fetch(base + '/status/auth', {
        method: 'POST',
        redirect: 'manual',
        headers: { Origin: 'null', ...headers },
        body: new URLSearchParams({ token: key, proof: someProof }),
      });
    expect((await post({}, proof)).status).toBe(403);
    expect((await post({ Cookie: cookie }, 'wrong')).status).toBe(403);
    expect((await post({ Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' }, proof)).status).toBe(403);
    expect((await post({ Cookie: cookie }, proof)).status).toBe(303);
  });
  it('session TTL is absolute, independent of the lifetime of the OAuth token', () => {
    let now = 1;
    const s = new PanelSessions(() => now),
      binding = credentialBinding('oauth', access);
    const cookie = s.issue(binding, 'https://fixture.test', true).split(';')[0];
    expect(s.valid(cookie, 'https://fixture.test', true, () => true)).toBe(true);
    now += 16 * 60 * 1000;
    expect(s.valid(cookie, 'https://fixture.test', true, () => true)).toBe(false);
  });
});