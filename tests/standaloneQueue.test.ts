import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {vi,it,expect,beforeEach,afterEach,describe} from 'vitest';
import {OrchestratorEngine} from '../electron/orchestrator/engine';
import {approvalPage} from '../electron/orchestrator/approvalReview';
import {bridgeRequestBase, DotsBridgeServer} from '../electron/orchestrator/dotsBridge';
import {StateStore} from '../electron/orchestrator/store';
import {CLAIM_MS, WORK_MS, WORKER_TOOLS} from '../electron/orchestrator/standalone';
import * as cli from '../electron/orchestrator/cliDetect';
import * as runners from '../electron/orchestrator/runners';

vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {...real, spawn:vi.fn(real.spawn), spawnSync:vi.fn(real.spawnSync)};
});

// Keep native delegates independent of mockReset and of any later test wrapper.
const nativeChild = await vi.importActual<typeof import('node:child_process')>('node:child_process');

describe('OAuth bridge authority selection', () => {
  it('allows only the configured public authority or the bound loopback listener', () => {
    const configured = 'https://bridge.fixture.invalid';
    expect(bridgeRequestBase('bridge.fixture.invalid', 47821, configured)).toBe(configured);
    expect(bridgeRequestBase('127.0.0.1:47821', 47821, configured)).toBe(configured);
    expect(bridgeRequestBase('other.fixture.invalid', 47821, configured)).toBeUndefined();
  });

  it('allows standard loopback aliases with no configured address and rejects other authorities', () => {
    expect(bridgeRequestBase('localhost:47821', 47821, '')).toBe('http://localhost:47821');
    expect(bridgeRequestBase('127.0.0.1:47821', 47821, '')).toBe('http://127.0.0.1:47821');
    for (const host of [undefined, 'other.fixture.invalid:47821', 'localhost:47822']) {
      expect(bridgeRequestBase(host, 47821, '')).toBeUndefined();
    }
  });
});

