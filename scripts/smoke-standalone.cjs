// Run after npm run build. Only synthetic clients and the loopback bridge, no actual agent.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const crypto = require('node:crypto'), http = require('node:http'), assert = require('node:assert/strict');
const { OrchestratorEngine } = require('../dist-electron/orchestrator/engine');
async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-built-worker-'));
  const engine = new OrchestratorEngine(dir, dir, {
    onSnapshotChanged() {}, onNotify() {}, onStreamEvent() {}, onConfirmDotsConnection: async () => true,
    onConfirmRemoteRun: async () => true,
  });
  try {
    const s = engine.getSnapshot().settings;
    engine.updateSettings({projectPath:dir, agents:{...s.agents,dots:{...s.agents.dots,enabled:true}},
      dotsBridge:{...s.dotsBridge,enabled:true,port:0,requireOAuth:true},remoteControl:{...s.remoteControl,requireDesktopConfirm:true}});
    const end=Date.now()+15000;
    while (!engine.getSnapshot().dotsStatus.running && Date.now()<end) await new Promise(r=>setTimeout(r,20));
    const base=engine.getSnapshot().dotsStatus.localUrl; assert.match(base,/^http:\/\/127\.0\.0\.1:/);
    const post=(route,payload,key)=>new Promise((resolve,reject)=>{
      const form=payload instanceof URLSearchParams, body=form?payload.toString():JSON.stringify(payload);
      const req=http.request(new URL(route,base),{method:'POST',agent:false,headers:{'Content-Type':form?'application/x-www-form-urlencoded':'application/json',
        'Content-Length':Buffer.byteLength(body),...(key?{Authorization:'Bearer '+key}:{})}},res=>{
        let text='';res.setEncoding('utf8');res.on('data',c=>text+=c);res.on('error',reject);
        res.on('end',()=>resolve({status:res.statusCode,location:res.headers.location,json:text?JSON.parse(text):{}}));
      });req.on('error',reject);req.end(body);
    });
    const duet=engine.generateDuetApiKey().apiKey, redirect_uri='http://127.0.0.1:31234/return';
    const {json:{client_id}}=await post('/oauth/register',{client_name:'ACC smoke',redirect_uris:[redirect_uri]});
    const verifier=crypto.randomBytes(32).toString('base64url'), resource=base+'/mcp/worker';
    const auth=await post('/oauth/authorize',new URLSearchParams({client_id,redirect_uri,resource,decision:'approve',code_challenge_method:'S256',
      code_challenge:crypto.createHash('sha256').update(verifier).digest('base64url')}));
    assert.equal(auth.status,302);
    const token=await post('/oauth/token',new URLSearchParams({client_id,redirect_uri,resource,code:new URL(auth.location).searchParams.get('code'),
      grant_type:'authorization_code',code_verifier:verifier}));
    const w=token.json.access_token;assert.equal(token.json.scope,'acc:standalone-worker');
    const rpc=(route,key,method,params={})=>post(route,{id:1,jsonrpc:'2.0',method,params},key);
    const tool=async(route,key,name,args={})=>JSON.parse((await rpc(route,key,'tools/call',{name,arguments:args})).json.result.content[0].text);
    assert.equal((await rpc('/mcp/worker',w,'tools/list')).json.result.tools.length,5);
    assert.equal((await rpc('/mcp',w,'tools/list')).status,401);
    const args={target_agent:'dots',task_title:'Built bridge smoke',prompt:'Return fixture answer.',request_id:'build-smoke'};
    const m=await tool('/mcp/duet',duet,'delegate_to_local_agent',args);assert.equal(m.ok,true);
    assert.equal((await tool('/mcp/duet',duet,'delegate_to_local_agent',args)).mission_id,m.mission_id);
    assert.equal((await tool('/mcp/worker',w,'get_pending_tasks')).tasks[0].task_id,m.task_id);
    const second=(await tool('/mcp/worker',w,'get_pending_tasks')).tasks[0];
    assert.equal(second.task_id,m.task_id);assert.equal(second.status,'offered');
    const attempt={task_id:m.task_id,attempt_id:'fixture-execution'};
    assert.equal((await tool('/mcp/worker',w,'claim_task',attempt)).claimed,true);
    assert.equal((await tool('/mcp/worker',w,'claim_task',attempt)).claimed,true);
    assert.equal((await tool('/mcp/worker',w,'get_pending_tasks')).count,0);
    const final={task_id:m.task_id,response:'fixture answer'};
    assert.equal((await tool('/mcp/worker',w,'reply_to_task',final)).delivered,true);
    assert.equal((await tool('/mcp/worker',w,'reply_to_task',final)).delivered,true);
    assert.equal((await tool('/mcp/duet',duet,'get_mission_feed',{mission_id:m.mission_id})).status,'completed');
    console.log('Built bridge smoke passed: registration, consent, token, worker catalogue, endpoint isolation, enqueue, dedup, recovered offer, explicit idempotent claim, reply, receipt and owner feed.');
  } finally {await engine.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
