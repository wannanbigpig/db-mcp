import test from 'node:test';
import assert from 'node:assert/strict';
import { configJsonSchema, parseV2Config } from '../config/v2.js';
import { catalog, sourceToolMetadata } from '../runtime/tool-catalog.js';
import { SourceRegistry } from '../runtime/sources.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { authorizeWrite } from '../runtime/write-policy.js';

const account = { host: 'localhost', username: 'reader', passwordRef: 'env:UNUSED', tls: { mode: 'disabled' } };
const maria = { engine: 'mariadb', id: 'sales', ...account, database: 'orders' };
const file = { engine: 'sqlite', id: 'customers', filename: '/tmp/unused.sqlite' };
const elastic = { engine: 'elasticsearch', id: 'logs', ...account };
const config = (...sources: object[]) => ({ version: 4, instance: { name: 'sources', environment: 'test' }, sources });
const journal = { directory: '/tmp/unused-journal' };
const writer = (source: object) => ({ ...source, writes: { actions: ['insert', 'update', 'delete'] } });

test('all nine engines have schema entries and new sources retain offline read defaults', () => {
  const input = parseV2Config(config(file, maria, elastic));
  const schema = JSON.stringify(configJsonSchema());
  for (const engine of ['mysql', 'postgres', 'oracle', 'clickhouse', 'redis', 'mongodb', 'sqlite', 'mariadb', 'elasticsearch']) {
    assert.ok(schema.includes('"const":"' + engine + '"'));
  }
  for (const source of input.sources) {
    assert.equal(source.access.readScope, 'database');
    assert.equal(source.writes, undefined);
    assert.ok(!sourceToolMetadata(source).enabledTools.includes('commit_write'));
  }
  const { sources: [sqlite, mariadb, es] } = input;
  assert.equal(sqlite.database, 'main');
  assert.equal(mariadb.databaseScope, 'visible');
  assert.equal(es.databaseScope, 'default');
  assert.ok(!JSON.stringify(sourceToolMetadata(sqlite)).includes(file.filename));
  for (const bad of [
    { ...file, filename: 'relative.sqlite' }, { ...file, tls: account.tls }, { ...file, password: 'unused' },
    { ...file, databaseScope: 'visible' }, { ...file, access: { allowedTools: ['mysql_select'] } },
    { ...maria, tls: { mode: 'verify_identity' }, host: '127.0.0.1' },
    { ...elastic, databaseScope: 'visible' }, { ...elastic, username: 'name:invalid' },
    { ...elastic, access: { indices: ['*'] } }, { ...elastic, access: { indices: ['logs'], fields: { other: ['name'] } } },
    { ...elastic, access: { readScope: 'database', indices: ['logs'] } },
    { ...elastic, access: { allowedTools: ['mysql_select_raw_sql'] } },
    { ...maria, access: { rawSql: true, tables: ['items'] } }, { ...file, access: { rawSql: true, tables: ['items'] } },
  ]) assert.throws(() => parseV2Config(config(bad)), { code: 'INVALID_CONFIG' });
});

test('source IDs for shared SQL preparation, ES preparation and commits follow effective writer permissions', () => {
  const entries = [writer(maria), writer(file), writer(elastic),
    writer({ ...file, id: 'denied', access: { allowedTools: ['select_rows'] } })];
  const { sources } = parseV2Config({ ...config(...entries), instance: { ...config().instance, journal } });
  const tools = catalog(sources);
  const ids = (name: string) => (tools.find(tool => tool.name === name)?.inputSchema.properties?.sourceId as { enum?: string[] }).enum;
  assert.deepEqual(ids('mysql_prepare_write'), ['sales', 'customers']);
  assert.deepEqual(ids('es_prepare_write'), ['logs']);
  for (const name of ['commit_write', 'operation_status']) assert.deepEqual(ids(name), ['sales', 'customers', 'logs']);
  assert.ok(!tools.some(t => ['mariadb_prepare_write', 'sqlite_prepare_write', 'es_list_indices'].includes(t.name)));
  for (const source of sources.slice(0, 3)) {
    const metadata = sourceToolMetadata(source);
    assert.equal(metadata.approvalMode, 'require_approval');
    assert.deepEqual(metadata.writeActions, ['insert', 'update', 'delete']);
  }
  assert.equal(sourceToolMetadata(sources[3]).writeActions, undefined);
  for (const source of entries.slice(0, 3)) {
    assert.throws(() => parseV2Config(config(source)), { code: 'INVALID_CONFIG' });
    assert.throws(() => parseV2Config({ ...config(source), instance: { name: 'prod', environment: 'production', journal } }),
      { code: 'INVALID_CONFIG' });
  }
});

test('a SQL write plan retains engine identity and cannot cross table, field, database or action scope', () => {
  for (const base of [file, maria]) {
    const name = base.engine === 'sqlite' ? 'main' : 'orders';
    const entry = { ...base, databaseScope: 'default', access: { tables: ['items', 'blocked'],
      columns: { items: ['id', 'name', 'version'] }, allowedTools: ['mysql_prepare_write'] },
      writes: { actions: ['update'], excludeTables: { [name]: ['blocked'] } } };
    const { sources: [source] } = parseV2Config({ ...config(entry), instance: { ...config().instance, journal } });
    const valid = { table: 'items', key: { id: 1 }, action: 'update', expectedVersion: 0, values: { name: 'updated' } };
    const plan = authorizeWrite(source, 'mysql_prepare_write', valid);
    assert.equal(plan.engine, base.engine);
    assert.equal(plan.database, name);
    for (const invalid of [{ table: 'blocked' }, { table: 'elsewhere' }, { database: 'other' },
      { action: 'delete' }, { values: { salary: 1 } }, { key: { other: 1 } }, { values: { name: '\ud800' } }]) {
      assert.throws(() => authorizeWrite(source, 'mysql_prepare_write', { ...valid, ...invalid }));
    }
    assert.throws(() => authorizeWrite(source, 'es_prepare_write', valid), { code: 'SCOPE_DENIED' });
  }
});

test('new SQL dialects require approval before any connection and preserve the existing SQL tool name', async () => {
  for (const [base, title] of [[file, 'SQLite'], [maria, 'MariaDB']] as const) {
    const registry = new SourceRegistry(parseV2Config(config({ ...base, access: { rawSql: true } })),
      async () => assert.fail('declined or disabled SQL must not open the source'));
    const dispatcher = new Dispatcher(registry);
    try {
      let approvals = 0;
      const raw = { sourceId: base.id, sql: 'SELECT id FROM items WHERE id = ?', params: [7] };
      const reply = await dispatcher.call('mysql_select_raw_sql', raw, undefined, async message => {
        approvals++;
        assert.ok(message.includes(title));
        if (base.engine === 'sqlite') {
          assert.match(message, /WHERE id = \?/);
          assert.match(message, /"params": \[\s*7\s*\]/);
        } else assert.match(message, /= 7/);
        return 'decline';
      });
      assert.equal(approvals, 1);
      assert.ok(reply.isError);
      assert.equal(registry.get(base.id).status, 'disconnected');
    } finally { await registry.close(); }
  }
});
