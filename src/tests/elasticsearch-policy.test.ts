import assert from 'node:assert/strict';
import test from 'node:test';
import { parseV2Config } from '../config/v2.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { authorize } from '../runtime/policy.js';
import { definitions } from '../runtime/tool-catalog.js';
import { SourceRegistry } from '../runtime/sources.js';
import { authorizeWrite } from '../runtime/write-policy.js';

const source = { id: 'elastic', engine: 'elasticsearch', host: 'localhost', username: 'fixture', passwordRef: 'env:UNUSED',
  tls: { mode: 'disabled' }, access: { indices: ['reports', 'blocked'], fields: { reports: ['@timestamp', 'trace-id', 'profile.name'] } } };
const config = { version: 4, instance: { name: 'fixture', environment: 'test' }, sources: [source] };
const index = 'reports';

test('Elasticsearch validates index names and every field before acquiring a connection', async () => {
  const parsed = parseV2Config(config);
  const registry = new SourceRegistry(parsed, async () => assert.fail('invalid selections must stay offline'));
  const dispatcher = new Dispatcher(registry);
  const call = async (tool: string, args: object) =>
    JSON.parse((await dispatcher.call(tool, { sourceId: source.id, ...args })).content[0].text);
  try {
    assert.deepEqual(authorize(parsed.sources[0], 'es_search', { index }).fields, source.access.fields.reports);
    for (const input of [
      { fields: ['secret'] }, { fields: ['profile'] }, { fields: ['profile.secret'] }, { match: { field: 'secret', text: 'v' } },
      { orderBy: [{ field: 'secret', direction: 'desc' }] }, { filter: { secret: 1 } }, { index: 'outside' },
      { range: { field: 'secret', gt: 2 } },
    ]) assert.equal((await call('es_search', { index, ...input })).error.code, 'SCOPE_DENIED');
    for (const input of [
      { fields: ['*'] }, { filter: { key: { term: 'a' } } }, { query: { match_all: {} } }, { fields: ['_id'] },
      { fields: ['profile.constructor'] }, { index: '.system' }, { index: 'logs,other' }, { index: 'remote:logs' },
      { index: 'logs*' }, { limit: 0 }, { range: { field: '@timestamp' } }, { range: { field: '@timestamp', gt: 1, gte: 2 } },
    ]) assert.equal((await call('es_search', { index, ...input })).error.code, 'INVALID_ARGUMENT');
    assert.equal((await call('es_get_document', { index, id: '..' })).error.code, 'INVALID_ARGUMENT');
    assert.equal((await call('es_get_document', { index, id: 'id', fields: ['secret'] })).error.code, 'SCOPE_DENIED');
    assert.equal((await call('es_aggregate', { index, field: 'secret' })).error.code, 'SCOPE_DENIED');
    assert.equal((await call('es_count', { index, filter: { secret: 'v' } })).error.code, 'SCOPE_DENIED');
    for (const extra of [{ database: 'db' }, { schema: 'a' }, { table: 'reports' }, { collection: 'reports' }]) {
      assert.equal((await call('list_indexes', extra)).error.code, 'INVALID_ARGUMENT');
    }
    assert.equal(registry.connectionStatus().reserved, 0);
  } finally { await registry.close(); }
});

test('Elasticsearch writes validate action, index, complete field visibility for deletes and native concurrency conditions', () => {
  const writer = { ...source, writes: { actions: ['insert', 'update', 'delete'], excludeIndices: ['blocked'] } };
  const { sources: [configured, insertOnly] } = parseV2Config({
    ...config, instance: { ...config.instance, journal: { directory: '/tmp/unused-elastic' } },
    sources: [writer, { ...writer, id: 'only', writes: { actions: ['insert'] } }],
  });
  const check = (args: object) => authorizeWrite(configured, 'es_prepare_write', { index, id: '1', ...args });
  const update = { action: 'update', values: { 'trace-id': 'x' }, ifSeqNo: 0, ifPrimaryTerm: 1 };
  const schema = definitions.find(tool => tool.name === 'es_prepare_write')!.schema;
  const valid = { sourceId: source.id, index, id: '1', ...update };
  assert.equal(schema.safeParse(valid).success, true);
  for (const invalid of [{ ifSeqNo: -1 }, { ifPrimaryTerm: 0 }, { ifSeqNo: 2 ** 53 }, { ifPrimaryTerm: 2 ** 53 }]) {
    assert.equal(schema.safeParse({ ...valid, ...invalid }).success, false);
  }
  assert.equal(check(update).engine, 'elasticsearch');
  for (const overrides of [{ index: 'blocked' }, { index: 'other' }, { values: { private: 'hidden' } },
    { values: { 'profile.name': 'value' } }, { action: 'delete', values: undefined }]) {
    assert.throws(() => check({ ...update, ...overrides }), { code: 'SCOPE_DENIED' });
  }
  for (const overrides of [{ action: 'insert' }, { ifPrimaryTerm: undefined }, { ifSeqNo: undefined }, { values: {} }]) {
    assert.throws(() => check({ ...update, ...overrides }), { code: 'INVALID_ARGUMENT' });
  }
  assert.throws(() => authorizeWrite(insertOnly, 'es_prepare_write', { ...update, index, id: '1' }), { code: 'SCOPE_DENIED' });
});
