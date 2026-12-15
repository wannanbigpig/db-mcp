import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseV2Config } from '../config/v2.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import type { ConfigReload } from '../runtime/config-reload.js';
import { ListRow } from '../runtime/pagination.js';
import { SourceRegistry, type ReadAdapter } from '../runtime/sources.js';

const setup = (options: object, read: ReadAdapter['read']) => {
  const config = parseV2Config({ version: 4, instance: { name: 'cache', environment: 'test' }, sources: [
    { id: 'sql', engine: 'mysql', database: 'one', host: 'localhost', username: 'reader', tls: { mode: 'disabled' },
      passwordRef: 'env:UNUSED', ...options },
  ] });
  const registry = new SourceRegistry(config, async () => ({ async connect() {}, async close() {}, read }));
  const app = new Dispatcher(registry);
  const call = async (args: object = {}, signal?: AbortSignal, tool = 'list_tables', session = app) =>
    JSON.parse((await session.call(tool, { sourceId: 'sql', ...args }, signal)).content[0].text);
  return { call, registry };
};

test('legacy and shared reads still check table scope before the source request budget', async t => {
  const { call, registry } = setup({ access: { tables: ['reports'] }, budgets: { maxRequestBytes: 1024 } },
    async function* () { assert.fail('rejected requests must not read'); });
  t.after(() => registry.close());
  const where = { label: 'x'.repeat(1100) };
  for (const tool of ['mysql_select', 'select_rows']) {
    const denied = await call({ table: 'other', where }, undefined, tool);
    assert.equal(denied.error.code, 'SCOPE_DENIED');
    assert.equal(denied.error.details, undefined);
    const oversized = await call({ table: 'reports', where }, undefined, tool);
    assert.equal(oversized.error.code, 'BUDGET_EXCEEDED');
    assert.equal(oversized.error.details.reason, 'request_too_large');
  }
  assert.equal(registry.connectionStatus().reserved, 0);
});

test('catalog caching is optional, scoped to database, bounded by lifetime, entry and byte limits, and never caches business data', async t => {
  let now = 1;
  t.mock.method(performance, 'now', () => now);
  for (const schemaCache of [undefined, { ttlMs: 10, maxEntries: 1 }, { ttlMs: 10, maxEntries: 40, maxBytes: 1024 }]) {
    let reads = 0;
    const { call, registry } = setup({ schemaCache }, async function* (plan) {
      const row = { name: 't', comment: 'x'.repeat(600), reads: ++reads };
      yield plan.tool === 'list_tables' ? new ListRow(row, 1) : row;
    });
    try {
      const first = await call();
      for (let i = 0; i < 4; i++) assert.equal((await call()).rows[0].reads, schemaCache ? 1 : 2 + i);
      await call({ database: 'two' });
      assert.notDeepEqual(await call(), first, 'oldest entry evicted even after multiple hits');
      const second = await call();
      now += 11;
      assert.notDeepEqual(await call(), second);
      const before = await call();
      assert.notDeepEqual(await call({ refresh: true }), before);
      assert.notDeepEqual(await call({ table: 't' }, undefined, 'select_rows'), await call({ table: 't' }, undefined, 'select_rows'));
    } finally { await registry.close(); }
  }
});

