import assert from 'node:assert/strict';
import test from 'node:test';
import { parseV2Config } from '../config/v2.js';
import { versionedWriter, type WriteSession } from '../runtime/adapters/versioned-sql-write.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { authorize } from '../runtime/policy.js';
import { SourceRegistry } from '../runtime/sources.js';
import { catalog, sourceAllows } from '../runtime/tool-catalog.js';
import { authorizeWrite, type SchemaWritePlan } from '../runtime/write-policy.js';

const source = { host: '127.0.0.1', username: 'fixture', passwordRef: 'env:UNUSED', database: 'sales', tls: { mode: 'disabled' } };
const redis = { ...source, id: 'cache', engine: 'redis', database: 0 };
const mongo = { engine: 'mongodb', id: 'docs', database: 'sales', tls: source.tls, connectionStringRef: 'env:UNUSED' };
const es = { ...source, id: 'search', engine: 'elasticsearch', database: 'default' };
const raw = [redis, mongo, es].map(item => ({ ...item, access: { rawQuery: true } }));
const pg = { ...source, id: 'pg', engine: 'postgres', writes: { actions: ['insert', 'update', 'delete'], tables: ['public.sales'] } };
const oracle = { ...source, id: 'ora', engine: 'oracle', tls: { mode: 'verify_identity' } };
const ch = { ...source, id: 'ch', engine: 'clickhouse', writes: { actions: ['insert'], tables: ['sales.events'] } };
const config = (sources: object[], writer = false, environment = 'test') => parseV2Config({ version: 4,
  instance: { name: 'test', environment, ...(writer && { journal: { directory: '/fixture' } }) }, sources });

const sqlSources = [
  ...['mysql', 'mariadb'].map(engine => ({ ...source, id: engine, engine })),
  { id: 'sqlite', engine: 'sqlite', filename: '/tmp/report.db' },
  { ...pg, writes: undefined }, { ...ch, writes: undefined }, oracle,
].map(item => ({ ...item, access: { rawSql: true } }));

test('unbounded queries default to 100 across engines, preserving lower caps, overrides and metadata paging', () => {
  for (const item of config(sqlSources).sources) {
    assert.equal(authorize(item, 'select_rows', { table: 'reports' }).limit, 100);
    assert.equal(authorize(item, 'select_rows', { table: 'reports', limit: 150 }).limit, 150);
    assert.equal(authorize(item, 'list_tables', {}).limit, item.budgets.maxRows);
    const plan = authorize(item, 'mysql_select_raw_sql', { sql: 'SELECT * FROM reports' });
    assert.equal(plan.limit, 100);
    assert.match((plan.mysqlSql ?? plan.postgresSql ?? plan.relationalSql)!.text, /(?:LIMIT 100|FETCH FIRST 100 ROWS ONLY)$/);
    const [small] = config([{ ...sqlSources.find(other => other.engine === item.engine), budgets: { maxRows: 8 } }]).sources;
    assert.equal(authorize(small, 'select_rows', { table: 'reports' }).limit, 8);
  }
  const [cache, docs, search] = config([{ ...raw[0], access: { rawQuery: true, allowKeyspaceScan: true } }, ...raw.slice(1)]).sources;
  assert.equal(authorize(cache, 'redis_keys', {}).limit, 100);
  for (const tool of ['mongodb_find', 'mongodb_find_raw', 'mongodb_aggregate']) {
    assert.equal(authorize(docs, tool, { collection: 'reports' }).limit, 100);
  }
  assert.equal(authorize(docs, 'mongodb_find_one', { collection: 'reports' }).limit, 1);
  for (const tool of ['es_search', 'es_query_dsl', 'es_aggregate', 'es_select_raw_sql']) {
    assert.equal(authorize(search, tool, { index: 'reports', sql: 'SELECT * FROM reports' }).limit, 100);
  }
});

