import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseV2Config } from '../config/v2.js';
import { SourceRegistry, type RegisteredSource } from '../runtime/sources.js';

const source = (id: string) => ({ id, engine: 'redis', host: '127.0.0.1', databaseScope: 'default',
  passwordRef: 'env:FIXTURE_PASSWORD', tls: { mode: 'disabled' } });
const config = (sources: object[], maxConnections = 3) => parseV2Config({
  version: 4, instance: { name: 'replacement', environment: 'test', budgets: { maxConnections } }, sources,
}, true);
const acquire = (registry: SourceRegistry, id: string, expected?: RegisteredSource) =>
  registry.acquire(id, new AbortController().signal, expected);

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('a reload preserves unchanged sources and replaces only edited source snapshots', async () => {
  const initial = config([source('a'), source('b'), source('removed')]);
  const events: string[] = [];
  let env: ReadonlySet<string> | undefined;
  const registry = new SourceRegistry(initial, async ({ id }, snapshot, names) => {
    assert.equal(snapshot, registry.config);
    env ??= names;
    return { async connect() { events.push('open:' + id); }, async close() { events.push('close:' + id); }, async *read() {} };
  });
  try {
    const original = registry.get('a'), kept = registry.get('b'), removed = registry.get('removed');
    const first = await acquire(registry, 'a'), other = await acquire(registry, 'b');
    first.release(); other.release();
    const extra = { ...source('extra'), tls: { mode: 'verify_identity', certFile: '/unused.pem',
      keyRef: 'env:EXTRA_KEY', passphraseRef: 'env:EXTRA_PIN' } };
    const next = config([source('b'), extra, { ...source('a'), access: { keyPrefixes: ['prefix:'] } },
      { id: 'removed', engine: 'unknown' }]);
    registry.replaceSources(next, new Set(['a', 'removed', 'extra']));
    assert.equal(original.revoked.reason.code, 'SCOPE_DENIED');
    assert.ok(first.connection.signal.aborted && removed.revoked.aborted);
    assert.ok(!other.connection.signal.aborted && !kept.revoked.aborted);
    assert.equal(registry.get('b'), kept);
    assert.equal(registry.config.sources[0], initial.sources[1]);
    assert.ok(Object.isFrozen(registry.config.sources) && Object.isFrozen(registry.get('a').config));
    assert.deepEqual(initial.sources.map(s => s.id), ['a', 'b', 'removed']);
    assert.deepEqual(registry.list().map(s => [s.id, s.status]),
      [['b', 'ready'], ['extra', 'disconnected'], ['a', 'disconnected'], ['removed', 'unsupported']]);
    assert.deepEqual([...(env ?? [])], ['EXTRA_KEY', 'EXTRA_PIN']);
    assert.throws(() => registry.get('removed'), { code: 'UNSUPPORTED_DRIVER' });
    await assert.rejects(acquire(registry, 'a', original), { code: 'SCOPE_DENIED' });
    assert.deepEqual(events, ['open:a', 'open:b', 'close:a']);
    const lease = await acquire(registry, 'b', kept);
    assert.equal(lease.connection, other.connection);
    lease.release();
    // Rotating a referenced file must invalidate the adapter factory's WeakMap key.
    const previous = registry.get('a').config;
    registry.replaceSources(registry.config, new Set(['a']));
    assert.notEqual(registry.get('a').config, previous);
    assert.deepEqual(registry.get('a').config, previous);
  } finally { await registry.close(); }
});

test('cancelling the last capacity waiter synchronously prevents a needless eviction on release', async t => {
  const events: string[] = [];
  const registry = new SourceRegistry(config([source('a'), source('b')], 1), async ({ id }) => ({
    async connect() { events.push('open:' + id); }, async *read() {}, async close() { events.push('close:' + id); },
  }));
  t.after(() => registry.close());
  const busy = await acquire(registry, 'b');
  const caller = new AbortController();
  const pending = registry.acquire('a', caller.signal);
  assert.equal(registry.connectionStatus().queued, 1);
  caller.abort();
  busy.release();
  await assert.rejects(pending, { name: 'AbortError' });
  const reused = await acquire(registry, 'b');
  reused.release();
  assert.deepEqual(events, ['open:b']);
  assert.equal(reused.connection, busy.connection);
});

