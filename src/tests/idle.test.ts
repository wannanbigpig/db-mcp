import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseV2Config } from '../config/v2.js';
import { OperationJournal, type OperationRecord } from '../runtime/journal.js';
import { Operations } from '../runtime/operations.js';
import { SourceRegistry } from '../runtime/sources.js';

const signal = new AbortController().signal;
const source = { id: 'db', engine: 'redis', host: '127.0.0.1', passwordRef: 'env:FIXTURE_PASSWORD',
  tls: { mode: 'disabled' }, databaseScope: 'default' };
const config = (idleTimeoutMs?: number, override?: number) => parseV2Config({
  version: 4, instance: { name: 'idle', environment: 'test', budgets: { idleTimeoutMs } },
  sources: [{ ...source, budgets: { idleTimeoutMs: override } }],
});

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  return (ms: number) => t.mock.timers.tick(ms);
}

test('ten idle minutes start at the last release and reset on reuse, not on discovery', async t => {
  const tick = clock(t);
  let opens = 0, closes = 0;
  const registry = new SourceRegistry(config(), async () => ({
    async connect() { opens++; }, async close() { closes++; }, async *read() {},
  }));
  t.after(() => registry.close());
  const first = await registry.acquire('db', signal), other = await registry.acquire('db', signal);
  first.release();
  tick(700000);
  assert.ok(!other.connection.signal.aborted);
  other.release();
  tick(599999);
  const reused = await registry.acquire('db', signal);
  assert.equal(reused.connection, first.connection);
  tick(600000);
  assert.equal(closes, 0);
  reused.release();
  tick(599999);
  assert.equal(registry.list()[0].status, 'ready');
  tick(1);
  await nextTurn();
  assert.equal(registry.list()[0].status, 'disconnected');
  assert.equal(registry.connectionStatus().reserved, 0);
  assert.deepEqual([opens, closes], [1, 1]);
  const next = await registry.acquire('db', signal);
  assert.notEqual(next.connection, first.connection);
  assert.deepEqual([first.freshlyConnected, other.freshlyConnected, reused.freshlyConnected, next.freshlyConnected],
    [true, false, false, true]);
  next.release();
});

test('reload extends, disables and shortens the original idle interval without replacing a source', async t => {
  const tick = clock(t);
  const initial = config(100);
  const registry = new SourceRegistry(initial, async () => ({
    async connect() {}, async close() {}, async *read() {},
  }));
  t.after(() => registry.close());
  const original = registry.get('db');
  const seen: object[] = [];
  registry.beforePrepare = async source => { seen.push(source); };
  const lease = await registry.acquire('db', signal);
  lease.release();
  tick(80);
  registry.replaceSources(config(100, 200), new Set());
  tick(90);
  registry.replaceSources(config(1, 200), new Set());
  assert.equal(registry.config.sources[0].budgets.idleTimeoutMs, 200);
  assert.equal(registry.get('db'), original);
  assert.equal(original.connection, lease.connection);
  registry.replaceSources(config(100, 0), new Set());
  tick(300000);
  assert.ok(!lease.connection.signal.aborted);
  registry.replaceSources(config(100), new Set());
  assert.ok(lease.connection.signal.aborted);
  assert.ok(!original.revoked.aborted);
  const next = await registry.acquire('db', signal);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  next.release();
  tick(25);
  registry.replaceSources(config(50), new Set());
  tick(24);
  assert.equal(original.status, 'ready');
  tick(1);
  assert.equal(original.status, 'disconnected');
});

test('expired previews start a fresh idle period and delayed teardown holds capacity', async t => {
  const tick = clock(t);
  let finish!: () => void;
  const closing = new Promise<void>(resolve => { finish = resolve; });
  let opened = 0;
  const registry = new SourceRegistry(config(50), async () => ({
    async connect() { opened++; }, async close() { await closing; }, async *read() {},
  }));
  t.after(() => { finish(); return registry.close(); });
  const lease = await registry.acquire('db', signal);
  registry.keepPreview('db', lease.connection, Date.now() + 300);
  lease.release();
  tick(300);
  tick(49);
  assert.equal(registry.get('db').connection, lease.connection);
  tick(1);
  const pending = registry.acquire('db', signal);
  await nextTurn();
  assert.equal(opened, 1);
  assert.equal(registry.connectionStatus().reserved, 1);
  finish();
  (await pending).release();
  assert.equal(opened, 2);
  assert.equal(registry.connectionStatus().reserved, 1);
});