test('native VERSION() reads use the engine built-in and keep the normal SQL restrictions', () => {
  const tool = 'mysql_select_raw_sql';
  for (const item of config(sqlSources).sources) {
    const read = (sql: string) => authorize(item, tool, { sql, limit: 2 });
    if (item.engine === 'sqlite' || item.engine === 'oracle') {
      assert.throws(() => read('SELECT VERSION() FROM reports'), { code: 'INVALID_ARGUMENT' });
      continue;
    }
    const plan = read('SELECT VERSION()');
    const query = (plan.mysqlSql ?? plan.postgresSql ?? plan.relationalSql)!;
    assert.equal(query.text, item.engine === 'postgres' ? 'SELECT pg_catalog.version() LIMIT 2' :
      item.engine === 'clickhouse' ? 'SELECT version ( ) LIMIT 2' : 'SELECT VERSION() LIMIT 2');
    assert.deepEqual('tables' in query ? query.tables : query.relations, []);
    read('SELECT version() AS version LIMIT 1;');
    for (const sql of ['SELECT VERSION(1)', 'SELECT other.VERSION()', 'SELECT VERSION(); SELECT 1', 'SELECT unknown_fn()']) {
      assert.throws(() => read(sql), { code: 'INVALID_ARGUMENT' }, sql);
    }
    if (item.engine === 'clickhouse') assert.throws(() => read('SELECT 1'), { code: 'INVALID_ARGUMENT' });
  }
  const [disabled] = config([{ ...source, id: 'mysql', engine: 'mysql' }]).sources;
  assert.throws(() => authorize(disabled, tool, { sql: 'SELECT VERSION()' }), { code: 'SCOPE_DENIED' });
});

test('native plan formats stay dialect-specific, preserve SQL row counts and exclude executing plans', () => {
  for (const [item, formats] of [
    [{ ...pg, writes: undefined }, ['TEXT', 'JSON', 'XML', 'YAML']],
    [{ ...ch, writes: undefined }, ['PLAN', 'PIPELINE', 'AST', 'SYNTAX', 'ESTIMATE']],
    [{ id: 'sqlite', engine: 'sqlite', filename: '/tmp/report.db' }, ['QUERY PLAN', 'BYTECODE']],
  ] as const) {
    const [reader] = config([{ ...item, access: { rawSql: true }, budgets: { maxRows: 5 } }]).sources;
    const explain = (sql: string, format?: string) => {
      const plan = authorize(reader, 'mysql_explain', { sql, format });
      return (plan.mysqlSql ?? plan.postgresSql ?? plan.relationalSql)!.text;
    };
    for (const format of formats) {
      const text = explain('SELECT id FROM reports LIMIT 500', format.toLowerCase());
      assert.match(text, /^EXPLAIN .*LIMIT 500$/);
      assert.ok(format === 'BYTECODE' ? text.startsWith('EXPLAIN SELECT') : text.includes(format));
    }
    for (const sql of ['EXPLAIN ANALYZE SELECT * FROM reports', 'EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM reports',
      'EXPLAIN DELETE FROM reports', 'EXPLAIN SELECT * FROM reports; UPDATE reports SET id=2']) {
      assert.throws(() => explain(sql), { code: 'INVALID_ARGUMENT' });
    }
    assert.throws(() => explain('SELECT * FROM reports', 'TREE'), { code: 'INVALID_ARGUMENT' });
    if (item.engine === 'postgres') {
      assert.equal(explain('EXPLAIN (VERBOSE, FORMAT JSON) SELECT 1'), 'EXPLAIN (VERBOSE, FORMAT JSON) SELECT 1');
      assert.throws(() => explain('WITH t AS (DELETE FROM reports) SELECT * FROM t'), { code: 'INVALID_ARGUMENT' });
    }
  }
});