test('sessions share the authorized catalog fill, sign separate cursors, and bind the requested batch to continuation', async t => {
  let reads = 0;
  const { call, registry } = setup({ schemaCache: {}, access: { tables: ['users', 'orders'],
    columns: { orders: ['user_id'], users: ['id'] }, allowedTools: ['describe_table'] } }, async function* (plan) {
    ++reads;
    await tick();
    assert.deepEqual(plan.batch, [{ table: 'users', fields: ['id'] }, { table: 'orders', fields: ['user_id'] }]);
    if (!plan.position) yield new ListRow({ table: 'orders', name: 'user_id' }, 1);
    yield new ListRow({ table: 'users', name: 'id' }, 2);
  });
  t.after(() => registry.close());
  const session = new Dispatcher(registry);
  const args = { tables: ['users', 'orders'], limit: 1 };
  const describe = (extra = {}, app?: Dispatcher) => call({ ...args, ...extra }, undefined, 'describe_table', app);
  for (const extra of [{ tables: ['orders', 'private'] }, { include: ['inferred_relationships'] }, { include: ['indexes'] }]) {
    assert.equal((await describe(extra)).error.code, 'SCOPE_DENIED');
  }
  for (const extra of [{ table: 'orders' }, { tables: ['orders', 'orders'] }, { tables: [] }]) {
    assert.equal((await describe(extra)).error.code, 'INVALID_ARGUMENT');
  }
  assert.equal(registry.connectionStatus().reserved, 0);
  const [a, b] = await Promise.all([describe(), describe({}, session)]);
  assert.equal(reads, 1);
  assert.deepEqual(a.rows, [{ kind: 'column', table: 'orders', name: 'user_id' }]);
  assert.notEqual(a.nextCursor, b.nextCursor);
  assert.equal((await describe({ cursor: b.nextCursor })).error.details.reason, 'invalid_cursor');
  assert.equal((await describe({ cursor: a.nextCursor, tables: ['orders'] })).error.details.reason, 'invalid_cursor');
  assert.deepEqual((await describe({ cursor: a.nextCursor })).rows, [{ kind: 'column', table: 'users', name: 'id' }]);
  assert.equal(reads, 2);
});

test('refresh and cancellation detach stale catalog loads without poisoning new calls', async t => {
  for (const refresh of [false, true]) {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { call, registry } = setup({ schemaCache: {} }, async function* () {
      const value = ++reads;
      if (value === 1) await gate;
      yield new ListRow({ name: 't' + value }, 1);
    });
    t.after(() => registry.close());
    const leader = new AbortController();
    try {
      const first = call({}, leader.signal);
      await tick();
      const second = call({ refresh });
      await tick();
      if (!refresh) leader.abort();
      const page = await second;
      assert.deepEqual(page.rows, [{ name: 't2' }]);
      release();
      const old = await first;
      if (!refresh) assert.equal(old.error.code, 'REQUEST_CANCELLED');
      else assert.equal(old.rows[0].name, 't1');
      await tick();
      assert.deepEqual(await call(), page);
      assert.equal(reads, 2);
    } finally { release(); }
  }
});

test('failed pages cannot become sticky after an oversized catalog entry is corrected', async t => {
  let reads = 0;
  const { call, registry } = setup({ schemaCache: {}, budgets: { maxItemBytes: 256 } }, async function* () {
    yield new ListRow({ name: ++reads === 1 ? 'x'.repeat(300) : 't' }, 1);
  });
  t.after(() => registry.close());
  assert.equal((await call()).error.code, 'BUDGET_EXCEEDED');
  assert.deepEqual((await call()).rows, [{ name: 't' }]);
});

test('an inferred batch is not published when its first page exceeds the escaped response budget', async t => {
  let reads = 0;
  const { call, registry } = setup({ schemaCache: {}, budgets: { maxItemBytes: 980, maxResponseBytes: 1024 } }, async function* (plan) {
    if (plan.tool !== 'describe_table') return;
    yield new ListRow({ table: 'users', name: 'id', type: 'int', comment: ++reads === 1 ? '"'.repeat(300) : 'fixed' }, 1);
  });
  t.after(() => registry.close());
  const describe = () => call({ tables: ['users', 'orders'], include: ['inferred_relationships'] }, undefined, 'describe_table');
  assert.equal((await describe()).error.details.reason, 'response_too_large');
  const fixed = await describe();
  assert.equal(fixed.rows[0].comment, 'fixed');
  assert.deepEqual(await describe(), fixed);
  assert.equal(reads, 2);
});

