import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, readFile, rm, rename, writeFile, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseV2Config } from '../config/v2.js';
import { OperationJournal } from '../runtime/journal.js';
import { authorizeWrite } from '../runtime/write-policy.js';
import { SourceRegistry } from '../runtime/sources.js';
import { Operations } from '../runtime/operations.js';
import { writeApprovalPages } from '../runtime/approval-preview.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import type { WriteAdapter, WriteOutcome } from '../runtime/write-policy.js';
import { RedisReadAdapter, validateMongoURI } from '../runtime/adapters.js';
import { catalog, definitions } from '../runtime/tool-catalog.js';
import { versionOf } from '../runtime/adapters/shared.js';

const configuration = (directory: string, environment = 'test', approvalMode?: 'full_access') => ({
  version: 4, instance: { name: 'writer', environment, journal: { directory } }, sources: [{ id: 'mysql', engine: 'mysql', host: 'localhost', database: 'test',
    username: 'writer', passwordRef: 'env:TEST_PASSWORD', tls: { mode: 'disabled' },
    access: { tables: ['items'], columns: { items: ['tenant', 'id', 'version', 'name'] } }, writes: { actions: ['insert', 'update'], approvalMode } }],
});

test('durable write previews are additive, non-idempotent tools for all three engines', () => {
  const base = configuration('/tmp/db-mcp-preview-annotations');
  const config = parseV2Config({ ...base, instance: { ...base.instance, budgets: { maxConnections: 16 } }, sources: [
    base.sources[0],
    { id: 'redis', engine: 'redis', host: 'localhost', username: 'writer', passwordRef: 'env:UNUSED_FIXTURE', tls: { mode: 'disabled' },
      access: { keyPrefixes: ['dev:'] }, writes: { actions: ['insert'] } },
    { id: 'mongodb', engine: 'mongodb', database: 'test', connectionStringRef: 'env:UNUSED_FIXTURE', tls: { mode: 'disabled' },
      access: { collections: ['items'], fields: { items: ['_id', 'version', 'name'] } }, writes: { actions: ['update'] } },
  ] });
  const tools = catalog(config.sources);
  for (const engine of ['mysql', 'redis', 'mongodb']) assert.deepEqual(tools.find(tool => tool.name === engine + '_prepare_write')?.annotations,
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.deepEqual(tools.find(tool => tool.name === 'mysql_select')?.annotations,
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(tools.find(tool => tool.name === 'operation_status')?.annotations,
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(tools.find(tool => tool.name === 'commit_write')?.annotations,
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
});

test('write profile is non-production, explicit, precise and never grants delete implicitly', () => {
  const config = parseV2Config(configuration('/tmp/db-mcp-journal-test'));
  assert.equal(config.sources[0].writes?.approvalMode, 'require_approval');
  assert.throws(() => parseV2Config(configuration('/tmp/db-mcp-journal-test', 'production')));
  const missingJournal = configuration('/tmp/db-mcp-journal-test');
  Reflect.deleteProperty(missingJournal.instance, 'journal'); assert.throws(() => parseV2Config(missingJournal));
  const unsafeName = configuration('/tmp/db-mcp-journal-test');
  Object.assign(unsafeName.sources[0].writes, { versionColumn: 'constructor' }); assert.throws(() => parseV2Config(unsafeName));
  const source = config.sources[0];
  const args = { sourceId: 'mysql', table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'next' } };
  assert.equal(authorizeWrite(source, 'mysql_prepare_write', args).action, 'update');
  for (const change of [{ key: { tenant: null, id: 2 } }, { action: 'delete', values: undefined },
    { values: { version: 9 } }, { table: 'hidden' }, { values: { name: 'next', id: 3 } }]) {
    assert.throws(() => authorizeWrite(source, 'mysql_prepare_write', { ...args, ...change }));
  }
});

test('MySQL table-level write access honors per-table column overrides and enabled actions', () => {
  const config = configuration('/tmp/db-mcp-table-grants');
  const source = parseV2Config({ ...config, sources: [{ ...config.sources[0], access: {
    tables: ['items', 'restricted'], columns: { restricted: ['id', 'version', 'name'] },
  } }] }).sources[0];
  const update = { table: 'items', key: { id: 1 }, action: 'update', expectedVersion: 0, values: { amount: 5 } };
  const authorize = (args: Record<string, unknown>) => authorizeWrite(source, 'mysql_prepare_write', args);
  assert.equal(authorize(update).action, 'update');
  assert.equal(authorize({ table: 'items', key: update.key, action: 'insert', values: update.values }).action, 'insert');
  assert.equal(authorize({ ...update, table: 'restricted', values: { name: 'next' } }).action, 'update');
  for (const change of [{ table: 'restricted' }, { table: 'other' }, { action: 'delete', values: undefined },
    { values: { id: 2 } }, { values: { version: 1 } }]) {
    assert.throws(() => authorize({ ...update, ...change }), { code: 'SCOPE_DENIED' });
  }
});

test('write-enabled sources still require TLS for non-loopback targets', () => {
  const input = configuration('/tmp/db-mcp-remote-writer-test');
  const mysql = { ...input.sources[0], host: 'remote.example' };
  const redis = { id: 'redis', engine: 'redis', host: 'remote.example', username: 'writer', passwordRef: 'env:TEST_PASSWORD',
    tls: { mode: 'disabled' }, access: { keyPrefixes: ['dev:'] }, writes: { actions: ['insert'] } };
  for (const source of [mysql, redis]) {
    assert.throws(() => parseV2Config({ ...input, sources: [source] }), {
      diagnostics: [{ path: '$.sources[0].tls.mode', reason: 'TLS_REQUIRED' }],
    });
  }
  const config = parseV2Config({ ...input, sources: [{
    id: 'mongodb', engine: 'mongodb', database: 'test', connectionStringRef: 'env:TEST_URI', tls: { mode: 'disabled' },
    access: { collections: ['items'], fields: { items: ['_id', 'version', 'name'] } }, writes: { actions: ['update'] },
  }] });
  const source = config.sources[0];
  assert.equal(source.engine, 'mongodb');
  assert.throws(() => validateMongoURI('mongodb://writer:fixture@remote.example/test', source, config), { code: 'INVALID_CONFIG' });
});

test('the maximum safe integer version is valid for compare-and-delete', () => {
  const input = configuration('/tmp/db-mcp-max-version-test');
  input.sources[0].writes.actions.push('delete');
  const source = parseV2Config(input).sources[0];
  const tool = definitions.find(definition => definition.name === 'mysql_prepare_write')!;
  const request = { sourceId: 'mysql', table: 'items', action: 'delete', key: { tenant: 1, id: 2 }, expectedVersion: Number.MAX_SAFE_INTEGER };
  const parsed = tool.schema.parse(request);
  const plan = authorizeWrite(source, tool.name, parsed);
  assert.equal(plan.engine, 'mysql');
  assert.equal(plan.expectedVersion, Number.MAX_SAFE_INTEGER);
  assert.equal(versionOf(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  assert.equal(tool.schema.safeParse({ ...request, expectedVersion: Number.MAX_SAFE_INTEGER + 1 }).success, false);
  assert.throws(() => versionOf('9007199254740992'), { code: 'SCHEMA_UNSAFE' });
});

test('writes require a journal and exactly one explicit action list', () => {
  const revoked = configuration('/tmp/db-mcp-explicit-write-test');
  Reflect.deleteProperty(revoked.sources[0], 'writes');
  const readOnly = parseV2Config(revoked);
  assert.equal(readOnly.instance.journal, undefined);
  assert.equal(readOnly.sources[0].writes, undefined);
  for (const change of [
    (input: ReturnType<typeof configuration>) => Reflect.deleteProperty(input.instance, 'journal'),
    (input: ReturnType<typeof configuration>) => { input.sources[0].writes.actions = []; },
    (input: ReturnType<typeof configuration>) => { input.sources[0].writes.actions.push('update'); },
    (input: ReturnType<typeof configuration>) => Object.assign(input.sources[0].access, { tier: 'read_write' }),
  ]) {
    const input = configuration('/tmp/db-mcp-explicit-write-test'); change(input);
    assert.throws(() => parseV2Config(input), { code: 'INVALID_CONFIG' });
  }
});

test('a writable instance denies writes through another source that omits writes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-app-read-only-'));
  const input = configuration(dir);
  input.sources.push({ ...input.sources[0], id: 'writer-other' });
  Reflect.deleteProperty(input.sources[0], 'writes');
  let registry: SourceRegistry | undefined, operations: Operations | undefined;
  let previews = 0, writes = 0, reads = 0;
  try {
    const config = parseV2Config(input); assert.ok(config.instance.journal); assert.equal(config.sources[0].writes, undefined);
    registry = new SourceRegistry(config, async () => ({ connect: async () => {}, close: async () => {},
      read: async function* () { reads++; yield { id: 2, name: 'visible' }; },
      writer: { preview: async () => { previews++; return { fingerprint: 'fixed', condition: 'match' }; },
        write: async (_plan, _fingerprint, _signal, hooks) => { hooks.sent(); writes++; return { state: 'success', directAffected: 1 }; } },
    }));
    const journal = await OperationJournal.open(config.instance.journal!, config.instance.name);
    operations = new Operations(registry, journal);
    const dispatcher = new Dispatcher(registry, () => {}, operations);
    const args = { sourceId: 'mysql', table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'next' } };
    // Seed a real record through the trusted journal to prove denial is not just
    // a missing ID or hidden tool. Application policy must stop a capable writer.
    const record = await journal.prepare('mysql', 'mysql_prepare_write');
    const signal = new AbortController().signal;
    await assert.rejects(operations.prepare('mysql_prepare_write', args, signal), { code: 'SCOPE_DENIED' });
    assert.throws(() => operations!.commit('mysql', record.operationId, signal), { code: 'SCOPE_DENIED' });
    assert.throws(() => operations!.status('mysql', record.operationId), { code: 'SCOPE_DENIED' });
    const advertised = dispatcher.tools().find(tool => tool.name === 'mysql_prepare_write');
    assert.deepEqual((advertised?.inputSchema.properties?.sourceId as { enum: string[] }).enum, ['writer-other']);
    for (const [name, params] of [['mysql_prepare_write', args], ['commit_write', { sourceId: 'mysql', operationId: record.operationId }],
      ['operation_status', { sourceId: 'mysql', operationId: record.operationId }]] as const) {
      const denied = await dispatcher.call(name, params); assert.equal(denied.isError, true);
      assert.equal(JSON.parse(denied.content[0].text).error.code, 'SCOPE_DENIED');
    }
    const result = await dispatcher.call('mysql_select', { sourceId: 'mysql', table: 'items', columns: ['id','name'], limit: 1 });
    assert.equal(result.isError, undefined); assert.deepEqual(JSON.parse(result.content[0].text).rows, [{ id: 2, name: 'visible' }]);
    assert.equal(reads, 1); assert.equal(previews, 0); assert.equal(writes, 0); assert.equal(journal.get(record.operationId)?.state, 'prepared');
  } finally {
    if (operations) await operations.stop(); else await registry?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('each engine independently opts into one write action without granting the other actions', () => {
  for (const engine of ['mysql','mongodb','redis'] as const) {
    const actions = engine === 'redis' ? ['create','replace','delete'] as const : ['insert','update','delete'] as const;
    for (const enabled of actions) {
      const common = configuration('/tmp/db-mcp-action-test');
      const writes = { actions: [enabled === 'create' ? 'insert' : enabled === 'replace' ? 'update' : enabled] };
      const source = engine === 'mysql' ? { ...common.sources[0], writes } :
        engine === 'mongodb' ? { id: 'mongo', engine, database: 'test', connectionStringRef: 'env:TEST_MONGO_URI',
          tls: { mode: 'disabled' }, writes } :
          { id: 'cache', engine, host: 'localhost', username: 'writer', passwordRef: 'env:TEST_PASSWORD',
            tls: { mode: 'disabled' }, writes };
      const parsed = parseV2Config({ ...common, sources: [source] }).sources[0];
      const tool = engine + '_prepare_write';
      for (const action of actions) {
        const input = engine === 'redis' ? { sourceId: parsed.id, key: 'dev:one', action,
          ...(action !== 'delete' ? { value: 'next', ttl: { mode: action === 'create' ? 'clear' : 'keep' } } : {}),
          ...(action !== 'create' ? { expectedValue: 'old', expectedTtl: { mode: 'persistent' } } : {}) } :
          { sourceId: parsed.id, [engine === 'mysql' ? 'table' : 'collection']: 'items', action,
            key: engine === 'mysql' ? { tenant: 1, id: 2 } : { _id: 'one' },
            ...(action !== 'insert' ? { expectedVersion: 0 } : {}), ...(action !== 'delete' ? { values: { name: 'next' } } : {}) };
        if (action === enabled) assert.equal(authorizeWrite(parsed, tool, input).action, action);
        else assert.throws(() => authorizeWrite(parsed, tool, input), { code: 'SCOPE_DENIED' });
      }
    }
  }
});

test('Redis expected TTL accepts long existing expirations while new expirations keep their own limits', () => {
  const source = parseV2Config({ ...configuration('/tmp/db-mcp-ttl-test'), sources: [{
    id: 'cache', engine: 'redis', host: 'localhost', username: 'writer', passwordRef: 'env:TEST_PASSWORD',
    tls: { mode: 'disabled' }, writes: { actions: ['update'], maxTtlSeconds: 60 },
  }] }).sources[0];
  const tool = definitions.find(tool => tool.name === 'redis_prepare_write')!;
  const expectedTtl = { mode: 'expiring', minMs: 30 * 86400000, maxMs: Number.MAX_SAFE_INTEGER };
  const input = { sourceId: source.id, key: 'long-lived', action: 'replace', expectedValue: 'old', value: 'new',
    expectedTtl, ttl: { mode: 'keep' } };
  assert.equal(tool.schema.safeParse(input).success, true);
  assert.equal(authorizeWrite(source, tool.name, input).action, 'replace');
  assert.equal(tool.schema.safeParse({ ...input, expectedTtl: { ...expectedTtl, maxMs: Number.MAX_SAFE_INTEGER + 1 } }).success, false);
  assert.throws(() => authorizeWrite(source, tool.name, { ...input, expectedTtl: { ...expectedTtl, maxMs: 1 } }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => authorizeWrite(source, tool.name, { ...input, ttl: { mode: 'expire', seconds: 61 } }), { code: 'INVALID_ARGUMENT' });
  assert.equal(tool.schema.safeParse({ ...input, ttl: { mode: 'expire', seconds: 604801 } }).success, false);
});

test('Redis preview never uses unbounded GET after a racy STRLEN observation', async () => {
  const source = parseV2Config({ version: 4, instance: { name: 'writer', environment: 'test', journal: { directory: '/tmp/db-mcp-test' } }, sources: [
    { id: 'cache', engine: 'redis', host: 'localhost', username: 'writer', passwordRef: 'env:TEST_PASSWORD', tls: { mode: 'disabled' },
      access: { keyPrefixes: ['dev:'] }, writes: { actions: ['update'] } },
  ] }).sources[0];
  assert.equal(source.engine, 'redis'); if (source.engine !== 'redis') return;
  const adapter = new RedisReadAdapter(source, 'disposable-not-connected');
  const client = (adapter as unknown as { client: Record<string, unknown> }).client;
  client.type = async () => 'string'; client.strLen = async () => 4;
  client.get = async () => { throw new Error('UNSAFE_FULL_GET'); };
  client.getRange = async (_options: unknown, _key: string, start: number, end: number) => {
    assert.equal(start, 0); assert.equal(end, 4096); return Buffer.alloc(4097);
  };
  await assert.rejects(adapter.writer!.preview({ engine: 'redis', tool: 'redis_prepare_write', sourceId: 'cache', action: 'replace', target: 'dev:one',
    value: 'next', expectedValue: 'old', ttl: { mode: 'keep' }, expectedTtl: { mode: 'persistent' } }, new AbortController().signal), /BUDGET_EXCEEDED/);
  await adapter.close();
});

test('journal is exclusive, bounded, redacted and recovers pending as unknown without replay', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-journal-'));
  try {
    const options = { directory: dir, maxOperations: 2, retentionDays: 7, previewTtlMs: 60000, maxPrepared: 2 };
    const journal = await OperationJournal.open(options, 'writer');
    await assert.rejects(OperationJournal.open(options, 'writer'));
    const prepared = await journal.prepare('mysql', 'mysql_prepare_write');
    await journal.pending(prepared.operationId);
    const other = await journal.prepare('mysql', 'mysql_prepare_write');
    await assert.rejects(journal.prepare('mysql', 'mysql_prepare_write'));
    await journal.finish(other.operationId, { state: 'success', directAffected: 1 });
    assert.ok(!(await readFile(path.join(dir, 'operations.json'), 'utf8')).includes('values'));
    await journal.close();
    const recovered = await OperationJournal.open(options, 'writer');
    assert.equal(recovered.get(prepared.operationId)?.state, 'unknown_outcome');
    assert.equal(recovered.get(other.operationId)?.state, 'success');
    await recovered.close();
    await chmod(dir, 0o755);
    await assert.rejects(OperationJournal.open(options, 'writer'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

async function fixture(writer: WriteAdapter, timeout = 1000, journalLimits?: { maxPrepared: number; maxOperations: number; previewTtlMs?: number },
  requireApproval = false) {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-operations-'));
  const input = configuration(dir, 'test', requireApproval ? undefined : 'full_access');
  Object.assign(input.sources[0], { budgets: { queryTimeoutMs: timeout, maxConcurrent: 1 } });
  Object.assign(input.instance, { budgets: { maxConcurrent: 1 } });
  Object.assign(input.instance.journal, journalLimits);
  const config = parseV2Config(input);
  const registry = new SourceRegistry(config, async () => ({ connect: async () => {}, close: async () => {}, read: async function* () {}, writer }));
  const journal = await OperationJournal.open(config.instance.journal!, config.instance.name);
  const operations = new Operations(registry, journal);
  const dispatcher = new Dispatcher(registry, () => {}, operations);
  const prepare = async () => {
    const result = await dispatcher.call('mysql_prepare_write', { sourceId: 'mysql', table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'secret-test-value' } });
    const data = JSON.parse(result.content[0].text); assert.ok(data.operationId); return data.operationId as string;
  };
  return { dir, registry, operations, dispatcher, prepare, cleanup: async () => { await operations.stop(); await rm(dir, { recursive: true, force: true }); } };
}

const batchArgs = { sourceId: 'mysql', table: 'items', items: [1, 2, 3].map(id => ({
  action: 'update', key: { tenant: 1, id }, expectedVersion: 0, values: { name: 'batch-private-' + id },
})) };

for (const outcome of ['unknown', 'throw', 'rejected'] as const) {
  test('batch outcome precedes worker teardown: ' + outcome, { timeout: 10000 }, async () => {
    let entering!: () => void, release!: () => void;
    const closing = new Promise<void>(resolve => { entering = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let sent = false;
    const f = await fixture({
      preview: async () => ({ fingerprint: 'same', condition: 'match' }),
      beginBatch: () => async () => { if (sent) { entering(); await gate; } },
      write: async (_plan, _fp, _signal, hooks) => {
        hooks.sent(); sent = true;
        if (outcome === 'throw') throw new Error('lost reply');
        return outcome === 'unknown' ? { state: 'unknown_outcome', code: 'WRITE_OUTCOME_UNKNOWN' } :
          { state: 'failed', code: 'WRITE_REJECTED' };
      },
    }, 5000);
    try {
      const { operationId } = JSON.parse((await f.dispatcher.call('mysql_prepare_write', batchArgs)).content[0].text);
      const controller = new AbortController();
      const pending = f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId }, controller.signal);
      await closing;
      assert.equal(f.registry.globalLimiter.snapshot().active, 1);
      if (outcome !== 'rejected') assert.deepEqual(f.operations.blockedSources(), ['mysql']);
      controller.abort();
      const result = JSON.parse((await pending).content[0].text);
      assert.equal(result.state, outcome === 'rejected' ? 'failed' : 'unknown_outcome');
      assert.equal(result.code, outcome === 'rejected' ? 'WRITE_REJECTED' : 'WRITE_OUTCOME_UNKNOWN');
      assert.equal(result.completed, 0);
    } finally { release(); await f.cleanup(); }
  });
}

test('every update and delete requires its own full conditions for both single and batch calls', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-conditions-'));
  const writes = { actions: ['insert', 'update', 'delete'], approvalMode: 'full_access' };
  const source = { username: 'writer', host: '127.0.0.1', passwordRef: 'env:UNUSED', tls: { mode: 'disabled' }, writes };
  const config = parseV2Config({ version: 4, instance: { name: 'conditions', environment: 'test', journal: { directory } },
    sources: [
      { ...source, engine: 'mysql', id: 'sql', database: 'sales' },
      { ...source, engine: 'postgres', id: 'pg', database: 'sales', writes: { ...writes, tables: ['public.items'] } },
      { engine: 'mongodb', id: 'docs', database: 'sales', tls: source.tls, connectionStringRef: 'env:UNUSED', writes },
      { ...source, engine: 'redis', id: 'cache' },
      { ...source, engine: 'elasticsearch', id: 'es' },
    ] });
  let connections = 0;
  const registry = new SourceRegistry(config, async () => { connections++; throw new Error('Unexpected connection'); });
  const ops = new Operations(registry, await OperationJournal.open(config.instance.journal!, 'conditions'));
  t.after(async () => { await ops.stop(); await rm(directory, { recursive: true, force: true }); });
  const app = new Dispatcher(registry, undefined, ops);
  const cases: [string, object, Record<string, unknown>][] = [
    ['mysql_prepare_write', { sourceId: 'sql', table: 'items' }, { key: { id: 1 }, expectedVersion: 0 }],
    ['sql_prepare_write', { sourceId: 'pg', table: 'items' }, { key: { id: 1 }, expectedVersion: 0 }],
    ['mongodb_prepare_write', { sourceId: 'docs', collection: 'items' }, { key: { _id: 'id' }, expectedVersion: 0 }],
    ['redis_prepare_write', { sourceId: 'cache' }, { key: 'key', expectedValue: 'old', expectedTtl: { mode: 'persistent' } }],
    ['es_prepare_write', { sourceId: 'es', index: 'items' }, { id: 'doc', ifSeqNo: 0, ifPrimaryTerm: 1 }],
  ];
  for (const [tool, scope, conditions] of cases) {
    const change = tool === 'redis_prepare_write' ? { action: 'replace', value: 'new', ttl: { mode: 'keep' } } :
      { action: 'update', values: { label: 'new' } };
    for (const action of [change, { action: 'delete' }]) {
      for (const field of Object.keys(conditions)) {
        const item = { ...action, ...conditions };
        const bad = { ...item, [field]: undefined };
        for (const payload of [bad, { items: [item, bad] }]) {
          const result = JSON.parse((await app.call(tool, { ...scope, ...payload })).content[0].text);
          assert.equal(result.error?.code, 'INVALID_ARGUMENT', tool + ' ' + field + ' ' + JSON.stringify(result));
        }
      }
    }
  }
  assert.equal(connections, 0);
});

test('batch preview validates all conditions and grants before I/O, then shares one exact approval and journal entry', async t => {
  let previews = 0, approvals = 0, writes = 0;
  const f = await fixture({
    preview: async plan => {
      previews++;
      assert.ok(plan.engine === 'mysql');
      return { condition: 'match', fingerprint: String(plan.key.id), mysqlStatement: {
        sql: 'UPDATE items SET name=? WHERE tenant=? AND id=? AND version=?', params: [plan.values?.name, 1, plan.key.id, 0],
      } };
    },
    write: async (plan, fingerprint, _signal, hooks) => {
      assert.ok(plan.engine === 'mysql');
      assert.equal(fingerprint, String(plan.key.id));
      hooks.sent(); writes++;
      return { state: 'success', directAffected: writes === 2 ? 0 : 1, effect: writes === 2 ? 'no_change' : 'updated' };
    },
  }, 1000, { maxPrepared: 1, maxOperations: 1 }, true);
  t.after(f.cleanup);
  const call = async (args: unknown) => JSON.parse((await f.dispatcher.call('mysql_prepare_write', args)).content[0].text);
  const row = batchArgs.items[0];
  for (const invalid of [{ key: {} }, { key: { id: null } }, { key: undefined }, { expectedVersion: undefined },
    { table: 'hidden' }, { sourceId: 'other' }, { values: { version: 2 } }, { action: 'delete', values: undefined }]) {
    assert.ok((await call({ ...batchArgs, items: [row, { ...row, ...invalid }] })).error);
  }
  for (const bad of [{ ...batchArgs, ...row }, { ...batchArgs, items: [] }, { ...batchArgs, items: Array(101).fill(row) }]) {
    assert.equal((await call(bad)).error.code, 'INVALID_ARGUMENT');
  }
  assert.equal(previews, 0);
  assert.equal(f.registry.connectionStatus().reserved, 0);
  const preview = await call(batchArgs);
  assert.equal(preview.directTargets, 3);
  assert.equal(previews, 3);
  const args = { sourceId: 'mysql', operationId: preview.operationId };
  const commit = async () => JSON.parse((await f.dispatcher.call('commit_write', args, undefined, async message => {
    approvals++;
    assert.ok(message.split('\n').length <= 8 + batchArgs.items.length, 'Batch lines: ' + message.split('\n').length);
    const approval = JSON.parse(message.slice(message.indexOf('\n') + 1));
    assert.deepEqual(approval.items.map((item: { params: unknown[] }) => item.params),
      batchArgs.items.map(item => [item.values.name, 1, item.key.id, 0]));
    return 'accept';
  })).content[0].text);
  const [a, b] = await Promise.all([commit(), commit()]);
  assert.deepEqual(a, b);
  assert.equal(a.state, 'success');
  assert.deepEqual([a.batchSize, a.completed, a.directAffected, approvals, writes], [3, 3, 2, 1, 3]);
  assert.deepEqual(await commit(), a);
  assert.doesNotMatch(await readFile(path.join(f.dir, 'operations.json'), 'utf8'), /batch-private|UPDATE items/);
});

test('long batch reviews identify every change, use one deadline and require final approval before DML', async t => {
  let writes = 0;
  const f = await fixture({
    preview: async () => ({ condition: 'match', fingerprint: 'ok', mysqlStatement: { sql: 'UPDATE items SET name=?', params: ['private'] } }),
    write: async () => { writes++; return { state: 'success' }; },
  }, 5000, undefined, true);
  t.after(f.cleanup);
  const items = Array.from({ length: 100 }, (_, id) => ({ ...batchArgs.items[0], key: { tenant: 1, id } }));
  const { operationId } = JSON.parse((await f.dispatcher.call('mysql_prepare_write', { ...batchArgs, items })).content[0].text);
  const pages: string[] = [];
  const deadlines = new Set<AbortSignal>();
  const args = { sourceId: 'mysql', operationId };
  const commit = () => f.dispatcher.call('commit_write', args, undefined, async (message, signal, _timeout, kind) => {
    assert.equal(writes, 0);
    deadlines.add(signal);
    pages.push(message);
    return kind === 'write_review' ? 'accept' : 'decline';
  });
  const [reply, duplicate] = await Promise.all([commit(), commit()]);
  assert.deepEqual(reply, duplicate);
  assert.ok(pages.length > 1 && pages.length <= 10);
  assert.equal(deadlines.size, 1);
  for (const page of pages) {
    assert.match(page, /100 项.*更新 100/);
    assert.match(page, /不会回滚/);
    assert.match(page, /"version" = 0（有变更时 \+1）/);
    assert.match(page, /主键 → 写入值/);
    assert.ok(page.includes(operationId) && page.includes('items'));
    assert.ok(page.split('\n').length <= 21);
  }
  assert.match(pages[0], /尚未批准/);
  assert.match(pages.at(-1)!, /批准全部/);
  const text = pages.join('\n');
  for (const item of items) {
    assert.ok(text.includes(JSON.stringify(item.key)));
    assert.ok(text.includes(JSON.stringify(item.values)));
  }
  assert.equal(JSON.parse(reply.content[0].text).code, 'APPROVAL_DENIED');
  assert.equal(writes, 0);
});

test('mixed versions and actions stay attached to the right document on compact write pages', () => {
  const base = { engine: 'mongodb', tool: 'mongodb_prepare_write', target: 'reports', sourceId: 'docs',
    database: 'sales', versionColumn: 'revision' } as const;
  const plans = Array.from({ length: 20 }, (_, i) => ({
    ...base, key: { _id: 'order-' + i }, expectedVersion: i,
    ...(i % 2 ? { action: 'delete' as const } : { action: 'update' as const, values: { total: i * 10 } }),
  }));
  const pages = writeApprovalPages('op', plans, plans, true);
  const entries = pages.join('\n').split(/#\d+ /).slice(1);
  assert.equal(entries.length, plans.length);
  for (const [i, entry] of entries.entries()) {
    assert.ok(entry.startsWith(i % 2 ? '删除' : '更新'));
    assert.ok(entry.includes(JSON.stringify(plans[i].key)));
    assert.ok(entry.includes('"revision" = ' + i));
    if (i % 2 === 0) assert.ok(entry.includes(JSON.stringify({ total: i * 10 })));
  }
});

test('write pages retain Redis conditions, distinct keys, full index names and Elasticsearch concurrency tokens', () => {
  const redis = { engine: 'redis', tool: 'redis_prepare_write', sourceId: 'cache', database: 0,
    action: 'delete', expectedValue: 'previous', expectedTtl: { mode: 'persistent' } } as const;
  const batch = (prefix: string) => {
    const plans = Array.from({ length: 100 }, (_, i) => ({ ...redis, target: prefix + i }));
    return writeApprovalPages('op', plans, plans, true).join('\n');
  };
  const orders = batch('orders:');
  assert.notEqual(orders, batch('draft:'));
  for (let i = 0; i < 100; i++) assert.ok(orders.includes('"orders:' + i + '"'));
  const replace = { ...redis, action: 'replace', target: '订单'.repeat(100) + '末尾',
    expectedTtl: { mode: 'expiring', minMs: 50, maxMs: 500 }, value: 'new\n#2\u202e', ttl: { mode: 'expire', seconds: 60 } } as const;
  const elastic = { engine: 'elasticsearch', sourceId: 'search', tool: 'es_prepare_write', target: 'a'.repeat(120) + 'tail',
    id: 'doc1', action: 'update', ifSeqNo: 0, ifPrimaryTerm: 3, values: { title: 'changed' } } as const;
  for (const change of [replace, elastic]) {
    const pages = writeApprovalPages('op', [change], [change], false);
    for (const line of pages.join('\n').split('\n')) assert.ok(line.replace(/[^\x00-\x7f]/g, 'xx').length <= 60);
    const text = pages.join('\n').replaceAll('\n  ↳ ', '');
    assert.ok(text.includes(change.target));
    if (change.engine === 'redis') {
      assert.ok(text.includes('旧值 "previous"') && text.includes(JSON.stringify(change.expectedTtl)));
      assert.ok(text.includes('新值 "new\\n#2\\u202e"') && text.includes(JSON.stringify(change.ttl)));
    } else {
      assert.ok(text.includes('ID "doc1"') && text.includes('ifSeqNo 0 · ifPrimaryTerm 3'));
      assert.ok(text.includes(JSON.stringify(change.values)));
    }
  }
});

test('a later review page cannot use a read grant, extend expiry or commit after cancellation', async t => {
  const f = await fixture({
    preview: async () => ({ condition: 'match', fingerprint: 'ok', mysqlStatement: { sql: 'UPDATE items SET name=?', params: ['private'] } }),
    write: async () => assert.fail('unexpected write'),
  }, 5000, { maxPrepared: 10, maxOperations: 100, previewTtlMs: 1000 }, true);
  t.after(f.cleanup);
  const items = Array.from({ length: 16 }, (_, id) => ({ ...batchArgs.items[0], key: { tenant: 1, id } }));
  for (const [decision, code] of [['accept_session', 'APPROVAL_DENIED'], ['cancel', 'REQUEST_CANCELLED'], ['accept', 'PREVIEW_EXPIRED']] as const) {
    const { operationId } = JSON.parse((await f.dispatcher.call('mysql_prepare_write', { ...batchArgs, items })).content[0].text);
    let pages = 0;
    const result = await f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId }, undefined, async () => {
      if (++pages === 1) return 'accept';
      if (decision === 'accept') await new Promise(resolve => setTimeout(resolve, 1050));
      return decision;
    });
    assert.equal(pages, 2);
    assert.equal(JSON.parse(result.content[0].text).code, code);
    assert.equal(f.operations.status('mysql', operationId).state, 'not_started');
  }
});

test('a batch stops at the first conflict and remembers exactly the confirmed prefix on restart', async t => {
  let writes = 0;
  const f = await fixture({
    preview: async () => ({ condition: 'match', fingerprint: 'ok' }),
    write: async (_plan, _fp, _signal, hooks) => {
      hooks.sent();
      if (++writes === 1) return { state: 'success', directAffected: 1 };
      return { state: 'failed', code: 'VERSION_CONFLICT', directAffected: 0 };
    },
  });
  t.after(f.cleanup);
  const preview = JSON.parse((await f.dispatcher.call('mysql_prepare_write', batchArgs)).content[0].text);
  const args = { sourceId: 'mysql', operationId: preview.operationId };
  const commit = async () => JSON.parse((await f.dispatcher.call('commit_write', args)).content[0].text);
  const result = await commit();
  assert.deepEqual([result.state, result.code, result.completed, result.directAffected], ['failed', 'VERSION_CONFLICT', 1, 1]);
  assert.deepEqual(await commit(), result);
  assert.equal(writes, 2);
  await f.operations.stop();
  const restored = await OperationJournal.open(f.operations.journal.options, 'writer');
  try { assert.deepEqual(restored.get(args.operationId), result); } finally { await restored.close(); }
});

test('batch checkpoint failure preserves confirmed progress and sends no later item', { timeout: 10000 }, async () => {
  let sent = 0;
  const f = await fixture({
    preview: async () => ({ condition: 'match', fingerprint: 'ok' }),
    write: async (_plan, _fp, _signal, hooks) => {
      hooks.sent(); sent++;
      return { state: 'success', directAffected: 1 };
    },
  }, 5000);
  const preview = JSON.parse((await f.dispatcher.call('mysql_prepare_write', batchArgs)).content[0].text);
  const args = { sourceId: 'mysql', operationId: preview.operationId };
  const checkpoint = pauseSnapshot(f.operations.journal, 1, true, 'persistProgress');
  try {
    const commit = f.dispatcher.call('commit_write', args);
    await checkpoint.saving;
    assert.equal(sent, 1);
    checkpoint.resume();
    const result = JSON.parse((await commit).content[0].text);
    assert.deepEqual([result.state, result.code, result.completed, result.directAffected, result.journalDegraded],
      ['failed', 'JOURNAL_UNAVAILABLE', 1, 1, true]);
    assert.deepEqual(JSON.parse((await f.dispatcher.call('operation_status', args)).content[0].text), result);
    assert.equal(sent, 1);
  } finally { checkpoint.resume(); await f.cleanup(); }
});

test('SQLite checkpoints preserve no-change counts, recover torn final writes and reject corruption', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-append-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = parseV2Config(configuration(directory)).instance.journal!;
  const j = await OperationJournal.open(options, 'writer');
  const { operationId: id } = await j.prepare('edit', 'mysql_prepare_write', undefined, undefined, 4);
  const filename = path.join(directory, 'write-v2-' + id + '.json');
  await j.pending(id);
  await j.progress(id, 1, 1, 'append');
  await j.progress(id, 2, 1, 'append');
  const prefix = await readFile(filename, 'utf8');
  await j.progress(id, 3, 2, 'append');
  await j.close();
  const full = await readFile(filename, 'utf8');
  assert.ok(full.startsWith(prefix + '\n'));
  for (const invalid of [full.replace(',1,1]', ',1,0]'), full + '\n[invalid]']) {
    await writeFile(filename, invalid);
    await assert.rejects(OperationJournal.open(options, 'writer'), { code: 'JOURNAL_UNAVAILABLE' });
    assert.equal(await readFile(filename, 'utf8'), invalid);
  }
  for (const [bytes, count, changed] of [[full.slice(0, -8), 2, 1], [full, 3, 2]] as const) {
    await writeFile(filename, bytes);
    const recovered = await OperationJournal.open(options, 'writer');
    try {
      const record = recovered.get(id)!;
      assert.deepEqual([record.state, record.completed, record.directAffected], ['unknown_outcome', count, changed]);
      assert.ok(recovered.hasUnknown('edit'));
      await assert.rejects(recovered.pending(id), { code: 'PREVIEW_EXPIRED' });
      assert.deepEqual(JSON.parse(await readFile(filename, 'utf8')).record, record);
    } finally { await recovered.close(); }
  }
});

test('SQLite fails closed if the progress file changes before the next append', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-append-loss-'));
  const j = await OperationJournal.open(parseV2Config(configuration(directory)).instance.journal!, 'writer');
  t.after(async () => { await j.close(); await rm(directory, { recursive: true, force: true }); });
  const { operationId: id } = await j.prepare('edit', 'mysql_prepare_write', undefined, undefined, 3);
  await j.pending(id);
  await j.progress(id, 1, 1, 'append');
  const filename = path.join(directory, 'write-v2-' + id + '.json');
  await writeFile(filename, 'changed');
  await assert.rejects(j.progress(id, 2, 2, 'append'), { code: 'JOURNAL_UNAVAILABLE' });
  assert.equal(j.healthy(), false);
  assert.equal(j.get(id)?.completed, 1);
  assert.equal(await readFile(filename, 'utf8'), 'changed');
});

test('a pending batch recovered from disk only reports its confirmed prefix and blocks replay', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-batch-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = parseV2Config(configuration(dir)).instance.journal!;
  const journal = await OperationJournal.open(options, 'writer');
  const { operationId } = await journal.prepare('mysql', 'mysql_prepare_write', undefined, undefined, 4);
  await journal.pending(operationId);
  await journal.progress(operationId, 1, 1);
  await journal.progress(operationId, 2, 2);
  await journal.close();
  const recovered = await OperationJournal.open(options, 'writer');
  try {
    const status = recovered.get(operationId)!;
    assert.deepEqual([status.state, status.batchSize, status.completed, status.directAffected], ['unknown_outcome', 4, 2, 2]);
    assert.ok(recovered.hasUnknown('mysql'));
    await assert.rejects(recovered.pending(operationId), { code: 'PREVIEW_EXPIRED' });
  } finally { await recovered.close(); }
});

test('one approval precedes the first write and concurrent commits share the result', { timeout: 5000 }, async () => {
  let writes = 0, prompts = 0;
  const statement = { sql: 'UPDATE `items` SET `name` = ? WHERE `tenant` = ? AND `id` = ?', params: ['secret-test-value', 1, 2] };
  const f = await fixture({
    preview: async () => ({ fingerprint: 'checked', condition: 'match', mysqlStatement: statement }),
    write: async (_plan, _fingerprint, _signal, hooks) => {
      hooks.sent(); writes++; return { state: 'success', directAffected: 1 };
    },
  }, 100, undefined, true);
  let answer!: (decision: 'accept') => void, prompted!: () => void;
  const decision = new Promise<'accept'>(resolve => { answer = resolve; });
  const ready = new Promise<void>(resolve => { prompted = resolve; });
  try {
    const operationId = await f.prepare();
    const args = { sourceId: 'mysql', operationId };
    const first = f.dispatcher.call('commit_write', args, undefined, async message => {
      prompts++;
      assert.deepEqual(JSON.parse(message.slice(message.indexOf('\n') + 1)), {
        operationId, sourceId: 'mysql', engine: 'mysql', database: 'test', table: 'items', action: 'update', ...statement,
      });
      prompted(); return decision;
    });
    const duplicate = f.dispatcher.call('commit_write', args, undefined, async () => { prompts++; return 'decline'; });
    await ready;
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(f.operations.status('mysql', operationId).state, 'prepared');
    assert.equal(writes, 0);
    answer('accept');
    for (const result of await Promise.all([first, duplicate])) assert.equal(JSON.parse(result.content[0].text).state, 'success');
    assert.equal(prompts, 1);
    assert.equal(writes, 1);
    assert.doesNotMatch(await readFile(path.join(f.dir, 'operations.json'), 'utf8'), /secret-test-value/);
  } finally { answer('accept'); await f.cleanup(); }
});

test('default approval rejects absent, denied, cancelled, and expired confirmation before DML', { timeout: 5000 }, async () => {
  const f = await fixture({
    preview: async () => ({ fingerprint: 'checked', condition: 'match', mysqlStatement: { sql: 'UPDATE ...', params: [] } }),
    write: async () => assert.fail('write reached the adapter without approval'),
  }, 1000, { maxPrepared: 10, maxOperations: 100, previewTtlMs: 1000 }, true);
  try {
    for (const [decision, expected] of [
      [undefined, 'APPROVAL_UNAVAILABLE'], ['decline', 'APPROVAL_DENIED'], ['cancel', 'REQUEST_CANCELLED'],
    ] as const) {
      const operationId = await f.prepare();
      const args = { sourceId: 'mysql', operationId };
      const result = await f.dispatcher.call('commit_write', args, undefined, decision ? async () => decision : undefined);
      assert.equal(JSON.parse(result.content[0].text).code, expected);
      assert.equal(f.operations.status('mysql', operationId).state, 'not_started');
      assert.deepEqual(await f.dispatcher.call('commit_write', args, undefined, async () => 'accept'), result);
    }
    const operationId = await f.prepare();
    const late = await f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId }, undefined, async () => {
      await new Promise(resolve => setTimeout(resolve, 1100));
      return 'accept';
    });
    assert.equal(JSON.parse(late.content[0].text).code, 'PREVIEW_EXPIRED');
    assert.equal(f.operations.status('mysql', operationId).state, 'not_started');
  } finally { await f.cleanup(); }
});

function pauseSnapshot(journal: OperationJournal, skip = 0, fail = false, method: 'persist' | 'persistProgress' = 'persist') {
  const storage = journal as unknown as Record<typeof method, (...args: unknown[]) => Promise<void>>;
  const persist = storage[method];
  let started!: () => void, resume!: () => void;
  const saving = new Promise<void>(resolve => { started = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  storage[method] = async function (...args) {
    if (skip-- === 0) {
      storage[method] = persist;
      started(); await paused;
      if (fail) throw new Error('simulated snapshot failure');
    }
    return persist.apply(this, args);
  };
  return { saving, resume };
}

test('cancelled write preview discards its unissued operation even during journal persistence', { timeout: 10000 }, async () => {
  const f = await fixture({ preview: async () => ({ fingerprint: 'fixed', condition: 'match' }),
    write: async () => { throw new Error('No write is expected'); } }, 5000, { maxPrepared: 1, maxOperations: 1 });
  const save = pauseSnapshot(f.operations.journal);
  try {
    const controller = new AbortController();
    const preview = f.dispatcher.call('mysql_prepare_write', {
      sourceId: 'mysql', table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'next' },
    }, controller.signal);
    await save.saving;
    controller.abort();
    save.resume();
    const result = await preview;
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.code, 'REQUEST_CANCELLED');
    assert.deepEqual(JSON.parse(await readFile(path.join(f.dir, 'operations.json'), 'utf8')).records, []);
    await f.prepare();
  } finally { save.resume(); await f.cleanup(); }
});

test('cancelled preview cleanup removes an unissued reservation already expired by another prepare', { timeout: 10000 }, async t => {
  let previews = 0, nextPreviewed = () => {};
  const nextPreview = new Promise<void>(resolve => { nextPreviewed = resolve; });
  const f = await fixture({
    preview: async () => {
      if (++previews === 2) nextPreviewed();
      return { fingerprint: 'fixed', condition: 'match' };
    },
    write: async () => { throw new Error('No write is expected'); },
  }, 5000, { maxPrepared: 2, maxOperations: 2, previewTtlMs: 1000 });
  const save = pauseSnapshot(f.operations.journal);
  try {
    const controller = new AbortController();
    const abandoned = f.dispatcher.call('mysql_prepare_write', {
      sourceId: 'mysql', table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'abandoned' },
    }, controller.signal);
    await save.saving;
    const afterExpiry = Date.now() + 1001;
    t.mock.method(Date, 'now', () => afterExpiry);
    const fresh = f.prepare();
    await nextPreview;
    await new Promise<void>(resolve => setImmediate(resolve));
    controller.abort();
    save.resume();
    const result = await abandoned;
    assert.equal(JSON.parse(result.content[0].text).error.code, 'REQUEST_CANCELLED');
    const records = JSON.parse(await readFile(path.join(f.dir, 'operations.json'), 'utf8')).records;
    assert.deepEqual(records.map((r: { operationId: string }) => r.operationId), [await fresh]);
    await f.prepare();
  } finally { save.resume(); await f.cleanup(); }
});

