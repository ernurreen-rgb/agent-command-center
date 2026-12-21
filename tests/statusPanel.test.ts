import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {createBoardReader,PUBLIC_REPO,PRIVATE_BOARD_REPO} from '../electron/orchestrator/prBoard';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import { DotsBridgeServer } from '../electron/orchestrator/dotsBridge';
import { acceptanceBody } from '../electron/orchestrator/pipeline';
import * as cli from '../electron/orchestrator/cliDetect';
import * as runners from '../electron/orchestrator/runners';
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
    e = new OrchestratorEngine(dir, process.cwd(), {
      onNotify() {},
      onStreamEvent() {},
      onSnapshotChanged() {},
    });
    b = (e as any).dotsBridge;
    // Default public board is present; no test uses the host gh binary or reads actual PRs.
    (e as any).readBoard=createBoardReader(async()=>({data:{repository:{nameWithOwner:PUBLIC_REPO,isPrivate:false,
      pullRequests:{nodes:[],pageInfo:{hasNextPage:false,endCursor:null}}}}}));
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
    const fixture = b as unknown as {state:{tokens: Array<{agent: string; role: string; resource: string;
      accessToken: string; refreshToken: string; expiresAt: number}>}};
    const boundGrant = { agent: 'dots', role: 'general', resource: base + '/mcp' };
    fixture.state.tokens.push(
      { ...boundGrant, accessToken: access, refreshToken: 'refresh-fixture', expiresAt: Date.now() + 60000 },
      { ...boundGrant, accessToken: expired, refreshToken: 'old-fixture', expiresAt: Date.now() - 60000 },
    );
    key = e.generateDuetApiKey().apiKey;
  });
  afterEach(async () => {
    await e.shutdown();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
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
  it('shows safe desktop queue state through real SSR and authenticated status JSON',async()=>{
    expect(e.mergeQueue.enqueue(17,'desktop').ok).toBe(true);
    const h={'X-API-Key':key};
    const api=await (await get('/api/status',h)).text();
    expect(JSON.parse(api).mergeQueue).toMatchObject({allowMergeToMain:false,running:false,items:[{prNumber:17,stage:'queued'}]});
    expect(api).not.toContain(key);expect(api).not.toContain('review.txt');
    const cookie=(await login(key)).headers.get('set-cookie')!.split(';')[0];
    const html=await (await get('/status',{Cookie:cookie})).text();
    expect(html).toContain('Очередь слияния');expect(html).toContain('PR #17');
    expect(html).toContain('Слияние в main выключено');expect(html).not.toContain(key);
  });
  it('desktop grant names one phone session, not a shared credential; SSR, JSON, expiry and remote errors do not disclose another board',async()=>{
    const privateRepo=PRIVATE_BOARD_REPO,privateHead='a'.repeat(40),publicHead='b'.repeat(40),rawMarker='FAKE-TOKEN-HIDDEN';
    const read=vi.fn(async(a:string[])=>{
      const repo=a.includes('name=agent-command-center')?PUBLIC_REPO:privateRepo,head=repo===PUBLIC_REPO?publicHead:privateHead;
      return {data:{repository:{nameWithOwner:repo,isPrivate:repo!==PUBLIC_REPO,pullRequests:{nodes:[{number:9,headRefOid:head,baseRefName:'main',
        headRefName:'feature',headRepository:{nameWithOwner:repo},title:rawMarker,commits:{nodes:[{commit:{oid:head,statusCheckRollup:{state:'SUCCESS'}}}]}}],
        pageInfo:{hasNextPage:false,endCursor:null}}}}};
    });
    (e as any).readBoard=createBoardReader(read);
    const one=(await login(key)).headers.get('set-cookie')!.split(';')[0],two=(await login(key)).headers.get('set-cookie')!.split(';')[0];
    const first=(await (await get('/api/status',{Cookie:one})).json()).board;
    expect(first.viewer).toMatch(/^[A-F0-9]{16}$/);expect(first.rows.map((r:any)=>r.repo)).toEqual([PUBLIC_REPO]);
    e.updateSettings({prBoard:{enabled:true,ownerSession:first.viewer}});
    const yes=await (await get('/status',{Cookie:one})).text();expect(yes).toContain(privateHead);expect(yes).toContain('https://github.com/'+privateRepo+'/pull/9');
    expect(yes).not.toContain(rawMarker);expect(yes).not.toContain(key);expect(yes).not.toContain(one.split('=')[1]);
    expect((await (await get('/api/status',{Cookie:one})).json()).board.rows.map((r:any)=>r.repo)).toEqual([PUBLIC_REPO,privateRepo]);
    expect(read.mock.calls.flatMap(([args])=>args).filter(a=>a.startsWith('name='))).toEqual(['name=agent-command-center','name='+privateRepo.split('/')[1]]);
    for(const headers of [{Cookie:two},{Authorization:'Bearer '+key},{'X-API-Key':first.viewer}]){
      const no=await (await get('/api/status',headers as Record<string,string>)).text();
      expect(no).not.toContain(privateHead);expect(no).not.toContain(privateRepo);expect(no).not.toContain(rawMarker);
      const noHtml=await (await get('/status',headers as Record<string,string>)).text();expect(noHtml).not.toContain(privateHead);expect(noHtml).not.toContain(privateRepo);
    }
    e.updateSettings({prBoard:{enabled:true}});const revoked=await (await get('/status',{Cookie:one})).text();
    expect(revoked).not.toContain(privateHead);expect(revoked).not.toContain(privateRepo);
    const deniedJson=await (await get('/api/status',{Cookie:one})).text();expect(deniedJson).not.toContain(privateHead);expect(deniedJson).not.toContain(privateRepo);
    b.generateDuetApiKey();expect((await get('/api/status',{Cookie:one})).status).toBe(401);
  });
  it('forwards no private lookup or failure details to strangers, even while an owner is bound',async()=>{
    const read=vi.fn(async(a:string[])=>{
      if(a.includes('name=agent-command-center'))return {data:{repository:{nameWithOwner:PUBLIC_REPO,isPrivate:false,
        pullRequests:{nodes:[],pageInfo:{hasNextPage:false,endCursor:null}}}}};
      throw Error('fixture gh private stderr with a secret marker');
    });
    (e as any).readBoard=createBoardReader(read);
    const good=(await login(key)).headers.get('set-cookie')!.split(';')[0];
    const stranger=(await login(key)).headers.get('set-cookie')!.split(';')[0];
    const label=(await (await get('/api/status',{Cookie:good})).json()).board.viewer;
    e.updateSettings({prBoard:{enabled:true,ownerSession:label}});
    for(const route of ['/status','/api/status']){
      const noAuth=await get(route),guest=await get(route,{Cookie:stranger});
      expect(noAuth.status).toBe(401);
      for(const res of [noAuth,guest])expect(await res.text()).not.toContain(PRIVATE_BOARD_REPO);
    }
    expect(read).toHaveBeenCalledTimes(1);
    const result=await (await get('/api/status',{Cookie:good})).text();
    expect(JSON.parse(result).board.unavailable).toEqual([PRIVATE_BOARD_REPO]);
    expect(result).not.toContain('secret marker');
    expect(read).toHaveBeenCalledTimes(2);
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
      for (const x of ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=43200']) expect(raw).toContain(x);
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
  it('rejects an unrevoked cookie as soon as the underlying OAuth token expires', async () => {
    const r = await login(access);
    expect(r.status).toBe(303);
    const Cookie = r.headers.get('set-cookie')!.split(';')[0];
    expect((await get('/api/status', { Cookie })).status).toBe(200);
    (b as any).state.tokens.find((entry: { accessToken: string }) => entry.accessToken === access).expiresAt =
      Date.now() - 1;
    expect((await get('/api/status', { Cookie })).status).toBe(401);
  });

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
  it('preserves meaningful redacted labels and a concise approval excerpt, not the raw pipeline evidence', async () => {
    const m = e.getSnapshot().missions.find((x) => x.id === missionId)!;
    const task = 'Сверить отчёт по демо: ' + key;
    m.directives[0].text = task;
    m.title = task.slice(0, 32) + '…'; // emulate a legacy label clipped inside the token
    m.reports[0].title = 'Проверка: ' + key;
    m.reports[0].summary = 'Вердикт: можно принять.';
    m.reports[0].status = 'needs_approval';
    m.approvals[0].kind = 'pipeline_acceptance';
    m.approvals[0].title = 'Принять ' + key;
    m.approvals[0].options = ['Сверить ' + key, 'Отложить'];
    m.approvals[0].description = acceptanceBody(marker, 'fixture-worker-output', 'fixture-review-internal', {
      isGitRepo: true,
      diff: 'fixture-raw-diff',
      changedFiles: [],
      worktreePath: '',
      canMerge: false,
    });
    e.getSnapshot().liveAgents.codex.currentTask = 'Сверка по демо: ' + key;
    const r = await get('/api/status', { 'X-API-Key': key });
    const raw = await r.text(),
      data = JSON.parse(raw);
    expect(r.status).toBe(200);
    expect(data.missions[0].title).toContain('Сверить отчёт по демо');
    expect(data.missions[0].lastReport.title).toBe('Проверка: [REDACTED]');
    expect(data.agents[1].currentTask).toBe('Сверка по демо: [REDACTED]');
    expect(data.pendingApprovals[0]).toMatchObject({
      title: 'Принять [REDACTED]',
      options: ['Сверить [REDACTED]', 'Отложить'],
    });
    expect(data.pendingApprovals[0].description).toContain('Решение не сливает ветку');
    expect(data.pendingApprovals[0].description).toContain(m.reports[0].summary);
    for (const privatePart of [
      key.slice(0, 20),
      marker,
      'fixture-worker-output',
      'fixture-review-internal',
      'fixture-raw-diff',
    ])
      expect(raw).not.toContain(privatePart);
  });

  it.each(['chief', 'direct'] as const)(
    'sanitizes %s titles when starting a new mission or an empty draft',
    async (mode) => {
      e.updateSettings({ workspaceMode: 'direct', missionMode: 'chief', projectPath: dir });
      const snapshot = e.getSnapshot();
      snapshot.cliStatuses.codex.installed = true;
      snapshot.liveAgents.codex = { agent: 'codex', state: 'idle' };
      vi.spyOn(cli, 'probeAllAuthQuotas').mockResolvedValue(snapshot.authQuotas);
      vi.spyOn(e, 'getMissionDiff').mockResolvedValue({
        isGitRepo: false,
        diff: '',
        changedFiles: [],
        worktreePath: '',
        canMerge: false,
      });
      vi.spyOn(runners, 'runCliAgent').mockResolvedValue({
        ok: true,
        aborted: false,
        exitCode: 0,
        outputText: 'Ready',
        usage: {},
      });
      for (const draft of [
        undefined,
        e.createMission({ workspaceMode: 'direct', projectPath: dir, missionMode: 'chief' }).id,
      ]) {
        const prefix = 'Открытая задача: ' + 'x'.repeat(20) + ' ';
        const text = prefix + key + ' и итоговая сверка';
        const started =
          mode === 'chief'
            ? await e.sendDirective({ missionId: draft, text, chiefAgent: 'codex' })
            : await e.sendDirectMessage({ missionId: draft, text, targetAgent: 'codex' });
        expect(started.ok).toBe(true);
        const m = e.getSnapshot().missions.find((x) => x.id === started.missionId)!;
        expect(m.title).toContain(prefix + '[REDACTED]');
        expect(m.title).not.toContain(key.slice(0, 12));
        expect(m.title.length).toBeLessThanOrEqual(53);
        const res = await get('/api/status', { 'X-API-Key': key });
        const data = (await res.json()) as { missions: { id: string; title: string }[] };
        expect(data.missions.find((x) => x.id === m.id)?.title).toBe(m.title);
        await vi.waitFor(() => expect(m.status).toBe('completed'));
      }
    }
  );

  it('clips redacted descriptions but keeps ordinary links in approval metadata', async () => {
    const m = e.getSnapshot().missions.find((x) => x.id === missionId)!;
    const pr = 'https://github.com/example/project/pull/12';
    m.approvals[0].description = 'Check ' + pr + ' with Bearer ' + key + ' ' + 'ordinary text '.repeat(40);
    const r = await get('/api/status', { 'X-API-Key': key });
    const { pendingApprovals } = (await r.json()) as { pendingApprovals: { description: string }[] };
    expect(pendingApprovals[0].description).toContain('Check ' + pr + ' with Bearer [REDACTED]');
    expect(pendingApprovals[0].description.length).toBe(360);
    expect(pendingApprovals[0].description).toMatch(/…$/);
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
    now += 12 * 60 * 60_000 - 1;
    expect(s.valid(cookie, 'https://fixture.test', true, () => true)).toBe(true);
    now += 1;
    expect(s.valid(cookie, 'https://fixture.test', true, () => true)).toBe(false);
  });
});