test('removing a queued source cancels its old wait without opening either generation', async () => {
  const initial = config([source('a'), source('b')], 1);
  const opened: string[] = [];
  const registry = new SourceRegistry(initial, async ({ id }) => ({
    async connect() { opened.push(id); }, async *read() {}, async close() {},
  }));
  try {
    const pinned = await acquire(registry, 'a');
    const pending = acquire(registry, 'b');
    assert.equal(registry.connectionStatus().queued, 1);
    registry.replaceSources(config([source('a')], 1), new Set(['b']));
    registry.replaceSources(initial, new Set(['b']));
    await assert.rejects(pending, { code: 'SCOPE_DENIED' });
    pinned.release();
    assert.deepEqual(registry.connectionStatus(), { reserved: 1, queued: 0, maxConnections: 1 });
    assert.deepEqual(opened, ['a']);
  } finally { await registry.close(); }
});

test('releases in a revocation listener do not evict an unchanged source while capacity is retiring', async () => {
  const initial = config([source('a'), source('b'), source('waiter')], 2);
  const registry = new SourceRegistry(initial, async () => ({
    async connect() {}, async *read() {}, async close() {},
  }));
  try {
    const a = await acquire(registry, 'a'), b = await acquire(registry, 'b');
    const releasePreview = registry.keepPreview('a', a.connection, Date.now() + 30000);
    a.release();
    const waiting = acquire(registry, 'waiter');
    assert.equal(registry.connectionStatus().queued, 1);
    registry.get('a').revoked.addEventListener('abort', () => { releasePreview(); b.release(); });
    registry.replaceSources(initial, new Set(['a']));
    (await waiting).release();
    assert.equal(registry.get('b').connection, b.connection);
    assert.equal(registry.connectionStatus().reserved, 2);
  } finally { await registry.close(); }
});

for (const stage of ['factory', 'connect']) {
  test('same-id re-addition waits for obsolete ' + stage + ' and cleanup even with spare capacity', { timeout: 5000 }, async () => {
    const initial = config([source('a'), source('b')]);
    const started = latch(), proceed = latch(), closing = latch(), closed = latch();
    let count = 0, closes = 0;
    const registry = new SourceRegistry(initial, async () => {
      const first = ++count === 1;
      if (first && stage === 'factory') { started.resolve(); await proceed.promise; }
      return {
        async connect() { if (first) { started.resolve(); await proceed.promise; } },
        async close() { closes++; if (first) { closing.resolve(); await closed.promise; } },
        async *read() {},
      };
    });
    try {
      const pending = acquire(registry, 'a');
      await started.promise;
      registry.replaceSources(config([source('b')]), new Set(['a']));
      registry.replaceSources(initial, new Set(['a']));
      await assert.rejects(pending, { code: 'SCOPE_DENIED' });
      const again = acquire(registry, 'a');
      registry.replaceSources(initial, new Set(['a']));
      await assert.rejects(again, { code: 'SCOPE_DENIED' });
      const last = acquire(registry, 'a');
      if (stage === 'factory') proceed.resolve();
      await closing.promise;
      await nextTurn();
      assert.equal(count, 1);
      assert.equal(registry.connectionStatus().reserved, 1);
      closed.resolve();
      await nextTurn();
      if (stage === 'connect') assert.equal(count, 1);
      proceed.resolve();
      (await last).release();
      assert.equal(count, 2);
      assert.equal(closes, 1);
      assert.equal(registry.connectionStatus().reserved, 1);
    } finally { proceed.resolve(); closed.resolve(); await registry.close(); }
  });
}

test('replacing a source during file inspection prevents the obsolete driver from starting', async () => {
  const initial = config([source('a')]);
  const started = latch(), proceed = latch();
  let calls = 0;
  const registry = new SourceRegistry(initial, async () => {
    calls++;
    return { async connect() {}, async close() {}, async *read() {} };
  });
  registry.beforePrepare = async () => { started.resolve(); await proceed.promise; };
  try {
    const request = acquire(registry, 'a');
    await started.promise;
    registry.replaceSources(initial, new Set(['a']));
    await assert.rejects(request, { code: 'SCOPE_DENIED' });
    await nextTurn();
    assert.equal(registry.connectionStatus().reserved, 0);
    proceed.resolve();
    await nextTurn();
    assert.equal(calls, 0);
  } finally { proceed.resolve(); await registry.close(); }
});
