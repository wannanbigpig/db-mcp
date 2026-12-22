import test from 'node:test';
import assert from 'node:assert/strict';
import { parseV2Config, type SourceConfig } from '../config/v2.js';
import { authorize, type ReadPlan } from '../runtime/policy.js';
import { SourceRegistry, type ReadAdapter } from '../runtime/sources.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { catalog, definitions } from '../runtime/tool-catalog.js';

type Engine = SourceConfig['engine'];
const input = (engine: Engine, access: Record<string, unknown> = {}) => ({
  version: 4, instance: { name: 'read-scope', environment: 'test' },
  sources: [{ id: engine, engine, tls: { mode: 'disabled' }, access,
    ...(engine === 'mongodb' ? { database: 'reporting', connectionStringRef: 'env:TEST_MONGO_URI' } :
      { host: '127.0.0.1', username: 'reader', passwordRef: 'env:TEST_PASSWORD', ...(engine === 'mysql' ? { database: 'reporting' } : {}) }),
  }],
});
const scoped = (engine: Engine) => engine === 'mysql' ? { tables: ['reports'], columns: { reports: ['id', 'name'] } } :
  engine === 'mongodb' ? { collections: ['reports'], fields: { reports: ['id', 'name'] } } : { keyPrefixes: ['reports:'] };
const selection = (engine: Engine, target = 'not_prelisted') => engine === 'mysql' ? { tool: 'mysql_select', args: { table: target } } :
  engine === 'mongodb' ? { tool: 'mongodb_find', args: { collection: target } } : { tool: 'redis_get', args: { key: target } };

test('native MySQL reads require explicit opt-in and a dedicated read-only source', async () => {
  const tool = 'mysql_select_raw_sql';
  const plain = input('mysql', { allowedTools: [tool, 'mysql_select'] });
  const raw = input('mysql', { rawSql: true });
  const rawSource = { ...raw.sources[0], databaseScope: 'default' };
  const configured = { ...raw, sources: [rawSource] };
  assert.throws(() => parseV2Config({ ...raw, sources: [{ ...rawSource, access: { rawSql: true, tables: ['reports'] } }] }), {
    diagnostics: [{ path: '$.sources[0].access.rawSql', reason: 'MYSQL_RAW_SQL_REQUIRES_DEDICATED_READER' }],
  });
  assert.throws(() => parseV2Config({ ...raw, instance: { ...raw.instance, journal: { directory: '/tmp/db-mcp-raw-test' } },
    sources: [{ ...rawSource, writes: { actions: ['update'] } }] }), {
    diagnostics: [{ path: '$.sources[0].access.rawSql', reason: 'MYSQL_RAW_SQL_REQUIRES_DEDICATED_READER' }],
  });
  const active = parseV2Config(configured);
  const restricted = parseV2Config({ ...raw, sources: [{ ...rawSource, access: { rawSql: true, allowedTools: ['mysql_select'] } }] });
  const disabled = parseV2Config(plain);
  assert.equal(catalog(disabled.sources).some(item => item.name === tool), false);
  assert.equal(catalog(restricted.sources).some(item => item.name === tool), false);
  assert.equal(catalog(active.sources).find(item => item.name === tool)?.annotations?.readOnlyHint, true);
  const args = { sourceId: 'mysql', sql: 'SELECT COUNT(*) AS total FROM reports' };
  for (const config of [disabled, restricted]) {
    const registry = new SourceRegistry(config, async () => assert.fail('Disabled tools must not connect'));
    const dispatcher = new Dispatcher(registry);
    const result = await dispatcher.call(tool, args);
    assert.equal(JSON.parse(result.content[0].text).error.code, 'SCOPE_DENIED');
    await registry.close();
  }
  assert.equal(authorize(active.sources[0], 'mysql_select', { table: 'reports' }).target, 'reports');
});

test('native MySQL reads authorize the selected database and all explicit references before connecting', () => {
  const profile = input('mysql', { rawSql: true });
  const source = { ...profile.sources[0], excludeDatabases: ['private_db'] };
  const visible = parseV2Config({ ...profile, sources: [source] }).sources[0];
  const fixed = parseV2Config({ ...profile, sources: [{ ...source, databaseScope: 'default' }] }).sources[0];
  const read = (target: SourceConfig, sql: string, database?: string) => authorize(target, 'mysql_select_raw_sql', { sql, database });
  const join = 'SELECT a.id FROM reports a JOIN another_db.entries b ON b.id = a.id';
  assert.equal(read(visible, join, 'archive').database, 'archive');
  assert.equal(read(fixed, 'SELECT id FROM reporting.reports').database, undefined);
  assert.throws(() => read(fixed, join), { code: 'INVALID_ARGUMENT', details: { reason: 'database_selection_disabled', path: '$.sql' } });
  assert.throws(() => read(visible, join, 'private_db'), { code: 'SCOPE_DENIED', details: { reason: 'database_denied', path: '$.database' } });
  for (const sql of ['SELECT id FROM `PRIVATE_DB`.reports', 'SELECT private_db.reports.id FROM reports']) {
    assert.throws(() => read(visible, sql), { code: 'SCOPE_DENIED', details: { reason: 'database_denied', path: '$.sql' } });
  }
});