describe('Standalone Duet → Dots, authenticated loopback MCP', () => {
  let dir:string, engine:OrchestratorEngine, base:string, duet:string;
  let hooks:http.Server[] = [];
  const approve=vi.fn(async()=>true);
  const connectionConsent=vi.fn(async()=>true);
  const snapshots = new EventEmitter();
  const newEngine=()=>new OrchestratorEngine(dir,dir,{onSnapshotChanged:()=>{ snapshots.emit('change'); },onStreamEvent:()=>{},onNotify:()=>{},
    onConfirmRemoteRun:approve,onConfirmDotsConnection:connectionConsent});
  async function start(){
    engine=newEngine();
    const snapshot=engine.getSnapshot();
    vi.spyOn(cli,'detectAllClis').mockResolvedValue({...snapshot.cliStatuses,claude:{...snapshot.cliStatuses.claude,installed:true}});
    vi.spyOn(cli,'checkAgyMcpStatus').mockResolvedValue(false);
    vi.spyOn(cli,'discoverAllModels').mockResolvedValue(snapshot.availableModels);
    vi.spyOn(cli,'probeAllAuthQuotas').mockResolvedValue(snapshot.authQuotas);
    await engine.init(); base=engine.getSnapshot().dotsStatus.localUrl;
  }
  const providers = ['ngrok','cloudflared','ssh'];
  const binaryName = (file:string) => file.split(/[/\\]/).at(-1)?.replace(/\.exe$/i,'') || '';
  let installed: (provider:string) => boolean;
  function isolateTunnelDiscovery() {
    installed = () => false;
    const exists = fs.existsSync.bind(fs);
    vi.spyOn(fs,'existsSync').mockImplementation(file => {
      const name = binaryName(String(file));
      return providers.includes(name) ? installed(name) : exists(file);
    });
    vi.mocked(spawn).mockImplementation(nativeChild.spawn);
    vi.mocked(spawnSync).mockImplementation(((cmd:string,args:string[],opts:unknown) => {
      if (cmd !== 'where.exe' || !providers.includes(args[0])) return Reflect.apply(nativeChild.spawnSync,null,[cmd,args,opts]);
      const present = installed(args[0]);
      return {status:present ? 0 : 1,stdout:present ? args[0] : ''};
    }) as typeof spawnSync);
  }
  beforeEach(async()=>{
    // Status snapshots discover providers even before init. Never spawn where.exe
    // or inspect host tunnel installations; keep the actual resolver and status code.
    isolateTunnelDiscovery();
    dir=fs.mkdtempSync(path.join(os.tmpdir(),'acc-single-')); hooks=[];
    // Keep the exact approved resource stable even while other test files start servers in parallel.
    const reservation=http.createServer();
    await new Promise<void>(ok=>reservation.listen(0,'127.0.0.1',ok));
    const port=(reservation.address() as {port:number}).port;
    await new Promise<void>(ok=>reservation.close(()=>ok()));
    const store=new StateStore(dir), cfg=store.getSettings();
    store.updateSettings({projectPath:dir,workspaceMode:'direct',agents:{...cfg.agents,dots:{...cfg.agents.dots,enabled:true}},
      dotsBridge:{...cfg.dotsBridge,enabled:true,requireOAuth:true,port},remoteControl:{...cfg.remoteControl,requireDesktopConfirm:true}});
    store.flushSync(); approve.mockReset().mockResolvedValue(true);
    vi.spyOn(runners,'runCliAgent').mockReset().mockResolvedValue({ok:true,exitCode:0,outputText:'fixture',usage:{}});
    connectionConsent.mockReset().mockResolvedValue(true);
    await start(); duet=engine.generateDuetApiKey().apiKey;
  });
  afterEach(async()=>{await engine.shutdown();vi.useRealTimers();vi.restoreAllMocks();vi.mocked(spawn).mockReset();vi.mocked(spawnSync).mockReset();vi.unstubAllGlobals();
    await Promise.all(hooks.map(h=>new Promise<void>(ok=>{h.close(()=>ok());h.closeAllConnections();})));fs.rmSync(dir,{recursive:true,force:true});});
  async function post(route:string,payload:object|string,key?:string,transport=base){
    const form=payload instanceof URLSearchParams, body=form?payload.toString():JSON.stringify(payload);
    return new Promise<{status:number,json:any,location?:string}>((resolve,reject)=>{
      const r=http.request(new URL(route,transport),{method:'POST',agent:false,family:4,headers:{Connection:'close','Content-Type':form?'application/x-www-form-urlencoded':'application/json',
        'Content-Length':Buffer.byteLength(body),...(key?{Authorization:'Bearer '+key}:{})}},res=>{
        let txt='';res.setEncoding('utf8');res.on('data',c=>txt+=c);res.on('error',reject);
        res.on('end',()=>{let json;try{json=JSON.parse(txt);}catch{}resolve({status:res.statusCode!,json,location:res.headers.location});});
      });r.on('error',reject);r.end(body);
    });
  }
  async function authorize(route:string, registered?:string, origin=base, transport=base){
    const redirect_uri='http://127.0.0.1:31234/consent';
    const client_id=registered ?? (await post('/oauth/register',{client_name:'ACC fixture',redirect_uris:[redirect_uri]},undefined,transport)).json.client_id;
    const verifier=crypto.randomBytes(32).toString('base64url'), resource=route ? origin+route : '';
    const auth=await post('/oauth/authorize',new URLSearchParams({client_id,redirect_uri,resource,decision:'approve',code_challenge_method:'S256',
      code_challenge:crypto.createHash('sha256').update(verifier).digest('base64url')}),undefined,transport);
    expect(auth.status).toBe(302);
    const code=new URL(auth.location!).searchParams.get('code')!;
    return {client_id,redirect_uri,...(resource?{resource}:{}),code,grant_type:'authorization_code',code_verifier:verifier};
  }
  async function connect(route='/mcp/worker', origin=base, transport=base){
    const token=await post('/oauth/token',new URLSearchParams(await authorize(route,undefined,origin,transport)),undefined,transport);
    expect(token.status).toBe(200);
    if(route.endsWith('worker')){expect(token.json.scope).toBe('acc:standalone-worker');expect(token.json.refresh_token).toBeUndefined();}
    return token.json.access_token as string;
  }
  const rpc=(route:string,key:string,method:string,params:object={},transport=base)=>post(route,{jsonrpc:'2.0',id:1,method,params},key,transport);
  async function tool(route:string,key:string,name:string,args:object={}){
    const r=await rpc(route,key,'tools/call',{name,arguments:args});
    expect(r.status).toBe(200);return JSON.parse(r.json.result.content[0].text);
  }
  const control=(name:string,args:object={},key=duet)=>tool('/mcp/duet',key,name,args);
  const wt=(w:string,name:string,args:object={})=>tool('/mcp/worker',w,name,args);
  const claim=(w:string,t:string,attempt_id='execution')=>wt(w,'claim_task',{task_id:t,attempt_id});
  const submit=(id='fixture-1',key=duet,prompt='Private synthetic marker')=>control('start_mission',{chief_agent:'dots',prompt,request_id:id},key);
  async function endpoint(onEvent?:()=>Promise<void>){
    const events:any[]=[], arrivals = new EventEmitter();
    async function received(count:number) {
      while (events.length < count) await once(arrivals,'event');
    }
    const h=http.createServer(async(req,res)=>{const bufs=[];for await(const c of req)bufs.push(c);
      const j=JSON.parse(Buffer.concat(bufs).toString());if(!j.challenge){events.push(j);arrivals.emit('event');await onEvent?.();}
      res.setHeader('Connection','close');res.end(JSON.stringify(j.challenge?{challenge:j.challenge}:{ok:true}));});
    await new Promise<void>(ok=>h.listen(0,'127.0.0.1',ok));hooks.push(h);
    return {events,received,delivery:{url:'http://127.0.0.1:'+(h.address() as {port:number}).port,secret:'synthetic-hint-secret'}};
  }
  it.each(['dots','duet'] as const)('revokes only the approved %s audience and shared legacy grants',async selected=>{
    const chosen=selected==='dots'?'/mcp':'/mcp/duet', other=selected==='dots'?'/mcp/duet':'/mcp';
    // A deliberately misleading display name is not the authority for this client.
    const {json:{client_id}}=await post('/oauth/register',{client_name:selected==='dots'?'Claude Duet':'OpenAI Dots',
      redirect_uris:['http://127.0.0.1:31234/consent']});
    const redeem=(grant:Awaited<ReturnType<typeof authorize>>)=>post('/oauth/token',new URLSearchParams(grant));
    const selectedGrant=await redeem(await authorize(chosen, client_id));
    const otherGrant=await redeem(await authorize(other, client_id));
    // Seed only offline synthetic legacy state, then exercise the patched desktop operation.
    await engine.shutdown();
    const f=path.join(dir,'dots-bridge-state.json'), saved=JSON.parse(fs.readFileSync(f,'utf8'));
    saved.tokens.push({...saved.tokens[0],agent:'any',resource:undefined,accessToken:'fixture-shared',refreshToken:'fixture-shared-refresh'});
    fs.writeFileSync(f,JSON.stringify(saved));await start();
    const selectedCode=await authorize(chosen,client_id),otherCode=await authorize(other,client_id);
    engine.revokeDotsConnections(selected);
    const remaining=JSON.parse(fs.readFileSync(f,'utf8'));
    expect(remaining.tokens.map((t:{accessToken:string})=>t.accessToken)).toEqual([otherGrant.json.access_token]);
    expect(Boolean(remaining.duetApiKey)).toBe(selected==='dots');
    expect((await redeem(selectedCode)).json.error).toBe('invalid_grant');
    expect((await redeem(otherCode)).status).toBe(200);
    expect((await rpc(chosen,selectedGrant.json.access_token,'ping')).status).toBe(401);
    expect((await rpc(other,otherGrant.json.access_token,'ping')).status).toBe(200);
    for(const [grant,expected] of [[selectedGrant,400],[otherGrant,200]] as const) {
      expect((await post('/oauth/token',new URLSearchParams({grant_type:'refresh_token',client_id,
        refresh_token:grant.json.refresh_token}))).status).toBe(expected);
    }
  });

  it.each(['dots','duet','all'] as const)('does not accept a pending desktop decision after %s disconnect',async selected=>{
    const route=selected==='dots'?'/mcp':'/mcp/duet';
    const {client_id}=await authorize(selected==='dots'?'/mcp/duet':'/mcp');
    let shown!:()=>void,finish!:(ok:boolean)=>void;
    const pending=new Promise<void>(r=>shown=r);
    connectionConsent.mockImplementationOnce(()=>{shown();return new Promise(r=>finish=r);});
    const decision=authorize(route,client_id);
    await pending;engine.revokeDotsConnections(selected);finish(true);
    expect((await decision).code).toBeNull();
  });

  it('preserves a pending desktop decision for the other audience',async()=>{
    let shown!:()=>void,finish!:(ok:boolean)=>void;
    const pending=new Promise<void>(r=>shown=r);
    connectionConsent.mockImplementationOnce(()=>{shown();return new Promise(r=>finish=r);});
    const decision=authorize('/mcp/duet');await pending;engine.revokeDotsConnections('dots');finish(true);
    expect((await post('/oauth/token',new URLSearchParams(await decision))).status).toBe(200);
  });

  it('binds invitations, queued delivery and worker RPC to the current bridge URI',async()=>{
    const old=await connect(), oldCode=await authorize('/mcp/worker');
    expect((await submit('before-change')).queued).toBe(true);
    const cfg=engine.getSnapshot().settings;
    // Requests still use the loopback transport; this address is only an audience label.
    engine.updateSettings({dotsBridge:{...cfg.dotsBridge,publicUrl:'https://new-bridge.invalid'}});
    expect((await post('/oauth/token',new URLSearchParams(oldCode))).status).toBe(400);
    expect((await rpc('/mcp/worker',old,'tools/list')).status).toBe(401);
    expect((await submit('stale-only')).ok).toBe(false);
    expect(engine.getSnapshot().missions.map(m=>m.standalone?.phase)).toEqual(['aborted']);
    const fresh=await connect('/mcp/worker','https://new-bridge.invalid');
    const next=await submit('after-change');expect(next.queued).toBe(true);
    expect((await wt(fresh,'get_pending_tasks')).tasks.map((t:{task_id:string})=>t.task_id)).toEqual([next.task_id]);
  });

  // Only the tunnel provider boundary is simulated: real loopback HTTP, durable
  // OAuth/subscription storage, mission recovery and the normal status projection.
  const stable = 'https://stable.fixture.invalid';
  const server = () => (engine as unknown as {dotsBridge:DotsBridgeServer}).dotsBridge;
  const reportTunnel = (url:string) =>
    (server() as unknown as {setTunnelUrl(value:string):void}).setTunnelUrl(url);
  function configureStable() {
    const cfg = engine.getSnapshot().settings.dotsBridge;
    engine.updateSettings({dotsBridge:{...cfg,publicUrl:'',ngrokDomain:'stable.fixture.invalid',autoStartTunnel:true}});
    reportTunnel(stable);
  }
  type NgrokEntry = {public_url?:string, config?:{addr?:string}};
  function fakeProvider() {
    const state = {ngrok:true, online:true, failure:'exit' as 'exit'|'timeout',
      entries:undefined as ((target:string) => NgrokEntry[]) | undefined};
    const launches: {name:string,at:number,target:string,proc:FakeTunnel}[] = [];
    class FakeTunnel extends EventEmitter {
      stdout = new PassThrough();
      stderr = new PassThrough();
      exitCode: number | null = null;
      exit(code = 1) {
        if (this.exitCode !== null) return;
        this.exitCode = code; this.emit('exit',code);
      }
      kill() { queueMicrotask(() => this.exit(0)); return true; }
    }
    installed = name => name !== 'ngrok' || state.ngrok;
    vi.mocked(spawn).mockImplementation(((cmd:string,args:string[],opts:unknown) => {
      const name = binaryName(cmd);
      if (!providers.includes(name)) return Reflect.apply(nativeChild.spawn,null,[cmd,args,opts]);
      const proc = new FakeTunnel();
      launches.push({name,at:Date.now(),target:args[1],proc});
      if (!state.online && state.failure === 'exit') queueMicrotask(() => proc.exit());
      return proc as unknown as ChildProcess;
    }) as typeof spawn);
    const reply = (tunnels:NgrokEntry[]) => ({ok:true,json:async()=>({tunnels})});
    const entry = (addr:string, url = stable):NgrokEntry => ({public_url:url,config:{addr}});
    const fetchAgent = vi.fn(async (url:string) => {
      expect(url).toBe('http://127.0.0.1:4040/api/tunnels');
      const target = launches.at(-1)?.target ?? '';
      return reply(state.online ? state.entries?.(target) ?? [entry(target)] : []);
    });
    vi.stubGlobal('fetch',fetchAgent);
    return {state,launches,fetchAgent,entry,reply};
  }

  it.each([1,2])('forwards non-provider processes through the native delegates after resets (round %i)', async () => {
    fakeProvider();
    const args = ['-e', 'process.stdout.write("fixture-ok")'];
    const sync = spawnSync(process.execPath, args, {encoding:'utf8'});
    expect([sync.status, sync.stdout]).toEqual([0, 'fixture-ok']);
    const child = spawn(process.execPath, args, {stdio:['ignore','pipe','ignore']});
    let output = ''; child.stdout.on('data', chunk => { output += String(chunk); });
    expect((await once(child, 'close'))[0]).toBe(0);
    expect(output).toBe('fixture-ok');
  });

  it('isolates provider discovery from the host before startup, across restart and when availability changes',async () => {
    const available = () => engine.getSnapshot().dotsStatus.tunnelAvailable;
    expect(available()).toEqual({ngrok:false,cloudflared:false,ssh:false});
    await engine.shutdown(); await start();
    expect(available()).toEqual({ngrok:false,cloudflared:false,ssh:false});
    const {state} = fakeProvider();
    expect(available()).toEqual({ngrok:true,cloudflared:true,ssh:true});
    state.ngrok = false;
    expect(available()).toEqual({ngrok:false,cloudflared:true,ssh:true});
  });

  // updateSettings starts applySettings without returning its promise. Await the
  // actual operation so listener assertions never depend on a polling interval.
  function updateBridge(patch: Parameters<typeof engine.updateSettings>[0]) {
    const apply = vi.spyOn(server(),'applySettings');
    const next = apply.mock.calls.length;
    engine.updateSettings(patch);
    expect(apply).toHaveBeenCalledTimes(next+1);
    return apply.mock.results[next].value;
  }

  function setStatic(autoStartTunnel: boolean | undefined) {
    const cfg = engine.getSnapshot().settings.dotsBridge;
    engine.updateSettings({dotsBridge:{...cfg,publicUrl:'',ngrokDomain:'stable.fixture.invalid',autoStartTunnel}});
  }

  async function staticArtifacts() {
    const d = await connect('/mcp',stable), u = await connect('/mcp/duet',stable), w = await connect('/mcp/worker',stable);
    const hook = await endpoint();
    for (const [route, token] of [['/mcp',d],['/mcp/duet',u],['/mcp/worker',w]]) {
      expect((await rpc(route,token,'events/subscribe',{name:'app.message.created',delivery:hook.delivery})).json.result.id).toBeTruthy();
    }
    const t = await submit('retained-lease',u);
    expect(t.queued).toBe(true);
    return {d,u,w,t};
  }

  const readBridgeState = () => JSON.parse(fs.readFileSync(path.join(dir,'dots-bridge-state.json'),'utf8'));
  const leasePhase = (id:string) => engine.getSnapshot().missions.find(m => m.id === id)?.standalone?.phase;

  it.each([[undefined,'restart'],[false,'restart'],[undefined,'drop'],[false,'apply']] as const)(
    'retains static grants, callbacks and queued work with auto-start %s across %s', async (auto,mode) => {
      const {launches} = fakeProvider();
      setStatic(auto);
      expect((await server().startTunnel('ngrok')).ok).toBe(true);
      const {d,u,w,t} = await staticArtifacts();
      const saved = readBridgeState();
      if (mode === 'restart') {
        await engine.shutdown();
        await start();
        expect(launches).toHaveLength(1); // no unrequested startup
      } else if (mode === 'drop') {
        launches[0].proc.exit();
      }
      expect(readBridgeState()).toEqual(saved);
      expect(leasePhase(t.mission_id)).toBe('pending');
      if (mode !== 'apply') expect((await rpc('/mcp',d,'ping')).status).toBe(503);
      expect((await server().startTunnel('ngrok')).ok).toBe(true);
      expect(readBridgeState()).toEqual(saved);
      expect(launches.map(p=>p.name)).toEqual(['ngrok','ngrok']);
      expect((await rpc('/mcp',d,'ping')).status).toBe(200);
      expect((await submit('retained-lease',u)).mission_id).toBe(t.mission_id);
      expect((await wt(w,'get_pending_tasks')).count).toBe(1);
    });

  it.each([['missing',undefined],['missing','ngrok'],['timeout',undefined],['timeout','ngrok']] as const)(
    'keeps static grants when ngrok is %s with provider selection %s, even with both alternatives installed', async (failure,preferred) => {
      const {state,launches} = fakeProvider();
      setStatic(false);
      expect((await server().startTunnel('ngrok')).ok).toBe(true);
      const {d,w,t} = await staticArtifacts();
      const saved = readBridgeState();
      vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
      state.ngrok = failure !== 'missing'; state.online = false; state.failure = 'timeout';
      const launch = server().startTunnel(preferred);
      if (failure === 'timeout') await vi.advanceTimersByTimeAsync(14_000);
      expect(await launch).toMatchObject({ok:false,error:expect.any(String)});
      expect(launches.map(p=>p.name)).toEqual(failure === 'missing' ? ['ngrok'] : ['ngrok','ngrok']);
      expect(readBridgeState()).toEqual(saved);
      expect(leasePhase(t.mission_id)).toBe('pending');
      expect((await rpc('/mcp',d,'ping')).status).toBe(503);
      state.ngrok = true; state.online = true;
      expect((await server().startTunnel('ngrok')).ok).toBe(true);
      expect((await wt(w,'get_pending_tasks')).count).toBe(1);
    });

  it('preserves grants and pending work across disable, then permanently revokes on an offline address change', async () => {
    fakeProvider();
    setStatic(false);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    const {d,w,t} = await staticArtifacts();
    const saved = readBridgeState();
    const cfg = engine.getSnapshot().settings.dotsBridge;
    const settings = (patch:Partial<typeof cfg>) => updateBridge({dotsBridge:{...cfg,...patch}});
    // Disabling must take effect in this turn; only enabling waits for listen().
    void settings({enabled:false});
    expect(server().getStatus().running).toBe(false);
    expect(server().acceptsWorker((engine.getSnapshot().missions.find(m=>m.id === t.mission_id)!).standalone!.worker)).toBe(false);
    expect(readBridgeState()).toEqual(saved);
    expect(leasePhase(t.mission_id)).toBe('pending');
    await settings({enabled:true});
    expect(server().getStatus().running).toBe(true);
    expect((await rpc('/mcp',d,'ping')).status).toBe(503);
    expect((await server().startTunnel()).ok).toBe(true);
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
    expect(readBridgeState()).toEqual(saved);
    void settings({enabled:false});
    void settings({enabled:false,ngrokDomain:'changed.fixture.invalid'});
    expect(readBridgeState()).toMatchObject({bridgeAddress:'https://changed.fixture.invalid',tokens:[],subscriptions:[]});
    expect(leasePhase(t.mission_id)).toBe('aborted');
    await settings({enabled:true});
    expect(server().getStatus().running).toBe(true);
    expect((await server().startTunnel()).ok).toBe(true);
    expect((await rpc('/mcp',d,'ping')).status).toBe(401);
    expect((await rpc('/mcp/worker',w,'ping')).status).toBe(401);
  });

  it.each(['startup','resume','drop'] as const)('retries failed %s with 5/10/20/30s capped backoff, then resets after recovery', async mode => {
    const {state,launches} = fakeProvider();
    setStatic(true);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    const {d,t} = await staticArtifacts();
    const saved = readBridgeState();
    const advance = (ms:number) => vi.advanceTimersByTimeAsync(ms);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    state.online = false;
    if (mode === 'startup') {
      await engine.shutdown(); await start();
    } else if (mode === 'resume') {
      engine.onSystemResume();
      await advance(4_000);
    } else {
      launches[0].proc.exit();
      await advance(5_000);
    }
    const startAt = launches[1].at;
    expect(launches).toHaveLength(2);
    expect((await rpc('/mcp',d,'ping')).status).toBe(503);
    const attempts = mode === 'drop' ? [10_000,20_000,30_000,30_000,30_000] : [5_000,10_000,20_000,30_000,30_000];
    for (const [i, delay] of attempts.entries()) {
      // A fake process exits during its first poll; the next iteration detects it 350 ms later.
      await advance(350);
      expect(server().getStatus().reconnecting).toBe(true);
      await advance(delay-1);
      expect(launches).toHaveLength(i+2);
      if (i === attempts.length-1) state.online = true;
      await advance(1);
      expect(launches).toHaveLength(i+3);
    }
    expect(launches.every(x=>x.name==='ngrok')).toBe(true);
    expect(launches.slice(1).map(x=>x.at-startAt)).toEqual(mode === 'drop'
      ? [0,10350,30700,61050,91400,121750] : [0,5350,15700,36050,66400,96750]);
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
    expect(readBridgeState()).toEqual(saved);
    expect(leasePhase(t.mission_id)).toBe('pending');
    launches.at(-1)!.proc.exit();
    await advance(4999);
    expect(launches).toHaveLength(7);
    await advance(1);
    expect(launches).toHaveLength(8);
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
  });

  it.each(['manual stop','disable','config change','custom URL','shutdown'] as const)(
    'cancels the scheduled retry on %s', async mode => {
      const {state,launches} = fakeProvider();
      setStatic(true);
      vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
      state.online = false;
      const run = server().startTunnel('ngrok');
      await vi.advanceTimersByTimeAsync(350); expect((await run).ok).toBe(false);
      expect(server().getStatus().reconnecting).toBe(true);
      const cfg = engine.getSnapshot().settings.dotsBridge;
      if (mode === 'manual stop') engine.stopDotsTunnel();
      else if (mode === 'disable') engine.updateSettings({dotsBridge:{...cfg,enabled:false}});
      else if (mode === 'config change') engine.updateSettings({dotsBridge:{...cfg,ngrokDomain:'next.fixture.invalid'}});
      else if (mode === 'custom URL') engine.updateSettings({dotsBridge:{...cfg,publicUrl:'https://next.fixture.invalid'}});
      else await engine.shutdown();
      expect(server().getStatus().reconnecting).toBe(false);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(launches).toHaveLength(1);
    });

  it('ignores a pending ngrok status response after the configured domain changes', async () => {
    const {fetchAgent,launches} = fakeProvider();
    setStatic(true);
    let finish!: (response:{ok:boolean,json:()=>Promise<{tunnels:{public_url:string}[]}>})=>void;
    fetchAgent.mockImplementationOnce(async () => new Promise(resolve => {finish = resolve;}));
    const boot = server().startTunnel('ngrok');
    const cfg = engine.getSnapshot().settings.dotsBridge;
    engine.updateSettings({dotsBridge:{...cfg,ngrokDomain:'changed.fixture.invalid'}});
    finish({ok:true,json:async()=>({tunnels:[{public_url:stable}]})});
    expect(await boot).toMatchObject({ok:false});
    expect(server().getStatus()).toMatchObject({tunnelActive:false,publicUrl:'https://changed.fixture.invalid',reconnecting:false});
    expect(launches).toHaveLength(1);
  });

  it.each(['domain','listener'] as const)('adopts the matching second ngrok tunnel after an unrelated %s', async wrong => {
    const {state,entry,launches} = fakeProvider();
    setStatic(false);
    state.entries = target => [
      wrong === 'domain' ? entry(target,'https://other.fixture.invalid') : entry('localhost:1'),
      entry('http://' + target.replace('127.0.0.1','localhost') + '/', 'https://STABLE.fixture.invalid:443/'),
    ];
    expect(await server().startTunnel('ngrok')).toEqual({ok:true,publicUrl:stable});
    expect(launches[0].target).toBe(new URL(base).host);
    expect(server().getStatus().tunnelActive).toBe(true);
  });

  it.each(['domain','port','host','no target','wrong target scheme','HTTP','userinfo','query','fragment','path','HTTPS port'] as const)(
    'rejects a nonmatching ngrok status entry (%s) without losing durable grants or a pending task', async mode => {
      const {state,entry,launches} = fakeProvider();
      setStatic(false);
      expect((await server().startTunnel('ngrok')).ok).toBe(true);
      const {d,t} = await staticArtifacts();
      const saved = readBridgeState();
      state.entries = addr => {
        const invalid: Record<typeof mode, NgrokEntry> = {
          domain:entry(addr,'https://other.fixture.invalid'),
          port:entry('localhost:1'),
          host:entry(addr.replace('127.0.0.1','other.fixture.invalid')),
          'no target':{public_url:stable},
          'wrong target scheme':entry('https://' + addr),
          HTTP:entry(addr,'http://stable.fixture.invalid'),
          userinfo:entry(addr,'https://fixture@stable.fixture.invalid'),
          query:entry(addr,stable + '?'),
          fragment:entry(addr,stable + '#'),
          path:entry(addr,stable + '/dashboard'),
          'HTTPS port':entry(addr,stable + ':444'),
        };
        return [invalid[mode]];
      };
      vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
      const start = server().startTunnel('ngrok');
      await vi.advanceTimersByTimeAsync(14_000);
      expect(await start).toMatchObject({ok:false,error:expect.any(String)});
      expect(launches).toHaveLength(2);
      expect(server().getStatus()).toMatchObject({publicUrl:stable,tunnelActive:false,reconnecting:true});
      expect(readBridgeState()).toEqual(saved);
      expect(leasePhase(t.mission_id)).toBe('pending');
      expect((await rpc('/mcp',d,'ping')).status).toBe(503);
    });

  it.each(['domain','port','healthy second match'] as const)('validates the configured ngrok listener on resume (%s)', async mode => {
    const {fetchAgent,entry,reply,launches} = fakeProvider();
    setStatic(true);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    const {d,t} = await staticArtifacts();
    const saved = readBridgeState();
    const target = launches[0].target;
    fetchAgent.mockResolvedValueOnce(reply(mode === 'domain'
      ? [entry(target,'https://other.fixture.invalid')]
      : mode === 'port' ? [entry('localhost:1')]
      : [entry('localhost:1'),entry(target)]));
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    engine.onSystemResume(); await vi.advanceTimersByTimeAsync(4_000);
    expect(launches).toHaveLength(mode === 'healthy second match' ? 1 : 2);
    expect(readBridgeState()).toEqual(saved);
    expect(leasePhase(t.mission_id)).toBe('pending');
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
  });

  it('does not start a tunnel just because auto-start is turned on in an idle bridge', async () => {
    const {launches} = fakeProvider();
    setStatic(false);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    setStatic(true); await vi.advanceTimersByTimeAsync(60_000);
    expect(launches).toHaveLength(0);
    expect(server().getStatus()).toMatchObject({publicUrl:stable,tunnelActive:false,reconnecting:false});
  });

  it('keeps an in-flight manual start when auto-start is enabled, then retries beyond the manual cap', async () => {
    const {state,fetchAgent,launches,reply} = fakeProvider();
    setStatic(false);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    const {d,t} = await staticArtifacts();
    const saved = readBridgeState();
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    let release!: (r:ReturnType<typeof reply>)=>void;
    fetchAgent.mockImplementationOnce(async () => new Promise(resolve => {release=resolve;}));
    const boot = server().startTunnel('ngrok');
    setStatic(true);
    expect(launches[1].proc.exitCode).toBeNull();
    state.online = false;
    launches[1].proc.exit(); release(reply([]));
    await vi.advanceTimersByTimeAsync(350);
    expect((await boot).ok).toBe(false);
    for (const [i,delay] of [5_000,10_000,20_000,30_000].entries()) {
      expect(server().getStatus().reconnecting).toBe(true);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(launches).toHaveLength(i+2);
      if (i === 3) state.online = true;
      await vi.advanceTimersByTimeAsync(351);
    }
    expect(launches).toHaveLength(6);
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
    expect(readBridgeState()).toEqual(saved);
    expect(leasePhase(t.mission_id)).toBe('pending');
  });

  it('cancels scheduled recovery when auto-start is turned off', async () => {
    const {state,launches} = fakeProvider();
    setStatic(true);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    state.online = false;
    const attempt = server().startTunnel('ngrok');
    await vi.advanceTimersByTimeAsync(350); expect((await attempt).ok).toBe(false);
    expect(server().getStatus().reconnecting).toBe(true);
    setStatic(false);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(launches).toHaveLength(1);
    expect(server().getStatus()).toMatchObject({tunnelActive:false,reconnecting:false});
  });

  async function reserveNewPort() {
    const h = http.createServer();
    await new Promise<void>(r=>h.listen(0,'127.0.0.1',r));
    const port = (h.address() as {port:number}).port;
    await new Promise<void>(r=>h.close(()=>r()));
    return port;
  }

  it.each(['active','starting','reconnecting'] as const)('moves the %s ngrok tunnel to the new listener without revoking static grants', async mode => {
    const {launches,fetchAgent,entry,reply} = fakeProvider();
    setStatic(true);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    const {d,w,t} = await staticArtifacts();
    const saved = readBridgeState();
    const oldBase = base, oldTarget = new URL(base).host;
    const port = await reserveNewPort();
    let old:Promise<unknown> | undefined;
    let releaseOld!: (response:ReturnType<typeof reply>)=>void;
    let releaseNew!: (response:ReturnType<typeof reply>)=>void;
    if (mode === 'starting') {
      fetchAgent.mockImplementationOnce(async () => new Promise(resolve => {releaseOld=resolve;}));
      old = server().startTunnel('ngrok');
      fetchAgent.mockImplementationOnce(async () => new Promise(resolve => {releaseNew=resolve;}));
    } else if (mode === 'reconnecting') {
      launches[0].proc.exit();
      expect(server().getStatus().reconnecting).toBe(true);
    }
    const restart = vi.spyOn(server(),'startTunnel');
    await updateBridge({dotsBridge:{...engine.getSnapshot().settings.dotsBridge,port}});
    expect(launches.at(-1)!.target).toBe('127.0.0.1:' + port);
    const restarted = restart.mock.results.at(-1)!.value;
    base = server().getStatus().localUrl;
    expect(base).toBe('http://127.0.0.1:' + port);
    if (old) {
      releaseOld(reply([entry(oldTarget)]));
      expect(await old).toMatchObject({ok:false});
      expect(await server().startTunnel('ngrok')).toMatchObject({ok:false,error:expect.stringContaining('already starting')});
      releaseNew(reply([entry('127.0.0.1:' + port)]));
    }
    await restarted;
    expect(server().getStatus().tunnelActive).toBe(true);
    expect(launches).toHaveLength(mode === 'starting' ? 3 : 2);
    await expect(rpc('/mcp',d,'ping',{},oldBase)).rejects.toThrow();
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
    expect(readBridgeState()).toEqual(saved);
    expect(leasePhase(t.mission_id)).toBe('pending');
    expect((await wt(w,'get_pending_tasks')).count).toBe(1);
  });

  it.each(['online','offline'] as const)('finishes the admitted launch when auto-start is turned off (%s)', async outcome => {
    const {fetchAgent, launches, reply, entry} = fakeProvider();
    setStatic(true);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    let finish!: (response:ReturnType<typeof reply>) => void;
    fetchAgent.mockImplementationOnce(async () => new Promise(resolve => { finish = resolve; }));
    const run = server().startTunnel('ngrok');
    setStatic(false);
    expect(launches[0].proc.exitCode).toBeNull();
    const live = outcome === 'online';
    if (!live) launches[0].proc.exit();
    finish(reply(live ? [entry(launches[0].target)] : []));
    await vi.advanceTimersByTimeAsync(350);
    if (live) expect(await run).toEqual({ok:true,publicUrl:stable});
    else expect(await run).toMatchObject({ok:false,error:'Не удалось поднять туннель ngrok.'});
    expect(server().getStatus()).toMatchObject({tunnelActive:live,reconnecting:false});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launches).toHaveLength(1);
  });

  it.each([false,true])('carries a pending restart to the last of two port edits (auto-start %s)', async auto => {
    const {launches} = fakeProvider();
    setStatic(auto);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    const original = launches[0].target;
    const [first,last] = await Promise.all([reserveNewPort(), reserveNewPort()]);
    expect(first).not.toBe(last);
    const cfg = engine.getSnapshot().settings.dotsBridge;
    // No await between edits: the first listener has not finished binding yet.
    const restart = vi.spyOn(server(),'startTunnel');
    const a = server().applySettings({...cfg,port:first});
    const b = server().applySettings({...cfg,port:last});
    await Promise.all([a,b]);
    await restart.mock.results.at(-1)!.value;
    expect(server().getStatus().tunnelActive).toBe(true);
    expect(server().getStatus().localUrl).toBe('http://127.0.0.1:' + last);
    expect(launches.map(p=>p.target)).toEqual([original,'127.0.0.1:' + last]);
  });

  it.each(['stale provider','replaced timer'] as const)('charges a failed wake restart once against the three manual retries: %s', async mode => {
    const {state,launches} = fakeProvider();
    setStatic(false);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    state.online = false;
    if (mode === 'replaced timer') launches[0].proc.exit();
    engine.onSystemResume();
    await vi.advanceTimersByTimeAsync(4_350);
    expect(launches).toHaveLength(2);
    expect(server().getStatus().reconnecting).toBe(true);
    for (const [i,delay] of [10_000,20_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay-1);
      expect(launches).toHaveLength(2+i);
      await vi.advanceTimersByTimeAsync(351);
    }
    expect(server().getStatus()).toMatchObject({tunnelActive:false,reconnecting:false});
    engine.onSystemResume();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(launches).toHaveLength(4); // one explicit start + exactly three recoveries
    state.online = true;
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
  });

  it('interrupts a failed new-port launch with recovery on the new listener', async () => {
    const {state,launches} = fakeProvider();
    setStatic(true);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    const {d,t} = await staticArtifacts();
    const saved = readBridgeState();
    const port = await reserveNewPort();
    state.online = false;
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    await server().applySettings({...engine.getSnapshot().settings.dotsBridge,port});
    base = server().getStatus().localUrl;
    expect(base).toBe('http://127.0.0.1:' + port);
    await vi.advanceTimersByTimeAsync(350);
    expect(server().getStatus().reconnecting).toBe(true);
    expect((await rpc('/mcp',d,'ping')).status).toBe(503);
    state.online = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(launches.slice(1).map(p=>p.target)).toEqual(Array(2).fill('127.0.0.1:' + port));
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
    expect(readBridgeState()).toEqual(saved);
    expect(leasePhase(t.mission_id)).toBe('pending');
  });

  it('continues an already scheduled manual retry chain after auto-start is enabled', async () => {
    const {state,launches} = fakeProvider();
    setStatic(false);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    state.online = false;
    const first = server().startTunnel('ngrok');
    await vi.advanceTimersByTimeAsync(350); expect((await first).ok).toBe(false);
    for (const delay of [5_000,10_000]) await vi.advanceTimersByTimeAsync(delay + 350);
    expect(launches).toHaveLength(3);
    setStatic(true);
    await vi.advanceTimersByTimeAsync(20_350);
    expect(launches).toHaveLength(4);
    expect(server().getStatus().reconnecting).toBe(true);
    state.online = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(launches).toHaveLength(5);
    expect(server().getStatus().tunnelActive).toBe(true);
  });

  it('limits manual recovery to three retries and retains grants and pending work until the next explicit start', async () => {
    const {state,launches} = fakeProvider();
    setStatic(false);
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    const {d,t} = await staticArtifacts();
    const saved = readBridgeState();
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    state.online = false;
    const first = server().startTunnel('ngrok');
    await vi.advanceTimersByTimeAsync(350); expect((await first).ok).toBe(false);
    for (const [i,delay] of [5_000,10_000,20_000].entries()) {
      expect(server().getStatus().reconnecting).toBe(true);
      await vi.advanceTimersByTimeAsync(delay-1); expect(launches).toHaveLength(i+2);
      await vi.advanceTimersByTimeAsync(351);
    }
    expect(server().getStatus()).toMatchObject({reconnecting:false,tunnelActive:false,tunnelError:expect.any(String)});
    engine.onSystemResume();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(launches).toHaveLength(5);
    expect(readBridgeState()).toEqual(saved);
    expect(leasePhase(t.mission_id)).toBe('pending');
    expect((await rpc('/mcp',d,'ping')).status).toBe(503);
    state.online = true;
    expect((await server().startTunnel('ngrok')).ok).toBe(true);
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
  });

  it.each(['restart','resume','drop'])('retains static-bound grants, subscriptions and pending work across %s', async event => {
    // Recovery concerns identity and persistence, not queue retry deadlines.
    vi.spyOn(Date,'now').mockReturnValue(Date.now());
    const restartTunnel = vi.spyOn(DotsBridgeServer.prototype,'startTunnel').mockImplementation(async function(this:DotsBridgeServer) {
      this.stopTunnel(false); return {ok:false,error:'synthetic offline provider'};
    });
    configureStable();
    const d = await connect('/mcp',stable), u = await connect('/mcp/duet',stable), w = await connect('/mcp/worker',stable);
    const hook = await endpoint();
    for (const [route, token] of [['/mcp',d],['/mcp/duet',u]]) {
      expect((await rpc(route,token,'events/subscribe',{name:'app.message.created',delivery:hook.delivery})).json.result.id).toBeTruthy();
    }
    const task = await submit('static-'+event,u);
    expect(task.queued).toBe(true);
    const saved = () => JSON.parse(fs.readFileSync(path.join(dir,'dots-bridge-state.json'),'utf8'));
    const before = saved();
    expect(before.bridgeAddress).toBe(stable);
    if (event === 'restart') {
      await engine.shutdown(); await start();
      expect(restartTunnel).toHaveBeenCalled();
    } else if (event === 'resume') {
      vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
      try { engine.onSystemResume(); await vi.advanceTimersByTimeAsync(4000); }
      finally { vi.useRealTimers(); }
      expect(restartTunnel).toHaveBeenCalled();
    } else {
      reportTunnel('');
    }
    const queued = () => engine.getSnapshot().missions.find(m => m.id === task.mission_id)?.standalone;
    const attempts = queued()?.wakeAttempts;
    engine.updateSettings({remoteControl:{...engine.getSnapshot().settings.remoteControl}});
    expect(queued()).toMatchObject({phase:'pending',wakeAttempts:attempts});
    expect(saved()).toEqual(before);
    expect(engine.getSnapshot().dotsStatus).toMatchObject({tunnelActive:false,activeTokensCount:0,dotsSubscriptions:[],duetSubscriptions:[]});
    expect((await rpc('/mcp/worker',w,'ping')).status).toBe(503);
    reportTunnel(stable);
    expect(engine.getSnapshot().dotsStatus).toMatchObject({activeTokensCount:2,dotsTokensCount:1,duetTokensCount:1});
    expect(engine.getSnapshot().dotsStatus.subscriptions).toHaveLength(2);
    expect((await rpc('/mcp',d,'ping')).status).toBe(200);
    expect((await submit('static-'+event,u)).mission_id).toBe(task.mission_id);
    expect((await wt(w,'get_pending_tasks')).tasks[0].task_id).toBe(task.task_id);
  });

  it.each(['observed','configured','manual stop'])('permanently invalidates the old static audience on %s change', async mode => {
    configureStable();
    const d = await connect('/mcp',stable), w = await connect('/mcp/worker',stable);
    const hook = await endpoint();
    expect((await rpc('/mcp',d,'events/subscribe',{name:'app.message.created',delivery:hook.delivery})).json.result.id).toBeTruthy();
    const t = await submit('different'); expect(t.queued).toBe(true);
    const replacement = 'https://replacement.fixture.invalid';
    if (mode === 'configured') {
      engine.updateSettings({dotsBridge:{...engine.getSnapshot().settings.dotsBridge,ngrokDomain:'replacement.fixture.invalid'}});
    } else if (mode === 'manual stop') {
      server().stopTunnel(true);
    } else {
      reportTunnel(''); reportTunnel(replacement);
    }
    engine.updateSettings({remoteControl:{...engine.getSnapshot().settings.remoteControl}});
    expect(engine.getSnapshot().missions.find(m => m.id === t.mission_id)?.standalone?.phase).toBe('aborted');
    const stored = JSON.parse(fs.readFileSync(path.join(dir,'dots-bridge-state.json'),'utf8'));
    expect(stored.tokens).toEqual([]); expect(stored.subscriptions).toEqual([]);
    reportTunnel(stable);
    expect((await rpc('/mcp',d,'ping')).status).toBe(401);
    expect((await rpc('/mcp/worker',w,'ping')).status).toBe(401);
  });

  it('counts only usable grants per endpoint after loopback aliases narrow to one explicit address', async () => {
    const localhost = base.replace('127.0.0.1','localhost');
    const alias = await connect('/mcp',localhost,localhost); await connect('/mcp/duet',localhost,localhost);
    const canonical = await connect('/mcp');
    await engine.shutdown();
    const file = path.join(dir,'dots-bridge-state.json');
    const saved = JSON.parse(fs.readFileSync(file,'utf8'));
    saved.tokens.find((t:{accessToken:string}) => t.accessToken === canonical).agent = 'any';
    fs.writeFileSync(file,JSON.stringify(saved)); await start();
    expect(engine.getSnapshot().dotsStatus).toMatchObject({activeTokensCount:3,dotsTokensCount:2,duetTokensCount:1});
    engine.updateSettings({dotsBridge:{...engine.getSnapshot().settings.dotsBridge,publicUrl:base}});
    expect((await rpc('/mcp',alias,'ping')).status).toBe(401);
    expect((await rpc('/mcp',canonical,'ping')).status).toBe(200);
    expect(engine.getSnapshot().dotsStatus).toMatchObject({activeTokensCount:1,dotsTokensCount:1,duetTokensCount:0});
  });

  it('does not include private standalone failures in general team availability', async () => {
    const observer = await connect('/mcp'), w = await connect();
    const status = async () => (await tool('/mcp',observer,'get_team_status')).agents.find((a:{id:string}) => a.id === 'dots').availability;
    const before = await status();
    const t = await submit('private-failure');
    const team = await tool('/mcp',observer,'get_team_status');
    expect(team.agents.find((a:{id:string})=>a.id==='dots').active_tasks).toEqual([]);
    for (const value of [t.task_id,t.mission_id,'private-failure']) expect(JSON.stringify(team)).not.toContain(value);
    const feed = await control('get_mission_feed',{mission_id:t.mission_id});
    expect(feed.standalone).toEqual({phase:'pending',started_at:expect.any(String),age_ms:expect.any(Number)});
    expect(feed.active_dots_tasks).toEqual([]);
    expect(feed.entries.some((e:{text:string})=>e.text.includes('[standalone dots, pending]'))).toBe(true);
    expect((await wt(w,'get_pending_tasks')).count).toBe(1);
    expect((await claim(w,t.task_id)).claimed).toBe(true);
    expect((await wt(w,'reply_to_task',{task_id:t.task_id,status:'failed',response:'fixture: usage limit reached'})).delivered).toBe(true);
    expect(engine.getSnapshot().missions.find(m => m.id === t.mission_id)?.runs[0].status).toBe('failed');
    expect(await status()).toEqual(before);
  });

  it('keeps Dots unknown after a successful private worker reply', async () => {
    const status = async () => (await control('get_team_status')).agents.find((a:{id:string})=>a.id==='dots');
    const before = await status();
    expect(before.availability.state).toBe('unknown');
    const w = await connect(), task = await submit('private-success');
    expect((await wt(w,'get_pending_tasks')).count).toBe(1);
    expect((await claim(w,task.task_id)).claimed).toBe(true);
    expect((await wt(w,'reply_to_task',{task_id:task.task_id,response:'synthetic private reply'})).delivered).toBe(true);
    expect(engine.getSnapshot().dotsStatus.lastActivityAt).toBeUndefined();
    expect(await status()).toEqual(before);
  });

  it('uses a localhost worker grant for consent, queue eligibility and authenticated worker RPC', async () => {
    const localhost = base.replace('127.0.0.1', 'localhost');
    const worker = await connect('/mcp/worker', localhost, localhost);
    const request = await submit('local-worker');
    expect(request.queued).toBe(true);
    const list = await post('/mcp/worker', {
      jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'get_pending_tasks', arguments:{}}
    }, worker, localhost);
    expect(list.status).toBe(200);
    expect(JSON.parse(list.json.result.content[0].text).tasks[0].task_id).toBe(request.task_id);
    expect((await claim(worker, request.task_id)).claimed).toBe(true);
  });

  it('revokes old general codes, Dots and Duet credentials, and callbacks when the configured address changes', async () => {
    const redeem = (grant: Awaited<ReturnType<typeof authorize>>) => post('/oauth/token', new URLSearchParams(grant));
    const oldDuet = await redeem(await authorize('/mcp/duet'));
    const oldDots = await redeem(await authorize('/mcp'));
    const oldCodes = [await authorize('/mcp'), await authorize('/mcp/duet')];
    const hooks = await endpoint();
    for (const [route, token] of [['/mcp',oldDots], ['/mcp/duet',oldDuet]] as const) {
      const sub = await rpc(route, token.json.access_token, 'events/subscribe', {
        name:'app.message.created', delivery:hooks.delivery
      });
      expect(sub.json.result.id).toBeTruthy();
    }
    const settings = engine.getSnapshot().settings.dotsBridge;
    const next = 'https://replacement.fixture.invalid';
    engine.updateSettings({dotsBridge:{...settings, publicUrl:next}});
    const status = engine.getSnapshot().dotsStatus;
    expect(status.dotsSubscriptions).toEqual([]);
    expect(status.duetSubscriptions).toEqual([]);
    for (const code of oldCodes) expect((await redeem(code)).json.error).toBe('invalid_grant');
    for (const [route, token] of [['/mcp',oldDots], ['/mcp/duet',oldDuet]] as const) {
      expect((await rpc(route, token.json.access_token,'ping')).status).toBe(401);
      expect((await post('/oauth/token', new URLSearchParams({
        grant_type:'refresh_token', refresh_token:token.json.refresh_token
      }))).json.error).toBe('invalid_grant');
      expect((await rpc(route, await connect(route, next), 'ping')).status).toBe(200);
    }
    engine.updateSettings({dotsBridge:settings});
    expect((await rpc('/mcp/duet',oldDuet.json.access_token,'ping')).status).toBe(401);
    expect((await rpc('/mcp',oldDots.json.access_token,'ping')).status).toBe(401);
  });

  it('revokes persisted shared grants bound to the previous address even after reverting it', async () => {
    const existing = await connect('/mcp');
    const settings = engine.getSnapshot().settings.dotsBridge;
    await engine.shutdown();
    const statePath = path.join(dir,'dots-bridge-state.json');
    const saved = JSON.parse(fs.readFileSync(statePath,'utf8'));
    const grant = saved.tokens.find((entry: {accessToken: string}) => entry.accessToken === existing);
    saved.tokens = [{...grant, agent:'any'}];
    fs.writeFileSync(statePath, JSON.stringify(saved));
    await start();
    expect((await rpc('/mcp',existing,'ping')).status).toBe(200);
    engine.updateSettings({dotsBridge:{...settings, publicUrl:'https://replacement.fixture.invalid'}});
    engine.updateSettings({dotsBridge:settings});
    expect((await rpc('/mcp',existing,'ping')).status).toBe(401);
    expect(JSON.parse(fs.readFileSync(statePath,'utf8')).tokens).toEqual([]);
  });

  it('rejects a pending new consent after the configured address changes', async () => {
    const settings = engine.getSnapshot().settings.dotsBridge;
    let shown!: () => void, finish!: (decision: boolean) => void;
    const pending = new Promise<void>(r => shown = r);
    connectionConsent.mockImplementationOnce(() => { shown(); return new Promise(r => finish = r); });
    const approval = authorize('/mcp/duet');
    await pending;
    engine.updateSettings({dotsBridge:{...settings, publicUrl:'https://replacement.fixture.invalid'}});
    finish(true);
    expect((await approval).code).toBeNull();
  });

  it.each(['rotate','revoke','oauth revoke','oauth expiry','oauth address change','key address change'])('rechecks original Duet credential after desktop approval: %s',async mode=>{
    const w=await connect(), owner=mode.startsWith('oauth')?await connect('/mcp/duet'):duet;
    let started!:()=>void,finish!:(b:boolean)=>void;
    const pending=new Promise<void>(r=>started=r);
    approve.mockImplementationOnce(()=>{started();return new Promise(r=>finish=r);});
    const result=submit('auth',owner);await pending;
    if(mode==='rotate')engine.generateDuetApiKey();else if(mode==='revoke')engine.revokeDuetApiKey();
    else if(mode==='oauth revoke')await post('/oauth/revoke',new URLSearchParams({token:owner}));
    else if(mode==='oauth expiry') vi.spyOn(Date,'now').mockReturnValue(Date.now()+31*86400_000);
    else {
      const settings = engine.getSnapshot().settings.dotsBridge;
      engine.updateSettings({dotsBridge:{...settings, publicUrl:'https://replacement.fixture.invalid'}});
      engine.updateSettings({dotsBridge:settings});
    }
    finish(true);expect((await result).ok).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(0);
    if (mode.endsWith('address change')) expect((await rpc('/mcp/worker', w, 'ping')).status).toBe(401);
    else if (mode!=='oauth expiry') expect((await wt(w,'get_pending_tasks')).count).toBe(0);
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
    // Test routing/privacy, not elapsed wall time. Retry boundaries are independently tested.
    vi.spyOn(Date,'now').mockReturnValue(Date.now());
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
    await endpoint1.received(1);expect(endpoint1.events.length).toBe(1);expect(endpoint2.events).toHaveLength(0);
    for(const hidden of [task.task_id,task.mission_id,'Private synthetic marker',dir])expect(JSON.stringify(endpoint1.events)).not.toContain(hidden);
    const [a,b]=await Promise.all([wt(w,'get_pending_tasks'),wt(w,'get_pending_tasks')]);expect(a.tasks).toEqual(b.tasks);expect(a.count).toBe(1);
    expect((await claim(w,task.task_id)).claimed).toBe(true);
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
    // Install this test's clock before init registers the actual one-second queue sweep.
    await engine.shutdown();
    vi.useFakeTimers({toFake:['Date','setInterval','clearInterval']});
    await start();
    const w=await connect(), h=await endpoint();
    await rpc('/mcp/worker',w,'events/subscribe',{delivery:h.delivery});
    const task=await submit();expect(task.ok).toBe(true);await h.received(1);expect(h.events.length).toBe(1);
    const cfg=engine.getSnapshot().settings;
    if(action==='pause')engine.updateSettings({remoteControl:{...cfg.remoteControl,paused:true}});
    if(action==='stop')engine.abortMission(task.mission_id);
    if(action==='revoke owner')engine.revokeDuetApiKey();
    if(action==='revoke worker')await post('/oauth/revoke',new URLSearchParams({token:w}));
    if(action==='disable')engine.updateSettings({agents:{...cfg.agents,dots:{...cfg.agents.dots,enabled:false}}});
    if(action==='deadline')vi.setSystemTime(Date.now()+CLAIM_MS+1);
    if(action==='revoke worker')expect((await rpc('/mcp/worker',w,'tools/list')).status).toBe(401);
    else expect((await wt(w,'get_pending_tasks')).count).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(engine.getSnapshot().missions[0].status).toBe('aborted');
    expect(h.events.length).toBe(1);
  });
  it('applies one reservation across ingress, frees stale claimed jobs without re-executing',async()=>{
    const w=await connect(), m=await submit();
    expect((await wt(w,'get_pending_tasks')).count).toBe(1);
    expect((await submit('other')).retry_after_ms).toBeGreaterThan(0);
    const normal=engine.createMission({chiefAgent:'claude',workspaceMode:'direct'});
    expect((await engine.sendDirectMessage({missionId:normal.id,targetAgent:'dots',text:'fixture'})).ok).toBe(false);
    expect((await engine.enqueueMessage({missionId:m.mission_id,target:'chief',text:'fixture'})).ok).toBe(false);
    expect((await claim(w,m.task_id)).claimed).toBe(true);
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
    expect((await claim(w,m.task_id)).claimed).toBe(true);
    const final={task_id:m.task_id,response:'done'};
    expect((await wt(w,'reply_to_task',final)).ok).toBe(true);
    await engine.shutdown();await start();
    expect((await wt(w,'reply_to_task',final)).delivered).toBe(true);
    expect((await wt(w,'reply_to_task',{...final,response:'different'})).ok).toBe(false);
    expect(engine.getSnapshot().missions[0].messages).toHaveLength(1);
    const w2=await connect(),m2=await submit('second');expect((await wt(w2,'get_pending_tasks')).count).toBe(1);
    expect((await claim(w2,m2.task_id)).claimed).toBe(true);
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
    const m=await submit();await h.received(1);expect(h.events).toHaveLength(1);
    const cfg=engine.getSnapshot().settings;
    const tick=()=>engine.updateSettings({remoteControl:{...cfg.remoteControl}});
    now.mockReturnValue(t+1999);tick();expect(engine.getSnapshot().missions[0].standalone?.wakeAttempts).toBe(1);
    now.mockReturnValue(t+2000);tick();await h.received(2);expect(h.events).toHaveLength(2);
    now.mockReturnValue(t+12000);tick();await h.received(3);expect(h.events).toHaveLength(3);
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
    expect((await claim(w,m.task_id)).claimed).toBe(true);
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
      for(const name of ['get_mission_feed','stop_mission','send_directive'])expect(await tool(route,bearer,name,{mission_id:m.mission_id,...(name==='send_directive'?{text:'test'}:{})})).toMatchObject({ok:false,error:'Mission not found.'});
    }
    expect((await control('get_mission_feed',{mission_id:m.mission_id})).queue_state).toBe('pending');
    expect((await control('stop_mission',{mission_id:m.mission_id})).ok).toBe(true);
  });
  it('uses the target chief in both directions, never the global default on a follow-up',async()=>{
    engine.updateSettings({chiefAgent:'claude'});const remote=engine.createMission({chiefAgent:'dots',workspaceMode:'direct'});
    expect((await control('send_directive',{mission_id:remote.id,text:'fixture'})).ok).toBe(false);
    engine.updateSettings({chiefAgent:'dots'});const local=engine.createMission({chiefAgent:'claude',workspaceMode:'direct'});
    expect((await control('send_directive',{mission_id:local.id,text:'fixture'})).ok).toBe(true);
    const current = () => engine.getSnapshot().missions.find(x=>x.id===local.id);
    // HTTP acknowledges scheduling, not completion. The synthetic chief still reads
    // the workspace for its report; on Windows that Git process can hold the cwd.
    while (current()?.status === 'running') await once(snapshots,'change');
    expect(current()?.chiefAgent).toBe('claude');
    expect(current()?.status).toBe('completed');
    expect(runners.runCliAgent).toHaveBeenCalledWith(expect.objectContaining({agent:'claude',missionId:local.id}));
  });
  it.each([null,0,false,{},[]])('rejects a non-string mission selector without resolving another mission: %j',async selector=>{
    const local=engine.createMission({chiefAgent:'claude',workspaceMode:'direct'});
    for(const name of ['stop_mission','get_mission_feed','send_directive']) {
      const result=await control(name,{mission_id:selector,...(name==='send_directive'?{text:'fixture'}:{})});
      expect(result).toMatchObject({ok:false,error:'Mission not found.'});
    }
    expect(engine.getSnapshot().missions.find(m=>m.id===local.id)?.status).toBe('idle');
    expect(approve).not.toHaveBeenCalled();
  });

  it('declines authority outside the approved audience, including where resource was omitted',async()=>{
    for(const source of ['', '/mcp', '/mcp/worker','/mcp/duet']) {
      const grant=await authorize(source);
      const other=source==='/mcp/duet'?'/mcp':'/mcp/duet';
      expect((await post('/oauth/token',new URLSearchParams({...grant,resource:base+other}))).status).toBe(400);
    }
    const auth=await authorize('/mcp/duet'), {resource,...same}=auth;
    const token=await post('/oauth/token',new URLSearchParams(same));
    expect(token.status).toBe(200);
    expect((await rpc('/mcp/duet',token.json.access_token,'tools/list')).status).toBe(200);
    expect((await rpc('/mcp',token.json.access_token,'tools/list')).status).toBe(401);
    expect((await post('/oauth/token',new URLSearchParams({grant_type:'refresh_token',client_id:auth.client_id,
      refresh_token:token.json.refresh_token,resource:base+'/mcp'}))).status).toBe(400);
  });

  it('requires reconnection for a legacy Duet token with no provable resource binding',async()=>{
    await connect();const legacy=await connect('/mcp/duet');
    await engine.shutdown();
    const f=path.join(dir,'dots-bridge-state.json'),state=JSON.parse(fs.readFileSync(f,'utf8'));
    const old=state.tokens.find((t:any)=>t.accessToken===legacy);delete old.resource;delete old.role;
    fs.writeFileSync(f,JSON.stringify(state));await start();
    expect((await rpc('/mcp/duet', legacy, 'ping')).status).toBe(401);
    expect((await rpc('/mcp/duet', await connect('/mcp/duet'), 'ping')).status).toBe(200);
  });

  it.each(['chief','project','mode','roles','authorization'])('cancels a local run if consent changes: %s',async field=>{
    engine.updateSettings({chiefAgent:'claude',missionMode:'chief',workspaceMode:'direct'});
    const key=await connect('/mcp/duet');
    approve.mockImplementationOnce(async()=>{
      const cfg=engine.getSnapshot().settings;
      if(field==='chief')engine.updateSettings({chiefAgent:'dots'});
      if(field==='project')engine.updateSettings({projectPath:path.join(dir,'other')});
      if(field==='mode')engine.updateSettings({missionMode:'pipeline'});
      if(field==='roles')engine.updateSettings({pipeline:{...cfg.pipeline,reviewerAgent:'dots'}});
      if(field==='authorization')await post('/oauth/revoke',new URLSearchParams({token:key}));
      return true;
    });
    expect((await control('start_mission',{prompt:'fixture'},key)).ok).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(0);expect(runners.runCliAgent).not.toHaveBeenCalled();
  });

  it('rechecks the selected local mission at the end of the approval dialog',async()=>{
    const local=engine.createMission({chiefAgent:'claude',workspaceMode:'direct'});
    approve.mockImplementationOnce(async()=>{await engine.deleteMission(local.id,false);return true;});
    expect((await control('send_directive',{mission_id:local.id,text:'fixture'})).ok).toBe(false);
    expect(engine.getSnapshot().missions).toHaveLength(0);expect(runners.runCliAgent).not.toHaveBeenCalled();
  });

  it('recovers a lost poll or claim response only for the same execution, without replay after acknowledgement',async()=>{
    const w=await connect(),task=await submit();
    const offered=(await wt(w,'get_pending_tasks')).tasks[0];expect(offered.status).toBe('offered');
    await engine.shutdown();await start();
    expect((await wt(w,'get_pending_tasks')).tasks[0]).toEqual(offered);
    expect((await wt(w,'report_task_progress',{task_id:task.task_id,message:'too early'})).ok).toBe(false);
    const receipt=await claim(w,task.task_id);expect(receipt.claimed).toBe(true);
    expect(await claim(w,task.task_id)).toEqual(receipt);expect((await claim(w,task.task_id,'other-execution')).ok).toBe(false);
    expect((await wt(w,'get_pending_tasks')).count).toBe(0);
  });

  it('never extends the short offer deadline on repeat polls',async()=>{
    const w=await connect(),task=await submit(),first=(await wt(w,'get_pending_tasks')).tasks[0];
    const now=vi.spyOn(Date,'now').mockReturnValue(first.acknowledge_before-1);
    expect((await wt(w,'get_pending_tasks')).tasks[0].acknowledge_before).toBe(first.acknowledge_before);
    now.mockReturnValue(first.acknowledge_before);
    expect((await wt(w,'get_pending_tasks')).tasks).toEqual([]);
    expect((await claim(w,task.task_id)).ok).toBe(false);
    expect(engine.getSnapshot().missions[0].standalone?.phase).toBe('aborted');
  });

  it.each(['live','expired subscription','expired token','revoked','legacy'])('ordinary callback delivery requires a live exact owner: %s',async condition=>{
    const key=await connect('/mcp'), h=await endpoint();
    expect((await rpc('/mcp',key,'events/subscribe',{delivery:h.delivery})).json.result.id).toBeTruthy();
    if(condition==='revoked')await post('/oauth/revoke',new URLSearchParams({token:key}));
    else if(condition!=='live'){
      await engine.shutdown();const f=path.join(dir,'dots-bridge-state.json'),state=JSON.parse(fs.readFileSync(f,'utf8'));
      if(condition==='expired subscription')state.subscriptions[0].refreshBefore=new Date(0).toISOString();
      if(condition==='expired token')state.tokens[0].expiresAt=1;
      if(condition==='legacy')delete state.subscriptions[0].binding;
      fs.writeFileSync(f,JSON.stringify(state));await start();
    }
    const bridge=(engine as unknown as {dotsBridge:DotsBridgeServer}).dotsBridge;
    const finished=new Promise<string>(ok=>{
      const t=bridge.dispatchTask({targetAgent:'dots',missionId:'synthetic',from:'claude',title:'fixture',prompt:'fixture body',
        projectPath:dir,workspacePath:dir,onProgress:ok});
      void t.promise;});
    await finished;
    if(condition==='live')expect(h.events[0].data.prompt).toBe('fixture body');else expect(h.events).toEqual([]);
  });

  it('rechecks every ordinary recipient after awaiting the previous callback',async()=>{
    const first=await connect('/mcp'),second=await connect('/mcp'),third=await connect('/mcp');
    const h=await endpoint(async()=>{await post('/oauth/revoke',new URLSearchParams({token:second}));}), stale=await endpoint(), last=await endpoint();
    for(const [key,delivery] of [[first,h.delivery],[second,stale.delivery],[third,last.delivery]] as const){
      expect((await rpc('/mcp',key,'events/subscribe',{delivery})).json.result.id).toBeTruthy();
    }
    const bridge=(engine as unknown as {dotsBridge:DotsBridgeServer}).dotsBridge;
    const task=bridge.dispatchTask({targetAgent:'dots',from:'claude',missionId:'synthetic',
      prompt:'fixture',title:'fixture',projectPath:dir});
    await last.received(1);expect(last.events).toHaveLength(1);task.abort();
    expect(h.events).toHaveLength(1);expect(stale.events).toHaveLength(0);
  });

  it('labels standalone cloud delivery and keeps the entire approved text locally reviewable',async()=>{
    await connect();const body='a'.repeat(1800)+' END OF SYNTHETIC PROMPT';
    expect((await submit('review',duet,body)).ok).toBe(true);
    const info=(approve.mock.calls as unknown as [{summary:string,standalone:boolean}][])[0][0];
    expect(info.standalone).toBe(true);expect(info.summary).toContain(dir);expect(info.summary.endsWith(body)).toBe(true);
    const pages=[0,1,2].map(i=>approvalPage(info.summary,i,true,'Claude Duet'));
    expect(pages[0].message).toContain('облачному OpenAI Dots');
    expect(pages[0].buttons).toContain('Далее');expect(pages[2].buttons).not.toContain('Далее');
    expect(pages[2].detail).toContain('END OF SYNTHETIC PROMPT');
    expect(pages[1].buttons).toContain('Назад');
  });

});