for (const fail of [false, true]) test('status and duplicate commit wait for durable confirmation' + (fail ? ' when final persistence fails' : ''),
  { timeout: 10000 }, async () => {
    const f = await fixture({ preview: async () => ({ fingerprint: 'fixed', condition: 'match' }),
      write: async (_plan, _fingerprint, _signal, hooks) => { hooks.sent(); return { state: 'success', directAffected: 1 }; } }, 5000);
    let resume = () => {};
    try {
      const operationId = await f.prepare(), args = { sourceId: 'mysql', operationId };
      const finalSave = pauseSnapshot(f.operations.journal, 1, fail); resume = finalSave.resume;
      const committed = f.dispatcher.call('commit_write', args);
      await finalSave.saving;
      const status = JSON.parse((await f.dispatcher.call('operation_status', args)).content[0].text);
      assert.equal(status.state, 'pending'); assert.equal(status.journalDegraded, undefined);
      let replied = false;
      const duplicate = f.dispatcher.call('commit_write', args).then(result => { replied = true; return result; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(replied, false);

      resume();
      for (const result of await Promise.all([committed, duplicate, committed.then(() => f.dispatcher.call('operation_status', args))])) {
        const outcome = JSON.parse(result.content[0].text);
        assert.equal(outcome.state, 'success'); assert.equal(outcome.directAffected, 1);
        assert.equal(outcome.journalDegraded, fail ? true : undefined);
      }
      assert.equal(f.operations.journal.get(operationId)?.state, fail ? 'pending' : 'success');
      const diskState = JSON.parse(await readFile(path.join(f.dir, 'operations.json'), 'utf8')).records[0].state;
      assert.equal(diskState, fail ? 'pending' : 'success');
    } finally { resume(); await f.cleanup(); }
  });

test('concurrent commits execute once; uncertainty blocks while saving and late success must be durable', { timeout: 10000 }, async () => {
  let writes = 0, complete: (result: WriteOutcome) => void = () => {};
  let entered: () => void = () => {};
  const sent = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture({ preview: async () => ({ fingerprint: 'fixed', condition: 'match' }),
    write: async (_plan, _fp, _signal, hooks) => { writes++; hooks.sent(); entered(); return new Promise(resolve => { complete = resolve; }); } }, 5000);
  let resume = () => {};
  try {
    const id = await f.prepare();
    assert.equal((await f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId: id, values: { name: 'tamper' } })).isError, true);
    const controller = new AbortController();
    const calls = Promise.all([1, 2].map(() => f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId: id }, controller.signal)));
    await sent;
    const unknownSave = pauseSnapshot(f.operations.journal); resume = unknownSave.resume;
    controller.abort(); await unknownSave.saving;
    assert.equal(f.operations.status('mysql', id).state, 'pending');
    assert.deepEqual(f.operations.blockedSources(), ['mysql']);
    resume();
    const results = await calls;
    assert.equal(writes, 1);
    assert.equal(JSON.parse(results[0].content[0].text).state, 'unknown_outcome');
    assert.equal(f.registry.globalLimiter.snapshot().active, 1);
    const denied = await f.dispatcher.call('mysql_prepare_write', { sourceId: 'mysql', table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'new-attempt' } });
    assert.equal(JSON.parse(denied.content[0].text).error.code, 'WRITE_OUTCOME_UNKNOWN');
    const confirmationSave = pauseSnapshot(f.operations.journal); resume = confirmationSave.resume;
    complete({ state: 'success', directAffected: 1, version: 1 });
    await confirmationSave.saving;
    assert.equal(f.operations.status('mysql', id).state, 'unknown_outcome');
    assert.deepEqual(f.operations.blockedSources(), ['mysql']);
    resume();
    const deadline = Date.now() + 1000;
    while (f.operations.status('mysql', id).state !== 'success' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.operations.status('mysql', id).state, 'success');
    assert.equal(f.operations.status('mysql', id).code, undefined);
    assert.deepEqual(f.operations.blockedSources(), []);
    assert.equal(JSON.parse((await f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId: id })).content[0].text).state, 'success');
    assert.equal(writes, 1);
    assert.ok(!(await readFile(path.join(f.dir, 'operations.json'), 'utf8')).includes('secret-test-value'));
  } finally { resume(); complete({ state: 'success' }); await f.cleanup(); }
});

