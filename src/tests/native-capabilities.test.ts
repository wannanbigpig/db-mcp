import assert from 'node:assert/strict';
import test from 'node:test';
import { parseV2Config } from '../config/v2.js';
import { versionedWriter, type WriteSession } from '../runtime/adapters/versioned-sql-write.js';
import { Dispatcher } from '../runtime/dispatcher.js';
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
      ['mongodb_find_raw', { ...collection, filter: { $where: 'true' } }],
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
