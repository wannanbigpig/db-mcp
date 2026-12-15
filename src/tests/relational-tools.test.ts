import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configJsonSchema, parseV2Config } from '../config/v2.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { ListRow } from '../runtime/pagination.js';
import { authorize, type ReadPlan } from '../runtime/policy.js';
import { SourceRegistry } from '../runtime/sources.js';
import { catalog, sourceAllows } from '../runtime/tool-catalog.js';

const source = {
  host: '127.0.0.1', database: 'reports', username: 'reader', passwordRef: 'env:UNUSED_FIXTURE',
  tls: { mode: 'disabled' },
};
const mysql = { ...source, id: 'mysql', engine: 'mysql', access: { allowedTools: ['mysql_list_tables'] } };
const postgres = { ...source, id: 'pg', engine: 'postgres', access: {
  schemas: ['reporting', 'archive'], tables: ['reporting.entries', 'archive.entries'],
  columns: { 'reporting.entries': ['id', 'title'], 'archive.entries': ['id'] },
} };
const config = (...sources: object[]) => ({ version: 4, instance: { name: 'relational-tools', environment: 'test' }, sources });
const parse = (result: Awaited<ReturnType<Dispatcher['call']>>) => JSON.parse(result.content[0].text);

test('shared SQL names respect configured engines and exact legacy tool names', () => {
  const clickhouse = { ...source, id: 'olap', engine: 'clickhouse' };
  const [legacy, pg, olap] = parseV2Config(config(mysql, postgres, clickhouse)).sources;
  assert.equal(sourceAllows(legacy, 'mysql_list_tables'), true);
  assert.equal(sourceAllows(legacy, 'list_tables'), false);
  assert.ok(catalog([legacy]).some(tool => tool.name === 'mysql_list_tables'));
  assert.ok(!catalog([legacy]).some(tool => tool.name === 'list_tables'));
  assert.ok(catalog([pg]).some(tool => tool.name === 'list_foreign_keys'));
  assert.match(catalog([pg]).find(tool => tool.name === 'select_rows')!.description!, /PostgreSQL.*jsonb.*文本/i);
  assert.ok(catalog([olap]).some(tool => tool.name === 'list_schemas'));
  assert.equal(sourceAllows(olap, 'list_foreign_keys'), false);
  assert.equal(sourceAllows(olap, 'mysql_select_raw_sql'), false);
  assert.equal(sourceAllows(pg, 'mysql_describe_table'), false);
});

test('Oracle accepts a fixed domain-qualified service while other databases keep their identifier rules', async () => {
  const database = 'sales.us.example.com';
  const oracle = { ...source, id: 'oracle', engine: 'oracle', database };
  const mysqlWithSharedTools = { ...source, id: 'mysql', engine: 'mysql' };
  const parsed = parseV2Config(config(oracle, mysqlWithSharedTools, postgres));
  for (const invalidName of ['sales..example.com', 'sales example', 'sales/example', 'sales(example)', 'sales=example', 'sales\n',
    '__proto__', 'a'.repeat(513)]) {
    assert.throws(() => parseV2Config(config({ ...oracle, database: invalidName })), { code: 'INVALID_CONFIG' });
  }
  assert.throws(() => parseV2Config(config({ ...mysqlWithSharedTools, database })), { code: 'INVALID_CONFIG' });
  assert.throws(() => parseV2Config(config({ ...postgres, database })), { code: 'INVALID_CONFIG' });
  const names: string[] = [];
  const registry = new SourceRegistry(parsed, async source => ({
    async connect() { names.push(source.id); }, async close() {},
    async *read(plan) { assert.equal(plan.database, undefined); yield { name: 'REPORTS' }; },
  }));
  const dispatcher = new Dispatcher(registry);
  try {
    assert.deepEqual(parse(await dispatcher.call('list_tables', { sourceId: 'oracle', database })).rows, [{ name: 'REPORTS' }]);
    const wrong = parse(await dispatcher.call('list_tables', { sourceId: 'oracle', database: 'other.us.example.com' }));
    assert.equal(wrong.error.details.reason, 'database_selection_disabled');
    for (const [tool, sourceId] of [['list_tables', 'mysql'], ['mysql_list_tables', 'mysql'], ['list_tables', 'pg']]) {
      const result = parse(await dispatcher.call(tool, { sourceId, database }));
      assert.equal(result.error.code, 'INVALID_ARGUMENT');
      assert.equal(result.error.details.path, '$.database');
      assert.equal(result.error.details.reason, 'invalid_value');
    }
    assert.deepEqual(names, ['oracle']);
  } finally { await registry.close(); }
});