test('native mysql_explain requires both tools, checks nested references and never widens normal SELECT', () => {
  const sql = 'SELECT a.id FROM reports a WHERE EXISTS (SELECT 1 FROM archive.events m WHERE m.id=a.id) LIMIT 1 FOR UPDATE SKIP LOCKED';
  for (const access of [{}, scoped('mysql'), { rawSql: true, allowedTools: ['mysql_explain'] },
    { rawSql: true, allowedTools: ['mysql_select_raw_sql'] }]) {
    const source = parseV2Config(input('mysql', access)).sources[0];
    assert.throws(() => authorize(source, 'mysql_explain', { sql }), { code: 'SCOPE_DENIED' });
    assert.throws(() => authorize(source, 'mysql_explain', { sql: 'EXPLAIN ANALYZE SELECT 1' }), { code: 'SCOPE_DENIED' });
  }
  const profile = input('mysql', { rawSql: true });
  const raw = profile.sources[0];
  const excluded = parseV2Config({ ...profile, sources: [{ ...raw, excludeDatabases: ['Archive'] }] }).sources[0];
  const fixed = parseV2Config({ ...profile, sources: [{ ...raw, databaseScope: 'default' }] }).sources[0];
  const maria = parseV2Config({ ...profile, sources: [{ ...raw, engine: 'mariadb' }] }).sources[0];
  assert.equal(authorize(maria, 'mysql_explain', { sql }).mysqlSql?.text, 'EXPLAIN FORMAT=TRADITIONAL ' + sql);
  assert.throws(() => authorize(maria, 'mysql_explain', { sql, format: 'TREE' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => authorize(excluded, 'mysql_explain', { sql: 'EXPLAIN ANALYZE SELECT * FROM archive.events' }), {
    code: 'SCOPE_DENIED', details: { reason: 'database_denied', path: '$.sql' },
  });
  assert.throws(() => authorize(excluded, 'mysql_explain', { sql }), {
    code: 'SCOPE_DENIED', details: { reason: 'database_denied', path: '$.sql' },
  });
  assert.throws(() => authorize(fixed, 'mysql_explain', { sql }), {
    code: 'INVALID_ARGUMENT', details: { reason: 'database_selection_disabled', path: '$.sql' },
  });
  assert.throws(() => authorize(fixed, 'mysql_select_raw_sql', { sql }), {
    code: 'INVALID_ARGUMENT', details: { reason: 'unsupported_sql', path: '$.sql' },
  });
});

test('mysql_explain publishes mutually exclusive structured and native inputs', async () => {
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/sdk/validation/ajv-provider.js');
  const sources = parseV2Config(input('mysql', { rawSql: true })).sources;
  const schema = catalog(sources).find(tool => tool.name === 'mysql_explain')!.inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  const native = { sourceId: 'mysql', sql: 'SELECT ?', params: [1], format: 'JSON' };
  const structured = { sourceId: 'mysql', table: 'reports', where: { id: 1 }, limit: 1 };
  assert.ok(validate(native).valid && validate(structured).valid);
  for (const invalid of [{ sourceId: 'mysql' }, { ...structured, sql: 'SELECT 1' }, { ...structured, format: 'JSON' },
    { ...native, limit: 1 }, { ...native, columns: ['id'] }, { ...native, format: 'ANALYZE' }]) {
    assert.ok(!validate(invalid).valid);
  }
});

test('native mysql_explain approves the exact plan before connecting and budgets plan rows independently', async () => {
  const profile = input('mysql', { rawSql: true });
  const config = parseV2Config({ ...profile, sources: [{ ...profile.sources[0], budgets: { maxRows: 1 }, masking: {} }] });
  const plans: ReadPlan[] = [];
  const registry = new SourceRegistry(config, async () => ({
    connect: async () => {}, close: async () => {},
    async *read(plan) {
      plans.push(plan);
      if (plan.mysqlSql?.text.startsWith('EXPLAIN FORMAT=TREE')) yield { EXPLAIN: 'Filter: alice@example.test' };
      else { yield { table: 'a' }; yield { table: 'm' }; }
    },
  }));
  try {
    const dispatcher = new Dispatcher(registry);
    const tool = 'mysql_explain';
    const sql = "SELECT a.id FROM reports a JOIN events m ON m.id=a.id WHERE a.name=? LIMIT 50 FOR UPDATE SKIP LOCKED";
    const args = { sourceId: 'mysql', sql, params: ["O'Neil"] };
    for (const extra of [{ table: 'reports' }, { schema: 'public' }, { columns: ['id'] }, { where: {} }, { limit: 1 },
      { orderBy: [] }, { analyze: true }, { format: 'ANALYZE' }, { params: [] }, { sql: 'EXPLAIN ANALYZE SELECT ? FOR UPDATE' },
      { sql: 'SELECT ?; SELECT 1' }, { sql: 'SELECT custom_fn(?)' }, { sql: 'SELECT ? INTO @out' }]) {
      const denied = await dispatcher.call(tool, { ...args, ...extra });
      assert.equal(JSON.parse(denied.content[0].text).error.code, 'INVALID_ARGUMENT', JSON.stringify(extra));
    }
    for (const extra of [{}, { table: 'reports', format: 'JSON' }, { table: 'reports', params: [] }]) {
      const denied = await dispatcher.call(tool, { sourceId: 'mysql', ...extra });
      assert.equal(JSON.parse(denied.content[0].text).error.code, 'INVALID_ARGUMENT');
    }
    assert.equal(JSON.parse((await dispatcher.call(tool, args)).content[0].text).error.code, 'APPROVAL_UNAVAILABLE');
    const previews: string[] = [];
    const call = async (decision: 'accept' | 'decline', format?: string) => {
      const result = await dispatcher.call(tool, { ...args, format }, undefined, async message => {
        previews.push(JSON.parse(message.slice(message.indexOf('\n') + 1)).sql);
        return decision;
      });
      return JSON.parse(result.content[0].text);
    };
    assert.equal((await call('decline')).error.code, 'APPROVAL_DENIED');
    assert.equal(registry.get('mysql').status, 'disconnected');
    assert.deepEqual(await call('accept'), { rows: [{ table: 'a' }], truncated: true, reason: 'row_limit' });
    assert.deepEqual(await call('accept', 'TREE'), { rows: [{ EXPLAIN: 'Filter: al***@example.test' }], truncated: false });
    assert.deepEqual(previews, ['TRADITIONAL', 'TRADITIONAL', 'TREE'].map(format =>
      'EXPLAIN FORMAT=' + format + ' ' + sql.replace('?', "'O''Neil'")));
    assert.equal(plans.length, 2);
    assert.equal(plans[0].mysqlSql?.text, 'EXPLAIN FORMAT=TRADITIONAL ' + sql);
    assert.deepEqual(plans[0].mysqlSql?.params, args.params);
  } finally { await registry.close(); }
});

test('EXPLAIN ANALYZE needs independent consent before execution, even for concurrent calls with a session grant', async t => {
  const executed: string[] = [];
  const registry = new SourceRegistry(parseV2Config(input('mysql', { rawSql: true })), async () => ({
    async connect() {}, async close() {},
    async *read(plan) { executed.push(plan.mysqlSql!.text); yield { EXPLAIN: 'plan' }; },
  }));
  t.after(() => registry.close());
  const api = new Dispatcher(registry);
  const sql = 'EXPLAIN ANALYZE SELECT id FROM reports WHERE name = ?';
  const value = "O'Neil" + 'x'.repeat(1800);
  const args = { sourceId: 'mysql', sql, params: [value] };
  const decisions: string[] = [];
  const run = async (answer: 'accept' | 'accept_session' | 'decline' | 'cancel') => {
    const result = await api.call('mysql_explain', args, undefined, async (message, _, timeout, kind, session) => {
      assert.equal(session, false);
      assert.equal(kind, 'mysql_analyze');
      assert.equal(timeout, 60_000);
      assert.match(message, /实际执行/);
      assert.deepEqual(JSON.parse(message.slice(message.indexOf('\n') + 1)), {
        sourceId: 'mysql', database: 'reporting', sql: sql.replace('?', "'O''Neil" + 'x'.repeat(1800) + "'"),
      });
      decisions.push(answer);
      return answer;
    });
    return JSON.parse(result.content[0].text).error?.code;
  };
  const missing = await api.call('mysql_explain', args);
  assert.equal(JSON.parse(missing.content[0].text).error.code, 'APPROVAL_UNAVAILABLE');
  assert.equal(await run('decline'), 'APPROVAL_DENIED');
  assert.equal(await run('cancel'), 'REQUEST_CANCELLED');
  assert.equal(await run('accept_session'), 'APPROVAL_DENIED');
  assert.equal(registry.get('mysql').status, 'disconnected');
  assert.equal(await run('accept'), undefined);
  let ordinaryPrompts = 0;
  const estimate = () => api.call('mysql_explain', { sourceId: 'mysql', sql: 'SELECT 1' }, undefined, async () => {
    ordinaryPrompts++;
    return 'accept_session';
  });
  assert.ok(!(await estimate()).isError);
  assert.equal(ordinaryPrompts, 1);
  assert.deepEqual(await Promise.all([run('accept'), run('decline')]), [undefined, 'APPROVAL_DENIED']);
  assert.ok(!(await estimate()).isError);
  assert.equal(ordinaryPrompts, 1);
  assert.equal(decisions.length, 6);
  assert.deepEqual(executed, [sql, 'EXPLAIN FORMAT=TRADITIONAL SELECT 1', sql, 'EXPLAIN FORMAT=TRADITIONAL SELECT 1']);
});

test('session grants share a first prompt, isolate sessions and reject reuse across databases, sources or configuration', async t => {
  const profile = input('mysql', { rawSql: true });
  const base = { ...profile.sources[0], databaseScope: 'visible', excludeDatabases: ['blocked'] };
  const registry = new SourceRegistry(parseV2Config({ ...profile, sources: [base, { ...base, id: 'peer' }] }),
    async () => ({ async connect() {}, async close() {}, async *read() { yield { ok: true }; } }));
  t.after(() => registry.close());
  const api = new Dispatcher(registry);
  const args = { sourceId: 'mysql', sql: 'SELECT id FROM reports' };
  const tool = 'mysql_select_raw_sql';
  const prompts: boolean[] = [];
  const run = async (extra = {}, app = api, name = tool) => {
    const result = await app.call(name, { ...args, ...extra }, undefined, async (_message, _signal, _timeout, _kind, session) => {
      prompts.push(!!session);
      return session ? 'accept_session' : 'accept';
    }, async () => 'mysql');
    assert.ok(!result.isError, result.content[0].text);
  };
  await Promise.all([run(), run({ sql: 'SELECT 1' })]);
  await run({}, api, 'mysql_explain');
  assert.deepEqual(prompts, [true]);
  for (const sql of ['UPDATE reports SET id=1', 'SELECT * FROM blocked.items']) {
    assert.ok((await api.call(tool, { ...args, sql })).isError);
  }
  await run({ sql: 'SELECT * FROM other.items' });
  await run({ sql: 'SELECT * FROM other.items' });
  assert.deepEqual(prompts.splice(0), [true, false, false]);
  await run({ database: 'other' });
  for (const name of ['ping', 'list_databases']) {
    const reply = await api.call(name, { sourceId: 'mysql' }, undefined, undefined, async () => 'mysql');
    assert.ok(!reply.isError, reply.content[0].text);
    await run({ database: 'other' });
    assert.deepEqual(prompts, [true], name);
  }
  await run();
  await run({}, new Dispatcher(registry));
  await api.call('select_source', {}, undefined, undefined, async () => 'peer');
  await run();
  registry.replaceSources(registry.config, new Set(['mysql']));
  await run();
  assert.deepEqual(prompts, [true, true, true, true, true]);
});

for (const change of ['source', 'database', 'config']) test('queued session read stops on change of ' + change, async t => {
  const profile = input('mysql', { rawSql: true });
  const base = { ...profile.sources[0], databaseScope: 'visible', budgets: { maxConcurrent: 1 } };
  const reads: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const registry = new SourceRegistry(parseV2Config({ ...profile, sources: [base, { ...base, id: 'peer' }] }),
    async () => ({ async connect() {}, async close() {}, async *read(plan) {
      reads.push(plan.mysqlSql!.text);
      if (reads.length === 1) await held;
      yield { ok: true };
    } }));
  t.after(async () => { release(); await registry.close(); });
  const api = new Dispatcher(registry);
  let prompts = 0;
  const read = (id: number, database = 'reporting') => api.call('mysql_select_raw_sql',
    { sourceId: 'mysql', sql: 'SELECT ' + id, database }, undefined,
    async () => { prompts++; return database === 'reporting' ? 'accept_session' : 'decline'; }, async () => 'mysql');
  const running = read(1);
  const queued = read(2);
  for (let i = 0; i < 100 && !registry.globalLimiter.snapshot().queued; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(registry.globalLimiter.snapshot().queued, 1);
  assert.equal(prompts, 1);
  if (change === 'source') await api.call('select_source', {}, undefined, undefined, async () => 'peer');
  if (change === 'database') await read(3, 'other');
  if (change === 'config') registry.replaceSources(registry.config, new Set(['peer']));
  const waiting = registry.globalLimiter.snapshot().queued;
  release();
  assert.ok(!(await running).isError);
  assert.equal(JSON.parse((await queued).content[0].text).error?.code, 'REQUEST_CANCELLED');
  assert.equal(waiting, 0);
  assert.deepEqual(reads, ['SELECT 1 LIMIT 100']);
  assert.ok(!(await read(4)).isError);
  assert.equal(prompts, change === 'database' ? 3 : 2);
});

test('a declined or stale first form cannot authorize concurrent or subsequent reads', async t => {
  const registry = new SourceRegistry(parseV2Config(input('mysql', { rawSql: true })), async () => assert.fail('Unexpected connection'));
  t.after(() => registry.close());
  const api = new Dispatcher(registry);
  const args = { sourceId: 'mysql', sql: 'SELECT 1' };
  let prompts = 0;
  const run = async (changeConfig = false) => {
    const reply = await api.call('mysql_select_raw_sql', args, undefined, async () => {
      prompts++;
      if (!changeConfig) return 'decline';
      registry.replaceSources(registry.config, new Set());
      return 'accept_session';
    });
    return JSON.parse(reply.content[0].text).error.code;
  };
  assert.deepEqual(await Promise.all([run(), run()]), ['APPROVAL_DENIED', 'APPROVAL_DENIED']);
  assert.equal(prompts, 1);
  assert.equal(await run(true), 'REQUEST_CANCELLED');
  assert.equal(await run(), 'APPROVAL_DENIED');
  assert.equal(prompts, 3);
});

test('long SQL approval describes the operation and tables without altering the actual bound query', async t => {
  const param = 'x'.repeat(3000);
  const sql = 'SELECT id FROM reports WHERE name = ?';
  const plans: ReadPlan[] = [];
  const registry = new SourceRegistry(parseV2Config(input('mysql', { rawSql: true })), async () => ({
    async connect() {}, async close() {}, async *read(plan) { plans.push(plan); yield { id: 1 }; },
  }));
  t.after(() => registry.close());
  let preview = '';
  const result = await new Dispatcher(registry).call('mysql_select_raw_sql', { sourceId: 'mysql', sql, params: [param] },
    undefined, async message => { preview = message; return 'accept_session'; });
  assert.ok(!result.isError);
  assert.match(preview, /仅展示摘要/);
  assert.match(preview, /reports/);
  assert.ok(preview.length < 512);
  assert.deepEqual(plans[0].mysqlSql?.params, [param]);
  assert.equal(plans[0].mysqlSql?.text, sql + ' LIMIT 100');
});

test('native MySQL reads and EXPLAIN ANALYZE never connect after approval expires even if the client accepts', async t => {
  const config = parseV2Config(input('mysql', { rawSql: true }));
  const registry = new SourceRegistry(config, async () => assert.fail('Expired approval must not connect'));
  let expired: AbortController;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 60_000);
    return expired.signal;
  });
  try {
    for (const [tool, sql] of [['mysql_select_raw_sql', 'SELECT 1'], ['mysql_explain', 'EXPLAIN ANALYZE SELECT 1']]) {
      expired = new AbortController();
      const result = await new Dispatcher(registry).call(tool, { sourceId: 'mysql', sql }, undefined, async () => {
        expired.abort();
        return 'accept';
      });
      const { error } = JSON.parse(result.content[0].text);
      assert.equal(error.code, 'REQUEST_CANCELLED');
      assert.equal(error.details.reason, 'sql_approval_timeout');
      assert.equal(registry.get('mysql').status, 'disconnected');
    }
  } finally { await registry.close(); }
});

