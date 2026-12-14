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
  const save = async (idleTimeoutMs: number) => {
    await writeFile(file + '.next', JSON.stringify({
      version: 4, instance: { name: 'probes', environment: 'test', budgets: { maxConcurrent: 1, idleTimeoutMs } },
      sources: [{ ...source, id: sourceId, budgets: { maxConcurrent: 1, maxConnections: 1, queueTimeoutMs: 5000, queryTimeoutMs: 10000 } }],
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
  } finally {
    try { await reload?.close(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
}