test('new native reads are opt-in, scoped to dedicated readers and preserve existing tools', () => {
  const old = config([redis, mongo, es]).sources;
  const enabled = config(raw).sources;
  const before = new Set(catalog(old).map(tool => tool.name));
  const after = new Set(catalog(enabled).map(tool => tool.name));
  for (const name of ['redis_read_command', 'mongodb_find_raw', 'mongodb_aggregate', 'es_query_dsl', 'es_select_raw_sql']) {
    assert.ok(!before.has(name) && after.has(name), name);
  }
  for (const name of ['redis_get', 'mongodb_find', 'es_search']) assert.ok(before.has(name) && after.has(name));
  for (const item of raw) {
    assert.throws(() => config([{ ...item, writes: { actions: ['insert'] } }], true), /INVALID_CONFIG/);
    const [restricted] = config([{ ...item, access: { rawQuery: true, allowedTools: ['ping'] } }]).sources;
    assert.ok(!catalog([restricted]).some(tool => tool.name === 'es_select_raw_sql' || tool.name === 'redis_read_command' ||
      tool.name === 'mongodb_aggregate'));
  }
  assert.throws(() => config([{ ...es, access: { rawQuery: true, indices: ['sales'] } }]), /INVALID_CONFIG/);
});

test('new reads reject unsupported syntax and require a fresh approval before connecting', async () => {
  let opened = 0;
  const registry = new SourceRegistry(config(raw), async () => {
    opened++;
    return { async connect() {}, async close() {}, async *read() { yield { ok: true }; } };
  });
  const dispatcher = new Dispatcher(registry);
  const collection = { sourceId: 'docs', collection: 'reports' };
  const index = { sourceId: 'search', index: 'reports' };
  const call = async (name: string, args: object, accept?: boolean) =>
    JSON.parse((await dispatcher.call(name, args, undefined, accept === undefined ? undefined : async message => {
      assert.ok(message.includes(name));
      return accept ? 'accept' : 'decline';
    })).content[0].text);
  try {
    const invalid: [string, object][] = [
      ['redis_read_command', { sourceId: 'cache', command: 'SET', key: 'k' }],
      ['redis_read_command', { sourceId: 'cache', command: 'HEXISTS', key: 'k' }],
      ['redis_read_command', { sourceId: 'cache', command: 'GET', key: 'k', argument: 'other' }],
      ['mongodb_find_raw', { ...collection, filter: { $where: 'true' } }],
      ['mongodb_find_raw', { ...collection, filter: { $or: [{ $where: 'true' }] } }],
      ['mongodb_aggregate', { ...collection, pipeline: [{ $group: { _id: null, total: { $function: {} } } }] }],
      ['es_query_dsl', { ...index, query: { terms: { id: { index: 'other', path: 'id' } } } }],
      ['mongodb_aggregate', { ...collection, pipeline: [{ $out: 'other' }] }],
      ['mongodb_aggregate', { ...collection, pipeline: [{ $match: {}, $merge: 'other' }] }],
      ['es_query_dsl', { ...index, query: { script: {} } }],
      ['es_query_dsl', { ...index, query: { match_all: {} }, index: '*' }],
      ...['SELECT * FROM other', 'SELECT * FROM reports JOIN other ON a=b', 'SELECT * FROM reports; SELECT 1',
        'SELECT * FROM reports WHERE id=?', 'DELETE FROM reports'].map(sql => ['es_select_raw_sql', { ...index, sql }] as [string, object]),
    ];
    for (const [name, args] of invalid) assert.equal((await call(name, args, true)).error?.code, 'INVALID_ARGUMENT', name);
    const valid: [string, object][] = [
      ['redis_read_command', { sourceId: 'cache', command: 'TTL', key: 'key' }],
      ['redis_read_command', { sourceId: 'cache', command: 'HSTRLEN', key: 'key', argument: 'label' }],
      ['mongodb_find_raw', { ...collection, filter: { $and: [{ tags: { $size: 3 } }, { id: { $type: 'number' } }] } }],
      ['mongodb_aggregate', { ...collection, pipeline: [{ $unwind: '$tags' }, { $sortByCount: '$tags' }] }],
      ['es_query_dsl', { ...index, query: { bool: { should: [{ prefix: { sku: 'aa' } }, { match_phrase: { label: 'aa bb' } }] } } }],
      ['mongodb_find_raw', { ...collection, filter: { id: { $gt: 0 } } }],
      ['mongodb_aggregate', { ...collection, pipeline: [{ $limit: 1 }] }],
      ['es_query_dsl', { ...index, query: { exists: { field: 'name' } } }],
      ['es_select_raw_sql', { ...index, sql: 'SELECT COUNT(*) FROM reports WHERE id=?', params: [1] }],
    ];
    for (const [name, args] of valid) {
      assert.equal((await call(name, args)).error?.code, 'APPROVAL_UNAVAILABLE', name);
      assert.equal((await call(name, args, false)).error?.code, 'APPROVAL_DENIED', name);
    }
    assert.equal(opened, 0);
    for (const [name, args] of valid) {
      assert.deepEqual((await call(name, args, true)).rows, [{ ok: true }]);
      assert.equal((await call(name, args, false)).error?.code, 'APPROVAL_DENIED', name);
    }
  } finally { await registry.close(); }
});