test('omitting read restrictions defaults every engine to database-wide reads without granting writes', () => {
  for (const engine of ['mysql', 'mongodb', 'redis'] as const) {
    const config = parseV2Config(input(engine)); const source = config.sources[0];
    assert.equal(source.access.readScope, 'database'); assert.equal(config.instance.journal, undefined);
    assert.equal(source.writes, undefined);
    const { tool, args } = selection(engine);
    const plan = authorize(source, tool, args);
    assert.equal(source.engine === 'redis' ? plan.redisKey?.toString() : plan.target, 'not_prelisted');
    assert.equal(plan.fields, undefined);
    if (source.engine === 'mysql') { assert.deepEqual(source.access.tables, []); assert.deepEqual(source.access.columns, {}); }
    else if (source.engine === 'mongodb') { assert.deepEqual(source.access.collections, []); assert.deepEqual(source.access.fields, {}); }
    else { assert.equal(source.engine, 'redis'); assert.deepEqual(source.access.keyPrefixes, []); assert.equal(source.access.allowKeyspaceScan, false); }
  }
});

test('existing allowlists retain their target and projection restrictions when readScope is omitted', () => {
  for (const engine of ['mysql', 'mongodb', 'redis'] as const) {
    const source = parseV2Config(input(engine, scoped(engine))).sources[0];
    assert.equal(source.access.readScope, 'allowlist');
    const { tool, args } = selection(engine, engine === 'redis' ? 'reports:one' : 'reports');
    const plan = authorize(source, tool, args);
    assert.equal(engine === 'redis' ? plan.redisKey?.toString() : plan.target, engine === 'redis' ? 'reports:one' : 'reports');
    const outside = selection(engine, engine === 'redis' ? 'private:one' : 'private');
    assert.throws(() => authorize(source, outside.tool, outside.args), { code: 'SCOPE_DENIED' });
    if (engine !== 'redis') {
      assert.deepEqual(authorize(source, tool, args).fields, ['id', 'name']);
      assert.throws(() => authorize(source, tool, { ...args, [engine === 'mysql' ? 'columns' : 'fields']: ['password'] }), { code: 'SCOPE_DENIED' });
      assert.throws(() => authorize(source, tool, { ...args, [engine === 'mysql' ? 'where' : 'filter']: { password: 'hidden' } }), { code: 'SCOPE_DENIED' });
    }
  }
  const namedCollection = parseV2Config(input('mongodb', { collections: ['constructor'], fields: { constructor: ['name'] } })).sources[0];
  assert.equal(authorize(namedCollection, 'mongodb_find', { collection: 'constructor' }).target, 'constructor');
});

