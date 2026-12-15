import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseV2Config } from '../config/v2.js';
import { RedisReadAdapter } from '../runtime/adapters/redis.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SafeError } from '../runtime/errors.js';
import { SourceRegistry } from '../runtime/sources.js';

const signal = new AbortController().signal;
const source = { id: 'cache', engine: 'redis', host: '127.0.0.1', databaseScope: 'default',
  passwordRef: 'env:HEALTH_FIXTURE', tls: { mode: 'disabled' }, healthCheckIntervalMs: 1000 };
const instance = { name: 'health', environment: 'test' };
const config = (idleTimeoutMs = 0, options: object = {}) => parseV2Config({
  version: 4, instance: { ...instance, budgets: { idleTimeoutMs } }, sources: [{ ...source, ...options }],
});

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  return async (ms: number) => { t.mock.timers.tick(ms); await nextTurn(); };
}

test('health checks are opt-in, require ping, and never start a disconnected source', async t => {
  const tick = clock(t);
  for (const options of [{ healthCheckIntervalMs: undefined }, { healthCheckIntervalMs: 0 },
    { access: { allowedTools: ['redis_type'] } }]) {
    let activity = 0;
    const registry = new SourceRegistry(config(0, options), async () => ({
      async connect() { activity++; }, async close() {}, async *read() { activity++; yield { ok: true }; },
    }));
    try {
      await tick(5000);
      assert.equal(activity, 0);
      (await registry.acquire(source.id, signal)).release();
      await tick(5000);
      assert.equal(activity, 1);
    } finally { await registry.close(); }
  }
});

test('idle probes skip busy slots and leave the original idle and preview deadlines untouched', async t => {
  const tick = clock(t);
  let opens = 0, closes = 0;
  const probes: unknown[] = [];
  const registry = new SourceRegistry(config(3500, { budgets: { maxConcurrent: 1 } }), async () => ({
    async connect() { opens++; }, async close() { closes++; },
    async *read(plan) {
      probes.push([plan.tool, registry.globalLimiter.snapshot().active, registry.get(source.id).limiter.snapshot().active]);
      yield { ok: true };
    },
  }));
  t.after(() => registry.close());
  await tick(5000);
  assert.equal(opens, 0);
  const lease = await registry.acquire(source.id, signal);
  await tick(5000);
  registry.keepPreview(source.id, lease.connection, Date.now() + 5000);
  lease.release();
  await tick(4000);
  await tick(1000);
  await registry.get(source.id).limiter.run(async () => {
    await tick(1000);
    assert.equal(registry.get(source.id).limiter.snapshot().queued, 0);
  });
  assert.deepEqual(probes, []);
  await tick(1000);
  await tick(1000);
  assert.deepEqual(probes, [['ping', 1, 1], ['ping', 1, 1]]);
  await tick(500);
  assert.equal(registry.list()[0].status, 'disconnected');
  await tick(5000);
  assert.deepEqual([opens, closes, probes.length], [1, 1, 2]);
  assert.equal(registry.connectionStatus().reserved, 0);
});

test('idle reload reschedules pending probes, including changes noticed in the final config check', async t => {
  const tick = clock(t);
  for (const duringCheck of [false, true]) {
    let probes = 0;
    const registry = new SourceRegistry(config(5000), async () => ({
      async connect() {}, async close() {}, async *read() { probes++; yield { ok: true }; },
    }));
    try {
      const first = await registry.acquire(source.id, signal);
      first.release();
      await tick(900);
      const shorten = () => registry.replaceSources(config(1100), new Set());
      if (duringCheck) registry.beforeProbe = async () => { await Promise.resolve(); shorten(); };
      else shorten();
      await tick(100);
      assert.equal(probes, 0);
      assert.equal(registry.get(source.id).connection, first.connection);
      await tick(100);
      assert.equal(registry.get(source.id).status, 'disconnected');
      assert.equal(probes, 0);
    } finally { await registry.close(); }
  }
});

const oracle = { ...source, engine: 'oracle', id: 'reports', username: 'reader', database: 'FREEPDB1' };

