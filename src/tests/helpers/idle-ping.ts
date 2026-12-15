import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { loadV2Config } from '../../config/v2.js';
import { createAdapterFactory } from '../../runtime/adapters.js';
import { ConfigReload } from '../../runtime/config-reload.js';
import { Dispatcher } from '../../runtime/dispatcher.js';
import { SourceRegistry } from '../../runtime/sources.js';

// Reuse each isolated database's connection settings. Hold the execution slot
// so the timer reload happens while all three live requests are still queued.
export async function verifyIdlePing(source: object) {
  const dir = await mkdtemp(join(tmpdir(), 'db-mcp-idle-ping-'));
  const file = join(dir, 'config.json');
  const sourceId = 'probe';
  const save = async (idleTimeoutMs: number, healthCheckIntervalMs?: number, maxConcurrent = 1, options = {}) => {
    await writeFile(file + '.next', JSON.stringify({
      version: 4, instance: { name: 'probes', environment: 'test', budgets: { maxConcurrent, idleTimeoutMs } },
      sources: [{ ...source, ...options, id: sourceId, healthCheckIntervalMs,
        budgets: { maxConcurrent, maxConnections: maxConcurrent, queueTimeoutMs: 5000, queryTimeoutMs: 10000 } }],
    }), { mode: 0o600 });
    await rename(file + '.next', file);
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await pause(10);
    assert.ok(done());
  };
  let reload: ConfigReload | undefined;
  try {
    await save(0);
    const registry = new SourceRegistry(await loadV2Config(file), createAdapterFactory());
    reload = new ConfigReload(file, registry);
    await reload.start();
    const api = new Dispatcher(registry, undefined, undefined, reload);
    const batch = async () => {
      const replies = await Promise.all(Array.from({ length: 3 }, () => api.call('ping', { sourceId })));
      for (const reply of replies) assert.deepEqual(JSON.parse(reply.content[0].text), { rows: [{ ok: true }], truncated: false });
    };
    const entry = registry.get(sourceId);
    assert.equal(registry.connectionStatus().reserved, 0);
    await batch();
    const first = entry.connection!;
    assert.ok(first);
    const { pending } = await registry.globalLimiter.run(async () => {
      const pending = batch();
      await until(() => registry.globalLimiter.snapshot().queued === 3);
      await save(10);
      const status = JSON.parse((await api.call('list_sources', {})).content[0].text);
      assert.equal(status.configReloadError, undefined);
      await pause(50);
      assert.equal(registry.get(sourceId).connection, first);
      assert.equal(first.signal.aborted, false);
      return { pending };
    });
    await pending;
    await until(() => registry.connectionStatus().reserved === 0);
    assert.ok(first.signal.aborted);
    // Queue a fresh dial, then remove only its initiating caller while the
    // other requests are waiting. They must retain their own queue positions.
    const { followers } = await registry.globalLimiter.run(async () => {
      const caller = new AbortController();
      const leader = api.call('ping', { sourceId }, caller.signal);
      await until(() => registry.globalLimiter.snapshot().queued === 1);
      const followers = batch();
      await until(() => registry.globalLimiter.snapshot().queued === 4);
      await save(0);
      const status = JSON.parse((await api.call('list_sources', {})).content[0].text);
      assert.equal(status.configReloadError, undefined);
      caller.abort();
      assert.equal(JSON.parse((await leader).content[0].text).error.code, 'REQUEST_CANCELLED');
      assert.equal(registry.globalLimiter.snapshot().queued, 3);
      assert.equal(entry.limiter.snapshot().queued, 3);
      assert.equal(entry.connection, undefined);
      return { followers };
    });
    await followers;
    assert.equal(registry.get(sourceId), entry);
    assert.ok(entry.connection && entry.connection !== first);
    assert.equal(registry.globalLimiter.snapshot().queued, 0);
    assert.equal(registry.globalLimiter.snapshot().active, 0);
    // Observe the real adapter after all foreground calls have drained. Timer
    // changes must not replace its credentials, extend idle time or redial.
    await checkHealth(registry, reload, 1);
    await checkRevocation(registry, reload);
    if (entry.config.engine === 'oracle') {
      // The driver cannot interrupt a dial. Also exercise an actual background
      // check with a spare slot, keeping the single-slot queue coverage above.
      await reload.close();
      await save(0, undefined, 2);
      const spare = new SourceRegistry(await loadV2Config(file), createAdapterFactory());
      reload = new ConfigReload(file, spare);
      await reload.start();
      const ping = await new Dispatcher(spare, undefined, undefined, reload).call('ping', { sourceId });
      assert.deepEqual(JSON.parse(ping.content[0].text).rows, [{ ok: true }]);
      await checkHealth(spare, reload, 2);
    }
  } finally {
    try { await reload?.close(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }

  async function checkRevocation(registry: SourceRegistry, reload: ConfigReload) {
    const engine = registry.get(sourceId).config.engine;
    const tool = engine === 'redis' ? 'ping' : engine === 'mongodb' ? 'mongodb_list_collections' :
      engine === 'elasticsearch' ? 'list_indexes' : 'list_tables';
    const options = engine === 'redis' ? {} : { schemaCache: {} };
    const sessions = [new Dispatcher(registry, undefined, undefined, reload), new Dispatcher(registry, undefined, undefined, reload)];
    const read = async (app: Dispatcher, extra = {}) => {
      const args = tool === 'ping' ? { sourceId } : { sourceId, limit: 1, ...extra };
      return JSON.parse((await app.call(tool, args)).content[0].text);
    };
    await save(0, 60000, 1, options);
    await reload.recheck();
    const entry = registry.get(sourceId);
    assert.equal(entry.connection, undefined);
    assert.equal((await sessions[0].call('ping', { sourceId })).isError, undefined);
    const live = registry.get(sourceId).connection!;
    const run = live.adapter.read.bind(live.adapter);
    let reads = 0;
    live.adapter.read = async function* (plan, signal) {
      reads++;
      yield* run(plan, signal);
    };
    const pages = await Promise.all(sessions.map(app => read(app)));
    for (const page of pages) assert.ok(Array.isArray(page.rows), page.error?.code);
    assert.deepEqual(pages[0].rows, pages[1].rows);
    assert.equal(reads, engine === 'redis' ? 2 : 1);
    await save(0, 0, 1, options);
    assert.deepEqual((await read(sessions[1])).rows, pages[0].rows);
    assert.equal(registry.get(sourceId).connection, live);
    if (tool !== 'ping') {
      assert.equal(reads, 1);
      assert.ok((await read(sessions[0], { refresh: true })).rows);
      assert.equal(reads, 2);
    }
    await save(0, 0, 1, { ...options, access: { allowedTools: [tool === 'ping' ? 'redis_type' : 'ping'] } });
    for (const result of await Promise.all(sessions.map(app => read(app)))) assert.equal(result.error?.code, 'SCOPE_DENIED');
    assert.equal(entry.revoked.aborted, true);
    assert.equal(registry.get(sourceId).connection, undefined);
    await save(0, 0, 1, options);
    assert.ok((await read(sessions[0])).rows);
    assert.notEqual(registry.get(sourceId).connection, live);
    await save(1, 0, 1, options);
    await reload.recheck();
    await until(() => registry.connectionStatus().reserved === 0);
  }

  async function checkHealth(registry: SourceRegistry, reload: ConfigReload, slots: number) {
    const entry = registry.get(sourceId);
    const live = entry.connection!;
    const read = live.adapter.read.bind(live.adapter);
    let attempts = 0, successful = 0;
    live.adapter.read = async function* (plan, signal) {
      attempts++;
      for await (const row of read(plan, signal)) {
        if (plan.tool === 'ping' && (row as { ok?: boolean }).ok) successful++;
        yield row;
      }
    };
    await save(0, 100, slots);
    await reload.recheck();
    if (entry.config.engine === 'oracle' && slots === 1) {
      await pause(150);
      assert.equal(attempts, 0);
    } else await until(() => successful > 0 && !registry.globalLimiter.snapshot().active);
    assert.equal(registry.get(sourceId).connection, live);
    await save(10, 100, slots);
    await reload.recheck();
    await until(() => registry.connectionStatus().reserved === 0);
    assert.equal(live.signal.aborted, true);
    await pause(150);
    assert.equal(entry.status, 'disconnected');
    assert.equal(registry.connectionStatus().reserved, 0);
  }
}