test('teardown and waiting for connection capacity share one queue deadline', async t => {
  const tick = clock(t);
  let finish!: () => void;
  const closing = new Promise<void>(resolve => { finish = resolve; });
  const snapshot = parseV2Config({
    version: 4, instance: { name: 'idle', environment: 'test', budgets: { maxConnections: 1 } },
    sources: [source, { ...source, id: 'other' }].map(s => ({ ...s, budgets: { idleTimeoutMs: 10, queueTimeoutMs: 180 } })),
  });
  const opened: string[] = [];
  const registry = new SourceRegistry(snapshot, async ({ id }) => ({
    async connect() { opened.push(id); }, async close() { await closing; }, async *read() {},
  }));
  t.after(() => { finish(); return registry.close(); });
  (await registry.acquire('db', signal)).release();
  tick(10);
  const retry = registry.acquire('db', signal);
  const other = registry.acquire('other', signal);
  tick(120);
  finish();
  const lease = await other;
  await nextTurn();
  tick(59);
  assert.equal(registry.connectionStatus().queued, 1);
  tick(1);
  const rejected = assert.rejects(retry, { code: 'BUDGET_EXCEEDED', details: { reason: 'connection_capacity' } });
  lease.release();
  await rejected;
  assert.deepEqual(opened, ['db', 'other']);
  assert.equal(registry.connectionStatus().queued, 0);
  (await registry.acquire('db', signal)).release();
  assert.deepEqual(opened, ['db', 'other', 'db']);
});

test('approval and an unacknowledged write keep the driver alive until settlement', { timeout: 5000 }, async t => {
  const tick = clock(t);
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-idle-'));
  t.after(async () => {
    try { acknowledge(); await operations.stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const snapshot = parseV2Config({
    version: 4, instance: { name: 'idle', environment: 'test', journal: { directory, previewTtlMs: 1000 } },
    sources: [{ ...source, username: 'writer', budgets: { idleTimeoutMs: 20 }, access: { keyPrefixes: ['fixture:'] },
      writes: { actions: ['insert'] } }],
  });
  let sent!: () => void, acknowledge!: () => void;
  const started = new Promise<void>(resolve => { sent = resolve; });
  const pending = new Promise<void>(resolve => { acknowledge = resolve; });
  const registry = new SourceRegistry(snapshot, async () => ({
    async connect() {}, async close() {}, async *read() {},
    writer: {
      async preview() { return { condition: 'match', fingerprint: 'test' }; },
      async write(_plan, _fingerprint, _signal, hooks) {
        hooks.sent(); sent(); await pending;
        return { state: 'success', directAffected: 1 };
      },
    },
  }));
  const operations = new Operations(registry, await OperationJournal.open(snapshot.instance.journal!, 'idle'));
  const preview = await operations.prepare('redis_prepare_write',
    { sourceId: 'db', action: 'create', key: 'fixture:key', value: 'test', ttl: { mode: 'clear' } }, signal) as OperationRecord;
  const connection = registry.get('db').connection!;
  tick(200);
  const caller = new AbortController();
  const commit = operations.commit('db', preview.operationId, caller.signal, async () => {
    tick(300);
    return 'accept';
  });
  await Promise.race([started, commit.then(() => assert.fail('commit returned before the first write'))]);
  caller.abort();
  assert.equal((await commit).state, 'unknown_outcome');
  tick(1000);
  tick(200);
  assert.ok(!connection.signal.aborted);
  acknowledge();
  while (operations.status('db', preview.operationId).state !== 'success') {
    t.signal.throwIfAborted();
    await nextTurn();
  }
  tick(20);
  assert.equal(registry.get('db').status, 'disconnected');
  assert.equal(operations.status('db', preview.operationId).state, 'success');
});