test('MySQL table allowlists distinguish absent column entries from same-named prototype properties', () => {
  const tables = ['toString', 'hasOwnProperty'];
  const unrestricted = parseV2Config(input('mysql', { tables })).sources[0];
  for (const table of tables) {
    assert.equal(authorize(unrestricted, 'mysql_select', { table }).fields, undefined);
    assert.equal(authorize(unrestricted, 'mysql_describe_table', { table }).fields, undefined);
    assert.deepEqual(authorize(unrestricted, 'mysql_select', { table, columns: ['id'] }).fields, ['id']);
  }
  assert.throws(() => authorize(unrestricted, 'mysql_select', { table: 'valueOf' }), { code: 'SCOPE_DENIED' });

  const restricted = parseV2Config(input('mysql', { tables, columns: { toString: ['id'] } })).sources[0];
  assert.deepEqual(authorize(restricted, 'mysql_select', { table: 'toString' }).fields, ['id']);
  assert.deepEqual(authorize(restricted, 'mysql_describe_table', { table: 'toString' }).fields, ['id']);
  for (const args of [{ columns: ['name'] }, { where: { name: 'report' } }, { orderBy: [{ field: 'name', direction: 'asc' }] }]) {
    assert.throws(() => authorize(restricted, 'mysql_select', { table: 'toString', ...args }), { code: 'SCOPE_DENIED' });
  }
  assert.equal(authorize(restricted, 'mysql_select', { table: 'hasOwnProperty' }).fields, undefined);
});

