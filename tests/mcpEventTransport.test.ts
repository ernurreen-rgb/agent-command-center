import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DotsTaskRecord } from '../electron/orchestrator/dotsBridge';
import { DAY, DOTS, DUET, WORKER, EVENT, eventBridge, fixture, messages } from './fixtures/eventTransport';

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