test('Oracle background checks cannot use the only foreground permit, while manual pings still work', async t => {
  const tick = clock(t);
  for (const [global, maxConcurrent, maxConnections] of [[1, 1, 2], [2, 1, 2], [2, 2, 1]]) {
    const parsed = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConcurrent: global } },
      sources: [{ ...oracle, budgets: { maxConcurrent, maxConnections } }] });
    let probes = 0;
    const registry = new SourceRegistry(parsed, async () => ({
      async connect() {}, async close() {}, async *read() { probes++; yield { ok: true }; },
    }));
    try {
      const api = new Dispatcher(registry);
      (await registry.acquire(oracle.id, signal)).release();
      await tick(1000);
      assert.equal(probes, 0);
      const reply = await api.call('ping', { sourceId: oracle.id });
      assert.deepEqual(JSON.parse(reply.content[0].text).rows, [{ ok: true }]);
      assert.equal(probes, 1);
    } finally { await registry.close(); }
  }
});

test('a slow Oracle check reserves foreground capacity across timer changes until the driver settles', async t => {
  const tick = clock(t);
  const settings = (healthCheckIntervalMs = 1000) => parseV2Config({
    version: 4, instance: { ...instance, budgets: { maxConcurrent: 2 } },
    sources: [{ ...oracle, healthCheckIntervalMs }, { ...source, healthCheckIntervalMs: 1500 }],
  });
  const calls: string[] = [];
  let finish!: () => void;
  const handshake = new Promise<void>(resolve => { finish = resolve; });
  const registry = new SourceRegistry(settings(), async config => ({
    async connect() {}, async close() {},
    async *read(_plan, active) {
      calls.push(config.id);
      if (calls.length === 1) {
        await handshake;
        active.throwIfAborted();
      }
      yield { ok: true };
    },
  }));
  t.after(() => { finish(); return registry.close(); });
  const api = new Dispatcher(registry);
  for (const id of [oracle.id, source.id]) (await registry.acquire(id, signal)).release();
  await tick(1000);
  assert.deepEqual(calls, [oracle.id]);
  registry.replaceSources(settings(0), new Set());
  await tick(500);
  assert.deepEqual(calls, [oracle.id]);
  for (const sourceId of [oracle.id, source.id]) {
    const response = await api.call('ping', { sourceId });
    assert.deepEqual(JSON.parse(response.content[0].text).rows, [{ ok: true }]);
    assert.equal(registry.globalLimiter.snapshot().active, 1);
  }
  await tick(1500);
  assert.deepEqual(calls, [oracle.id, oracle.id, source.id]);
  finish();
  await nextTurn();
  assert.equal(registry.globalLimiter.snapshot().active, 0);
  await tick(1500);
  assert.deepEqual(calls, [oracle.id, oracle.id, source.id, source.id]);
});

test('Oracle probes leave cold connection capacity available, including when several sources are idle', async t => {
  const tick = clock(t);
  const cold = { ...source, healthCheckIntervalMs: 0 };
  const idle = { ...cold, id: 'idle' };
  for (const [maxConnections, other, retire] of [
    [2, undefined, false], [4, { ...oracle, id: 'second' }, false], [3, idle, false], [3, idle, true],
  ] as const) {
    const parsed = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConcurrent: 4, maxConnections } },
      sources: [oracle, ...(other ? [other] : []), cold] });
    const calls: string[] = [];
    let finish!: () => void;
    const handshake = new Promise<void>(resolve => { finish = resolve; });
    const registry = new SourceRegistry(parsed, async config => ({
      async connect() {}, async close() {}, async *read(_plan, active) {
        calls.push(config.id);
        if (config.engine === 'oracle') await handshake;
        active.throwIfAborted();
        yield { ok: true };
      },
    }));
    try {
      (await registry.acquire(oracle.id, signal)).release();
      if (other) (await registry.acquire(other.id, signal)).release();
      await tick(1000);
      assert.deepEqual(calls, other ? [oracle.id] : []);
      if (retire) {
        const updated = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConcurrent: 4, maxConnections } },
          sources: [{ ...oracle, budgets: { idleTimeoutMs: 100 } }, idle, cold] });
        registry.replaceSources(updated, new Set());
        assert.equal(registry.get(oracle.id).status, 'disconnected');
        assert.equal(registry.connectionStatus().reserved, maxConnections);
      }
      const ping = new Dispatcher(registry).call('ping', { sourceId: cold.id });
      await tick(0);
      assert.equal(registry.connectionStatus().queued, 0);
      assert.deepEqual(JSON.parse((await ping).content[0].text).rows, [{ ok: true }]);
      assert.ok(registry.connectionStatus().reserved <= maxConnections);
    } finally { finish(); await registry.close(); }
  }
});

