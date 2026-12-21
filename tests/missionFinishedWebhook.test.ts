import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrchestratorEngine } from '../electron/orchestrator/engine';
import { DotsBridgeServer } from '../electron/orchestrator/dotsBridge';
import { noticeText, reportPreview } from '../electron/orchestrator/missionNotice';
import { StateStore } from '../electron/orchestrator/store';
import type { Mission } from '../electron/orchestrator/types';
import * as runners from '../electron/orchestrator/runners';
import * as cli from '../electron/orchestrator/cliDetect';

describe('mission finish delivery, isolated state and loopback receivers only', () => {
  let dir: string, origin: string, receiver: http.Server, engine: OrchestratorEngine;
  const token = 'fixture-notification-credential';
  const headers: http.IncomingHttpHeaders[] = [];
  const bodies: Record<string,string>[] = [];
  let responses: Array<number | 'reset'>;
  const hidden = ['private-fixture', token, 'fixture-query', 'fixture-hook', 'key-material',
    'sk-proj-abcdefghijklmnopqrstuvwxyz', 'eyJabcdefghijklmn.aaaaaaaaaaaaa.bbbbbbbbbbbbb', 'fakeAuthorization'];
  const sample = () => ['Public verdict', '<thought>private-fixture</thought> ' + token,
    'Authorization: Bearer fakeAuthorization', origin + '/fixture-hook?token=fixture-query',
    'path ' + 'fixture-hook',
    '-----BEGIN PRIVATE KEY-----\nkey-material\n-----END PRIVATE KEY-----',
    hidden[5], hidden[6], 'Public end'].join(' ');
  function startEngine() {
    engine = new OrchestratorEngine(dir, process.cwd(), {onNotify(){}, onSnapshotChanged(){}, onStreamEvent(){}});
    const bridge = (engine as any).dotsBridge as DotsBridgeServer;
    // Do not probe the host tunnel executables at each snapshot.
    vi.spyOn(bridge, 'getStatus').mockReturnValue(bridge.getStatus());
    (bridge as any).wakeOptions.backoffMs = [1, 1];
    const snap = engine.getSnapshot();
    snap.cliStatuses.codex.installed = true;
    vi.spyOn(cli, 'probeAllAuthQuotas').mockResolvedValue(snap.authQuotas);
    vi.spyOn(engine, 'getMissionDiff').mockResolvedValue({isGitRepo:false,worktreePath:'',changedFiles:[],diff:'',canMerge:false});
    return bridge;
  }
  const configure = (url:string, auth=token, enabled=true) => {
    engine.updateSettings({projectPath:dir, workspaceMode:'direct', dotsBridge:{...engine.getSnapshot().settings.dotsBridge,
      notifyOnMissionFinish:enabled, duetWebhookUrl:url, duetWebhookToken:auth}});
  };
  beforeEach(async () => {
    dir=fs.mkdtempSync(path.join(os.tmpdir(),'acc-finish-'));
    bodies.length=0; headers.length=0; responses=[];
    receiver=http.createServer(async (req,res) => {
      const chunks:Buffer[]=[]; for await (const part of req) chunks.push(part);
      headers.push(req.headers); bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      const status=responses.shift() ?? 200;
      if (status==='reset') { req.socket.destroy(); return; }
      res.writeHead(status,{connection:'close'}); res.end('private-fixture'); // never log receiver bodies
    });
    await new Promise<void>(resolve=>receiver.listen(0,'127.0.0.1',resolve));
    origin='http://127.0.0.1:'+(receiver.address() as {port:number}).port;
    startEngine();
  });
  afterEach(async () => {
    await engine.shutdown(); receiver.closeAllConnections();
    await new Promise<void>(resolve=>receiver.close(()=>resolve()));
    vi.restoreAllMocks(); fs.rmSync(dir,{recursive:true,force:true});
  });
  const runResult = (ok:boolean) => ({ok, aborted:false, exitCode:ok?0:1, outputText:sample(), usage:{}});
  const mission = (id:string) => engine.getSnapshot().missions.find(m=>m.id===id)!;
  async function delivery(m:Mission, index=0) {
    await vi.waitFor(()=>expect(m.webhookDeliveries?.[index]?.outcome).toMatch(/^(?!pending$).+/), {timeout:7000});
    return m.webhookDeliveries![index];
  }
  const assertClean = (s:string) => { for(const value of hidden) expect(s).not.toContain(value); };
  it.each(['generic','routine'])('sends all four states through real mission paths (%s)', async kind=>{
    configure(origin+(kind==='routine'?'/v1/claude_code/routines/fixture-hook/fire':'/fixture-hook?token=fixture-query'));
    for(const status of ['completed','failed','blocked','waiting_approval'] as const) {
      let resolveRun!: (r:runners.RunAgentResult)=>void;
      vi.spyOn(runners,'runCliAgent').mockImplementation(()=>new Promise(r=>{resolveRun=r;}));
      const direct=status==='failed';
      const title = 'Fixture '+status+' <thinking>private-fixture</thinking> '+token;
      const {missionId}=direct ? await engine.sendDirectMessage({text:title,targetAgent:'codex'}) :
        await engine.sendDirective({text:title,chiefAgent:'codex'});
      const m=mission(missionId);
      if(status==='waiting_approval') {
        const gate=(engine as any).handleRequestApproval({missionId,author:'codex',title:sample(),description:sample()});
        expect((await delivery(m)).status).toBe(status);
        expect(engine.resolveApproval(m.approvals[0].id,'Одобрить').ok).toBe(true);
        await gate;
      } else {
        if(!direct) await (engine as any).handleReport({missionId,author:'codex',title:sample(),
          summary:sample(),status:status==='blocked'?'blocked':'done'});
        resolveRun(runResult(status!=='failed'));
      }
      const entry=await delivery(m);
      expect(entry).toMatchObject({status,outcome:'delivered',attempts:1,httpStatus:200,targetOrigin:origin,channel:'webhook'});
      const data=bodies.at(-1)!;
      if(kind==='generic') {
        expect(data).toMatchObject({mission_id:missionId,title:expect.stringContaining('Fixture '+status),
          status,summary:expect.stringContaining('Public verdict')});
        expect(data.summary.length).toBeLessThanOrEqual(320);
      } else {
        expect(Object.keys(data)).toEqual(['text']);
        for(const phrase of ['Mission ID: '+missionId,'Mission title: Fixture '+status,'Mission status: '+status,'Public verdict'])
          expect(data.text).toContain(phrase);
      }
      assertClean(JSON.stringify(data)); assertClean(JSON.stringify(entry));
      const result=await (engine as any).handleCloudControl('duet','get_mission_feed',{mission_id:missionId},true,undefined,()=>true);
      expect(result.entries).toContainEqual(expect.objectContaining({kind:'webhook_delivery',text:expect.stringContaining('delivered HTTP 200')}));
      assertClean(JSON.stringify(result));
      if(status==='waiting_approval') {
        resolveRun(runResult(true));
        expect((await delivery(m,1)).status).toBe('completed');
      }
      expect(m.reports.some(r=>r.id.startsWith('wake_'))).toBe(false);
    }
    expect(bodies).toHaveLength(5);
    assertClean(fs.readFileSync(path.join(dir,'duet-webhook.log'),'utf8'));
  });
  it('ignores repeated transitions past cooldown and across restart; a new directive is distinct',async()=>{
    configure(origin+'/fixture-hook');
    vi.spyOn(runners,'runCliAgent').mockResolvedValue(runResult(true));
    const {missionId}=await engine.sendDirectMessage({text:'first',targetAgent:'codex'});
    const first=mission(missionId); await delivery(first);
    vi.spyOn(Date,'now').mockReturnValue(Date.now()+180_000);
    (engine as any).notifyTerminal(first); (engine as any).notifyTerminal(first);
    await engine.shutdown(); startEngine();
    const reloaded=mission(missionId);
    expect(reloaded.webhookDeliveries).toEqual(first.webhookDeliveries);
    (engine as any).notifyTerminal(reloaded);
    await engine.sendDirectMessage({missionId,text:'follow-up',targetAgent:'codex'});
    const next=await delivery(reloaded,1);
    expect(next.id).not.toBe(first.webhookDeliveries![0].id);
    expect(bodies).toHaveLength(2);
  });
  it('does not replay a durably claimed transition interrupted before acknowledgment',async()=>{
    configure(origin+'/fixture-hook');
    vi.spyOn((engine as any).dotsBridge as DotsBridgeServer,'fireDuetWake').mockImplementation(()=>new Promise(()=>{}));
    vi.spyOn(runners,'runCliAgent').mockResolvedValue(runResult(true));
    const {missionId}=await engine.sendDirectMessage({text:'interrupted',targetAgent:'codex'});
    await vi.waitFor(()=>expect(mission(missionId).webhookDeliveries?.[0].outcome).toBe('pending'));
    await engine.shutdown(); startEngine();
    const restored=mission(missionId);
    expect(restored.webhookDeliveries?.[0]).toMatchObject({outcome:'unknown',detail:'interrupted'});
    (engine as any).notifyTerminal(restored);
    expect(restored.webhookDeliveries).toHaveLength(1); expect(bodies).toHaveLength(0);
  });
  it('stops retries on shutdown and records how many HTTP requests were actually attempted',async()=>{
    configure(origin+'/fixture-hook');
    (engine as any).dotsBridge.wakeOptions.backoffMs=[60_000,60_000]; responses=[503,200];
    vi.spyOn(runners,'runCliAgent').mockResolvedValue(runResult(true));
    const {missionId}=await engine.sendDirectMessage({text:'shutdown',targetAgent:'codex'});
    await vi.waitFor(()=>expect(fs.existsSync(path.join(dir,'duet-webhook.log'))).toBe(true));
    const m=mission(missionId); await engine.shutdown();
    expect(await delivery(m)).toMatchObject({outcome:'unknown',attempts:1,channel:'webhook',targetOrigin:origin});
    expect(bodies).toHaveLength(1);
  });
  it.each([['finish switch',false,true],['remote switch',true,false]] as const)('honors %s without any network calls',async(_,finish,remote)=>{
    configure(origin+'/fixture-hook',token,finish);
    engine.updateSettings({remoteControl:{...engine.getSnapshot().settings.remoteControl,wakeDuetOnEvents:remote}});
    vi.spyOn(runners,'runCliAgent').mockResolvedValue(runResult(true));
    const {missionId}=await engine.sendDirectMessage({text:'disabled',targetAgent:'codex'});
    await vi.waitFor(()=>expect(mission(missionId).status).toBe('completed'));
    expect(mission(missionId).webhookDeliveries ?? []).toEqual([]);
    expect(bodies).toEqual([]);
    await engine.shutdown();
    expect(new StateStore(dir).getSettings().dotsBridge.notifyOnMissionFinish).toBe(finish);
  });
  it.each([
    ['no URL','',[], 'not_configured',0,undefined],
    ['missing Routine token','/v1/claude_code/routines/fixture-hook/fire',[],'missing_token',0,undefined],
    ['disconnect then 503 then OK','/fixture-hook',['reset',503,200],'delivered',3,200],
    ['persistent resets','/fixture-hook',['reset','reset','reset'],'failed',3,undefined],
    ['bad request','/fixture-hook',[400],'failed',1,400],
    ['limited','/fixture-hook',[429],'rate_limited',1,429],
  ] as const)('records a safe final receipt: %s',async(_label,route,sequence,outcome,attempts,httpStatus)=>{
    configure(route?origin+route:'',''); responses=[...sequence];
    vi.spyOn(runners,'runCliAgent').mockResolvedValue(runResult(true));
    const {missionId}=await engine.sendDirectMessage({text:'fixture',targetAgent:'codex'});
    const m=mission(missionId), logged=await delivery(m);
    expect(logged).toMatchObject({outcome,attempts,status:'completed'}); expect(logged.httpStatus).toBe(httpStatus);
    expect(bodies).toHaveLength(attempts);
    expect(new Set(headers.map(h=>h['idempotency-key'])).size).toBe(attempts?1:0);
    if(attempts) expect(headers[0]['idempotency-key']).toMatch(/^evt_/);
    expect(m.reports).toHaveLength(0);
    expect(new StateStore(dir).getMission(missionId)?.webhookDeliveries).toEqual(m.webhookDeliveries);
    assertClean(JSON.stringify(logged));
  });
});

