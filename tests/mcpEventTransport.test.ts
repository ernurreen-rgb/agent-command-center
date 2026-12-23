import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DotsTaskRecord } from '../electron/orchestrator/dotsBridge';
import { DAY, DOTS, DUET, WORKER, EVENT, eventBridge, fixture, messages } from './fixtures/eventTransport';

// Tunnel binaries on the runner are not part of this HTTP transport fixture.
vi.mock('node:child_process', async importOriginal => {
  const real=await importOriginal<typeof import('node:child_process')>();
  return {...real,spawnSync:(...args:Parameters<typeof real.spawnSync>) =>
    args[0]==='where.exe' && Array.isArray(args[1]) && ['ngrok','cloudflared','ssh'].includes(args[1][0])
      ? {status:1,stdout:''} : Reflect.apply(real.spawnSync,null,args)};
});

type Harness = Awaited<ReturnType<typeof eventBridge>>;
const pauseLimit = {timeout: 3000, interval: 10};
const realSetTimeout = setTimeout, realClearTimeout = clearTimeout;

// The idle heartbeat is 20 s. Revocation must close without a heartbeat, task emission or status read.
async function closedNow(stream: Awaited<ReturnType<Harness['stream']>>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([stream.closed, new Promise<never>((_, reject) => {
      timer = realSetTimeout(() => reject(new Error('SSE did not close on disconnect')), 3000);
    })]);
  } finally { realClearTimeout(timer); }
}