test('MongoDB read selectors can narrow an authorized parent to a descendant', () => {
  const source = parseV2Config(input('mongodb', { collections: ['reports'], fields: { reports: ['profile.contact'] } })).sources[0];
  const selectors = (field: string) => [
    { fields: [field] }, { filter: { [field]: 'sample' } }, { orderBy: [{ field, direction: 'asc' }] },
  ];
  for (const selector of selectors('profile.contact.email')) {
    const result = authorize(source, 'mongodb_find', { collection: 'reports', ...selector });
    assert.deepEqual(result.fields, selector.fields ?? ['profile.contact']);
  }
  for (const field of ['profile', 'profile.contactDetails.email', 'profile.location', 'profile.contact.0']) {
    for (const selector of selectors(field)) {
      assert.throws(() => authorize(source, 'mongodb_find', { collection: 'reports', ...selector }), { code: 'SCOPE_DENIED' });
    }
  }
});

test('empty old restrictions or invalid scope modes never silently become unrestricted reads', () => {
  for (const engine of ['mysql', 'mongodb', 'redis'] as const) {
    for (const readScope of [null, false, '', 'all', 'admin']) {
      assert.throws(() => parseV2Config(input(engine, { readScope })), { code: 'INVALID_CONFIG' });
    }
    assert.throws(() => parseV2Config(input(engine, { readScope: 'allowlist' })), { code: 'INVALID_CONFIG' });
  }
  for (const access of [{ tables: [] }, { columns: {} }, { tables: [], columns: {} }]) {
    assert.throws(() => parseV2Config(input('mysql', access)), { code: 'INVALID_CONFIG' });
  }
  for (const access of [{ collections: [] }, { fields: {} }, { collections: [], fields: {} }]) {
    assert.throws(() => parseV2Config(input('mongodb', access)), { code: 'INVALID_CONFIG' });
  }
  assert.throws(() => parseV2Config(input('redis', { keyPrefixes: [] })), { code: 'INVALID_CONFIG' });
});