test('Oracle checks account for connection reservations pinned by a preview or a foreground lease', async t => {
  const tick = clock(t);
  for (const preview of [false, true]) {
    const other = { ...source, id: 'held', healthCheckIntervalMs: 0 };
    const parsed = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConnections: 3 } },
      sources: [oracle, other, { ...other, id: 'cold' }] });
    let probes = 0;
    const registry = new SourceRegistry(parsed, async config => ({
      async connect() {}, async close() {}, async *read() {
        if (config.engine === 'oracle') probes++;
        yield { ok: true };
      },
    }));
    try {
      const held = await registry.acquire(other.id, signal);
      const release = preview ? registry.keepPreview(other.id, held.connection, Date.now() + 60000) : held.release;
      if (preview) held.release();
      (await registry.acquire(oracle.id, signal)).release();
      await tick(1000);
      assert.equal(probes, 0);
      const result = await new Dispatcher(registry).call('ping', { sourceId: 'cold' });
      assert.equal(result.isError, undefined);
      assert.equal(registry.get(other.id).connection, held.connection);
      release();
      (await registry.acquire(oracle.id, signal)).release();
      await tick(1000);
      assert.equal(probes, 1);
    } finally { await registry.close(); }
  }
});

test('foreground leases preempt probes and a late failure cannot revoke an active write', async t => {
  const tick = clock(t);
  let aborted = false, finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const registry = new SourceRegistry(config(), async () => ({
    async connect() {}, async close() {},
    async *read(_plan, active) {
      active.addEventListener('abort', () => { aborted = true; }, { once: true });
      await blocked;
      throw new SafeError('SOURCE_UNAVAILABLE');
    },
  }));
  t.after(() => { finish(); return registry.close(); });
  const first = await registry.acquire(source.id, signal);
  first.release();
  await tick(1000);
  assert.equal(registry.globalLimiter.snapshot().active, 1);
  const release = registry.pin(source.id);
  assert.ok(aborted);
  finish();
  await tick(10000);
  assert.equal(registry.globalLimiter.snapshot().active, 0);
  assert.equal(registry.get(source.id).connection, first.connection);
  assert.ok(!first.connection.signal.aborted);
  release();
});

test('health failure or timeout retires once and leaves reconnect to the next user request', async t => {
  const tick = clock(t);
  for (const hang of [false, true]) {
    let opens = 0, closes = 0;
    const registry = new SourceRegistry(config(0, { budgets: { queryTimeoutMs: 500 } }), async () => ({
      async connect() { opens++; }, async close() { closes++; },
      async *read(_plan, active) {
        if (hang) await new Promise<void>(resolve => active.addEventListener('abort', () => resolve(), { once: true }));
        throw new SafeError('SOURCE_UNAVAILABLE');
      },
    }));
    try {
      (await registry.acquire(source.id, signal)).release();
      await tick(1000);
      if (hang) {
        assert.equal(registry.get(source.id).status, 'ready');
        await tick(500);
      }
      assert.equal(registry.get(source.id).status, 'unavailable');
      assert.equal(registry.globalLimiter.snapshot().active, 0);
      await assert.rejects(registry.acquire(source.id, signal), { code: 'SOURCE_UNAVAILABLE' });
      await tick(10000);
      assert.deepEqual([opens, closes], [1, 1]);
      (await registry.acquire(source.id, signal)).release();
      assert.equal(opens, 2);
    } finally { await registry.close(); }
  }
});