test('inferred pages share one analysis but an oversized continuation only fails its own caller', async t => {
  let reads = 0;
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { call, registry } = setup({ schemaCache: { ttlMs: 10 }, budgets: { maxItemBytes: 980, maxResponseBytes: 1024 } },
    async function* (plan) {
      if (plan.tool !== 'describe_table') return;
      const comment = ++reads === 2 ? '"'.repeat(300) : 'fixed';
      await tick();
      yield new ListRow({ table: 'orders', name: 'user_id', type: 'int' }, 1);
      yield new ListRow({ table: 'users', name: 'id', type: 'int', comment }, 2);
    });
  t.after(() => registry.close());
  const other = new Dispatcher(registry);
  const describe = (extra = {}, app?: Dispatcher) => call({
    tables: ['orders', 'users'], include: ['inferred_relationships'], limit: 1, ...extra,
  }, undefined, 'describe_table', app);
  const first = await describe();
  assert.ok(first.nextCursor);
  const next = { cursor: first.nextCursor };
  now += 11;
  const [oversized, valid] = await Promise.all([describe(next), describe({}, other)]);
  assert.equal(oversized.error.details.reason, 'response_too_large');
  assert.deepEqual(valid.rows, first.rows);
  assert.equal(reads, 2);
  const [fixed, full] = await Promise.all([describe(next), describe({ limit: 3 }, other)]);
  assert.equal(fixed.rows[0].comment, 'fixed');
  assert.deepEqual(full.rows.slice(0, 2), [...first.rows, ...fixed.rows]);
  assert.equal(full.rows[2].kind, 'inferred_relationship');
  assert.deepEqual(await describe(next), fixed);
  assert.equal(reads, 3);
});

test('revoke an in-flight batch for both sessions and do not reuse it after restoring the same ID', async t => {
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { call, registry } = setup({ schemaCache: {} }, async function* () {
    const label = ++reads === 1 ? 'retired' : 'restored';
    if (label === 'retired') await gate;
    yield new ListRow({ table: 't', name: label, type: 'text' }, 1);
  });
  t.after(() => registry.close());
  const config = registry.config;
  const describe = (app?: Dispatcher) => call({ tables: ['t'] }, undefined, 'describe_table', app);
  const requests = Promise.all([describe(), describe(new Dispatcher(registry))]);
  await tick();
  assert.equal(reads, 1);
  registry.replaceSources({ ...config, sources: [] }, new Set(['sql']));
  release();
  for (const page of await requests) {
    assert.equal(page.error.code, 'SCOPE_DENIED');
    assert.ok(!JSON.stringify(page).includes('retired'));
  }
  registry.replaceSources(config, new Set(['sql']));
  assert.deepEqual((await describe()).rows, [{ table: 't', name: 'restored', type: 'text', kind: 'column' }]);
  assert.equal(reads, 2);
});

test('dynamic discovery always consults live grants, even with an otherwise cacheable tool', async t => {
  let attempts = 0;
  const { call, registry } = setup({ engine: 'postgres', access: { discoverSchemas: true }, schemaCache: {} }, async function* () {
    if (++attempts === 1) yield new ListRow({ schema: 'orders' }, 1);
  });
  t.after(() => registry.close());
  assert.deepEqual((await call({}, undefined, 'list_schemas')).rows, [{ schema: 'orders' }]);
  assert.deepEqual((await call({}, undefined, 'list_schemas')).rows, []);
  assert.equal(attempts, 2);
});

test('a synchronous deadline during a row or cleanup cannot poison a coalesced catalog read', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const duringCleanup of [false, true]) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    const { call, registry } = setup({ schemaCache: {}, budgets: { queryTimeoutMs: 3000 } }, async function* () {
      const n = ++reads;
      if (n === 1) await gate;
      yield new ListRow({ name: 'table' + n }, 1);
      if (n === 1 && duringCleanup) now += 2100;
    });
    t.after(() => registry.close());
    const first = call();
    await tick();
    now += 1000;
    const other = call({}, undefined, 'list_tables', new Dispatcher(registry));
    await tick();
    assert.equal(reads, 1);
    if (!duringCleanup) now += 2100;
    release();
    const [a, b] = await Promise.all([first, other]);
    assert.equal(a.error?.details.reason, 'query_timeout');
    assert.deepEqual(b.rows, [{ name: 'table2' }]);
    assert.deepEqual(await call(), b);
    assert.equal(reads, 2);
  }
});

test('a deadline during the final grant check cannot publish a cache entry', async t => {
  let now = Date.now(), checks = 0, reads = 0;
  t.mock.method(Date, 'now', () => now);
  const { call, registry } = setup({ schemaCache: {}, budgets: { queryTimeoutMs: 3000 } }, async function* () {
    yield new ListRow({ name: 't' + ++reads }, 1);
  });
  t.after(() => registry.close());
  const reload = { async refresh() {}, async recheck() { if (++checks === 2) now += 3100; } } as ConfigReload;
  const first = await call({}, undefined, 'list_tables', new Dispatcher(registry, undefined, undefined, reload));
  assert.equal(first.error.details.reason, 'query_timeout');
  assert.deepEqual((await call()).rows, [{ name: 't2' }]);
});