test('cancelled application queue never submits a delayed write', { timeout: 10000 }, async t => {
  // A slow journal sync can otherwise expire the preview or pending record
  // before the commit ever queues. Advance the deadline only once it queues.
  const realTimeout = setTimeout;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let writes = 0, release: () => void = () => {};
  const f = await fixture({ preview: async () => ({ fingerprint: 'fixed', condition: 'match' }), write: async () => { writes++; return { state: 'success' }; } }, 30);
  try {
    const id = await f.prepare();
    const blocked = f.registry.globalLimiter.run(() => new Promise<void>(resolve => { release = resolve; }));
    const commit = f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId: id });
    const deadline = Date.now() + 3000;
    while (!f.registry.globalLimiter.snapshot().queued && Date.now() < deadline) await new Promise(resolve => realTimeout(resolve, 5));
    t.mock.timers.tick(29);
    assert.equal(f.registry.globalLimiter.snapshot().queued, 1);
    t.mock.timers.tick(1);
    const result = JSON.parse((await commit).content[0].text);
    assert.equal(result.state, 'not_started');
    assert.equal(result.code, 'REQUEST_CANCELLED');
    assert.equal(f.registry.globalLimiter.snapshot().queued, 0);
    assert.equal(f.registry.get('mysql').limiter.snapshot().queued, 0);
    release(); await blocked; await new Promise(resolve => realTimeout(resolve, 10)); assert.equal(writes, 0);
  } finally { release(); await f.cleanup(); }
});