test('probe interval reload preserves previews, and each probe rechecks on-disk grants before I/O', async t => {
  const tick = clock(t);
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-health-'));
  const file = join(directory, 'config.json');
  const save = async (extra: object) => {
    await writeFile(file + '.next', JSON.stringify({ version: 4, instance, sources: [{ ...source, ...extra }] }), { mode: 0o600 });
    await rename(file + '.next', file);
  };
  let probes = 0;
  const registry = new SourceRegistry(config(600000), async () => ({
    async connect() {}, async close() {}, async *read() { probes++; yield { ok: true }; },
  }));
  const reload = new ConfigReload(file, registry);
  const recheck = registry.beforeProbe!;
  let pending: Promise<void> | undefined;
  registry.beforeProbe = background => pending = recheck(background);
  const check = async () => {
    pending = undefined;
    await tick(2000);
    assert.ok(pending, 'the background probe must recheck the file before dispatch');
    await pending;
    await nextTurn();
  };
  t.after(async () => {
    try { await reload.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  await save({});
  await reload.refresh();
  const first = await registry.acquire(source.id, signal);
  const release = registry.keepPreview(source.id, first.connection, Date.now() + 60000);
  first.release();
  await save({ healthCheckIntervalMs: 2000 });
  await reload.refresh();
  assert.equal(registry.get(source.id).connection, first.connection);
  await tick(5000);
  assert.equal(probes, 0);
  release();
  await check();
  assert.equal(probes, 1);
  await save({ healthCheckIntervalMs: -1 });
  await assert.rejects(check(), { code: 'INVALID_CONFIG' });
  assert.equal(probes, 1);
  assert.equal(registry.get(source.id).connection, first.connection);
  await save({ access: { allowedTools: ['redis_type'] } });
  await check();
  assert.ok(first.connection.signal.aborted);
  assert.equal(registry.get(source.id).status, 'disconnected');
  assert.equal(probes, 1);
});

test('idle eviction preempts a hung probe and holds capacity through its cleanup', async t => {
  const tick = clock(t);
  let finish!: () => void, cancelled = false;
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  const registry = new SourceRegistry(config(1500), async () => ({
    async connect() {}, async close() {},
    async *read(_plan, active) {
      active.addEventListener('abort', () => { cancelled = true; }, { once: true });
      await cleanup;
      yield { ok: true };
    },
  }));
  t.after(() => { finish(); return registry.close(); });
  (await registry.acquire(source.id, signal)).release();
  await tick(1000);
  assert.equal(registry.globalLimiter.snapshot().active, 1);
  await tick(500);
  assert.ok(cancelled);
  assert.equal(registry.list()[0].status, 'disconnected');
  assert.equal(registry.connectionStatus().reserved, 1);
  finish();
  await nextTurn();
  assert.equal(registry.connectionStatus().reserved, 0);
  assert.equal(registry.globalLimiter.snapshot().active, 0);
});

test('an idle probe yields the last global slot to another source, including during write approval', async t => {
  const tick = clock(t);
  const budgets = { maxConcurrent: 1, maxConnections: 1, queueTimeoutMs: 35 };
  const parsed = parseV2Config({
    version: 4, instance: { ...instance, budgets: { maxConcurrent: 1 } },
    sources: [{ ...source, budgets }, { ...source, id: 'other', budgets, healthCheckIntervalMs: 0 }],
  });
  let probes = 0;
  const registry = new SourceRegistry(parsed, async config => ({
    async connect() {}, async close() {},
    async *read(_plan, active) {
      if (config.id === source.id) {
        probes++;
        await once(active, 'abort');
        throw new SafeError('REQUEST_CANCELLED');
      }
      yield { ok: true };
    },
  }));
  t.after(() => registry.close());
  const first = await registry.acquire(source.id, signal);
  first.release();
  await tick(1000);
  assert.equal(registry.globalLimiter.snapshot().active, 1);
  // Commits pin the connection before the approval form, then acquire a
  // global slot only after the user approves and the journal has synced.
  const release = registry.pin('other');
  await tick(3000);
  assert.equal(probes, 1);
  assert.equal(registry.globalLimiter.snapshot().active, 0);
  release();
  const api = new Dispatcher(registry);
  for (const fresh of [true, false]) {
    await tick(1000);
    assert.equal(registry.globalLimiter.snapshot().active, 1);
    assert.equal(registry.get('other').status === 'disconnected', fresh);
    const pending = api.call('ping', { sourceId: 'other' });
    await nextTurn();
    await tick(100);
    assert.deepEqual(JSON.parse((await pending).content[0].text).rows, [{ ok: true }]);
    assert.equal(registry.get(source.id).connection, first.connection);
    assert.equal(registry.globalLimiter.snapshot().queued, 0);
  }
});

test('foreground work can preempt a just-admitted probe before its first driver call', async t => {
  clock(t);
  let probes = 0;
  const budgets = { maxConcurrent: 1, maxQueued: 1 };
  const registry = new SourceRegistry(parseV2Config({ version: 4, instance: { ...instance, budgets },
    sources: [{ ...source, budgets }] }), async () => ({
    async connect() {}, async close() {}, async *read() { probes++; yield { ok: true }; },
  }));
  t.after(() => registry.close());
  (await registry.acquire(source.id, signal)).release();
  t.mock.timers.tick(1000);
  assert.equal(registry.globalLimiter.snapshot().active, 1);
  async function run() {
    const lease = await registry.acquire(source.id, signal);
    try { return await lease.run(async () => true, signal); }
    finally { lease.release(); }
  }
  assert.deepEqual(await Promise.all([run(), run()]), [true, true]);
  assert.equal(probes, 0);
  assert.equal(registry.globalLimiter.snapshot().active, 0);
});

for (const target of ['one', 'two']) test('SQLite probe cleanup preserves foreground queue capacity on ' +
  (target === 'one' ? 'the same source' : 'another source'), async t => {
  const tick = clock(t);
  const budgets = { maxConcurrent: 1, maxQueued: 1 };
  const parsed = parseV2Config({ version: 4, instance: { ...instance, budgets },
    sources: ['one', 'two'].map(id => ({ id, engine: 'sqlite', filename: '/tmp/' + id + '.sqlite',
      healthCheckIntervalMs: id === 'one' ? 1000 : 0, budgets: { ...budgets, maxConnections: 1, queueTimeoutMs: 50 } })) });
  for (const cancel of [false, true]) {
    let finish!: () => void, probe = true, reads = 0;
    const cleanup = new Promise<void>(resolve => { finish = resolve; });
    const registry = new SourceRegistry(parsed, async () => ({
      async connect() {}, async close() {},
      async *read(_plan, active) {
        if (probe) {
          probe = false;
          await cleanup;
          active.throwIfAborted();
        }
        reads++;
        yield { ok: true };
      },
    }));
    try {
      const api = new Dispatcher(registry);
      const ping = async (caller?: AbortSignal) =>
        JSON.parse((await api.call('ping', { sourceId: target }, caller)).content[0].text);
      for (const id of ['one', 'two']) (await registry.acquire(id, signal)).release();
      await tick(1000);
      assert.equal(probe, false);
      const leader = new AbortController();
      const first = ping(leader.signal), second = ping();
      await tick(0);
      assert.equal((await ping()).error.details.reason, 'queue_full');
      assert.equal(registry.globalLimiter.snapshot().active, 1);
      assert.equal(registry.get(target).limiter.snapshot().active, 1);
      assert.equal(registry.globalLimiter.snapshot().queued, 1);
      assert.equal(registry.get(target).limiter.snapshot().queued, 1);
      if (cancel) {
        await tick(40);
        leader.abort();
        assert.equal((await first).error.details.reason, 'caller_cancelled');
        assert.equal(registry.globalLimiter.snapshot().queued, 0);
        await tick(11); // Promotion must not restart the second caller's deadline.
        assert.equal((await second).error.details.reason, 'queue_timeout');
      }
      assert.equal(reads, 0);
      finish();
      if (!cancel) {
        for (const result of await Promise.all([first, second])) assert.deepEqual(result.rows, [{ ok: true }]);
      }
      await tick(0);
      assert.equal(reads, cancel ? 0 : 2);
      for (const limiter of [registry.globalLimiter, registry.get('one').limiter, registry.get('two').limiter]) {
        assert.equal(limiter.snapshot().queued, 0);
        assert.equal(limiter.snapshot().active, 0);
      }
    } finally { finish(); await registry.close(); }
  }
});

test('preempting Redis leaves the single queue slot for the second foreground call, without early execution', async t => {
  const tick = clock(t);
  const budgets = { maxConcurrent: 1, maxQueued: 1, queueTimeoutMs: 50 };
  const parsed = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConcurrent: 1, maxQueued: 1 } },
    sources: [{ ...source, budgets }, { ...source, id: 'other', budgets, healthCheckIntervalMs: 0 }] });
  for (const scenario of ['warm', 'cold', 'timeout', 'cancel']) {
    let reads = 0, finish!: () => void;
    const cleanup = new Promise<void>(resolve => { finish = resolve; });
    const registry = new SourceRegistry(parsed, async config => ({
      async connect() {}, async close() {}, async *read(plan, active) {
        if (config.id === source.id) {
          Object.assign(plan, { pendingRedisPing: true });
          await cleanup;
          active.throwIfAborted();
        }
        reads++;
        yield { ok: true };
      },
    }));
    try {
      const api = new Dispatcher(registry);
      const ping = async (caller?: AbortSignal) => JSON.parse((await api.call('ping', { sourceId: 'other' }, caller)).content[0].text);
      (await registry.acquire(source.id, signal)).release();
      if (scenario !== 'cold') (await registry.acquire('other', signal)).release();
      await tick(1000);
      const leader = new AbortController();
      const pending = Promise.all([ping(leader.signal), ping()]);
      await tick(0);
      assert.equal(registry.globalLimiter.snapshot().active, 1);
      assert.equal(registry.globalLimiter.snapshot().queued, 1);
      assert.equal((await ping()).error.details.reason, 'queue_full');
      assert.equal(reads, 0);
      if (scenario === 'timeout') await tick(51);
      if (scenario === 'cancel') leader.abort();
      finish();
      for (const [index, result] of (await pending).entries()) {
        if (scenario === 'timeout') assert.equal(result.error?.details.reason, 'queue_timeout');
        else if (scenario === 'cancel' && index === 0) assert.equal(result.error?.code, 'REQUEST_CANCELLED');
        else assert.deepEqual(result.rows, [{ ok: true }]);
      }
      await tick(0);
      assert.equal(reads, scenario === 'timeout' ? 0 : scenario === 'warm' ? 2 : 1);
      for (const limiter of [registry.globalLimiter, registry.get('other').limiter]) {
        assert.equal(limiter.snapshot().queued, 0);
        assert.equal(limiter.snapshot().active, 0);
      }
    } finally { finish(); await registry.close(); }
  }
});