test('database scope rejects nonempty existing restrictions instead of ignoring them', () => {
  for (const engine of ['mysql', 'mongodb', 'redis'] as const) {
    assert.throws(() => parseV2Config(input(engine, { ...scoped(engine), readScope: 'database' })), { code: 'INVALID_CONFIG' });
  }
  assert.throws(() => parseV2Config(input('mysql', { readScope: 'database', columns: { reports: ['name'] } })), { code: 'INVALID_CONFIG' });
  assert.throws(() => parseV2Config(input('mongodb', { readScope: 'database', fields: { reports: ['name'] } })), { code: 'INVALID_CONFIG' });
});

test('explicit database scope has stable frozen output and roundtrips with normalized empty restrictions', () => {
  for (const engine of ['mysql', 'mongodb', 'redis'] as const) {
    const empty = engine === 'mysql' ? { tables: [], columns: {} } : engine === 'mongodb' ? { collections: [], fields: {} } : { keyPrefixes: [] };
    const config = parseV2Config(input(engine, { ...empty, readScope: 'database' }));
    assert.equal(config.sources[0].access.readScope, 'database'); assert.ok(Object.isFrozen(config.sources[0].access));
    assert.deepEqual(parseV2Config(JSON.parse(JSON.stringify(config))), config);
  }
});

test('Redis default username is available only for read-only sources and cannot grant write access', () => {
  const omitted = input('redis'); Reflect.deleteProperty(omitted.sources[0], 'username');
  const source = parseV2Config(omitted).sources[0]; assert.equal(source.engine, 'redis');
  if (source.engine !== 'redis') throw new Error();
  assert.equal(source.username, 'default'); assert.equal(source.writes, undefined);
  assert.equal(parseV2Config(input('redis')).sources[0].access.readScope, 'database');
  const writable = input('redis', { keyPrefixes: ['dev:'] });
  Object.assign(writable.sources[0], { writes: { actions: ['update'] } });
  Object.assign(writable.instance, { journal: { directory: '/tmp/db-mcp-scope-fixture' } });
  Reflect.deleteProperty(writable.sources[0], 'username');
  assert.throws(() => parseV2Config(writable), { code: 'INVALID_CONFIG' });
  Object.assign(writable.sources[0], { username: 'writer' });
  assert.equal(parseV2Config(writable).sources[0].access.readScope, 'allowlist');
  Object.assign(writable.sources[0], { access: { readScope: 'database' }, writes: { actions: ['update'] } });
  assert.equal(parseV2Config(writable).sources[0].access.readScope, 'database');
});

test('database scope still checks target, projection, filter and sort field syntax', () => {
  const mysql = parseV2Config(input('mysql')).sources[0], mongo = parseV2Config(input('mongodb')).sources[0];
  assert.deepEqual(authorize(mysql, 'mysql_select', { table: 'reports', columns: ['id'], where: { name: 'literal' }, orderBy: [{ field: 'id', direction: 'asc' }] }).fields, ['id']);
  assert.deepEqual(authorize(mongo, 'mongodb_find', { collection: 'reports', fields: ['profile.name'], filter: { 'profile.name': 'literal' } }).fields, ['profile.name']);
  for (const args of [{ table: 'other.reports' }, { table: 'reports`' }, { table: 'reports', columns: ['other.password'] },
    { table: 'reports', where: { 'name`': 'x' } }, { table: 'reports', orderBy: [{ field: 'id;DROP', direction: 'asc' }] }]) {
    assert.throws(() => authorize(mysql, 'mysql_select', args), { code: 'SCOPE_DENIED' });
  }
  for (const args of [{ collection: '$cmd' }, { collection: 'reports', fields: ['profile.$where'] },
    { collection: 'reports', fields: ['profile..name'] }, { collection: 'reports', filter: { $where: 'script' } },
    { collection: 'reports', orderBy: [{ field: '__proto__.name', direction: 'asc' }] }]) {
    assert.throws(() => authorize(mongo, 'mongodb_find', args), { code: 'SCOPE_DENIED' });
  }
});

test('database reads keep Redis scan disabled unless opted in and default to the empty prefix only for database scope', () => {
  const closed = parseV2Config(input('redis')).sources[0];
  assert.throws(() => authorize(closed, 'redis_keys', { prefix: '' }), { code: 'SCOPE_DENIED' });
  const open = parseV2Config(input('redis', { allowKeyspaceScan: true })).sources[0];
  assert.equal(authorize(open, 'redis_keys', { prefix: '' }).prefix, '');
  assert.equal(authorize(open, 'redis_keys', {}).prefix, '');
  for (const prefix of ['private:', '*']) assert.throws(() => authorize(open, 'redis_keys', { prefix }), { code: 'SCOPE_DENIED' });
  const list = parseV2Config(input('redis', { keyPrefixes: ['reports:'], allowKeyspaceScan: true })).sources[0];
  assert.equal(authorize(list, 'redis_keys', { prefix: 'reports:' }).prefix, 'reports:');
  assert.throws(() => authorize(list, 'redis_keys', { prefix: '' }), { code: 'SCOPE_DENIED' });
  assert.throws(() => authorize(list, 'redis_keys', {}), { code: 'SCOPE_DENIED' });
});