test('schema and column allowlists are checked before a call or a continuation can read', async () => {
  const parsed = parseV2Config(config(postgres));
  const received: ReadPlan[] = [];
  const registry = new SourceRegistry(parsed, async () => ({
    async connect() {}, async close() {},
    async *read(plan) {
      received.push(plan);
      const offset = Number(plan.position ?? 0);
      for (let index = offset; index < 2; index++) yield new ListRow({ item: index + 1 }, index + 1);
    },
  }));
  const dispatcher = new Dispatcher(registry);
  const target = { sourceId: 'pg', table: 'entries' };
  try {
    const first = parse(await dispatcher.call('describe_table', { ...target, limit: 1 }));
    assert.equal(received[0].schema, 'reporting');
    assert.deepEqual(received[0].fields, ['id', 'title']);
    assert.equal(typeof first.nextCursor, 'string');
    const wrongSchema = parse(await dispatcher.call('describe_table', { ...target, schema: 'archive', cursor: first.nextCursor }));
    assert.equal(wrongSchema.error.details.reason, 'invalid_cursor');
    const hidden = parse(await dispatcher.call('select_rows', { ...target, schema: 'archive', orderBy: [{ field: 'title', direction: 'asc' }] }));
    assert.equal(hidden.error.code, 'SCOPE_DENIED');
    assert.throws(() => authorize(parsed.sources[0], 'describe_table', { table: 'entries', schema: 'outside' }), { code: 'SCOPE_DENIED' });
    assert.equal(received.length, 1);
    const next = parse(await dispatcher.call('describe_table', { ...target, schema: 'reporting', cursor: first.nextCursor }));
    assert.deepEqual(next, { rows: [{ item: 2 }], truncated: false });
  } finally { await registry.close(); }
});