test('Redis cleanup admits the oldest eligible caller after a cancellation or a busy source', async t => {
  const tick = clock(t);
  const budgets = { maxConcurrent: 1, maxQueued: 1 };
  for (const cancel of [false, true]) {
    const probes = cancel ? ['p1'] : ['p1', 'p2'];
    const ids = [...probes, 'b', 'c'];
    const parsed = parseV2Config({ version: 4, instance: { ...instance, budgets: { ...budgets, maxConcurrent: probes.length } },
      sources: ids.map(id => ({ ...source, id, budgets, healthCheckIntervalMs: probes.includes(id) ? 1000 : 0 })) });
    let finish!: () => void;
    const cleanup = new Promise<void>(resolve => { finish = resolve; });
    const reads: string[] = [];
    const registry = new SourceRegistry(parsed, async config => ({
      async connect() {}, async close() {}, async *read(plan, active) {
        if (probes.includes(config.id)) {
          Object.assign(plan, { pendingRedisPing: true });
          await cleanup;
          active.throwIfAborted();
        }
        reads.push(config.id);
        yield { ok: true };
      },
    }));
    try {
      const api = new Dispatcher(registry);
      const ping = async (sourceId: string, caller?: AbortSignal) =>
        JSON.parse((await api.call('ping', { sourceId }, caller)).content[0].text);
      for (const id of ids) (await registry.acquire(id, signal)).release();
      await tick(1000);
      assert.equal(registry.globalLimiter.snapshot().active, probes.length);
      const leader = new AbortController();
      const first = ping('b', leader.signal), second = ping('b');
      await tick(0);
      if (cancel) { leader.abort(); await tick(0); }
      const third = ping('c');
      await tick(0);
      assert.deepEqual(reads, []);
      assert.equal(registry.globalLimiter.snapshot().queued, 1);
      finish();
      const [b1, b2, c] = await Promise.all([first, second, third]);
      if (cancel) assert.equal(b1.error?.code, 'REQUEST_CANCELLED');
      else assert.deepEqual(b1.rows, [{ ok: true }]);
      assert.deepEqual(b2.rows, [{ ok: true }]);
      assert.deepEqual(c.rows, [{ ok: true }], JSON.stringify(c.error));
      assert.deepEqual(reads, cancel ? ['b', 'c'] : ['b', 'c', 'b']);
      for (const limiter of [registry.globalLimiter, ...ids.map(id => registry.get(id).limiter)]) {
        assert.equal(limiter.snapshot().queued, 0);
        assert.equal(limiter.snapshot().active, 0);
      }
    } finally { finish(); await registry.close(); }
  }
});