test('slow grant rechecks cannot hold a cancelled read or pin an idle source', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  for (const mode of ['hit', 'follower', 'uncached', 'fill', 'before-read']) {
    for (const stop of ['timeout', 'cancel', 'revoke']) {
      const label = mode + ' ' + stop;
      let finishRead!: () => void, finishCheck!: () => void;
      const read = new Promise<void>(resolve => { finishRead = resolve; });
      const check = new Promise<void>(resolve => { finishCheck = resolve; });
      let reads = 0, checks = 0;
      const { call, registry } = setup({ schemaCache: mode === 'uncached' ? undefined : {},
        budgets: { queryTimeoutMs: 50, idleTimeoutMs: 10 } }, async function* () {
        reads++;
        if (mode === 'follower') await read;
        yield new ListRow({ name: 't' }, 1);
      });
      const reload = { async refresh() {}, async recheck() {
        if (++checks === (mode === 'before-read' ? 1 : 2)) await check;
      } } as ConfigReload;
      const app = new Dispatcher(registry, undefined, undefined, reload);
      try {
        if (mode === 'hit') assert.deepEqual((await call()).rows, [{ name: 't' }]);
        const leader = mode === 'follower' ? call() : undefined;
        await tick();
        const caller = new AbortController();
        let settled = false;
        const result = call({}, caller.signal, 'list_tables', app).finally(() => { settled = true; });
        await tick();
        finishRead();
        if (leader) assert.deepEqual((await leader).rows, [{ name: 't' }]);
        await tick();
        assert.equal(checks, mode === 'before-read' ? 1 : 2, label);
        assert.equal(reads, mode === 'before-read' ? 0 : 1, label);
        assert.equal(settled, false, label);
        if (stop === 'timeout') t.mock.timers.tick(50);
        else if (stop === 'cancel') caller.abort();
        else registry.replaceSources({ ...registry.config, sources: [] }, new Set(['sql']));
        await tick();
        assert.ok(settled, label);
        const reply = await result;
        assert.equal(reply.rows, undefined, label);
        if (stop === 'revoke') assert.equal(reply.error.code, 'SCOPE_DENIED', label);
        else assert.equal(reply.error.details.reason, stop === 'timeout' ? 'query_timeout' : 'caller_cancelled', label);
        assert.equal(registry.globalLimiter.snapshot().active, 0, label);
        t.mock.timers.tick(10);
        await tick();
        assert.equal(registry.connectionStatus().reserved, 0, label);
      } finally {
        finishRead();
        finishCheck();
        await registry.close();
      }
    }
  }
});

test('cache one complete analysis per batch across page sizes and sessions, within cache limits', async t => {
  for (const small of [false, true]) {
    let reads = 0;
    const { call, registry } = setup({ schemaCache: small ? { maxBytes: 1024 } : {} }, async function* (plan) {
      reads++;
      if (plan.tool !== 'describe_table') return;
      yield new ListRow({ table: 'users', name: 'id', type: 'int', comment: 'x'.repeat(1100) }, 1);
      yield new ListRow({ table: 'orders', name: 'user_id', type: 'int' }, 2);
    });
    t.after(() => registry.close());
    const args = { tables: ['users', 'orders'], include: ['inferred_relationships'] };
    const describe = (page = {}, app?: Dispatcher) => call({ ...args, ...page }, undefined, 'describe_table', app);
    const a = await describe({ limit: 1 });
    const b = await describe({ limit: 2, cursor: a.nextCursor });
    const full = await describe({}, new Dispatcher(registry));
    assert.equal(b.rows.at(-1).kind, 'inferred_relationship');
    assert.deepEqual([...a.rows, ...b.rows], full.rows);
    assert.equal(reads, small ? 15 : 5);
    assert.deepEqual(await describe({ refresh: true }), full);
    assert.equal(reads, small ? 20 : 10);
  }
});