test('journal failure before submission prevents writes; after confirmed success reports degradation and closes new writes', async () => {
  for (const after of [false, true]) {
    let writes = 0;
    const f = await fixture({ preview: async () => ({ fingerprint: 'fixed', condition: 'match' }), write: async (_p, _fp, _s, hooks) => {
      writes++; hooks.sent(); if (after) await rename(f.dir, f.dir + '-offline'); return { state: 'success', directAffected: 1 };
    } });
    let moved = false;
    try {
      const id = await f.prepare();
      if (!after) { await rename(f.dir, f.dir + '-offline'); moved = true; }
      const data = JSON.parse((await f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId: id })).content[0].text);
      if (after) { moved = true; assert.equal(data.state, 'success'); assert.equal(data.journalDegraded, true); }
      assert.equal(writes, after ? 1 : 0); assert.equal(f.operations.journal.healthy(), false);
      assert.equal((await f.dispatcher.call('mysql_prepare_write', { sourceId: 'mysql', table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 1, values: { name: 'next' } })).isError, true);
    } finally { if (moved) await rename(f.dir + '-offline', f.dir); await f.cleanup(); }
  }
});

for (const beforeSend of [false, true]) test('journal degradation prevents a pending source from sending a write ' +
  (beforeSend ? 'after driver setup' : 'after waiting in the queue'), { timeout: 10000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-queued-journal-'));
  const input = configuration(dir, 'test', 'full_access');
  Object.assign(input.instance, { budgets: { maxConcurrent: 4 } });
  Object.assign(input.sources[0], { budgets: { queryTimeoutMs: 5000, queueTimeoutMs: 5000, maxConcurrent: 1 } });
  input.sources.push({ ...structuredClone(input.sources[0]), id: 'other' });
  const config = parseV2Config(input);
  const writes: string[] = [];
  let confirm: (outcome: WriteOutcome) => void = () => {}, entered: () => void = () => {};
  const sent = new Promise<void>(resolve => { entered = resolve; });
  let releaseBeforeSend: () => void = () => {}, enteredBeforeSend: () => void = () => {};
  const awaitingSend = new Promise<void>(resolve => { enteredBeforeSend = resolve; });
  const driverSetup = new Promise<void>(resolve => { releaseBeforeSend = resolve; });
  const registry = new SourceRegistry(config, async () => ({
    connect: async () => {}, close: async () => {}, read: async function* () {},
    writer: { preview: async () => ({ fingerprint: 'fixed', condition: 'match' }),
      write: async (plan, _fingerprint, _signal, hooks) => {
        if (beforeSend && plan.sourceId === 'other') { enteredBeforeSend(); await driverSetup; }
        hooks.sent(); writes.push(plan.sourceId);
        if (plan.sourceId === 'mysql') { entered(); return new Promise(resolve => { confirm = resolve; }); }
        return { state: 'success', directAffected: 1 };
      } },
  }));
  const journal = await OperationJournal.open(config.instance.journal!, config.instance.name);
  const operations = new Operations(registry, journal), dispatcher = new Dispatcher(registry, () => {}, operations);
  let unblock: () => void = () => {}, blocking: Promise<void> | undefined, moved = false;
  const commits: Array<Promise<unknown>> = [];
  try {
    const prepare = async (sourceId: string) => JSON.parse((await dispatcher.call('mysql_prepare_write', {
      sourceId, table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'next' },
    })).content[0].text).operationId as string;
    const firstId = await prepare('mysql'), secondId = await prepare('other');
    if (!beforeSend) {
      let blocked: () => void = () => {};
      const occupied = new Promise<void>(resolve => { blocked = resolve; });
      blocking = registry.get('other').limiter.run(() => new Promise<void>(resolve => { unblock = resolve; blocked(); }));
      await occupied;
    }
    const first = dispatcher.call('commit_write', { sourceId: 'mysql', operationId: firstId }); commits.push(first);
    await sent;
    const second = dispatcher.call('commit_write', { sourceId: 'other', operationId: secondId }); commits.push(second);
    if (beforeSend) await awaitingSend;
    else {
      const deadline = Date.now() + 3000;
      while (!registry.get('other').limiter.snapshot().queued && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(registry.get('other').limiter.snapshot().queued, 1);
    }
    assert.equal(journal.get(secondId)?.state, 'pending');
    await rename(dir, dir + '-offline'); moved = true;
    confirm({ state: 'success', directAffected: 1 });
    const result = JSON.parse((await first).content[0].text);
    assert.equal(result.state, 'success'); assert.equal(result.journalDegraded, true); assert.equal(journal.healthy(), false);
    releaseBeforeSend(); unblock(); await blocking;
    const refused = JSON.parse((await second).content[0].text);
    assert.equal(refused.state, 'not_started'); assert.equal(refused.code, 'JOURNAL_UNAVAILABLE'); assert.equal(refused.journalDegraded, true);
    assert.deepEqual(writes, ['mysql']);
  } finally {
    confirm({ state: 'success', directAffected: 1 }); releaseBeforeSend(); unblock();
    await Promise.allSettled(commits); await blocking;
    if (moved) await rename(dir + '-offline', dir);
    await operations.stop(); await rm(dir, { recursive: true, force: true });
  }
});