test('read confirmations keep long filters and bound parameters compact and complete', async t => {
  const registry = new SourceRegistry(config([...raw, { id: 'file', engine: 'sqlite', filename: '/tmp/unused.sqlite',
    access: { rawSql: true } }]), async () => assert.fail('Declined query connected'));
  t.after(() => registry.close());
  const dispatcher = new Dispatcher(registry);
  const ids = Array.from({ length: 48 }, (_, i) => i);
  const filter = { id: { $in: ids } };
  const query = { bool: { filter: [{ terms: { id: ids } }] } };
  const sql = 'SELECT id FROM reports WHERE id IN (' + ids.map(() => '?').join(', ') + ')';
  for (const [tool, args, field, expected] of [
    ['mongodb_find_raw', { sourceId: 'docs', collection: 'reports', filter }, 'filter', filter],
    ['es_query_dsl', { sourceId: 'search', index: 'reports', query }, 'query', query],
    ['mysql_select_raw_sql', { sourceId: 'file', sql, params: ids }, 'params', ids],
  ] as const) {
    let preview = '';
    const result = await dispatcher.call(tool, args, undefined, async message => { preview = message; return 'decline'; });
    assert.equal(JSON.parse(result.content[0].text).error.code, 'APPROVAL_DENIED', tool);
    assert.deepEqual(JSON.parse(preview.slice(preview.indexOf('\n') + 1))[field], expected);
    assert.ok(preview.split('\n').length <= 15, tool + ' lines: ' + preview.split('\n').length);
  }
});

test('MongoDB approval keeps each aggregation stage on one line without losing query details', async () => {
  const registry = new SourceRegistry(config(raw), async () => { throw new Error('Unexpected connection'); });
  const dispatcher = new Dispatcher(registry);
  const pipeline = [
    { $match: { _id: { $gte: { $oid: '6b24e03a0000000000000000' }, $lt: { $oid: '6b24e2240000000000000000' } },
      start_time: { $gte: '2026-12-18 15:27:00', $lt: '2026-12-18 15:30:00' }, label: 'a\n    b\u2028\u202e' } },
    { $group: { _id: '$route', n: { $sum: 1 }, s: { $sum: '$duration' }, avg: { $avg: '$duration' }, max: { $max: '$duration' } } },
    { $sort: { n: -1, _id: 1 } },
    { $group: { _id: null, requests: { $sum: '$n' }, seconds: { $sum: '$s' }, topRoute: { $first: '$_id' }, topMax: { $first: '$max' } } },
  ];
  let preview = '';
  try {
    const result = await dispatcher.call('mongodb_aggregate', { sourceId: 'docs', collection: 'reports', limit: 200, pipeline },
      undefined, async message => { preview = message; return 'decline'; });
    assert.equal(JSON.parse(result.content[0].text).error.code, 'APPROVAL_DENIED');
    assert.doesNotMatch(preview, /[\u2028\u202e]/u);
    assert.deepEqual(JSON.parse(preview.slice(preview.indexOf('\n') + 1)), {
      sourceId: 'docs', database: 'sales', tool: 'mongodb_aggregate', target: 'reports', limit: 200, engine: 'mongodb', pipeline,
    });
    const lines = preview.split('\n');
    assert.ok(lines.length <= 12 + pipeline.length, 'Preview lines: ' + lines.length);
    assert.equal(lines.filter(line => /"\$(match|group|sort)"/.test(line)).length, pipeline.length);
  } finally { await registry.close(); }
});