test('a tools list refresh discovers newly configured SQL engines without connecting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-catalog-'));
  const filename = join(directory, 'sources.json');
  const initial = config(mysql);
  const registry = new SourceRegistry(parseV2Config(initial), async () => assert.fail('tools list must not connect'));
  try {
    const dispatcher = new Dispatcher(registry, undefined, undefined, new ConfigReload(filename, registry));
    await writeFile(filename, JSON.stringify(initial), { mode: 0o600 });
    assert.ok(!(await dispatcher.refreshTools()).some(tool => tool.name === 'list_schemas'));
    await writeFile(filename, JSON.stringify(config(mysql, postgres)), { mode: 0o600 });
    assert.ok((await dispatcher.refreshTools()).some(tool => tool.name === 'list_schemas'));
    const { sources } = parse(await dispatcher.call('list_sources', {}));
    assert.deepEqual(sources[0].enabledTools, ['mysql_list_tables']);
    assert.equal(sources[1].defaultSchema, 'reporting');
    assert.ok(sources[1].enabledTools.includes('list_schemas'));
  } finally {
    await registry.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('describe_table checks every requested section before connecting and binds cursors to the selected sections', async () => {
  const scoped = { ...postgres, id: 'scoped', access: { ...postgres.access, allowedTools: ['describe_table', 'list_indexes'] } };
  const parsed = parseV2Config(config(scoped));
  const calls: ReadPlan[] = [];
  let connections = 0;
  const registry = new SourceRegistry(parsed, async () => ({
    async connect() { connections++; }, async close() {},
    async *read(plan) {
      calls.push(plan);
      if (plan.position) return;
      yield new ListRow({ name: plan.tool === 'list_indexes' ? 'ix_title' : 'title' }, 1);
    },
  }));
  const dispatcher = new Dispatcher(registry);
  const target = { sourceId: 'scoped', table: 'entries' };
  const call = async (args: object) => parse(await dispatcher.call('describe_table', { ...target, ...args }));
  try {
    for (const option of ['table_comment', 'foreign_keys']) {
      assert.equal((await call({ include: ['indexes', option] })).error.code, 'SCOPE_DENIED');
    }
    assert.equal((await call({ include: ['indexes'], table: 'hidden' })).error.code, 'SCOPE_DENIED');
    assert.equal(connections, 0);
    const first = await call({ include: ['indexes'], limit: 1 });
    assert.deepEqual(first.rows, [{ kind: 'column', name: 'title' }]);
    assert.ok(first.nextCursor);
    assert.equal((await call({ cursor: first.nextCursor })).error.details.reason, 'invalid_cursor');
    const last = await call({ include: ['indexes'], cursor: first.nextCursor });
    assert.deepEqual(last, { rows: [{ kind: 'index', name: 'ix_title' }], truncated: false });
    assert.deepEqual((await call({})).rows, [{ name: 'title' }]);
    assert.ok(calls.every(plan => plan.target === 'entries' && plan.schema === 'reporting'));
    assert.ok(calls.every(plan => plan.fields?.join(',') === 'id,title'));
  } finally { await registry.close(); }
});

test('PostgreSQL uses the existing SQL tool with a dialect preview before connecting', async () => {
  const raw = { ...postgres, access: { schemas: ['reporting'], rawSql: true } };
  const parsed = parseV2Config(config(raw));
  let connected = 0;
  const registry = new SourceRegistry(parsed, async () => ({
    async connect() { connected++; }, async close() {},
    async *read(plan) {
      assert.deepEqual(plan.postgresSql?.params, [7]);
      assert.match(plan.postgresSql?.text ?? '', /\$1/);
      yield { id: 7 };
    },
  }));
  const dispatcher = new Dispatcher(registry);
  const input = { sourceId: 'pg', sql: 'SELECT id FROM entries WHERE id = $1', params: [7] };
  try {
    assert.equal(parse(await dispatcher.call('mysql_select_raw_sql', input)).error.code, 'APPROVAL_UNAVAILABLE');
    assert.equal(connected, 0);
    const reply = await dispatcher.call('mysql_select_raw_sql', input, undefined, async message => {
      assert.equal(connected, 0);
      assert.match(message, /PostgreSQL/);
      assert.match(message, /"schema": "reporting"/);
      assert.match(message, /= 7/);
      assert.doesNotMatch(message, /\$1/);
      return 'accept';
    });
    assert.deepEqual(parse(reply).rows, [{ id: 7 }]);
    assert.equal(connected, 1);
    assert.ok(!dispatcher.tools().some(tool => tool.name === 'select_raw_sql'));
  } finally { await registry.close(); }
});

test('editor schema leaves dynamic schemas optional without suggesting an invalid empty list', () => {
  const sources = configJsonSchema().properties?.sources;
  assert.ok(typeof sources === 'object' && typeof sources.items === 'object' && !Array.isArray(sources.items));
  const variants = sources.items.oneOf;
  assert.ok(variants);
  const checkSchemas = (engine: string) => {
    const entry = variants.find(item => typeof item.properties?.engine === 'object' && item.properties.engine.const === engine);
    const access = entry?.properties?.access;
    assert.ok(typeof access === 'object' && typeof access.properties?.schemas === 'object');
    assert.ok(!access.required?.includes('schemas'));
    assert.equal(access.properties.schemas.minItems, 1);
    assert.deepEqual(access.properties.schemas.default, engine === 'postgres' ? ['public'] : undefined);
    assert.throws(() => parseV2Config(config({ ...source, id: 'fixed', engine, access: { schemas: [] } })), /INVALID_CONFIG/);
  };
  for (const engine of ['postgres', 'oracle', 'clickhouse']) checkSchemas(engine);
});

test('fixed SQL sources stay read-only without explicit write targets and reject incompatible switches', () => {
  for (const [engine, defaultSchema] of [['postgres', 'public'], ['oracle', 'READER'],
    ['clickhouse', 'reports']]) {
    const input = { ...source, id: 'fixed', engine };
    const [fixed] = parseV2Config(config(input)).sources;
    assert.equal(fixed.databaseScope, 'default');
    assert.equal(fixed.writes, undefined);
    assert.equal(sourceAllows(fixed, 'select_rows'), true);
    assert.equal(authorize(fixed, 'list_tables', {}).schema, defaultSchema);
    assert.throws(() => authorize(fixed, 'list_tables', { database: 'other' }), /INVALID_ARGUMENT/);
    assert.throws(() => parseV2Config(config({ ...input, writes: { actions: ['insert'] } })), /INVALID_CONFIG/);
    assert.throws(() => parseV2Config(config({ ...input, databaseScope: 'visible' })), /INVALID_CONFIG/);
    assert.equal(sourceAllows(fixed, 'mysql_select_raw_sql'), false);
    const native = parseV2Config(config({ ...input, access: { rawSql: true } })).sources[0];
    assert.equal(sourceAllows(native, 'mysql_select_raw_sql'), true);
    assert.throws(() => parseV2Config(config({ ...input, access: { rawSql: true, tables: [defaultSchema + '.t'] } })), /INVALID_CONFIG/);
  }
});
