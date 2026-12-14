import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { parseV2Config } from '../config/v2.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SafeError } from '../runtime/errors.js';
import { ListRow } from '../runtime/pagination.js';
import { SourceRegistry, type ReadAdapter } from '../runtime/sources.js';

const mysql = { id: 'sales', engine: 'mysql', host: 'localhost', database: 'shop', username: 'reader',
  passwordRef: 'env:UNUSED_FIXTURE', tls: { mode: 'disabled' } };
const stable = { ...mysql, id: 'stable' };
const parse = (result: Awaited<ReturnType<Dispatcher['call']>>) => JSON.parse(result.content[0].text);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, sources: object[], read?: ReadAdapter['read'], maxConnections = 8) {
  const instance = { name: 'reload-tests', environment: 'test', budgets: { maxConnections } };
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-reload-unit-'));
  const file = join(directory, 'config.json');
  const save = async (items: object[], options: object = {}) => {
    await writeFile(file + '.next', JSON.stringify({ version: 4, instance: { ...instance, ...options }, sources: items }), { mode: 0o600 });
    await rename(file + '.next', file);
  };
  await save(sources);
  const connected: string[] = [];
  const registry = new SourceRegistry(parseV2Config({ version: 4, instance, sources }), async source => ({
    async connect() { connected.push(source.id); }, async close() {},
    read: read ?? (async function* () { yield new ListRow({ name: 'a' }, 1); yield new ListRow({ name: 'b' }, 2); }),
  }));
  const reload = new ConfigReload(file, registry);
  t.after(async () => {
    try { await reload.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  await reload.start();
  const api = new Dispatcher(registry, undefined, undefined, reload);
  const list = async () => parse(await api.call('list_sources', {}));
  return { save, directory, api, registry, connected, list, reload };
}

test('ping checks authorization before dialing, performs a fresh probe on reuse and respects hot changes', async t => {
  const restricted = { ...mysql, access: { allowedTools: ['mysql_list_tables'] } };
  const allowed = { ...stable, budgets: { maxRows: 1 }, access: { allowedTools: ['ping'] } };
  let probes = 0;
  const { api, save, list, connected } = await fixture(t, [restricted, allowed], async function* (plan) {
    assert.equal(plan.tool, 'ping');
    if (++probes > 1) throw new SafeError('SOURCE_UNAVAILABLE');
    yield { ok: true };
  });
  const ping = async (sourceId: string, extra = {}, choose = sourceId) =>
    parse(await api.call('ping', { sourceId, ...extra }, undefined, undefined, async () => choose));
  assert.ok(api.tools().find(tool => tool.name === 'ping')?.annotations?.readOnlyHint);
  assert.deepEqual((await list()).sources[1].enabledTools, ['ping']);
  assert.equal((await ping('sales')).error.code, 'SCOPE_DENIED');
  assert.equal((await ping('stable', { database: 'other' })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await ping('stable', {}, 'sales')).error.code, 'SOURCE_SELECTION_MISMATCH');
  assert.deepEqual(connected, []);
  const success = { rows: [{ ok: true }], truncated: false };
  assert.deepEqual(await ping('stable'), success);
  assert.equal(probes, 0);
  assert.deepEqual(await ping('stable'), success);
  assert.equal(probes, 1);
  assert.equal((await ping('stable')).error.code, 'SOURCE_UNAVAILABLE');
  await save([restricted, { ...restricted, id: 'stable' }]);
  assert.equal((await api.refreshTools()).some(tool => tool.name === 'ping'), false);
  assert.equal((await ping('stable')).error.code, 'SCOPE_DENIED');
  assert.deepEqual(connected, ['stable']);
});

test('a cold ping rechecks a grant removed on disk while waiting for execution capacity', async t => {
  const source = { ...mysql, budgets: { maxConcurrent: 1 } };
  const { api, registry, connected, save } = await fixture(t, [source]);
  const limiter = registry.get('sales').limiter;
  const { pending } = await limiter.run(async () => {
    const pending = api.call('ping', { sourceId: 'sales' });
    for (let i = 0; i < 100 && !limiter.snapshot().queued; i++) await wait(5);
    assert.equal(limiter.snapshot().queued, 1);
    await save([{ ...source, access: { allowedTools: ['mysql_list_tables'] } }]);
    return { pending };
  });
  assert.equal(parse(await pending).error.code, 'SCOPE_DENIED');
  assert.deepEqual(connected, []);
  assert.equal(registry.connectionStatus().reserved, 0);
});

test('live idle policy preserves selections, source cursors and credential watches without relaxing other restart checks', async t => {
  const { api, directory, save, list, registry, connected } = await fixture(t, [], async function* (plan) {
    if (!plan.position) yield new ListRow({ name: 'a' }, 1);
    yield new ListRow({ name: 'b' }, 2);
  });
  const password = join(directory, 'pass');
  await writeFile(password, 'first', { mode: 0o600 });
  const source = { ...mysql, passwordRef: 'file:' + password };
  const timed = { ...source, budgets: { idleTimeoutMs: 0 } };
  await save([source, stable]);
  const page = async (cursor?: string) => parse(await api.call('mysql_list_tables', { sourceId: 'sales', limit: 1, cursor }));
  await api.call('select_source', {}, undefined, undefined, async () => 'sales');
  const first = await page();
  const entry = registry.get('sales'), connection = entry.connection;
  assert.ok(connection && first.nextCursor);
  await save([timed, stable], { budgets: { idleTimeoutMs: 10 } });
  assert.equal((await list()).configReloadError, undefined);
  await wait(40);
  assert.equal((await list()).selectedSourceId, 'sales');
  assert.equal(registry.get('sales').connection, connection);
  assert.equal(registry.get('sales').config.budgets.idleTimeoutMs, 0);
  assert.deepEqual((await page(first.nextCursor)).rows, [{ name: 'b' }]);
  await save([source, stable], { budgets: { idleTimeoutMs: 1, maxConnections: 4 } });
  assert.equal((await list()).configReloadError, 'RESTART_REQUIRED');
  assert.equal(registry.get('sales').connection, connection);
  await writeFile(password, 'second', { mode: 0o600 });
  await save([timed, stable]);
  assert.equal((await list()).configReloadError, undefined);
  assert.equal(entry.revoked.aborted, true);
  assert.equal(registry.get('sales').status, 'disconnected');
  assert.deepEqual(connected, ['sales']);
});

test('list_sources cursors survive idle-only reloads but cannot skip a changed roster', async t => {
  const unknown = { id: 'extra', engine: 'unknown' };
  const { api, save, connected } = await fixture(t, []);
  await save([mysql, stable, unknown]);
  const page = async (cursor?: string) => parse(await api.call('list_sources', { limit: 1, cursor }));
  const first = await page();
  assert.ok(first.nextCursor);
  const options = { budgets: { idleTimeoutMs: 50 } };
  await save([mysql, stable, unknown], options);
  const second = await page(first.nextCursor);
  assert.equal(second.sources[0].id, 'stable');
  const timed = { ...stable, budgets: { idleTimeoutMs: 0 } };
  await save([mysql, timed, unknown], options);
  assert.equal((await page(second.nextCursor)).sources[0].id, 'extra');
  await save([timed, mysql, unknown], options);
  assert.equal((await page(first.nextCursor)).error.details.reason, 'invalid_cursor');
  const reordered = await page();
  await save([timed, mysql], options);
  assert.equal((await page(reordered.nextCursor)).error.details.reason, 'invalid_cursor');
  assert.deepEqual(connected, []);
});

test('a changed read grant invalidates only its source cursor and stops disclosure after a slow query', async t => {
  const started = deferred(), done = deferred();
  const { api, save, registry, connected } = await fixture(t, [mysql, stable], async function* (plan) {
    if (plan.tool === 'mysql_select') {
      started.resolve();
      await done.promise;
      yield { name: 'previous-only' };
    } else {
      if (!plan.position) yield new ListRow({ name: 'a' }, 1);
      yield new ListRow({ name: 'b' }, 2);
    }
  });
  const page = async (sourceId: string, cursor?: string) => parse(await api.call('mysql_list_tables', { sourceId, limit: 1, cursor }));
  const first = await page('sales'), other = await page('stable');
  assert.ok(first.nextCursor && other.nextCursor);
  const entry = registry.get('stable');
  const read = api.call('mysql_select', { sourceId: 'sales', table: 'items', columns: ['name'] });
  await started.promise;
  await save([{ ...mysql, access: { allowedTools: ['mysql_list_tables'] } }, stable]);
  done.resolve();
  const denied = await read;
  assert.equal(parse(denied).error.code, 'SCOPE_DENIED');
  assert.doesNotMatch(denied.content[0].text, /previous-only/);
  assert.equal((await page('sales', first.nextCursor)).error.details.reason, 'invalid_cursor');
  assert.deepEqual((await page('stable', other.nextCursor)).rows, [{ name: 'b' }]);
  assert.equal(registry.get('stable'), entry);
  assert.deepEqual(connected, ['sales', 'stable']);
});

test('a read keeps its lease through the last permission check while another source waits', async t => {
  const started = deferred(), done = deferred();
  const { api, registry } = await fixture(t, [mysql, stable], async function* () {
    started.resolve();
    await done.promise;
    yield { id: 42 };
  }, 2);
  const first = api.call('mysql_select', { sourceId: 'sales', table: 'items' });
  await started.promise;
  const next = registry.acquire('stable', new AbortController().signal);
  assert.equal(registry.connectionStatus().queued, 1);
  done.resolve();
  const result = await first;
  (await next).release();
  assert.deepEqual(parse(result).rows, [{ id: 42 }]);
});

test('neither a stale source selection nor an approved SQL statement authorizes a replacement', async t => {
  const sql = { ...mysql, access: { rawSql: true } };
  const { api, save, list, connected } = await fixture(t, [sql, stable]);
  const changed = { ...sql, database: 'other' };
  const choice = await api.call('select_source', {}, undefined, undefined, async () => {
    await save([changed, stable]);
    return 'sales';
  });
  assert.equal(parse(choice).error.code, 'SOURCE_SELECTION_REQUIRED');
  assert.equal((await list()).selectedSourceId, undefined);
  const result = await api.call('mysql_select_raw_sql', { sourceId: 'sales', sql: 'SELECT id FROM items' },
    undefined, async () => { await save([mysql, stable]); return 'accept'; }, async () => 'sales');
  assert.equal(parse(result).error.code, 'SCOPE_DENIED');
  assert.equal((await list()).selectedSourceId, undefined);
  assert.deepEqual(connected, []);
});

test('only previously used sources track same-path file replacement, removal and recovery', async t => {
  const { api, save, directory, registry, list, connected } = await fixture(t, []);
  const file = join(directory, 'password');
  const source = { ...mysql, passwordRef: 'file:' + file };
  await save([source, stable, { ...source, id: 'cold' }]);
  await list();
  const cold = registry.get('cold');
  await writeFile(file, 'one', { mode: 0o600 });
  const use = async () => assert.ok(parse(await api.call('mysql_list_tables', { sourceId: 'sales' })).rows);
  await use();
  for (const value of ['two', undefined, 'three']) {
    const before = registry.get('sales');
    if (value) await writeFile(file, value, { mode: 0o600 });
    else await rm(file);
    await list();
    assert.ok(before.revoked.aborted);
    assert.equal(registry.get('cold'), cold);
    assert.equal(registry.get('sales').status, 'disconnected');
    await use();
  }
  assert.deepEqual(connected, ['sales', 'sales', 'sales', 'sales']);
});

test('writer activation retries a repaired journal, notifies about enums and retains its lock across removal',
  { skip: !process.getuid }, async t => {
    const { api, save, directory, connected, list, reload } = await fixture(t, [stable]);
    const settings = { journal: { directory: join(directory, 'journal') } };
    const writer = { ...mysql, writes: { actions: ['insert'] } };
    let notices = 0;
    api.onToolsChanged(() => notices++);
    const ids = () => api.tools().find(tool => tool.name === 'commit_write')?.inputSchema.properties?.sourceId as { enum: string[] } | undefined;
    await save([writer, stable], settings);
    assert.equal((await list()).configReloadError, 'JOURNAL_UNAVAILABLE');
    assert.equal(ids(), undefined);
    await mkdir(settings.journal.directory, { mode: 0o700 });
    await Promise.all([api.refreshTools(), list(), reload.refresh()]);
    assert.deepEqual(ids()?.enum, ['sales']);
    const original = reload.operations;
    assert.ok(original);
    await save([writer, { ...writer, id: 'stable' }], settings);
    await list();
    assert.deepEqual(ids()?.enum, ['sales', 'stable']);
    await save([stable], settings);
    assert.equal((await list()).configReloadError, undefined);
    assert.ok(await readFile(join(settings.journal.directory, 'writer.lock')));
    assert.equal(reload.operations, undefined);
    assert.equal(ids(), undefined);
    await save([writer], { journal: { directory } });
    assert.equal((await list()).configReloadError, 'RESTART_REQUIRED');
    assert.equal(ids(), undefined);
    await save([writer], settings);
    await list();
    assert.equal(reload.operations, original);
    assert.equal(notices, 4);
    assert.deepEqual(connected, []);
  });
