import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseV2Config } from '../config/v2.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { ListRow } from '../runtime/pagination.js';
import { authorize } from '../runtime/policy.js';
import { SourceRegistry } from '../runtime/sources.js';

const config = (engine: string, access?: object) => ({
  version: 4, instance: { name: 'schema-discovery', environment: 'test' },
  sources: [{ id: 'source', engine, access, database: 'reports', username: 'reader',
    passwordRef: 'env:UNUSED_FIXTURE', tls: { mode: 'disabled' }, host: '127.0.0.1' }],
});

test('schema discovery is explicit and never overrides schema, table, tool or native SQL restrictions', () => {
  for (const [engine, defaultSchema] of [['postgres', 'public'], ['oracle', 'READER']]) {
    const source = (access?: object) => parseV2Config(config(engine, access)).sources[0];
    for (const conflict of [{ schemas: [defaultSchema] }, { readScope: 'allowlist' }, { rawSql: true }, { tables: [] }]) {
      assert.throws(() => source({ discoverSchemas: true, ...conflict }), { code: 'INVALID_CONFIG' });
    }
    const active = source({ discoverSchemas: true, allowedTools: ['list_tables'] });
    assert.equal(authorize(active, 'list_tables', {}).schema, defaultSchema);
    assert.equal(authorize(active, 'list_tables', { schema: 'Reporting' }).schema, 'Reporting');
    assert.throws(() => authorize(active, 'list_schemas', {}), { code: 'SCOPE_DENIED' });
    for (const schema of ['a.b', 'x'.repeat(64), 'constructor', ...(engine === 'postgres' ?
      ['pg_catalog', 'pg_temp', 'information_schema'] : ['SYS', 'SYSTEM', 'PUBLIC'])]) {
      assert.throws(() => authorize(active, 'list_tables', { schema }), { code: 'SCOPE_DENIED' });
    }
    for (const fixed of [source(), source({ discoverSchemas: false, schemas: [defaultSchema] })]) {
      assert.throws(() => authorize(fixed, 'list_tables', { schema: 'Reporting' }), { code: 'SCOPE_DENIED' });
    }
  }
  assert.throws(() => parseV2Config(config('clickhouse', { discoverSchemas: true })), { code: 'INVALID_CONFIG' });
});

test('disabling discovery invalidates schema cursors and refuses direct access without reconnecting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'db-mcp-discovery-'));
  const filename = join(dir, 'sources.json');
  const initial = config('postgres', { discoverSchemas: true });
  let connections = 0;
  const registry = new SourceRegistry(parseV2Config(initial), async () => ({
    async connect() { connections++; }, async close() {},
    async *read() {
      yield new ListRow({ schema: 'history' }, 1);
      yield new ListRow({ schema: 'public' }, 2);
    },
  }));
  try {
    const dispatcher = new Dispatcher(registry, undefined, undefined, new ConfigReload(filename, registry));
    const call = async (name: string, args: object) =>
      JSON.parse((await dispatcher.call(name, { sourceId: 'source', ...args })).content[0].text);
    await writeFile(filename, JSON.stringify(initial), { mode: 0o600 });
    await dispatcher.refreshTools();
    assert.equal(connections, 0);
    const first = await call('list_schemas', { limit: 1 });
    assert.ok(first.nextCursor);
    await writeFile(filename, JSON.stringify(config('postgres')));
    assert.equal((await call('list_tables', { schema: 'history' })).error.code, 'SCOPE_DENIED');
    assert.equal((await call('list_schemas', { cursor: first.nextCursor })).error.details.reason, 'invalid_cursor');
    assert.equal(connections, 1);
  } finally {
    await registry.close();
    await rm(dir, { recursive: true, force: true });
  }
});