test('Oracle tunnel requires a non-ambiguous certificate DN, direct TCPS keeps hostname verification', () => {
  const tunnel = { ...oracle, ssh: { host: 'jump' } };
  for (const sslServerCertDN of [undefined, '', 'O=Company', 'CN=a,CN=b', 'CN=a=b', 'CN=a)']) {
    assert.throws(() => config([{ ...tunnel, sslServerCertDN }]), /INVALID_CONFIG/);
  }
  config([oracle]);
  config([{ ...tunnel, tls: source.tls }]);
  config([{ ...tunnel, sslServerCertDN: 'CN=db.example.com, O=Company' }]);
  assert.throws(() => config([{ ...oracle, sslServerCertDN: 'CN=db.example.com' }]), /INVALID_CONFIG/);
});

test('schema writers require explicit write targets, a journal and exact key/column authorization', () => {
  for (const item of [pg, ch, { ...oracle, writes: { actions: ['insert'], tables: ['FIXTURE.SALES'] } }]) {
    assert.throws(() => config([item]), /INVALID_CONFIG/);
    assert.throws(() => config([item], true, 'production'), /INVALID_CONFIG/);
    assert.throws(() => config([{ ...item, access: { rawSql: true } }], true), /INVALID_CONFIG/);
    assert.throws(() => config([{ ...item, writes: { actions: ['insert'] } }], true), /INVALID_CONFIG/);
  }
  assert.throws(() => config([{ ...pg, access: { discoverSchemas: true } }], true), /INVALID_CONFIG/);
  assert.throws(() => config([{ ...ch, writes: { ...ch.writes, actions: ['update'] } }], true), /INVALID_CONFIG/);
  const [target, append] = config([{ ...pg, access: { tables: ['public.sales'],
    columns: { 'public.sales': ['id', 'note', 'version'] } } }, ch], true).sources;
  assert.ok(sourceAllows(append, 'clickhouse_prepare_write'));
  assert.ok(!sourceAllows(append, 'sql_prepare_write'));
  const insert = { table: 'sales', action: 'insert', key: { id: 1 }, values: { note: 'draft' } };
  const prepare = (change: object) => authorizeWrite(target, 'sql_prepare_write', { ...insert, ...change });
  assert.equal(prepare({}).engine, 'postgres');
  for (const change of [{ table: 'other' }, { schema: 'other' }, { values: { secret: 'private' } },
    { values: { id: 2 } }, { values: { version: 2 } }, { action: 'update' }]) assert.throws(() => prepare(change));
});

test('versioned writes recheck schema before sending and never classify lost commit replies as rolled back', async () => {
  const plan: SchemaWritePlan = { engine: 'postgres', sourceId: 'pg', target: 'sales', tool: 'sql_prepare_write',
    schema: 'public', action: 'insert', key: { id: 1 }, values: { note: 'draft' }, versionColumn: 'version' };
  let identity = 1, sent = 0, rollbacks = 0, affected = 1;
  const session: WriteSession = {
    async rows(sql) {
      return sql.includes('pg_class') ? [{ identity, name: 'id', pk: true, type: 23 },
        { name: 'version', type: 23, required: true }, { name: 'note', type: 25 }] : [];
    },
    async execute() { return affected; },
    async commit() { throw new Error('lost acknowledgement'); },
    async rollback() { rollbacks++; },
    async close() {},
  };
  const writer = versionedWriter('postgres', async () => session);
  const signal = new AbortController().signal;
  const { fingerprint } = await writer.preview(plan, signal);
  const write = () => writer.write(plan, fingerprint, signal, { sent() { sent++; } });
  identity++;
  await assert.rejects(write, /SCHEMA_CHANGED/);
  assert.equal(sent, 0);
  identity--;
  await assert.rejects(write, /lost acknowledgement/);
  assert.equal(sent, 1);
  assert.equal(rollbacks, 0);
  affected = 2;
  assert.equal((await write()).state, 'failed');
  assert.equal(rollbacks, 1);
});
