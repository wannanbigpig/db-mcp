import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseV2Config } from '../config/v2.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SourceRegistry } from '../runtime/sources.js';

function gate() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

async function fixture(t: TestContext, { maxConcurrent = 1, maxQueued = 3, queryTimeoutMs = 500,
  connectTimeoutMs = 500, dialMs = 0 } = {}, dial?: Promise<void>) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const tick = (ms: number) => t.mock.timers.tick(ms);
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-cold-queue-'));
  const sourceId = 'cache', key = 'fixture:item';
  const config = parseV2Config({
    version: 4, instance: { name: 'queue', environment: 'test', journal: { directory }, budgets: { maxConcurrent, maxQueued } },
    sources: [sourceId, 'peer'].map(id => ({ id, engine: 'redis', host: '127.0.0.1', username: 'writer', passwordRef: 'env:UNUSED',
      tls: { mode: 'disabled' }, access: { keyPrefixes: ['fixture:'] }, writes: { actions: ['insert'] },
      budgets: { maxConcurrent, maxQueued, maxConnections: maxConcurrent, queueTimeoutMs: 100, queryTimeoutMs, connectTimeoutMs } })),
  });
  const events: string[] = [];
  const registry = new SourceRegistry(config, async ({ id }) => ({
    async connect() {
      if (id === 'peer') { events.push('peer'); return; }
      events.push('connect');
      if (dial) await dial;
      if (dialMs) tick(dialMs);
    },
    async close() {},
    async *read(plan) { events.push(plan.tool); yield plan.tool === 'ping' ? { ok: true } : { type: 'string' }; },
    writer: {
      async preview() { events.push('preview'); return { condition: 'match', fingerprint: 'fixture' }; },
      async write() { return assert.fail('preview must not send a write'); },
    },
  }));
  const reload = new ConfigReload(join(directory, 'config.json'), registry);
  t.after(async () => {
    try { await reload.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  await reload.start();
  // Only the simulated queue, configuration check and driver advance the clock.
  t.mock.method(reload, 'refresh', async () => {});
  const api = new Dispatcher(registry, undefined, undefined, reload);
  const call = async (tool: string, input = {}) => JSON.parse((await api.call(tool, input)).content[0].text);
  const ping = (id = sourceId) => call('ping', { sourceId: id });
  const read = () => call('redis_type', { sourceId, key });
  const prepare = () => call('redis_prepare_write', { sourceId, key, action: 'create', value: 'test', ttl: { mode: 'clear' } });
  const queued = async () => (await call('server_runtime_status')).concurrency.queued;
  return { registry, reload, events, tick, ping, read, prepare, queued };
}

test('a cold ping queue timeout does not cancel later reads or write previews on its source', async t => {
  const f = await fixture(t);
  const { read, preview, waiting } = await f.registry.globalLimiter.run(async () => {
    const ping = f.ping();
    await nextTurn();
    f.tick(75);
    const read = f.read(), preview = f.prepare();
    await nextTurn();
    const waiting = await f.queued();
    f.tick(30);
    assert.equal((await ping).error.details.reason, 'queue_timeout');
    assert.deepEqual(f.events, []);
    return { read, preview, waiting };
  });
  const [result, change] = await Promise.all([read, preview]);
  assert.equal(change.state, 'prepared', change.error?.details?.reason);
  assert.deepEqual(result.rows, [{ type: 'string' }]);
  assert.equal(waiting, 3);
  assert.equal(f.events.filter(event => event === 'connect').length, 1);
  assert.equal(await f.queued(), 0);
});

for (const operation of ['read', 'prepare'] as const) {
  test('a same-source ' + operation + ' cannot join a cold ping when the execution queue is full', async t => {
    const f = await fixture(t, { maxQueued: 1 });
    const { ping, extra } = await f.registry.globalLimiter.run(async () => {
      const ping = f.ping();
      await nextTurn();
      assert.equal(await f.queued(), 1);
      const extra = f[operation]();
      await nextTurn();
      return { ping, extra };
    });
    assert.deepEqual((await ping).rows, [{ ok: true }]);
    const reply = await extra;
    assert.equal(reply.error?.code, 'BUDGET_EXCEEDED');
    assert.equal(reply.error.details.reason, 'queue_full');
    assert.deepEqual(f.events, ['connect']);
  });
}

test('cold and warm pings charge the execution queue and final grant check to the same query deadline', async t => {
  const f = await fixture(t, { queryTimeoutMs: 100 });
  let checked = 0;
  t.mock.method(f.reload, 'recheck', async () => {
    if (f.events.length > checked) { checked++; f.tick(60); }
  });
  for (let i = 0; i < 2; i++) {
    const { ping } = await f.registry.globalLimiter.run(async () => {
      const ping = f.ping();
      await nextTurn();
      assert.equal(await f.queued(), 1);
      f.tick(60);
      return { ping };
    });
    const result = await ping;
    assert.equal(result.error?.code, 'REQUEST_CANCELLED');
    assert.equal(result.error.details.reason, 'query_timeout');
  }
  assert.deepEqual(f.events, ['connect', 'ping']);
});

test('a configuration recheck does not consume the cold driver connect timeout', async t => {
  const f = await fixture(t, { connectTimeoutMs: 20, dialMs: 10 });
  t.mock.method(f.reload, 'recheck', async () => { if (!f.events.length) f.tick(60); });
  assert.deepEqual((await f.ping()).rows, [{ ok: true }]);
  assert.deepEqual(f.events, ['connect']);
});

test('a cold ping that times out rechecking its grant never dials or backs off the source', async t => {
  const f = await fixture(t, { queryTimeoutMs: 50 });
  t.mock.method(f.reload, 'recheck', async () => { f.tick(60); }, { times: 1 });
  const result = await f.ping();
  assert.equal(result.error?.code, 'REQUEST_CANCELLED');
  assert.equal(result.error.details.reason, 'query_timeout');
  assert.deepEqual(f.events, []);
  assert.deepEqual((await f.ping()).rows, [{ ok: true }]);
});

test('the initial connection retains a separate deadline from the ping query', async t => {
  const f = await fixture(t, { queryTimeoutMs: 50, connectTimeoutMs: 150, dialMs: 100 });
  assert.deepEqual((await f.ping()).rows, [{ ok: true }]);
});

test('a reader sharing a cold ping dial leaves the other execution slot available to a different source', async t => {
  const dial = gate();
  const f = await fixture(t, { maxConcurrent: 2 }, dial.pending);
  const ping = f.ping(), read = f.read();
  await nextTurn();
  const active = f.registry.globalLimiter.snapshot().active;
  const peer = f.ping('peer');
  await nextTurn();
  f.tick(150);
  dial.release();
  const [first, other, result] = await Promise.all([ping, peer, read]);
  assert.deepEqual(other.rows, [{ ok: true }], other.error?.details?.reason);
  assert.equal(active, 1);
  assert.deepEqual(first.rows, [{ ok: true }]);
  assert.deepEqual(result.rows, [{ type: 'string' }]);
  assert.deepEqual(f.events, ['connect', 'peer', 'redis_type']);
});

test('a shared dial pauses a reader queue deadline without resetting the time already spent waiting', async t => {
  const dial = gate();
  const f = await fixture(t, {}, dial.pending);
  const { ping, read } = await f.registry.globalLimiter.run(async () => {
    const ping = f.ping(), read = f.read();
    await nextTurn();
    f.tick(60);
    return { ping, read };
  });
  await nextTurn();
  // Queue unrelated work behind the one real dial. The reader has 40 ms
  // left once the dial completes, even though the dial itself takes 150 ms.
  const blocker = gate();
  const held = f.registry.globalLimiter.run(() => blocker.pending);
  f.tick(150);
  dial.release();
  await nextTurn();
  try {
    assert.deepEqual((await ping).rows, [{ ok: true }]);
    f.tick(39);
    await nextTurn();
    assert.equal(await f.queued(), 1);
    f.tick(1);
    await nextTurn();
    assert.equal(await f.queued(), 0);
  } finally {
    blocker.release();
    await held;
  }
  assert.equal((await read).error.details.reason, 'queue_timeout');
  assert.deepEqual(f.events, ['connect']);
});