describe('ordinary MCP events over authenticated loopback HTTP', () => {
  let h: Harness;
  beforeEach(async () => { h = await eventBridge(); });
  afterEach(async () => { try { await h.close(); } finally { vi.useRealTimers(); } });

  const call = async (route: string, key: string, method: string, params: object = {}) => {
    const reply = await h.rpc(route, key, method, params);
    expect(reply.error).toBeUndefined();
    return reply.result;
  };
  const poll = (params: object = {}, route = DOTS, key = fixture.dots) => call(route, key, 'events/poll', params);
  const subscribe = (url: string, secret: string, route = DOTS, key = fixture.dots) =>
    call(route, key, 'events/subscribe', {name: EVENT, delivery: {url, secret}});
  const counts = (dots: number, duet: number) => expect(h.bridge.getStatus())
    .toMatchObject({dotsSseClientsCount: dots, duetSseClientsCount: duet});

  const tool = async (name:string, args:object={}, key=fixture.dots) =>
    JSON.parse((await call(DOTS,key,'tools/call',{name,arguments:args})).content[0].text);
  const rotate = (key:string) => h.post('/oauth/token', new URLSearchParams({
    grant_type:'refresh_token',refresh_token:key+'-refresh',client_id:key+'-client',
  }));

  it.each(['revoke token','disconnect audience'])('preserves only the exact ordinary subscription on refresh/restart, until %s',async mode=>{
    const hook=await h.callback(), other=await h.callback();
    const a=await subscribe(hook.url,hook.secret), b=await subscribe(other.url,other.secret,DOTS,fixture.otherDots);
    const oldStream=await h.stream(DOTS,fixture.dots);
    const result=await rotate(fixture.dots);
    expect(result.status).toBe(200);const fresh=result.json.access_token;
    await closedNow(oldStream);
    expect((await h.post(DOTS,{jsonrpc:'2.0',id:1,method:'ping'},fixture.dots)).status).toBe(401);
    expect((await h.rpc(DOTS,fresh,'events/refresh',{id:b.id})).error.code).toBe(-32602);
    expect((await h.rpc(DOTS,fixture.otherDots,'events/refresh',{id:a.id})).error.code).toBe(-32602);
    expect(h.bridge.getStatus().dotsSubscriptions.find(x=>x.id===a.id)?.refreshBefore).toBe(a.refreshBefore);
    await h.restart();
    expect((await call(DOTS,fresh,'events/refresh',{id:a.id})).id).toBe(a.id);
    const active=h.dispatch('dots','persisted');
    await vi.waitFor(()=>expect(other.calls.filter(x=>x.body.name===EVENT)).toHaveLength(1),pauseLimit);
    expect(hook.calls.filter(x=>x.body.name===EVENT)).toMatchObject([{signed:true,body:{data:active.expected}}]);
    expect(messages(oldStream.frames)).toEqual([]);
    if (mode==='revoke token') expect((await h.post('/oauth/revoke',new URLSearchParams({token:fresh}))).status).toBe(200);
    else h.bridge.revokeAllConnections('dots');
    expect((await h.post(DOTS,{jsonrpc:'2.0',id:2,method:'ping'},fresh)).status).toBe(401);
    h.dispatch('dots','after-revoke');
    if (mode==='revoke token') await vi.waitFor(()=>expect(other.calls.filter(x=>x.body.name===EVENT)).toHaveLength(2),pauseLimit);
    expect(h.bridge.getStatus().dotsSubscriptions.some(x=>x.id===a.id)).toBe(false);
    expect(hook.calls.filter(x=>x.body.name===EVENT)).toHaveLength(1);
  });

  it('keeps exact Duet OAuth ownership without transferring key subscriptions or renewing an expired lease',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const hook=await h.callback();
    const dot=await subscribe(hook.url,hook.secret);
    vi.setSystemTime(Date.now()+DAY+1);
    const a=await subscribe(hook.url+'/oauth',hook.secret,DUET,fixture.duet);
    const b=await subscribe(hook.url+'/key',hook.secret,DUET,fixture.key);
    const dt=await rotate(fixture.dots), du=await rotate(fixture.duet);
    expect([dt.status,du.status]).toEqual([200,200]);
    expect((await h.rpc(DOTS,dt.json.access_token,'events/refresh',{id:dot.id})).error.code).toBe(-32602);
    expect((await call(DUET,du.json.access_token,'events/refresh',{id:a.id})).id).toBe(a.id);
    expect((await h.rpc(DUET,du.json.access_token,'events/refresh',{id:b.id})).error.code).toBe(-32602);
    expect((await h.rpc(DUET,fixture.key,'events/refresh',{id:a.id})).error.code).toBe(-32602);
    expect((await rotate(fixture.worker)).status).toBe(400);
  });

  it('replays only pending ordinary work on subscribe and resumes SSE after the last delivered event',async()=>{
    h.dispatch('dots','private',true);h.dispatch('duet','wrong-agent');
    const dead=h.dispatch('dots','cancelled');dead.task.abort();
    const moving=h.dispatch('dots','already-working');
    await tool('report_task_progress',{task_id:moving.task.taskId,message:'working'});
    h.bridge.dispatchTask({missionId:'receipt',title:'receipt',from:'user',prompt:'receipt',projectPath:'/test',receiptOnly:true});
    const a=h.dispatch('dots','first'),b=h.dispatch('dots','second');
    const page=await poll(), first=page.events.find((e:any)=>e.data.task_id===a.task.taskId);
    const stream=await h.stream(DOTS,fixture.dots,first.eventId);
    const worker=await h.stream(WORKER,fixture.worker);
    const hook=await h.callback();await subscribe(hook.url,hook.secret);
    await vi.waitFor(()=>expect(hook.calls.filter(x=>x.body.name===EVENT)).toHaveLength(2),pauseLimit);
    expect(hook.calls.filter(x=>x.body.name===EVENT).map(x=>x.body.data.task_id)).toEqual([a.task.taskId,b.task.taskId]);
    const status=await tool('get_connection_status');
    expect(status).toMatchObject({pending_tasks_count:2,push:{ready:true,webhook_subscriptions:1,sse_clients:1}});
    const live=h.dispatch('dots','positive-control');
    await vi.waitFor(()=>expect(messages(stream.frames).map(x=>x.params.data.data.task_id)).toEqual([b.task.taskId,live.task.taskId]),pauseLimit);
    expect(messages(worker.frames)).toEqual([]);
    expect((await poll()).events.map((e:any)=>e.eventId)).toEqual([...page.events.map((e:any)=>e.eventId),
      messages(stream.frames)[1].params.data.eventId]);
  });

  it('coalesces callback catch-up by recipient, respects exact grants and caps status-triggered attempts',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const hook=await h.callback();h.dispatch('dots','bounded');
    await subscribe(hook.url,hook.secret);
    const events=()=>hook.calls.filter(x=>x.body.name===EVENT);
    await vi.waitFor(()=>expect(events()).toHaveLength(1),pauseLimit);
    const advance=()=>vi.setSystemTime(Date.now()+31_000);
    await Promise.all(Array.from({length:8},()=>tool('get_connection_status')));
    expect(events()).toHaveLength(1);
    advance();await tool('get_connection_status',{},fixture.otherDots);expect(events()).toHaveLength(1);
    for (const count of [2,3]) {
      await tool('get_connection_status');await vi.waitFor(()=>expect(events()).toHaveLength(count),pauseLimit);
      advance();
    }
    await tool('get_connection_status');await subscribe(hook.url,hook.secret);
    const next=h.dispatch('dots','barrier');
    await vi.waitFor(()=>expect(events().at(-1)?.body.data.task_id).toBe(next.task.taskId),pauseLimit);
    expect(events()).toHaveLength(4);
    expect(new Set(events().slice(0,3).map(x=>x.body.eventId)).size).toBe(1);
    expect(events().every(x=>x.signed)).toBe(true);
  });

  it('rechecks a subscription grant between queued callback deliveries',async()=>{
    h.dispatch('dots','first');h.dispatch('dots','still-pending');
    let revoked!:()=>void;const barrier=new Promise<void>(r=>revoked=r);
    const hook=await h.callback(async()=>{
      await h.post('/oauth/revoke',new URLSearchParams({token:fixture.dots}));revoked();
    });
    await subscribe(hook.url,hook.secret);
    await barrier;
    const control=await h.callback();await subscribe(control.url,control.secret,DOTS,fixture.otherDots);
    await vi.waitFor(()=>expect(control.calls.filter(x=>x.body.name===EVENT)).toHaveLength(2),pauseLimit);
    expect(hook.calls.filter(x=>x.body.name===EVENT)).toHaveLength(1);
  });

  it('bounds repeated fresh SSE connections without creating new events',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const original=h.dispatch('dots','queued').task.taskId;
    const first=await h.stream(DOTS,fixture.dots);
    await vi.waitFor(()=>expect(messages(first.frames)[0]?.params.data.data.task_id).toBe(original),pauseLimit);
    first.disconnect();await first.closed;
    const second=await h.stream(DOTS,fixture.dots);
    const fresh=h.dispatch('dots','live-barrier').task.taskId;
    await vi.waitFor(()=>expect(messages(second.frames).map(x=>x.params.data.data.task_id)).toEqual([fresh]),pauseLimit);
    vi.setSystemTime(Date.now()+31_000);await tool('get_connection_status');
    await vi.waitFor(()=>expect(messages(second.frames).map(x=>x.params.data.data.task_id)).toEqual([fresh,original]),pauseLimit);
    expect((await poll()).events).toHaveLength(2);
  });

  it('surfaces missing push in team status and dispatch progress, then observes subscription and SSE independently',async()=>{
    await h.close();h=await eventBridge(true);
    const readiness=async()=>(await tool('get_team_status')).agents.find((a:any)=>a.id==='dots').push;
    expect(await readiness()).toEqual({webhook_subscriptions:0,sse_clients:0,ready:false});
    const lines:string[]=[];
    h.bridge.dispatchTask({targetAgent:'dots',missionId:'feed',from:'user',title:'feed',prompt:'private fixture',
      projectPath:'/test',onProgress:line=>lines.push(line)});
    expect(lines.join(' ')).toContain('get_pending_tasks()');
    expect(lines.join(' ')).toContain('Нет активной подписки или SSE');
    const stream=await h.stream(DOTS,fixture.dots);
    await vi.waitFor(()=>expect(messages(stream.frames)).toHaveLength(1),pauseLimit);
    expect(await readiness()).toEqual({webhook_subscriptions:0,sse_clients:1,ready:true});
    const hook=await h.callback();await subscribe(hook.url,hook.secret);
    expect(await readiness()).toEqual({webhook_subscriptions:1,sse_clients:1,ready:true});
    for(const secret of [hook.url,hook.secret,fixture.dots,'private fixture'])expect(lines.join(' ')).not.toContain(secret);
  });

  it('advertises poll for ordinary clients only; worker subscription never exposes an ordinary cursor', async () => {
    for (const [route, key] of [[DOTS, fixture.dots], [DUET, fixture.key], [WORKER, fixture.worker]]) {
      const catalog = await call(route, key, 'events/list');
      expect(catalog.events.find((e: {name: string}) => e.name === EVENT)?.delivery)
        .toEqual(route === WORKER ? ['webhook'] : ['webhook', 'poll']);
    }
    h.dispatch('dots', 'ordinary-before-worker-subscription');
    expect((await poll()).cursor).toEqual(expect.any(String));
    const hook = await h.callback();
    for (const [name, url] of [['unknown.event', hook.url], [EVENT, 'not-a-url']]) {
      expect((await h.rpc(WORKER, fixture.worker, 'events/subscribe', {name, delivery: {url, secret: hook.secret}}))
        .error).toMatchObject({code: -32602});
    }
    expect(hook.calls).toEqual([]);
    const approved = await subscribe(hook.url, hook.secret, WORKER, fixture.worker);
    expect(approved).toMatchObject({id: expect.any(String), cursor: null});
    expect(hook.calls).toMatchObject([{signed: true, body: {type: 'verification', challenge: expect.any(String)}}]);
  });

  it('drops worker-only records at the publisher before webhook, SSE or poll delivery', async () => {
    const hook = await h.callback();
    await subscribe(hook.url, hook.secret);
    const stream = await h.stream(DOTS, fixture.dots);
    // dispatchTask itself rejects these records. Exercise the second, independent guard at the publisher.
    const publisher = h.bridge as unknown as {emitAppMessageEvent(task: DotsTaskRecord): Promise<void>};
    await publisher.emitAppMessageEvent({id: 'synthetic-worker-only', targetAgent: 'dots', workerOnly: true,
      missionId: 'synthetic-private-mission', from: 'user', title: 'Fixture', prompt: 'worker-only fixture',
      projectPath: '/synthetic', workspacePath: '/synthetic/work', createdAt: new Date().toISOString(),
      status: 'pending', progressLines: []});
    // The normal task is an ordered positive control for all three transports.
    const {expected} = h.dispatch('dots', 'ordinary-after-guard');
    await vi.waitFor(() => {
      expect(messages(stream.frames)).toMatchObject([{params: {data: {data: expected}}}]);
      expect(hook.calls.filter(c => c.body.name === EVENT)).toMatchObject([{signed: true, body: {data: expected}}]);
    }, pauseLimit);
    expect((await poll()).events).toMatchObject([{data: expected}]);
  });

  it('validates event and URL before sending a challenge; requires a verified echo', async () => {
    const hook = await h.callback();
    for (const [name, url] of [['not.a.catalogue.event', hook.url], [EVENT, 'not-a-url']]) {
      const res = await h.rpc(DOTS, fixture.dots, 'events/subscribe', {name, delivery: {url, secret: hook.secret}});
      expect(res.error).toMatchObject({code: -32602});
    }
    expect(hook.calls).toEqual([]);
    const denied = await h.rpc(DOTS, fixture.dots, 'events/subscribe', {
      name: EVENT, delivery: {url: hook.url + '/decline', secret: hook.secret},
    });
    expect(denied.error).toMatchObject({code: -32015, data: {category: 'challenge_failed'}});
    expect(h.bridge.getStatus().dotsSubscriptions).toHaveLength(0);
    expect(hook.calls).toHaveLength(1);
    expect(hook.calls[0]).toMatchObject({signed: true, body: {type: 'verification', challenge: expect.any(String)}});
  });

  it('returns a null initial subscription cursor, then the current cursor for the same agent', async () => {
    const hook = await h.callback();
    const first = await subscribe(hook.url + '/one', hook.secret);
    expect(first).toMatchObject({id: expect.any(String), cursor: null, truncated: false});
    const {expected} = h.dispatch('dots', 'between-cursors');
    await vi.waitFor(() => expect(hook.calls.some(c => c.body.name === EVENT)).toBe(true), pauseLimit);
    expect(hook.calls.find(c => c.body.name === EVENT)).toMatchObject({signed: true, body: {data: expected}});
    const page = await poll();
    const second = await subscribe(hook.url + '/two', hook.secret);
    expect(second.cursor).toEqual(expect.any(String));
    expect(second.cursor).toBe(page.events[0].cursor);
    const next = await poll({cursor: second.cursor});
    expect(next).toMatchObject({events: [], cursor: second.cursor, hasMore: false, truncated: false});
    expect((await subscribe(hook.url + '/duet', hook.secret, DUET, fixture.key)).cursor).toBeNull();
  });

  it('renews exactly 24 hours for the registering grant; missing or different grants cannot refresh', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    const hook = await h.callback();
    const dots = await subscribe(hook.url + '/dots', hook.secret);
    const duet = await subscribe(hook.url + '/duet', hook.secret, DUET, fixture.key);
    expect(Date.parse(dots.refreshBefore)).toBe(Date.now() + DAY);
    vi.setSystemTime(Date.now() + 3600_000);
    const renewed = await call(DOTS, fixture.dots, 'events/refresh', {subscriptionId: dots.id});
    expect(Date.parse(renewed.refreshBefore)).toBe(Date.now() + DAY);
    expect(h.bridge.getStatus().dotsSubscriptions?.find(s => s.id === dots.id)?.refreshBefore).toBe(renewed.refreshBefore);

    for (const [route, key, id] of [
      [DOTS, fixture.otherDots, dots.id], [DUET, fixture.duet, duet.id],
      [DUET, fixture.key, dots.id], [DOTS, fixture.dots, 'sub_fixture_missing'],
    ]) expect((await h.rpc(route, key, 'events/refresh', {id})).error).toMatchObject({code: -32602});
    expect(h.bridge.getStatus().duetSubscriptions?.find(s => s.id === duet.id)?.refreshBefore).toBe(duet.refreshBefore);
    expect((await call(DUET, fixture.key, 'events/refresh', {id: duet.id})).refreshBefore)
      .toBe(new Date(Date.now() + DAY).toISOString());
    vi.setSystemTime(Date.now() + DAY + 1);
    expect((await h.rpc(DOTS, fixture.dots, 'events/refresh', {id: dots.id})).error).toMatchObject({code: -32602});
    expect(h.bridge.getStatus().dotsSubscriptions).toEqual([]);
  });

  it('unsubscribes by ID and either callback field; optional event name and grant restrict removal', async () => {
    const hook = await h.callback();
    const url = hook.url + '/shared';
    const create = (key: string) => subscribe(url, hook.secret, DUET, key);
    const byKey = await create(fixture.key), byOAuth = await create(fixture.duet);
    const ids = () => h.bridge.getStatus().duetSubscriptions?.map(s => s.id).sort();
    const remove = (key: string, params: object) => h.rpc(DUET, key, 'events/unsubscribe', params);
    await remove(fixture.key, {id: byOAuth.id}); // An idempotent no-op is also acceptable.
    await remove(fixture.key, {delivery: {url}, name: 'another.event'});
    expect(ids()).toEqual([byKey.id, byOAuth.id].sort());
    await remove(fixture.key, {delivery: {url}, name: EVENT});
    expect(ids()).toEqual([byOAuth.id]);
    const second = await create(fixture.key);
    await remove(fixture.key, {subscriptionId: second.id});
    expect(ids()).toEqual([byOAuth.id]);
    await remove(fixture.duet, {delivery: {callbackUrl: url}});
    expect(ids()).toEqual([]);
  });

  it('paginates without repeats, preserves target/project fields, isolates channels and ignores standalone work', async () => {
    expect(await poll()).toMatchObject({events: [], cursor: null, truncated: false, hasMore: false, nextPollMs: 5000});
    const first = h.dispatch('dots', 'first');
    const duet = h.dispatch('duet', 'other-target');
    h.dispatch('dots', 'standalone-private', true);
    const second = h.dispatch('dots', 'second');
    const p1 = await poll({maxEvents: 1, arguments: {channel: 'default'}});
    expect(p1).toMatchObject({truncated: false, hasMore: true, nextPollMs: 5000,
      events: [{name: EVENT, eventId: expect.any(String), timestamp: expect.any(String), cursor: expect.any(String), data: first.expected}]});
    expect(p1.cursor).toBe(p1.events[0].cursor);
    const p2 = await poll({cursor: p1.cursor, maxEvents: 1});
    expect(p2).toMatchObject({truncated: false, hasMore: false, events: [{data: second.expected}]});
    expect(p2.cursor).toBe(p2.events[0].cursor);
    expect(p2.cursor).not.toBe(p1.cursor);
    expect((await poll({cursor: p2.cursor})).events).toEqual([]);
    expect(await poll({arguments: {channel: 'duet'}})).toMatchObject({events: [], cursor: p2.cursor, hasMore: false});
    expect((await poll({}, DUET, fixture.key)).events).toMatchObject([{data: duet.expected}]);
  });

  it('signals truncated for unknown epochs, future sequence numbers and evicted history', async () => {
    h.dispatch('dots', 'anchor');
    const anchor = (await poll()).cursor as string;
    const [, epoch, seq] = /^cur_([0-9a-f]+)_(\d+)$/.exec(anchor)!;
    h.dispatch('duet', 'other-epoch');
    const foreignEpoch = (await poll({}, DUET, fixture.key)).cursor;
    for (const cursor of [foreignEpoch, 'cur_' + epoch + '_' + (Number(seq) + 10)]) {
      const reset = await poll({cursor});
      expect(reset.truncated).toBe(true);
      expect(reset.events.map((e: any) => e.data.mission_id)).toEqual(['mission-anchor']);
    }

    // At capacity the boundary immediately before the oldest retained event is still resumable.
    for (let i = 1; i <= 200; i++) h.dispatch('dots', 'roll-' + i);
    const boundary = await poll({cursor: anchor, maxEvents: 1});
    expect(boundary).toMatchObject({truncated: false, hasMore: true, events: [{data: {mission_id: 'mission-roll-1'}}]});
    const defaultPage = await poll();
    expect(defaultPage.events).toHaveLength(20);
    expect((await poll({maxEvents: 1000})).events).toHaveLength(50);
    expect((await poll({maxEvents: 0})).events).toHaveLength(1);
    h.dispatch('dots', 'roll-201');
    const reset = await poll({cursor: anchor, maxEvents: 2});
    expect(reset).toMatchObject({truncated: true, hasMore: true,
      events: [{data: {mission_id: 'mission-roll-2'}}, {data: {mission_id: 'mission-roll-3'}}]});
    const resumed = await poll({cursor: reset.cursor, maxEvents: 1});
    expect(resumed).toMatchObject({truncated: false, events: [{data: {mission_id: 'mission-roll-4'}}]});
  });

  it('pushes only ordinary events to their own GET stream; worker GET stays comment-only and uncounted', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
    const d = await h.stream(DOTS, fixture.dots);
    const u = await h.stream(DUET, fixture.key);
    const w = await h.stream(WORKER, fixture.worker);
    counts(1, 1);
    for (const method of ['events/poll', 'events/refresh']) {
      expect((await h.rpc(WORKER, fixture.worker, method, {})).error).toMatchObject({code: -32601});
    }
    const dots = h.dispatch('dots', 'to-dots');
    h.dispatch('dots', 'private-worker', true);
    const duet = h.dispatch('duet', 'to-duet');

    // A subsequent heartbeat on each socket is a wire-order barrier: all earlier frames have arrived.
    vi.advanceTimersByTime(20_000);
    await vi.waitFor(() => {
      for (const s of [d, u, w]) expect(s.frames.some(frame => frame.includes(': keepalive'))).toBe(true);
    }, pauseLimit);
    for (const [s, dispatched, route, key] of [[d, dots, DOTS, fixture.dots], [u, duet, DUET, fixture.key]] as const) {
      const page = await poll({}, route, key);
      expect(page.events).toMatchObject([{data: dispatched.expected}]);
      expect(messages(s.frames)).toEqual([{jsonrpc: '2.0', method: 'notifications/message',
        params: {level: 'info', logger: 'agent-command-center', data: page.events[0]}}]);
    }
    expect(messages(w.frames)).toEqual([]);
    expect(w.frames.every(frame => frame.startsWith(':'))).toBe(true);
    d.disconnect();
    await vi.waitFor(() => counts(0, 1), pauseLimit);
  });

  it.each(['revoke-key', 'rotate-key', 'oauth-revoke', 'disconnect-duet', 'disconnect-all', 'stop'] as const)(
    'closes existing SSE promptly on %s, preserving independent active grants as applicable', async action => {
      const key = await h.stream(DUET, fixture.key);
      const oauth = await h.stream(DUET, fixture.duet);
      const dots = await h.stream(DOTS, fixture.dots);
      counts(1, 2);
      switch (action) {
        case 'revoke-key': h.bridge.revokeDuetApiKey(); break;
        case 'rotate-key': h.bridge.generateDuetApiKey(); break;
        case 'oauth-revoke':
          expect((await h.post('/oauth/revoke', new URLSearchParams({token: fixture.duet}))).status).toBe(200); break;
        case 'disconnect-duet': h.bridge.revokeAllConnections('duet'); break;
        case 'disconnect-all': h.bridge.revokeAllConnections(); break;
        case 'stop': h.bridge.stopServer(); break;
      }
      if (action === 'oauth-revoke') {
        await closedNow(oauth); counts(1, 1);
      } else if (action === 'revoke-key' || action === 'rotate-key') {
        await closedNow(key); counts(1, 1);
      } else if (action === 'disconnect-duet') {
        await Promise.all([closedNow(key), closedNow(oauth)]); counts(1, 0);
      } else {
        await Promise.all([closedNow(key), closedNow(oauth), closedNow(dots)]); counts(0, 0);
      }
    }
  );

  it('checks expiry again before each push, without waiting for a heartbeat', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(h.expiresAt - 250);
    const oauth = await h.stream(DUET, fixture.duet);
    const key = await h.stream(DUET, fixture.key);
    counts(0, 2);
    vi.setSystemTime(h.expiresAt + 1); // Only the wall clock moved; no timer has fired.
    const active = h.dispatch('duet', 'after-oauth-expiry');
    await closedNow(oauth);
    expect(messages(oauth.frames)).toEqual([]);
    await vi.waitFor(() => expect(messages(key.frames)).toMatchObject([
      {method: 'notifications/message', params: {data: {data: active.expected}}},
    ]), pauseLimit);
    counts(0, 1);
  });

  it('closes a naturally expired grant on the next heartbeat without a new task', async () => {
    vi.useFakeTimers({toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});
    vi.setSystemTime(h.expiresAt - 250);
    const oauth = await h.stream(DOTS, fixture.dots);
    const key = await h.stream(DUET, fixture.key);
    counts(1, 1);
    await vi.advanceTimersByTimeAsync(20_001);
    await closedNow(oauth);
    counts(0, 1);
    expect(messages(oauth.frames)).toEqual([]);
    key.disconnect();
  });
});