test('corrupt journal is never silently reset', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-corrupt-'));
  try {
    await writeFile(path.join(dir, 'operations.json'), '{partial', { mode: 0o600 });
    await assert.rejects(OperationJournal.open({ directory: dir, maxOperations: 10, retentionDays: 7, previewTtlMs: 1000, maxPrepared: 2 }, 'writer'));
    assert.equal(await readFile(path.join(dir, 'operations.json'), 'utf8'), '{partial');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('late confirmation after journal degradation remains truthful in status and duplicate commit', async () => {
  let complete: (result: WriteOutcome) => void = () => {}, entered: () => void = () => {};
  const sent = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture({ preview: async () => ({ fingerprint: 'fixed', condition: 'match' }),
    write: async (_p, _fp, _s, hooks) => { hooks.sent(); entered(); return new Promise(resolve => { complete = resolve; }); } });
  let moved = false;
  try {
    const id = await f.prepare(), controller = new AbortController();
    const committed = f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId: id }, controller.signal);
    await sent; await rename(f.dir, f.dir + '-offline'); moved = true; controller.abort();
    const result = JSON.parse((await committed).content[0].text); assert.equal(result.state, 'unknown_outcome'); assert.equal(result.journalDegraded, true);
    complete({ state: 'success', directAffected: 1, version: 1 });
    const deadline = Date.now() + 1000;
    while (f.operations.status('mysql', id).state !== 'success' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    const status = f.operations.status('mysql', id); assert.equal(status.state, 'success'); assert.equal(status.code, undefined); assert.equal(status.journalDegraded, true);
    assert.equal(JSON.parse((await f.dispatcher.call('commit_write', { sourceId: 'mysql', operationId: id })).content[0].text).state, 'success');
  } finally { complete({ state: 'success' }); if (moved) await rename(f.dir + '-offline', f.dir); await f.cleanup(); }
});

test('a killed writer leaves a lock; explicit stopped-instance recovery keeps durable pending unknown', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-crash-'));
  const options = { directory: dir, maxOperations: 10, retentionDays: 7, previewTtlMs: 1000, maxPrepared: 2 };
  const script = `import {OperationJournal} from ${JSON.stringify(pathToFileURL(path.resolve('dist/runtime/journal.js')).href)};
    const journal = await OperationJournal.open(${JSON.stringify(options)}, 'crash');
    const record = await journal.prepare('mysql', 'mysql_prepare_write');
    await journal.pending(record.operationId); process.stdout.write(record.operationId + '\\n'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  try {
    let output = '';
    const id = await new Promise<string>((resolve, reject) => {
      child.stdout.on('data', chunk => { output += chunk; if (output.includes('\n')) resolve(output.trim()); });
      child.once('error', reject); child.once('exit', () => reject(new Error('Crash fixture exited before durable pending')));
    });
    child.kill('SIGKILL'); await exited;
    await assert.rejects(OperationJournal.open(options, 'crash'));
    // Test-only administrator recovery, after the exact child process is confirmed exited.
    await unlink(path.join(dir, 'writer.lock'));
    const recovered = await OperationJournal.open(options, 'crash');
    assert.equal(recovered.get(id)?.state, 'unknown_outcome'); await recovered.close();
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await rm(dir, { recursive: true, force: true }); }
});

test('MCP discovery declares mutually exclusive legacy row and batch forms', async () => {
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/sdk/validation/ajv-provider.js');
  const validator = new AjvJsonSchemaValidator();
  const sources = ['mysql', 'postgres', 'redis', 'mongodb', 'clickhouse', 'elasticsearch'].map(engine =>
    ({ id: engine, engine, writes: { actions: ['insert'] }, access: {} })) as ReturnType<typeof parseV2Config>['sources'];
  const tools = catalog(sources).filter(t => t.name.endsWith('_prepare_write'));
  assert.equal(tools.length, 6);
  for (const tool of tools) {
    const valid = validator.getValidator(tool.inputSchema);
    const sourceId = (tool.inputSchema.properties!.sourceId as { enum: string[] }).enum[0];
    const scope = { sourceId, ...(sourceId === 'redis' ? {} : sourceId === 'mongodb' ? { collection: 'items' } :
      sourceId === 'elasticsearch' ? { index: 'items' } : { table: 'items' }) };
    const row = sourceId === 'redis' ? { key: 'k', action: 'create', value: 'x', ttl: { mode: 'clear' } } :
      { action: 'insert', values: { name: 'x' }, ...(sourceId === 'clickhouse' ? {} :
        sourceId === 'elasticsearch' ? { id: 'a' } : { key: sourceId === 'mongodb' ? { _id: 1 } : { id: 1 } }) };
    assert.ok(valid({ ...scope, ...row }).valid, tool.name);
    assert.ok(valid({ ...scope, items: [row] }).valid, tool.name);
    assert.ok(!valid(scope).valid, tool.name);
    assert.ok(!valid({ ...scope, ...row, items: [row] }).valid, tool.name);
    assert.ok(!valid({ ...scope, items: [row], values: {} }).valid, tool.name);
  }
});

for (const batch of [false, true]) test('missing index cannot discard a blocked single write: batch=' + batch, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-lost-index-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = parseV2Config(configuration(directory)).instance.journal!;
  const j = await OperationJournal.open(options, 'writer');
  const { operationId } = await j.prepare('mysql', 'mysql_prepare_write');
  await j.pending(operationId);
  if (batch) await j.prepare('mysql', 'mysql_prepare_write', undefined, undefined, 2);
  await j.close();
  const file = path.join(directory, 'operations.json');
  if (batch) await unlink(path.join(directory, 'journal.initialized')); // Previous source build.
  await rename(file, file + '.offline');
  await assert.rejects(OperationJournal.open(options, 'writer'), { code: 'JOURNAL_UNAVAILABLE' });
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  await rename(file + '.offline', file);
  const restored = await OperationJournal.open(options, 'writer');
  try { assert.ok(restored.hasUnknown('mysql')); } finally { await restored.close(); }
});

for (const phase of ['index', 'detail']) test('failed preview publication frees the last slot: ' + phase, async t => {
  for (const tool of ['sql_prepare_write', 'clickhouse_prepare_write']) for (const size of [undefined, 2]) {
    const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-unpublished-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const options = { ...parseV2Config(configuration(directory)).instance.journal!, maxOperations: 1 };
    const j = await OperationJournal.open(options, 'writer');
    const storage = j as unknown as { save(name: string, data: string): Promise<void> };
    const save = storage.save.bind(j);
    t.mock.method(storage, 'save', async (name: string, data: string) => {
      if (phase === 'index' && name === 'operations.json') throw new Error('index unavailable');
      await save(name, data);
      if (phase === 'detail' && name.startsWith('write-v2-')) throw new Error('error after rename');
    });
    try { await assert.rejects(j.prepare('edit', tool, undefined, undefined, size), { code: 'JOURNAL_UNAVAILABLE' }); }
    finally { await j.close(); }
    const reopened = await OperationJournal.open(options, 'writer');
    try { assert.equal((await reopened.prepare('other', 'mysql_prepare_write')).state, 'prepared'); }
    finally { await reopened.close(); }
  }
});

test('re-upgrade keeps hidden v2 records and visible v1 entries even when their sum exceeds the budget', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-reupgrade-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { ...parseV2Config(configuration(directory)).instance.journal!, maxOperations: 1 };
  const modern = await OperationJournal.open(options, 'writer');
  const { operationId } = await modern.prepare('pg', 'sql_prepare_write');
  await modern.pending(operationId);
  const done = await modern.finish(operationId, { state: 'success', directAffected: 1 });
  await modern.close();
  const index = path.join(directory, 'operations.json');
  const legacy = JSON.parse(await readFile(index, 'utf8'));
  assert.deepEqual(legacy.records, []);
  // The old writer sees a free slot and fills it with an unresolved single write.
  const id = 'ddc099e9-3679-41f3-9f03-5ad10318892d';
  legacy.records.push({ ...done, operationId: id, sourceId: 'mysql', tool: 'mysql_prepare_write',
    state: 'pending', directAffected: undefined });
  await writeFile(index, JSON.stringify(legacy));
  for (let i = 0; i < 2; i++) {
    const reopened = await OperationJournal.open(options, 'writer');
    try {
      assert.deepEqual(reopened.get(operationId), done);
      assert.equal(reopened.get(id)?.state, 'unknown_outcome');
      assert.equal(reopened.hasUnknown('mysql'), true);
      await assert.rejects(reopened.prepare('pg', 'sql_prepare_write'), { code: 'BUDGET_EXCEEDED' });
    } finally { await reopened.close(); }
  }
});

test('failed pending publication cannot turn an unsent write into an unknown on restart', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-before-send-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = parseV2Config(configuration(directory)).instance.journal!;
  for (const tool of ['mysql_prepare_write', 'sql_prepare_write']) {
    for (const failIndex of [true, false]) {
      const j = await OperationJournal.open(options, 'writer');
      const { operationId } = await j.prepare('edit', tool, undefined, undefined, 2);
      const storage = j as unknown as { save(name: string, data: string): Promise<void> };
      const save = storage.save.bind(j);
      t.mock.method(storage, 'save', async (name: string, data: string) => {
        if ((name === 'operations.json') === failIndex) throw new Error('simulated disk failure');
        await save(name, data);
      });
      try { await assert.rejects(j.pending(operationId), { code: 'JOURNAL_UNAVAILABLE' }); }
      finally { await j.close(); }
      const reopened = await OperationJournal.open(options, 'writer');
      try {
        assert.equal(reopened.get(operationId)?.state, 'not_started');
        assert.equal(reopened.hasUnknown('edit'), false);
      } finally { await reopened.close(); }
    }
  }
});

test('v1 journal summaries preserve single writes, upgrade inline batches and protect unresolved details', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-upgrade-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = parseV2Config(configuration(directory)).instance.journal!;
  const first = await OperationJournal.open(options, 'writer');
  const index = path.join(directory, 'operations.json');
  const single = await first.prepare('mysql', 'mysql_prepare_write');
  await first.pending(single.operationId);
  const done = await first.finish(single.operationId, { state: 'success', directAffected: 1, effect: 'updated', version: 2 });
  const inline = await first.prepare('mysql', 'mysql_prepare_write');
  await first.close();
  // Original source builds stored the batch fields directly in version 1.
  const old = JSON.parse(await readFile(index, 'utf8'));
  Object.assign(old.records[1], { batchSize: 4, completed: 2, directAffected: 2, state: 'pending' });
  await writeFile(index, JSON.stringify(old));
  const current = await OperationJournal.open(options, 'writer');
  try {
    assert.deepEqual(current.get(single.operationId), done);
    assert.ok(current.hasUnknown('mysql'));
    assert.equal(current.get(inline.operationId)?.completed, 2);
  } finally { await current.close(); }
  const legacy = JSON.parse(await readFile(index, 'utf8'));
  assert.equal(legacy.version, 1);
  assert.deepEqual(legacy.records[0], done);
  assert.equal(legacy.records[1].state, 'unknown_outcome');
  for (const key of ['completed', 'batchSize', 'directAffected']) assert.ok(!Object.hasOwn(legacy.records[1], key));
  const detail = path.join(directory, 'write-v2-' + inline.operationId + '.json');
  const bytes = await readFile(detail);
  await unlink(detail);
  await assert.rejects(OperationJournal.open(options, 'writer'), { code: 'JOURNAL_UNAVAILABLE' });
  await writeFile(detail, bytes, { mode: 0o600 });
  const restored = await OperationJournal.open(options, 'writer');
  try {
    assert.ok(restored.hasUnknown('mysql'));
    assert.equal(restored.get(inline.operationId)?.directAffected, 2);
  } finally { await restored.close(); }
});
