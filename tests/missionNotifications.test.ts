import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeEach, afterEach, expect, describe, it, vi } from 'vitest';
import { DotsBridgeServer } from '../electron/orchestrator/dotsBridge';
import { credentialBinding } from '../electron/orchestrator/panelSessions';
import { StateStore } from '../electron/orchestrator/store';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import * as runners from '../electron/orchestrator/runners';
import * as cli from '../electron/orchestrator/cliDetect';

describe('bounded Duet mission notices, loopback only', () => {
  let dir: string, url: string, server: http.Server, bridge: DotsBridgeServer;
  const signed = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
  const secret = 'private-fixture-token';
  const pr = 'https://github.com/example/project/pull/12';
  type Call = { path: string; body: string; headers: http.IncomingHttpHeaders };
  let calls: Call[], responses: Record<string, (number | 'disconnect' | 'pending')[]>;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-notices-'));
    calls = [];
    responses = {};
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (x) => chunks.push(x));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString(),
          route = (req.url ?? '').split('?')[0];
        calls.push({ path: route, body, headers: req.headers });
        const status = responses[route]?.shift() ?? 200;
        if (status === 'pending') return;
        if (status === 'disconnect') {
          req.socket.destroy();
          return;
        }
        res.writeHead(status);
        res.end(JSON.stringify({ status }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  });
  afterEach(async () => {
    bridge?.shutdown();
    await new Promise<void>((r) => server.close(() => r()));
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function setup(subscription = false, delays = [0, 0], otherChannel = false) {
    const subscriptions = subscription
      ? [
          {
            id: 's_fixture', binding:'key:'+credentialBinding('duet','notice-fixture-key').fingerprint,
            agent: 'duet',
            eventName: 'app.message.created',
            channel: 'duet',
            url: url + '/event?token=fixture-query',
            secret: signed,
            createdAt: new Date().toISOString(),
            refreshBefore: new Date(Date.now() + 60_000).toISOString(),
          },
        ]
      : [];
    if (otherChannel) subscriptions.push({ ...subscriptions[0], id: 's_other', channel: 'other', url: url + '/other' });
    fs.writeFileSync(
      path.join(dir, 'dots-bridge-state.json'),
      JSON.stringify({ subscriptions, tokens: [], clients: [], duetApiKey:'notice-fixture-key' })
    );
    bridge = new DotsBridgeServer(
      dir,
      {
        ...new StateStore(dir).getSettings().dotsBridge,
        duetWebhookUrl: url + '/hook?token=fixture-query',
        duetWebhookToken: secret,
      },
      {
        onStatusChanged() {},
        onGetTeamStatus: async () => ({}),
        onGetProjectDiff: async () => ({}),
        onDelegateLocal: async () => ({ ok: true, agent: 'codex', output: '' }),
        onSendReport: async () => ({ ok: true, reportId: 'x' }),
      },
      { backoffMs: delays }
    );
  }
  const meta = (event = 'mission_completed', mission_id = 'm_one') => ({
    event,
    mission_id,
    status: event.replace('mission_', ''),
    title: 'Test ' + secret,
    last_report_summary: 'OK ' + signed,
  });
  it.each(['mission_completed', 'mission_aborted', 'report_needs_approval'])(
    'sends a signed short %s event without Routine duplication',
    async (event) => {
      setup(true);
      expect((await bridge.fireDuetWake('Update', meta(event))).ok).toBe(true);
      expect(calls).toHaveLength(1);
      const c = calls[0];
      expect(c.path).toBe('/event');
      expect(c.body).not.toContain(secret);
      expect(c.body).not.toContain(signed);
      const p = JSON.parse(c.body);
      expect(p).toMatchObject({
        name: 'app.message.created',
        data: {
          event,
          mission_id: 'm_one',
          channel: 'duet',
          from: 'acc',
          title: 'Test [REDACTED]',
          last_report_summary: 'OK [REDACTED]',
        },
      });
      const sig =
        'v1,' +
        crypto
          .createHmac('sha256', Buffer.alloc(32, 7))
          .update(c.headers['webhook-id'] + '.' + c.headers['webhook-timestamp'] + '.' + c.body)
          .digest('base64');
      expect(c.headers['webhook-signature']).toBe(sig);
      const log = fs.readFileSync(path.join(dir, 'duet-webhook.log'), 'utf8');
      expect(log).not.toContain(secret);
      expect(log).not.toContain(signed);
      expect(log).not.toContain('fixture-query');
      expect(JSON.parse(log)).toMatchObject({ event, channel: 'mcp_event', attempts: 1, outcome: 'fired' });
    }
  );
  it('falls back after a failed subscription; retries transient failures only, preserving event ID', async () => {
    setup(true);
    responses['/event'] = [500, 'disconnect', 503];
    responses['/hook'] = ['disconnect', 200];
    expect((await bridge.fireDuetWake('Update', meta())).ok).toBe(true);
    expect(calls.map((c) => c.path)).toEqual(['/event', '/event', '/event', '/hook', '/hook']);
    expect(new Set(calls.slice(0, 3).map((c) => c.headers['webhook-id'])).size).toBe(1);
    expect(JSON.parse(calls.at(-1)!.body)).toMatchObject({
      event: 'mission_completed',
      last_report_summary: 'OK [REDACTED]',
    });
    const log = fs
      .readFileSync(path.join(dir, 'duet-webhook.log'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    expect(log.map((r) => r.attempts)).toEqual([1, 2, 3, 1, 2]);
  });
  it.each([400, 401, 403, 404, 429, 529])(
    'does not retry HTTP %d; rate limits protect other missions',
    async (status) => {
      setup();
      responses['/hook'] = [status];
      expect((await bridge.fireDuetWake('Update', meta())).status).toBe(status);
      expect(calls).toHaveLength(1);
      if (status === 429 || status === 529) {
        expect((await bridge.fireDuetWake('B', meta('mission_failed', 'm_two'))).skipped).toBe('cooldown');
        expect(calls).toHaveLength(1);
      }
    }
  );
  it('distinct state changes and separate missions do not suppress each other', async () => {
    setup();
    for (const m of [meta(), meta('mission_completed', 'm_two'), meta('report_needs_approval')])
      expect((await bridge.fireDuetWake('Update', m)).ok).toBe(true);
    expect((await bridge.fireDuetWake('Update', meta())).skipped).toBe('cooldown');
    expect(calls).toHaveLength(3);
  });
  it('shutdown cancels a pending retry immediately', async () => {
    setup(false, [60_000, 60_000]);
    responses['/hook'] = [500, 200];
    const pending = bridge.fireDuetWake('Update', meta());
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'duet-webhook.log'))).toBe(true));
    bridge.shutdown();
    expect((await pending).skipped).toBe('shutdown');
    expect(calls).toHaveLength(1);
  });
  it('cancels an in-flight request on shutdown without a spurious error entry', async () => {
    setup();
    responses['/hook'] = ['pending'];
    const pending = bridge.fireDuetWake('Update', meta());
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    bridge.shutdown();
    expect(await pending).toMatchObject({ ok: false, skipped: 'shutdown' });
    expect(fs.existsSync(path.join(dir, 'duet-webhook.log'))).toBe(false);
  });

  it('preserves an approval title, a redacted description and a normal PR URL in the webhook', async () => {
    setup();
    expect(
      (
        await bridge.fireDuetWake('Review requested', {
          ...meta('approval_needed'),
          approval_id: 'a_fixture',
          approval_title: 'Review PR',
          approval_description: 'Check ' + pr + ' (key: ' + signed + ')',
        })
      ).ok
    ).toBe(true);
    expect(JSON.parse(calls[0].body)).toMatchObject({
      approval_id: 'a_fixture',
      approval_title: 'Review PR',
      approval_description: 'Check ' + pr + ' (key: [REDACTED])',
    });
    expect(calls[0].body).toContain('Approval details: Check ' + pr);
    expect(calls[0].body).not.toContain(signed);
  });

  it.each(['completed', 'failed', 'aborted', 'blocked'])(
    'delivers a Duet-origin %s transition once on the duet channel with only a short report preview', async status => {
      setup(true, [0, 0], true);
      const e = new OrchestratorEngine(dir, process.cwd(), { onNotify() {}, onSnapshotChanged() {}, onStreamEvent() {} });
      try {
        // Actual PR #3 delivery to the fake subscription, instead of contacting Duet.
        const engineBridge = (e as any).dotsBridge as DotsBridgeServer;
        // Snapshot projection normally probes installed tunnel executables on Windows;
        // those synchronous OS calls are irrelevant to this isolated delivery test.
        vi.spyOn(engineBridge, 'getStatus').mockReturnValue(bridge.getStatus());
        let received!: (result: Awaited<ReturnType<typeof bridge.fireDuetWake>>) => void;
        const delivered = new Promise<Awaited<ReturnType<typeof bridge.fireDuetWake>>>(r => { received = r; });
        const wake = vi.spyOn(engineBridge, 'fireDuetWake').mockImplementation(async (...args) => {
          const result = await bridge.fireDuetWake(...args);
          received(result);
          return result;
        });
        const snap = e.getSnapshot();
        snap.cliStatuses.codex.installed = true;
        e.updateSettings({projectPath:dir, workspaceMode:'direct'});
        vi.spyOn(cli, 'probeAllAuthQuotas').mockResolvedValue(snap.authQuotas);
        vi.spyOn(e,'getMissionDiff').mockResolvedValue({isGitRepo:false,worktreePath:'',changedFiles:[],diff:'',canMerge:false});
        let settle!: (r: runners.RunAgentResult) => void;
        vi.spyOn(runners,'runCliAgent').mockImplementation(() => new Promise(r => { settle = r; }));
        const {missionId} = await e.sendDirective({text:'Review',chiefAgent:'codex',source:'duet'});
        await (e as any).handleReport({missionId,author:'codex',title:'Findings',status:status === 'blocked' ? 'blocked' : 'done',
          summary:['First ' + signed,'Second','Third','Fourth-private'].join('\n')});
        if (status === 'aborted') e.abortMission(missionId);
        settle({ok:status !== 'failed',aborted:status === 'aborted',exitCode:status === 'failed'?1:0,usage:{},outputText:'not the report'});
        expect(await delivered).toMatchObject({ok:true});
        expect(wake).toHaveBeenCalledTimes(1);
        expect(calls).toHaveLength(1);
        expect(calls[0].path).toBe('/event');
        expect(JSON.parse(calls[0].body).data).toMatchObject({event:'mission_finished',channel:'duet',mission_id:missionId,
          remote_source:'duet',title:'Review',status,last_report_summary:'First [REDACTED]\nSecond\nThird'});
        for (const hidden of [signed,'Fourth-private','not the report']) expect(calls[0].body).not.toContain(hidden);
        expect(e.getSnapshot().missions.find(m => m.id === missionId)?.status).toBe(status);
        expect(await (e as any).handleGetTeamStatus(missionId)).toMatchObject({agents:expect.arrayContaining([
          expect.objectContaining({id:'codex',availability:expect.objectContaining({last_error:status === 'failed'?'run_error':null})})])});
      } finally { await e.shutdown(); }
    }
  );

  it.each(['direct', 'chief'])(
    'engine sends terminal %s notifications and suppresses late duplicate aborts and self-authored report wakes',
    async (mode) => {
      const e = new OrchestratorEngine(dir, process.cwd(), {
        onNotify() {},
        onSnapshotChanged() {},
        onStreamEvent() {},
      });
      try {
        const wake = vi.spyOn(DotsBridgeServer.prototype, 'fireDuetWake').mockResolvedValue({ ok: true });
        const source = e.getSnapshot();
        source.cliStatuses.codex.installed = true;
        e.updateSettings({ workspaceMode: 'direct', projectPath: dir });
        vi.spyOn(cli, 'probeAllAuthQuotas').mockResolvedValue(source.authQuotas);
        vi.spyOn(e, 'getMissionDiff').mockResolvedValue({
          isGitRepo: false,
          worktreePath: '',
          changedFiles: [],
          diff: '',
          canMerge: false,
        });
        const run = vi.spyOn(runners, 'runCliAgent');
        for (const status of ['completed', 'failed', 'aborted']) {
          let settle!: (v: runners.RunAgentResult) => void;
          run.mockImplementation(
            () =>
              new Promise((r) => {
                settle = r;
              })
          );
          const { missionId } =
            mode === 'direct'
              ? await e.sendDirectMessage({ text: 'Проверка ' + signed, targetAgent: 'codex' })
              : await e.sendDirective({ text: 'Проверка ' + signed, chiefAgent: 'codex' });
          if (status === 'aborted') e.abortMission(missionId);
          settle({
            ok: status === 'completed',
            aborted: status === 'aborted',
            exitCode: 0,
            outputText: 'Проверка готова: ' + pr + ' ' + signed,
            errorText: status === 'failed' ? 'Error: fixture failed' : undefined,
            usage: {},
          });
          await vi.waitFor(() =>
            expect(e.getSnapshot().missions.find((m) => m.id === missionId)!.runs[0].status).toBe(status)
          );
          const used = wake.mock.calls.filter((x) => x[1]?.mission_id === missionId);
          expect(used).toHaveLength(1);
          const [reason, notice] = used[0];
          expect(notice).toMatchObject({ event: 'mission_' + status, title: 'Проверка [REDACTED]' });
          expect(reason).toMatch(/^Миссия /);
          expect(JSON.stringify(used[0])).not.toContain(signed);
          if (status !== 'aborted') expect(notice?.last_report_summary).toContain(pr);
          if (status === 'failed') expect(notice?.last_report_summary).toContain('Error: fixture failed');
          if (status === 'aborted') expect(notice?.last_report_summary).not.toContain(pr);
        }
        const m = e.getSnapshot().missions[0];
        const before = wake.mock.calls.length;
        const report = {
          missionId: m.id,
          author: 'codex',
          title: 'Confirm',
          summary: 'Clip ' + signed + ' ' + pr,
          status: 'needs_approval',
        };
        await (e as any).handleReport(report);
        await (e as any).handleReport({ ...report, author: 'duet' });
        expect(wake).toHaveBeenCalledTimes(before + 1);
        expect(wake.mock.calls.at(-1)?.[1]).toMatchObject({
          event: 'report_needs_approval',
          last_report_summary: 'Clip [REDACTED] ' + pr,
        });
        const pending = (e as any).handleRequestApproval({
          missionId: m.id,
          author: 'codex',
          title: 'Сверить ' + signed,
          description: 'Детали: ' + pr,
        });
        const approval = m.approvals.at(-1)!;
        const [reason, notice] = wake.mock.calls.at(-1)!;
        expect(reason).toContain('Сверить [REDACTED]');
        expect(notice).toMatchObject({
          event: 'approval_needed',
          approval_title: 'Сверить [REDACTED]',
          approval_description: 'Детали: ' + pr,
        });
        e.resolveApproval(approval.id, 'Одобрить');
        await pending;
      } finally {
        await e.shutdown();
      }
    }
  );
});
