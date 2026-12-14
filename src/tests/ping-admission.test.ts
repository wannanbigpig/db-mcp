import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import pg from 'pg';
import { parseV2Config } from '../config/v2.js';
import { PostgresReadAdapter } from '../runtime/adapters/postgres.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SourceRegistry } from '../runtime/sources.js';

const instance = { name: 'ping', environment: 'test' };
const ids = ['a', 'b', 'c'];
const cacheConfig = (maxQueued = 40, queryTimeoutMs?: number) => parseV2Config({
  version: 4, instance: { ...instance, budgets: { maxConcurrent: 1, maxConnections: 3, maxQueued, idleTimeoutMs: 50 } },
  sources: ids.map(id => ({ id, engine: 'redis', host: '127.0.0.1', databaseScope: 'default',
    passwordRef: 'env:UNUSED', tls: { mode: 'disabled' },
    budgets: { maxConcurrent: 1, maxConnections: 1, maxQueued, queryTimeoutMs } })),
});

function pings(registry: SourceRegistry) {
  const app = new Dispatcher(registry);
  return async (sourceId: string, signal?: AbortSignal) =>
    JSON.parse((await app.call('ping', { sourceId }, signal)).content[0].text);
}
const success = { rows: [{ ok: true }], truncated: false };

test('ping limits the actual probe on first use, during concurrent reuse and after idle release', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  let active = 0, peak = 0, opens = 0, reads = 0;
  const permits: number[][] = [];
  const probe = async (id: string) => {
    peak = Math.max(peak, ++active);
    permits.push([registry.globalLimiter.snapshot().active, registry.get(id).limiter.snapshot().active]);
    await nextTurn();
    active--;
  };
  const registry = new SourceRegistry(cacheConfig(), async ({ id }) => ({
    async connect() { opens++; await probe(id); },
    async *read() { reads++; await probe(id); yield { ok: true }; },
    async close() {},
  }));
  t.after(() => registry.close());
  const ping = pings(registry);
  const batch = async (count: number) => {
    const replies = await Promise.all(Array.from({ length: count }, (_, i) => ping(ids[i % ids.length])));
    for (const reply of replies) assert.deepEqual(reply, success);
    assert.equal(peak, 1);
    for (const pair of permits) assert.deepEqual(pair, [1, 1]);
  };
  await batch(3);
  assert.deepEqual([opens, reads], [3, 0]);
  await batch(24);
  assert.deepEqual([opens, reads], [3, 24]);
  t.mock.timers.tick(50);
  await nextTurn();
  assert.equal(registry.connectionStatus().reserved, 0);
  // Concurrent followers share the cold open, but each ping must have a live probe.
  await batch(24);
  assert.deepEqual([opens, reads], [6, 45]);
});

test('queued cold pings never probe early or poison retries on queue pressure, timeout or cancellation', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const config = cacheConfig(1);
  const opened: string[] = [];
  const registry = new SourceRegistry(config, async ({ id }) => ({
    async connect() { opened.push(id); }, async *read() { yield { ok: true }; }, async close() {},
  }));
  t.after(() => registry.close());
  const ping = pings(registry);
  await registry.globalLimiter.run(async () => {
    const waiting = ping('a');
    await nextTurn();
    assert.equal(registry.globalLimiter.snapshot().queued, 1);
    const full = await ping('b');
    assert.equal(full.error.code, 'BUDGET_EXCEEDED');
    assert.equal(full.error.details.reason, 'queue_full');
    t.mock.timers.tick(config.sources[0].budgets.queueTimeoutMs);
    const timeout = await waiting;
    assert.equal(timeout.error.code, 'REQUEST_CANCELLED');
    assert.equal(timeout.error.details.reason, 'queue_timeout');
    const caller = new AbortController();
    const cancelled = ping('c', caller.signal);
    await nextTurn();
    caller.abort();
    assert.equal((await cancelled).error.code, 'REQUEST_CANCELLED');
    await nextTurn();
    const revoked = ping('a');
    await nextTurn();
    registry.replaceSources(config, new Set(['a']));
    assert.equal((await revoked).error.code, 'SCOPE_DENIED');
    await nextTurn();
    assert.deepEqual(opened, []);
    assert.equal(registry.globalLimiter.snapshot().queued, 0);
    assert.equal(registry.connectionStatus().reserved, 0);
    for (const source of registry.list()) assert.equal(source.status, 'disconnected');
  });
  for (const id of ids) assert.deepEqual(await ping(id), success);
  assert.deepEqual(opened, ids);
});