describe('notification projection before clipping',()=>{
  it.each(['thinking','thought','reasoning','analysis','scratchpad','inner_monologue','system-reminder','developer_message','system_message'])(
    'removes complete, nested and unclosed %s before clipping', tag=>{
      expect(noticeText('OK <'+tag+'>a<'+tag+'>b</'+tag+'>c</'+tag+'> END')).toBe('OK  END');
      expect(reportPreview('a'.repeat(300)+'<'+tag+'>private'.repeat(80))).toBe('a'.repeat(300));
      expect(reportPreview('OK\n['+tag+'] not public\nlater')).toBe('OK');
    });
  it('keeps standalone reasoning markers private even after a UI label was prepended',()=>{
    for(const marker of ['[thought]','[scratchpad]','[analysis: internal]','Developer instructions:','Thinking:']) {
      const result=noticeText('Approval: '+marker+' private fixture\nprivate continuation');
      expect(result).not.toContain('private');
      expect(noticeText('Public line\n   '+marker+' private')).not.toContain('private');
    }
  });
  it('strips unclosed multiline keys, query values and clipped bearer material without deleting a public PR URL',()=>{
    const url='https://github.com/example/demo/pull/2';
    const result=noticeText(url+'?opaque=private\nhttps://example.test/hooks/private/path?x=private\n-----BEGIN OPENSSH PRIVATE KEY-----\nprivate');
    expect(result).toContain(url); expect(result).not.toContain('private');
    const clipped=reportPreview('a'.repeat(287)+' Bearer fake-credential-with-digits-01234567890123456789');
    expect(clipped).not.toContain('fake-credential');
  });
});