test('a Redis reply already received before iterator cleanup allows foreground reuse', async t => {
  const tick = clock(t);
  let finish!: () => void, cleaning = false;
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  const registry = new SourceRegistry(config(), async () => ({
    async connect() {}, async close() {},
    async *read() {
      try { yield { ok: true }; }
      finally { cleaning = true; await cleanup; }
    },
  }));
  t.after(() => { finish(); return registry.close(); });
  const first = await registry.acquire(source.id, signal);
  first.release();
  await tick(1000);
  assert.ok(cleaning);
  const next = await registry.acquire(source.id, signal);
  assert.equal(next.connection, first.connection);
  assert.equal(next.freshlyConnected, false);
  assert.equal(registry.globalLimiter.snapshot().active, 1);
  finish();
  await nextTurn();
  assert.equal(registry.globalLimiter.snapshot().active, 0);
  next.release();
});

test('preempt only outstanding idle Redis PINGs and reconnect once for concurrent foreground readers',
  { timeout: 6000 }, async t => {
    let connections = 0, pings = 0, blocked!: () => void;
    const waiting = new Promise<void>(resolve => { blocked = resolve; });
    const peers = new Set<Socket>();
    const server = createServer(socket => {
      connections++;
      peers.add(socket);
      socket.on('error', () => {}).once('close', () => peers.delete(socket));
      let pending = '';
      socket.on('data', chunk => {
        const lines = (pending + chunk.toString('ascii')).split('\r\n');
        while (lines[0].startsWith('*')) {
          const size = 1 + 2 * Number(lines[0].slice(1));
          if (lines.length <= size) break;
          const command = lines[2];
          lines.splice(0, size);
          if (command === 'AUTH') socket.write('+OK\r\n');
          else if (command === 'PING' && ++pings === 2) blocked();
          else if (command === 'PING') socket.write('+PONG\r\n');
          else if (command === 'TYPE') socket.write('+string\r\n');
          else socket.write('-ERR unsupported fixture command\r\n');
        }
        pending = lines.join('\r\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = server.address();
    assert.ok(endpoint && typeof endpoint === 'object');
    const parsed = config(0, { port: endpoint.port, healthCheckIntervalMs: 100,
      budgets: { maxConcurrent: 1, maxConnections: 1, queueTimeoutMs: 500, queryTimeoutMs: 3000 } });
    const registry = new SourceRegistry(parsed, async setting => {
      assert.equal(setting.engine, 'redis');
      return new RedisReadAdapter(setting, 'fixture');
    });
    t.after(async () => {
      await registry.close();
      for (const socket of peers) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const api = new Dispatcher(registry);
    const read = async () => {
      const result = await api.call('redis_type', { sourceId: source.id, key: 'sample' });
      assert.deepEqual(JSON.parse(result.content[0].text).rows, [{ key: 'sample', type: 'string' }]);
    };
    await read();
    const first = registry.get(source.id).connection!;
    await waiting;
    await Promise.all([read(), read()]);
    assert.ok(first.signal.aborted);
    assert.equal(connections, 2);
    const replacement = registry.get(source.id).connection!;
    for (let i = 0; i < 8; i++) await read();
    assert.equal(registry.get(source.id).connection, replacement);
    assert.equal(connections, 2);
    assert.equal(registry.connectionStatus().reserved, 1);
    assert.equal(registry.globalLimiter.snapshot().active, 0);
  });