test('a shorter query timeout also bounds the execution queue for a cold ping', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const registry = new SourceRegistry(cacheConfig(1, 20), async () => assert.fail('late dial'));
  t.after(() => registry.close());
  await registry.globalLimiter.run(async () => {
    const pending = pings(registry)('a');
    await nextTurn();
    t.mock.timers.tick(20);
    await nextTurn();
    assert.equal(registry.globalLimiter.snapshot().queued, 0);
    assert.equal((await pending).error.details.reason, 'query_timeout');
    assert.equal(registry.get('a').status, 'disconnected');
  });
});

test('a cancelled cold ping holds both execution permits until driver cleanup finishes', async t => {
  let finish!: () => void;
  const closing = new Promise<void>(resolve => { finish = resolve; });
  const opened: string[] = [];
  const registry = new SourceRegistry(cacheConfig(), async ({ id }) => ({
    async connect() { opened.push(id); if (id === 'a') await closing; },
    async *read() { yield { ok: true }; },
    async close() { await closing; },
  }));
  t.after(() => { finish(); return registry.close(); });
  const ping = pings(registry);
  const caller = new AbortController();
  const first = ping('a', caller.signal);
  await nextTurn();
  caller.abort();
  assert.equal((await first).error.code, 'REQUEST_CANCELLED');
  const next = ping('b');
  await nextTurn();
  assert.deepEqual(opened, ['a']);
  assert.equal(registry.get('a').limiter.snapshot().active, 1);
  assert.equal(registry.globalLimiter.snapshot().queued, 1);
  finish();
  assert.deepEqual(await next, success);
  assert.deepEqual(opened, ['a', 'b']);
  assert.equal(registry.get('a').limiter.snapshot().active, 0);
  assert.equal(registry.globalLimiter.snapshot().active, 0);
  assert.equal(registry.connectionStatus().reserved, 1);
});

test('a warm PostgreSQL ping reports the same sanitized authentication or TLS failure as subsequent calls', async t => {
  let code: string | undefined;
  t.mock.method(pg.Client.prototype, 'connect', async () => {
    if (code) throw Object.assign(new Error('fixture-private-diagnostic'), { code });
  });
  t.mock.method(pg.Client.prototype, 'query', async () => ({ rows: [] }));
  t.mock.method(pg.Client.prototype, 'end', async () => {});
  const config = parseV2Config({ version: 4, instance, sources: [{
    id: 'pg', engine: 'postgres', host: 'localhost', database: 'fixture', username: 'reader',
    passwordRef: 'env:UNUSED', tls: { mode: 'verify_identity' },
  }] });
  const source = config.sources[0];
  assert.equal(source.engine, 'postgres');
  const registry = new SourceRegistry(config, async () => new PostgresReadAdapter(source, { password: 'fixture' }));
  t.after(() => registry.close());
  const ping = pings(registry);
  for (const [failure, expected] of [['28P01', 'DATABASE_AUTH_FAILED'], ['CERT_HAS_EXPIRED', 'DATABASE_TLS_INVALID']]) {
    code = undefined;
    assert.deepEqual(await ping('pg'), success);
    code = failure;
    for (let i = 0; i < 2; i++) {
      const result = await ping('pg');
      assert.equal(result.error.code, expected);
      assert.equal(registry.get('pg').errorCode, expected);
      assert.ok(!JSON.stringify(result).includes('fixture-private-diagnostic'));
    }
    registry.replaceSources(config, new Set(['pg']));
  }
});
