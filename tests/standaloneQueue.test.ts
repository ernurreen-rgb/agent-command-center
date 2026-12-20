import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {vi,it,expect,beforeEach,afterEach,describe} from 'vitest';
import {OrchestratorEngine} from '../electron/orchestrator/engine';
import {StateStore} from '../electron/orchestrator/store';
import {CLAIM_MS, WORK_MS, WORKER_TOOLS} from '../electron/orchestrator/standalone';
import * as cli from '../electron/orchestrator/cliDetect';
import * as runners from '../electron/orchestrator/runners';

describe('Standalone Duet → Dots, authenticated loopback MCP', () => {
  let dir:string, engine:OrchestratorEngine, base:string, duet:string;
  let hooks:http.Server[] = [];
  const approve=vi.fn(async()=>true);
  const newEngine=()=>new OrchestratorEngine(dir,dir,{onSnapshotChanged:()=>{},onStreamEvent:()=>{},onNotify:()=>{},
    onConfirmRemoteRun:approve,onConfirmDotsConnection:async()=>true});
  async function start(){
    engine=newEngine();
    const snapshot=engine.getSnapshot();
    vi.spyOn(cli,'detectAllClis').mockResolvedValue({...snapshot.cliStatuses,claude:{...snapshot.cliStatuses.claude,installed:true}});
    vi.spyOn(cli,'checkAgyMcpStatus').mockResolvedValue(false);
    vi.spyOn(cli,'discoverAllModels').mockResolvedValue(snapshot.availableModels);
    vi.spyOn(cli,'probeAllAuthQuotas').mockResolvedValue(snapshot.authQuotas);
    await engine.init(); base=engine.getSnapshot().dotsStatus.localUrl;
  }
  beforeEach(async()=>{
    dir=fs.mkdtempSync(path.join(os.tmpdir(),'acc-single-')); hooks=[];
    const store=new StateStore(dir), cfg=store.getSettings();
    store.updateSettings({projectPath:dir,workspaceMode:'direct',agents:{...cfg.agents,dots:{...cfg.agents.dots,enabled:true}},
      dotsBridge:{...cfg.dotsBridge,enabled:true,requireOAuth:true,port:0},remoteControl:{...cfg.remoteControl,requireDesktopConfirm:true}});
    store.flushSync(); approve.mockReset().mockResolvedValue(true);
    vi.spyOn(runners,'runCliAgent').mockReset().mockResolvedValue({ok:true,exitCode:0,outputText:'fixture',usage:{}});
    await start(); duet=engine.generateDuetApiKey().apiKey;
  });
  afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();await engine.shutdown();
    await Promise.all(hooks.map(h=>new Promise<void>(ok=>{h.close(()=>ok());h.closeAllConnections();})));fs.rmSync(dir,{recursive:true,force:true});});
  async function post(route:string,payload:object|string,key?:string){
    const form=payload instanceof URLSearchParams, body=form?payload.toString():JSON.stringify(payload);
    return new Promise<{status:number,json:any,location?:string}>((resolve,reject)=>{
      const r=http.request(new URL(route,base),{method:'POST',agent:false,headers:{Connection:'close','Content-Type':form?'application/x-www-form-urlencoded':'application/json',
        'Content-Length':Buffer.byteLength(body),...(key?{Authorization:'Bearer '+key}:{})}},res=>{
        let txt='';res.setEncoding('utf8');res.on('data',c=>txt+=c);res.on('error',reject);
        res.on('end',()=>{let json;try{json=JSON.parse(txt);}catch{}resolve({status:res.statusCode!,json,location:res.headers.location});});
      });r.on('error',reject);r.end(body);
    });
  }
  async function connect(route='/mcp/worker'){
    const redirect_uri='http://127.0.0.1:31234/consent';
    const {json:{client_id}}=await post('/oauth/register',{client_name:'ACC fixture',redirect_uris:[redirect_uri]});
    const verifier=crypto.randomBytes(32).toString('base64url'), resource=base+route;
    const auth=await post('/oauth/authorize',new URLSearchParams({client_id,redirect_uri,resource,decision:'approve',code_challenge_method:'S256',
      code_challenge:crypto.createHash('sha256').update(verifier).digest('base64url')}));
    expect(auth.status).toBe(302);
    const code=new URL(auth.location!).searchParams.get('code')!;
    const token=await post('/oauth/token',new URLSearchParams({client_id,redirect_uri,resource,code,grant_type:'authorization_code',code_verifier:verifier}));
    expect(token.status).toBe(200);
    if(route.endsWith('worker')){expect(token.json.scope).toBe('acc:standalone-worker');expect(token.json.refresh_token).toBeUndefined();}
    return token.json.access_token as string;
  }
  const rpc=(route:string,key:string,method:string,params:object={})=>post(route,{jsonrpc:'2.0',id:1,method,params},key);
  async function tool(route:string,key:string,name:string,args:object={}){
    const r=await rpc(route,key,'tools/call',{name,arguments:args});
    expect(r.status).toBe(200);return JSON.parse(r.json.result.content[0].text);
  }
  const control=(name:string,args:object={},key=duet)=>tool('/mcp/duet',key,name,args);
  const wt=(w:string,name:string,args:object={})=>tool('/mcp/worker',w,name,args);
  const submit=(id='fixture-1',key=duet,prompt='Private synthetic marker')=>control('start_mission',{chief_agent:'dots',prompt,request_id:id},key);
  async function endpoint(){
    const events:any[]=[];
    const h=http.createServer(async(req,res)=>{const bufs=[];for await(const c of req)bufs.push(c);
      const j=JSON.parse(Buffer.concat(bufs).toString());if(!j.challenge)events.push(j);
      res.setHeader('Connection','close');res.end(JSON.stringify(j.challenge?{challenge:j.challenge}:{ok:true}));});
    await new Promise<void>(ok=>h.listen(0,'127.0.0.1',ok));hooks.push(h);
    return {events,delivery:{url:'http://127.0.0.1:'+(h.address() as {port:number}).port,secret:'synthetic-hint-secret'}};
  }
  it.each(['rotate','revoke','oauth revoke','oauth expiry'])('rechecks original Duet credential after desktop approval: %s',async mode=>{
    const w=await connect(), owner=mode.startsWith('oauth')?await connect('/mcp/duet'):duet;
    let started!:()=>void,finish!:(b:boolean)=>void;
    const pending=new Promise<void>(r=>started=r);
    approve.mockImplementationOnce(()=>{started();return new Promise(r=>finish=r);});
    const result=submit('auth',owner);await pending;
    if(mode==='rotate')engine.generateDuetApiKey();else if(mode==='revoke')engine.revokeDuetApiKey();
    else if(mode==='oauth revoke')await post('/oauth/revoke',new URLSearchParams({token:owner}));
    else vi.spyOn(Date,'now').mockReturnValue(Date.now()+31*86400_000);
    finish(true);expect((await result).ok).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(0);
    if(mode!=='oauth expiry')expect((await wt(w,'get_pending_tasks')).count).toBe(0);
  });
  it('requires a single unambiguous dedicated grant, not a shared OAuth or anonymous bridge',async()=>{
    const ordinary=await connect('/mcp');expect((await submit()).ok).toBe(false);
    await connect();await connect();expect((await submit()).ok).toBe(false);
    expect((await rpc('/mcp/worker',ordinary,'tools/list')).status).toBe(401);
  });
  it('binds the invited worker before the approval dialog, not a replacement grant',async()=>{
    const first=await connect();approve.mockImplementationOnce(async()=>{
      await post('/oauth/revoke',new URLSearchParams({token:first}));await connect();return true;});
    expect((await submit()).ok).toBe(false);expect(engine.getSnapshot().missions).toHaveLength(0);
  });
  it('isolates full RPC and subscriptions without suppressing ordinary integrations, before and after terminal',async()=>{
    const w=await connect(), normal=await connect('/mcp');
    const endpoint1=await endpoint(), endpoint2=await endpoint();
    const sub=await rpc('/mcp/worker',w,'events/subscribe',{name:'app.message.created',delivery:endpoint1.delivery});
    expect(sub.json.result.id).toBeTruthy();
    await rpc('/mcp',normal,'events/subscribe',{name:'app.message.created',delivery:endpoint2.delivery});
    await rpc('/mcp',normal,'events/unsubscribe',{id:sub.json.result.id});
    const task=await submit();expect(task.ok).toBe(true);
    expect((await rpc('/mcp/worker',w,'events/unsubscribe',{id:sub.json.result.id})).json.error).toBeTruthy();
    expect((await rpc('/mcp/worker',w,'events/subscribe',{name:'app.message.created',delivery:endpoint2.delivery})).json.error).toBeTruthy();
    expect((await rpc('/mcp/worker',w,'tools/list')).json.result.tools.map((x:any)=>x.name).sort()).toEqual([...WORKER_TOOLS].sort());
    expect((await rpc('/mcp',w,'tools/list')).status).toBe(401);
    expect((await wt(w,'get_project_diff')).ok).toBe(false);
    expect((await tool('/mcp',normal,'get_connection_status')).connected).toBe(true);
    const otherWorker=await connect();expect((await wt(otherWorker,'get_pending_tasks')).count).toBe(0);
    expect((await wt(otherWorker,'reply_to_task',{task_id:task.task_id,response:'other'})).ok).toBe(false);
    expect((await tool('/mcp',normal,'get_pending_tasks')).tasks).toEqual([]);
    expect((await wt(w,'reply_to_task',{task_id:task.task_id,response:'early'})).ok).toBe(false);
    await vi.waitFor(()=>expect(endpoint1.events.length).toBe(1));expect(endpoint2.events).toHaveLength(0);
    for(const hidden of [task.task_id,task.mission_id,'Private synthetic marker',dir])expect(JSON.stringify(endpoint1.events)).not.toContain(hidden);
    const [a,b]=await Promise.all([wt(w,'get_pending_tasks'),wt(w,'get_pending_tasks')]);expect(a.count+b.count).toBe(1);
    expect([...a.tasks,...b.tasks][0].prompt).toBe('Private synthetic marker');
    expect((await wt(w,'report_task_progress',{task_id:'other',message:'test'})).ok).toBe(false);
    expect((await wt(w,'report_task_progress',{task_id:task.task_id,message:'progress'})).ok).toBe(true);
    expect((await wt(w,'reply_to_task',{task_id:task.task_id,response:'done'})).delivered).toBe(true);
    expect((await wt(w,'get_pending_tasks')).count).toBe(0);
    expect((await wt(w,'send_report')).ok).toBe(false);
    expect((await submit('new')).ok).toBe(true);
    expect((await wt(w,'get_pending_tasks')).count).toBe(0);
  });
  it.each(['pause','stop','revoke owner','revoke worker','deadline','disable'])('prevents late poll or wake and releases the slot: %s',async action=>{
    const w=await connect(), h=await endpoint();
    await rpc('/mcp/worker',w,'events/subscribe',{delivery:h.delivery});
    const task=await submit();expect(task.ok).toBe(true);await vi.waitFor(()=>expect(h.events.length).toBe(1));
    const cfg=engine.getSnapshot().settings;
    if(action==='pause')engine.updateSettings({remoteControl:{...cfg.remoteControl,paused:true}});
    if(action==='stop')engine.abortMission(task.mission_id);
    if(action==='revoke owner')engine.revokeDuetApiKey();
    if(action==='revoke worker')await post('/oauth/revoke',new URLSearchParams({token:w}));
    if(action==='disable')engine.updateSettings({agents:{...cfg.agents,dots:{...cfg.agents.dots,enabled:false}}});
    if(action==='deadline')vi.spyOn(Date,'now').mockReturnValue(Date.now()+CLAIM_MS+1);
    if(action==='revoke worker')expect((await rpc('/mcp/worker',w,'tools/list')).status).toBe(401);
    else expect((await wt(w,'get_pending_tasks')).count).toBe(0);
    await vi.waitFor(()=>expect(engine.getSnapshot().missions[0].status).toBe('aborted'),{timeout:4500});
    expect(h.events.length).toBe(1);
  });
  it('applies one reservation across ingress, frees stale claimed jobs without re-executing',async()=>{
    const w=await connect(), m=await submit();
    expect((await wt(w,'get_pending_tasks')).count).toBe(1);
    expect((await submit('other')).retry_after_ms).toBeGreaterThan(0);
    const normal=engine.createMission({chiefAgent:'claude',workspaceMode:'direct'});
    expect((await engine.sendDirectMessage({missionId:normal.id,targetAgent:'dots',text:'fixture'})).ok).toBe(false);
    expect((await engine.enqueueMessage({missionId:m.mission_id,target:'chief',text:'fixture'})).ok).toBe(false);
    const original=Date.now();vi.spyOn(Date,'now').mockReturnValue(original+WORK_MS+1);
    expect((await wt(w,'reply_to_task',{task_id:m.task_id,response:'late'})).ok).toBe(false);
    expect(engine.getSnapshot().missions.find(x=>x.id===m.mission_id)?.status).toBe('aborted');
    await connect();expect((await submit('fresh')).ok).toBe(true);
  });
  it('recovers pending work and persisted receipts, but does not redeliver a claimed job after restart',async()=>{
    const w=await connect(), m=await submit();
    expect((await submit()).mission_id).toBe(m.mission_id);
    expect((await submit('fixture-1',duet,'different')).ok).toBe(false);
    await engine.shutdown();await start();
    expect((await submit()).mission_id).toBe(m.mission_id);
    expect((await wt(w,'get_pending_tasks')).tasks[0].task_id).toBe(m.task_id);
    const final={task_id:m.task_id,response:'done'};
    expect((await wt(w,'reply_to_task',final)).ok).toBe(true);
    await engine.shutdown();await start();
    expect((await wt(w,'reply_to_task',final)).delivered).toBe(true);
    expect((await wt(w,'reply_to_task',{...final,response:'different'})).ok).toBe(false);
    expect(engine.getSnapshot().missions[0].messages).toHaveLength(1);
    const w2=await connect(),m2=await submit('second');expect((await wt(w2,'get_pending_tasks')).count).toBe(1);
    // A fresh StateStore is the crash recovery reader; no graceful shutdown has changed the claim.
    expect(new StateStore(dir).getMission(m2.mission_id)?.standalone?.phase).toBe('aborted');
    await engine.shutdown();await start();expect((await wt(w2,'get_pending_tasks')).count).toBe(0);
    expect((await control('get_mission_feed',{mission_id:m2.mission_id})).status).toBe('aborted');
    const data=fs.readFileSync(path.join(dir,'command-center-state.json'),'utf8');
    for(const secret of [duet,w,w2])expect(data).not.toContain(secret);
    if(process.platform!=='win32')for(const f of ['command-center-state.json','dots-bridge-state.json'])expect(fs.statSync(path.join(dir,f)).mode&0o077).toBe(0);
  });
  it('bounds notification attempts and never pushes work to an expired subscription',async()=>{
    const w=await connect(), h=await endpoint();
    await rpc('/mcp/worker',w,'events/subscribe',{delivery:h.delivery});
    const t=Date.now(), now=vi.spyOn(Date,'now').mockReturnValue(t);
    const m=await submit();await vi.waitFor(()=>expect(h.events).toHaveLength(1));
    const cfg=engine.getSnapshot().settings;
    const tick=()=>engine.updateSettings({remoteControl:{...cfg.remoteControl}});
    now.mockReturnValue(t+1999);tick();expect(engine.getSnapshot().missions[0].standalone?.wakeAttempts).toBe(1);
    now.mockReturnValue(t+2000);tick();await vi.waitFor(()=>expect(h.events).toHaveLength(2));
    now.mockReturnValue(t+12000);tick();await vi.waitFor(()=>expect(h.events).toHaveLength(3));
    now.mockReturnValue(t+120000);tick();expect(engine.getSnapshot().missions[0].standalone?.wakeAttempts).toBe(3);
    expect((await wt(w,'get_pending_tasks')).count).toBe(1);expect((await control('stop_mission',{mission_id:m.mission_id})).ok).toBe(true);
    const w2=await connect(), expired=await endpoint();
    await rpc('/mcp/worker',w2,'events/subscribe',{delivery:expired.delivery});
    // Expire the saved synthetic subscription while ACC is stopped; token still valid.
    await engine.shutdown();const f=path.join(dir,'dots-bridge-state.json'),saved=JSON.parse(fs.readFileSync(f,'utf8'));
    saved.subscriptions.forEach((s:any)=>{s.refreshBefore=new Date(t-1).toISOString();});fs.writeFileSync(f,JSON.stringify(saved));
    await start();const next=await submit('next');expect(next.ok).toBe(true);
    expect((await wt(w2,'get_pending_tasks')).count).toBe(1);
    expect(expired.events).toHaveLength(0);
  });
  it('does not acknowledge or expose an uncommitted claim; storage repair permits a single claim',async()=>{
    const w=await connect(),m=await submit();expect(m.ok).toBe(true);
    const original=fs.renameSync;
    const persist=vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{
      if(String(to)===path.join(dir,'command-center-state.json'))throw Error('fixture storage unavailable');
      return original(from,to);
    });
    const refused=await rpc('/mcp/worker',w,'tools/call',{name:'get_pending_tasks'});
    expect(refused.status).toBe(500);expect(JSON.stringify(refused.json)).not.toContain('Private synthetic marker');
    persist.mockRestore();
    expect((await wt(w,'get_pending_tasks')).count).toBe(1);
    expect((await wt(w,'get_pending_tasks')).count).toBe(0);
  });
  it('preserves one-shot tombstones on deletion and fails closed after backup recovery',async()=>{
    const w=await connect(),m=await submit();await engine.deleteMission(m.mission_id,false);
    expect((await submit()).ok).toBe(false);expect((await submit('different')).ok).toBe(false);
    expect((await wt(w,'get_pending_tasks')).count).toBe(0);
    await engine.shutdown();fs.writeFileSync(path.join(dir,'command-center-state.json'),'fixture corrupt');
    await start();await connect();expect((await submit('after-recovery')).ok).toBe(false);
  });
  it('scopes list, feed, stop to the exact Duet owner, not an endpoint or a role flag',async()=>{
    await connect();const m=await submit(),other=await connect('/mcp/duet'),dots=await connect('/mcp');
    for(const [route,bearer] of [['/mcp/duet',other],['/mcp',dots]]){
      expect(JSON.stringify(await tool(route,bearer,'list_missions'))).not.toContain(m.mission_id);
      for(const name of ['get_mission_feed','stop_mission','send_directive'])expect(await tool(route,bearer,name,{mission_id:m.mission_id,text:'test'})).toMatchObject({ok:false,error:'Mission not found.'});
    }
    expect((await control('get_mission_feed',{mission_id:m.mission_id})).queue_state).toBe('pending');
    expect((await control('stop_mission',{mission_id:m.mission_id})).ok).toBe(true);
  });
  it('uses the target chief in both directions, never the global default on a follow-up',async()=>{
    engine.updateSettings({chiefAgent:'claude'});const remote=engine.createMission({chiefAgent:'dots',workspaceMode:'direct'});
    expect((await control('send_directive',{mission_id:remote.id,text:'fixture'})).ok).toBe(false);
    engine.updateSettings({chiefAgent:'dots'});const local=engine.createMission({chiefAgent:'claude',workspaceMode:'direct'});
    expect((await control('send_directive',{mission_id:local.id,text:'fixture'})).ok).toBe(true);
    await vi.waitFor(()=>expect(engine.getSnapshot().missions.find(x=>x.id===local.id)?.chiefAgent).toBe('claude'));
  });
});