test('source discovery exposes effective tool choices and only authorized Redis scan prefixes', async () => {
  const base = input('redis');
  const configured = parseV2Config({
    ...base,
    instance: { ...base.instance, journal: { directory: '/tmp/db-mcp-discovery-fixture' }, budgets: { maxConnections: 12 } },
    sources: [
      { ...base.sources[0], id: 'report_cache', access: { keyPrefixes: ['reports:'], allowKeyspaceScan: true }, budgets: { maxRows: 20 } },
      { ...base.sources[0], id: 'wide_cache', access: { allowKeyspaceScan: true } },
      { ...base.sources[0], id: 'read_cache', access: { allowKeyspaceScan: true, allowedTools: ['redis_type'] } },
      { ...base.sources[0], id: 'write_cache', access: { keyPrefixes: ['dev:'] }, writes: { actions: ['insert'] } },
    ],
  });
  const registry = new SourceRegistry(configured, async () => ({
    connect: async () => {}, close: async () => {}, async *read() {},
  }));
  try {
    const dispatcher = new Dispatcher(registry);
    const reply = await dispatcher.call('list_sources', {});
    assert.equal(reply.isError, undefined);
    const { sources: [reports, wide, read, write] } = JSON.parse(reply.content[0].text);
    assert.deepEqual(reports.scanPrefixes, ['reports:']);
    assert.equal(reports.readScope, 'allowlist');
    assert.equal(reports.maxRows, 20);
    assert.deepEqual(wide.scanPrefixes, ['']);
    assert.equal(wide.readScope, 'database');
    assert.deepEqual(read.enabledTools, ['redis_type']);
    assert.equal(read.scanPrefixes, undefined);
    for (const tool of ['redis_prepare_write', 'commit_write', 'operation_status']) {
      assert.ok(write.enabledTools.includes(tool));
      assert.ok(!read.enabledTools.includes(tool));
    }
    const list = dispatcher.tools().find(tool => tool.name === 'redis_keys')!;
    const { sourceId, prefix } = list.inputSchema.properties!;
    assert.equal((sourceId as { enum?: string[] }).enum, undefined);
    assert.ok(prefix && !Object.hasOwn(prefix, 'default'));
    const prepare = dispatcher.tools().find(tool => tool.name === 'redis_prepare_write')!;
    assert.deepEqual((prepare.inputSchema.properties!.sourceId as { enum?: string[] }).enum, ['write_cache']);

    for (const args of [{}, { prefix: 'PRIVATE_PREFIX' }]) {
      const denied = await dispatcher.call('redis_keys', { sourceId: 'report_cache', ...args });
      assert.equal(denied.isError, true);
      const text = denied.content[0].text;
      const { error } = JSON.parse(text);
      assert.equal(error.code, 'SCOPE_DENIED');
      assert.deepEqual(error.details, { reason: 'scan_prefix_denied', path: '$.prefix', nextAction: 'check_scan_prefixes' });
      assert.match(error.message, /list_sources.*scanPrefixes/);
      assert.doesNotMatch(text, /reports:|PRIVATE_PREFIX/);
    }
    const hiddenScan = await dispatcher.call('redis_keys', { sourceId: 'read_cache' });
    assert.equal(JSON.parse(hiddenScan.content[0].text).error.details, undefined);
  } finally { await registry.close(); }
});

test('MongoDB selector schemas publish the authorized identifier grammar', () => {
  const valid = { sourceId: 'mongodb', collection: 'report-v2.2026', fields: ['profile.parent_name'],
    filter: { 'profile.parent_name': 'sample' } };
  const source = parseV2Config(input('mongodb')).sources[0];
  const find = definitions.find(tool => tool.name === 'mongodb_find')!;
  assert.equal(find.schema.safeParse(valid).success, true);
  assert.equal(authorize(source, 'mongodb_find', valid).target, valid.collection);
  for (const args of [{ collection: '月报' }, { fields: ['profile..name'] }, { filter: { 'profile.constructor.slug': 'sample' } },
    { orderBy: [{ field: 'profile.0.name', direction: 'asc' }] }]) {
    const supplied = { ...valid, ...args };
    assert.equal(find.schema.safeParse(supplied).success, true);
    assert.throws(() => authorize(source, 'mongodb_find', supplied), { code: 'SCOPE_DENIED' });
  }
  const schema = catalog([source]).find(tool => tool.name === 'mongodb_find')!.inputSchema;
  const { collection, fields, filter } = schema.properties as {
    collection: { pattern: string }; fields: { items: { pattern: string } }; filter: { propertyNames: { pattern: string } };
  };
  assert.ok(new RegExp(collection.pattern).test(valid.collection));
  assert.ok(!new RegExp(collection.pattern).test('月报'));
  for (const pattern of [fields.items.pattern, filter.propertyNames.pattern]) {
    assert.ok(new RegExp(pattern).test('profile.parent_name'));
    assert.ok(!new RegExp(pattern).test('profile.constructor.slug'));
  }
});

test('source discovery fits maximum configured names and JSON-escaped scan prefixes', async () => {
  const base = input('redis');
  const prefixes = Array.from({ length: 16 }, (_, index) => '"'.repeat(127) + index.toString(16));
  const configured = parseV2Config({
    ...base,
    instance: { ...base.instance, journal: { directory: '/tmp/db-mcp-discovery-fixture' },
      budgets: { maxSources: 16, maxConnections: 32 } },
    sources: Array.from({ length: 16 }, (_, index) => ({
      ...base.sources[0], id: 'r'.repeat(63) + index.toString(16), purpose: '\0'.repeat(200), required: false,
      access: { keyPrefixes: prefixes, allowKeyspaceScan: true }, writes: { actions: ['insert'] },
      budgets: { maxConcurrent: 1, maxRows: 1000 },
    })),
  });
  const registry = new SourceRegistry(configured, async () => ({
    connect: async () => { throw new Error('fixture connection unavailable'); }, close: async () => {}, async *read() {},
  }));
  try {
    const result = await new Dispatcher(registry).call('list_sources', {});
    assert.equal(result.isError, undefined);
    const { sources } = JSON.parse(result.content[0].text);
    assert.equal(sources.length, 16);
    for (const source of sources) {
      assert.equal(source.status, 'disconnected');
      assert.equal(source.purpose, '\0'.repeat(200));
      assert.deepEqual(source.scanPrefixes, prefixes);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 160 * 1024);
  } finally { await registry.close(); }
});

test('Redis range offsets published to clients accept any non-negative safe integer', () => {
  const source = parseV2Config(input('redis')).sources[0];
  const tool = definitions.find(tool => tool.name === 'redis_get_range')!;
  const args = { sourceId: source.id, key: 'reports:long' };
  assert.equal(tool.schema.safeParse({ ...args, offset: 2 ** 30 + 1 }).success, true);
  assert.equal(tool.schema.safeParse({ ...args, offset: Number.MAX_SAFE_INTEGER + 1 }).success, false);
  const schema = catalog([source]).find(entry => entry.name === tool.name)!.inputSchema;
  assert.equal((schema.properties!.offset as { maximum: number }).maximum, Number.MAX_SAFE_INTEGER);
});

test('Redis exact reads authorize key bytes and accept reversible representations', () => {
  const database = parseV2Config(input('redis')).sources[0];
  const scope = parseV2Config(input('redis', { keyPrefixes: ['报告:'] })).sources[0];
  const key = Buffer.concat([Buffer.from('报告:'), Buffer.from([0xff])]);
  assert.deepEqual(authorize(scope, 'redis_type', { key: { base64: key.toString('base64') } }).redisKey, key);
  assert.throws(() => authorize(scope, 'redis_type', { key: { base64: Buffer.from('其他:').toString('base64') } }), { code: 'SCOPE_DENIED' });
  assert.deepEqual(authorize(database, 'redis_type', { key: '' }).redisKey, Buffer.alloc(0));
  assert.deepEqual(authorize(database, 'redis_type', { key: 'a'.repeat(525) }).redisKey, Buffer.alloc(525, 'a'));
  assert.throws(() => authorize(database, 'redis_type', { key: { base64: '/x==' } }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => authorize(database, 'redis_type', { key: '\ud800' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => authorize(database, 'redis_type', { key: 'a'.repeat(4097) }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => parseV2Config(input('redis', { keyPrefixes: ['x\ud800'] })), { code: 'INVALID_CONFIG' });
});

test('table discovery remains subject to tool authorization in both read scopes', () => {
  for (const access of [{}, scoped('mysql')]) {
    const source = parseV2Config(input('mysql', access)).sources[0];
    assert.equal(authorize(source, 'mysql_list_tables', {}).tool, 'mysql_list_tables');
    const denied = parseV2Config(input('mysql', { ...access, allowedTools: ['mysql_select'] })).sources[0];
    assert.throws(() => authorize(denied, 'mysql_list_tables', {}), { code: 'SCOPE_DENIED' });
  }
});

test('database-wide read-only sources deny forged writes and cross-database or script arguments before adapters', async () => {
  let reads = 0, previews = 0, writes = 0; const plans: ReadPlan[] = [];
  const all = input('mysql'); all.sources.push(input('redis').sources[0], input('mongodb').sources[0]);
  const config = parseV2Config({ ...all, sources: all.sources.map(source => ({ ...source, databaseScope: 'default' })) });
  const registry = new SourceRegistry(config, async () => ({ connect: async () => {}, close: async () => {},
    read: async function* (plan) { reads++; plans.push(plan); yield { value: 'visible' }; },
    writer: { preview: async () => { previews++; return { fingerprint: 'unused', condition: 'match' }; },
      write: async () => { writes++; return { state: 'success', directAffected: 1 }; } },
  } satisfies ReadAdapter));
  try {
    const dispatcher = new Dispatcher(registry);
    for (const [name, args, code] of [
      ['mysql_prepare_write', { sourceId: 'mysql' }, 'SCOPE_DENIED'], ['mongodb_prepare_write', { sourceId: 'mongodb' }, 'SCOPE_DENIED'],
      ['redis_prepare_write', { sourceId: 'redis' }, 'SCOPE_DENIED'], ['commit_write', { sourceId: 'mysql' }, 'SCOPE_DENIED'],
      ['mysql_query', { sourceId: 'mysql', sql: 'DELETE FROM reporting.reports' }, 'SCOPE_DENIED'],
      ['redis_eval', { sourceId: 'redis', script: 'return redis.call("SET","key","value")' }, 'SCOPE_DENIED'],
      ['mysql_select', { sourceId: 'mysql', table: 'reports', database: 'other' }, 'INVALID_ARGUMENT'],
      ['mongodb_find', { sourceId: 'mongodb', collection: 'reports', database: 'other' }, 'INVALID_ARGUMENT'],
      ['mongodb_find', { sourceId: 'mongodb', collection: 'reports', filter: { name: { $ne: 'x' } } }, 'INVALID_ARGUMENT'],
      ['redis_get', { sourceId: 'redis', key: 'any', database: 4 }, 'INVALID_ARGUMENT'],
      ['mysql_select', { sourceId: 'not-configured', table: 'reports' }, 'SCOPE_DENIED'],
    ] as const) {
      const result = await dispatcher.call(name, args); assert.equal(result.isError, true, name);
      assert.equal(JSON.parse(result.content[0].text).error.code, code, name);
    }
    assert.equal(reads, 0); assert.equal(previews, 0); assert.equal(writes, 0);
    for (const engine of ['mysql', 'mongodb', 'redis'] as const) {
      const { tool, args } = selection(engine);
      assert.equal((await dispatcher.call(tool, { sourceId: engine, ...args })).isError, undefined);
    }
    assert.equal(reads, 3); assert.equal(previews, 0); assert.equal(writes, 0);
    assert.ok(plans.every(plan => !Object.hasOwn(plan, 'database')));
  } finally { await registry.close(); }
});
