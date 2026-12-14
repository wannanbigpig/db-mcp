import assert from 'node:assert/strict';
import { verifyIdlePing } from './helpers/idle-ping.js';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { openSqlite } from '../runtime/adapters/sqlite-driver.js';
import { createAdapterFactory } from '../runtime/adapters.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SourceRegistry } from '../runtime/sources.js';
import { parseV2Config } from '../config/v2.js';
import { sourceSelectionCapabilities } from './helpers/source-selection.js';
import { verifyTableDescription } from './helpers/table-description.js';

type Row = Record<string, unknown>;
const [major, minor] = process.versions.node.split('.').map(Number);
const supported = major >= 24 || major === 23 && minor >= 11 || major === 22 && minor >= 16;

test('SQLite accepts only a configured local file, fixed main database and separately enabled reads and writes', () => {
  const parse = (source: Row) => parseV2Config({ version: 4, instance: { name: 'sqlite', environment: 'production' },
    sources: [{ id: 'file', engine: 'sqlite', filename: path.resolve('sample.db'), ...source }] });
  assert.equal(parse({}).sources[0].database, 'main');
  for (const invalid of [{ filename: ':memory:' }, { filename: 'sample.db' }, { filename: 'file:///tmp/local.db' },
    { database: 'other' }, { databaseScope: 'visible' }, { host: 'example' }, { tls: { mode: 'disabled' } },
    { access: { tables: ['allowed'], rawSql: true } }, { writes: { actions: ['insert'] } }]) {
    assert.throws(() => parse(invalid), { code: 'INVALID_CONFIG' });
  }
});

test('SQLite binds cursors and SQL approval to the same file across capacity eviction and idle reload',
  { skip: !supported, timeout: 30000 }, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-sqlite-idle-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'data.db'), file = path.join(directory, 'config.json');
    const create = (target: string, table: 'original' | 'replacement') => {
      const db = openSqlite(target, false);
      try { db.exec('CREATE TABLE items (id INTEGER); CREATE TABLE ' + table + ' (id INTEGER)'); }
      finally { db.close(); }
    };
    create(filename, 'original');
    create(filename + '.next', 'replacement');
    const swap = async () => {
      await rename(filename, filename + '.old');
      await rename(filename + '.next', filename);
    };
    const sourceId = 'file';
    const source = { id: sourceId, engine: 'sqlite', filename, access: { rawSql: true }, budgets: { maxConnections: 1, idleTimeoutMs: 0 } };
    const config = { version: 4, instance: { name: 'sqlite', environment: 'test', budgets: { maxConnections: 1 } },
      sources: [source, { id: 'peer', engine: 'sqlite', filename, budgets: { maxConnections: 1 } }] };
    const save = () => writeFile(file, JSON.stringify(config), { mode: 0o600 });
    await save();
    const registry = new SourceRegistry(parseV2Config(config), createAdapterFactory());
    const reload = new ConfigReload(file, registry);
    t.after(() => reload.close());
    await reload.start();
    const api = new Dispatcher(registry, undefined, undefined, reload);
    const parse = (result: Awaited<ReturnType<Dispatcher['call']>>) => JSON.parse(result.content[0].text);
    const assertFileChanged = (result: Awaited<ReturnType<Dispatcher['call']>>) => {
      const { error } = parse(result);
      assert.equal(error?.code, 'SCHEMA_CHANGED');
      assert.equal(error.details?.reason, 'sqlite_file_changed');
      assert.match(error.message, /SQLite.*文件.*恢复原文件/);
      assert.doesNotMatch(error.message, /预览/);
      assert.ok(!result.content[0].text.includes(directory) && !result.content[0].text.includes('data.db'));
    };
    const { nextCursor: cursor } = parse(await api.call('list_tables', { sourceId, limit: 1 }));
    assert.ok(cursor);
    assert.deepEqual(parse(await api.call('ping', { sourceId: 'peer' })).rows, [{ ok: true }]);
    assert.equal(registry.get(sourceId).status, 'disconnected');
    await swap();
    assertFileChanged(await api.call('ping', { sourceId: 'peer' }));
    assertFileChanged(await api.call('list_tables', { sourceId: 'peer' }));
    assertFileChanged(await api.call('list_tables', { sourceId, cursor }));
    assertFileChanged(await api.call('ping', { sourceId }));
    await rename(filename, filename + '.next');
    await rename(filename + '.old', filename);
    assert.deepEqual(parse(await api.call('list_tables', { sourceId, cursor })).rows, [{ name: 'original', type: 'BASE TABLE' }]);

    const result = await api.call('mysql_select_raw_sql', { sourceId, sql: 'SELECT id FROM items' }, undefined, async () => {
      source.budgets.idleTimeoutMs = 1;
      await save();
      await reload.recheck();
      for (let n = 0; n < 100 && registry.get(sourceId).status !== 'disconnected'; n++) await wait(5);
      assert.equal(registry.get(sourceId).status, 'disconnected');
      await swap();
      return 'accept';
    });
    assertFileChanged(result);

    source.access.rawSql = false;
    await save();
    assert.equal(parse(await api.call('list_tables', { sourceId, cursor })).error?.code, 'INVALID_ARGUMENT');
    assert.equal(parse(await api.call('list_tables', { sourceId })).rows.at(-1).name, 'replacement');
  });

test('isolated SQLite file through real stdio MCP', { skip: !supported || !process.getuid, timeout: 120000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-sqlite-'));
  const filename = path.join(directory, '订单 ?mode=ro#1.db');
  const missing = path.join(directory, 'absent.db');
  const link = path.join(directory, 'link.db');
  const journal = path.join(directory, 'journal');
  const config = path.join(directory, 'config.json');
  const access = { tables: ['parents', 'items', 'item_view'],
    columns: { items: ['id', 'region', 'parent_id', 'label', 'version'], parents: ['region', 'id'] } };
  const base = { engine: 'sqlite', filename, budgets: { maxConnections: 1, maxItemBytes: 1024 } };
  const writes = { actions: ['insert', 'update', 'delete'], excludeTables: { main: ['parents'] } };
  const client = new Client({ name: 'sqlite-integration', version: '1.0.0' }, { capabilities: sourceSelectionCapabilities });
  const db = openSqlite(filename, false);
  try {
    db.exec(`
      CREATE TABLE parents (region TEXT NOT NULL, id INTEGER NOT NULL, PRIMARY KEY(region,id)) WITHOUT ROWID;
      INSERT INTO parents VALUES ('CN', 1);
      CREATE TABLE items (id INTEGER PRIMARY KEY, region TEXT, parent_id INTEGER,
        label TEXT UNIQUE ON CONFLICT REPLACE, version INTEGER NOT NULL,
        internal TEXT, derived TEXT AS (upper(label)) STORED, FOREIGN KEY(region, parent_id) REFERENCES PARENTS);
      CREATE INDEX ix_parent ON items(region,parent_id) WHERE region IS NOT NULL;
      CREATE INDEX ix_internal ON items(label,internal);
      CREATE INDEX ix_expr ON items(lower(label));
      INSERT INTO items VALUES (1, 'CN', 1, 'O''Neil', 0, 'private-value');
      CREATE VIEW item_view AS SELECT label FROM items;
      CREATE TABLE "not-usable" (id INTEGER);
      CREATE TABLE secrets (n INTEGER, binary BLOB);
      INSERT INTO secrets VALUES (9007199254740993, x'ff00');
      CREATE TABLE strings (id INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO strings VALUES (1, '订单'||char(0)||'suffix'),(2, hex(zeroblob(800)));
      CREATE TABLE unsafe (id INTEGER PRIMARY KEY, label TEXT, version INTEGER NOT NULL);
      CREATE TRIGGER unsafe_trigger AFTER INSERT ON unsafe BEGIN UPDATE unsafe SET version=1; END;
      CREATE TABLE nullable (id TEXT PRIMARY KEY, label TEXT, version INTEGER NOT NULL);
      CREATE TABLE bound (id INTEGER PRIMARY KEY, label TEXT, version INTEGER NOT NULL);
      CREATE TABLE child (target INTEGER REFERENCES bound(id) ON DELETE CASCADE);
      CREATE TABLE composite (region TEXT NOT NULL, id INTEGER NOT NULL, payload TEXT, version INTEGER NOT NULL, PRIMARY KEY(region,id));
      INSERT INTO composite VALUES ('CN', 1, 'x', 9007199254740991);
      CREATE TABLE measures (id INTEGER PRIMARY KEY, amount INTEGER, version INTEGER NOT NULL);
      INSERT INTO measures VALUES (1, 5, 0);
      CREATE TABLE big (n INTEGER);
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10000) INSERT INTO big SELECT n FROM seq;
    `);
    await t.test('concurrent ping, idle reload and reconnect', () => verifyIdlePing(base));
    await symlink(filename, link);
    await mkdir(journal, { mode: 0o700 });
    await writeFile(config, JSON.stringify({ version: 4, instance: { name: 'sqlite', environment: 'test', journal: { directory: journal } },
      sources: [
        { ...base, id: 'scoped', access },
        { ...base, id: 'partial', access: { ...access, columns: { ...access.columns, parents: ['id'] } } },
        { ...base, id: 'raw', access: { rawSql: true }, budgets: { maxRows: 2, maxItemBytes: 1024 } },
        { ...base, id: 'writer', access, writes },
        { ...base, id: 'full', budgets: { maxConnections: 1, queryTimeoutMs: 2000 },
          writes: { ...writes, approvalMode: 'full_access' } },
        { ...base, id: 'absent', filename: missing },
        { ...base, id: 'link', filename: link },
        { ...base, id: 'short', access: { rawSql: true }, budgets: { queryTimeoutMs: 500, maxConnections: 1 } },
      ] }));
    let selected: unknown, approved = true;
    const approvals: Row[] = [];
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      if (params.mode !== 'form') throw new Error('Expected a form');
      if (Object.hasOwn(params.requestedSchema.properties, 'approved')) {
        approvals.push(JSON.parse(params.message.slice(params.message.indexOf('\n') + 1)));
        return { action: 'accept', content: { approved } };
      }
      return { action: 'accept', content: { sourceId: String(selected) } };
    });
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../index.js', import.meta.url)), '--config', config], stderr: 'pipe' }));
    const call = async (name: string, args: Row = {}, error?: string) => {
      selected = args.sourceId;
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as Array<{ text: string }>)[0].text;
      assert.ok(!text.includes(directory) && !text.includes('private-value'));
      const data = JSON.parse(text);
      assert.equal(result.isError, error ? true : undefined, name + ' ' + text);
      if (error) assert.equal(data.error.code, error, name + ' ' + text);
      return data;
    };

    await t.test('lazy startup, missing files and symbolic links', async () => {
      assert.equal((await call('server_runtime_status')).connections.reserved, 0);
      const sources = (await call('list_sources')).sources as Row[];
      assert.ok(sources.every(s => s.status === 'disconnected' && s.defaultDatabase === 'main'));
      for (const sourceId of ['absent', 'link']) await call('list_tables', { sourceId }, 'SOURCE_UNAVAILABLE');
      assert.equal(existsSync(missing), false);
      const target = { sourceId: 'scoped', table: 'items' };
      await call('select_rows', { ...target, columns: ['internal'] }, 'SCOPE_DENIED');
      await call('select_rows', { ...target, database: 'temp' }, 'INVALID_ARGUMENT');
      assert.equal((await call('list_sources')).sources.find((s: Row) => s.id === 'scoped').status, 'disconnected');
    });

    await t.test('ping opens the configured database and rechecks file availability on a warm source', async () => {
      const target = { sourceId: 'scoped' };
      assert.deepEqual((await call('ping', target)).rows, [{ ok: true }]);
      assert.deepEqual((await call('ping', target)).rows, [{ ok: true }]);
      await rename(filename, filename + '.offline');
      try {
        await call('ping', target, 'SOURCE_UNAVAILABLE');
        assert.equal(existsSync(filename), false);
      } finally { await rename(filename + '.offline', filename); }
      assert.deepEqual((await call('ping', target)).rows, [{ ok: true }]);
    });

    await t.test('metadata, combined descriptions, precise filtering and scoped plans', async () => {
      const sourceId = 'scoped', target = { sourceId, table: 'items' };
      const first = await call('list_tables', { sourceId, limit: 2 });
      assert.deepEqual(first.rows, [{ name: 'item_view', type: 'VIEW' }, { name: 'items', type: 'BASE TABLE' }]);
      assert.ok(first.nextCursor);
      assert.deepEqual((await call('list_tables', { sourceId, cursor: first.nextCursor })).rows, [{ name: 'parents', type: 'BASE TABLE' }]);
      const columns = (await call('describe_table', target)).rows as Row[];
      assert.deepEqual(columns.map(row => row.name), access.columns.items);
      assert.equal(columns[0].nullable, false);
      assert.equal(columns[1].nullable, true);
      const indexes = (await call('list_indexes', target)).rows as Row[];
      assert.deepEqual(indexes.map(row => row.name), ['PRIMARY', 'ix_parent', 'sqlite_autoindex_items_1']);
      assert.deepEqual(indexes[1], { name: 'ix_parent', columns: ['region', 'parent_id'], type: 'BTREE', unique: false, partial: true });
      const foreignKeys = (await call('list_foreign_keys', target)).rows;
      assert.deepEqual(foreignKeys, [{ name: 'fk_0', columns: ['region', 'parent_id'], referencedSchema: 'main',
        referencedTable: 'parents', referencedColumns: ['region', 'id'] }]);
      await verifyTableDescription(extra => call('describe_table', { ...target, ...extra }),
        { table: first.rows[1], columns, indexes, foreignKeys }, 3);
      assert.deepEqual((await call('list_foreign_keys', { ...target, sourceId: 'partial' })).rows, []);
      assert.deepEqual((await call('select_rows', { ...target, columns: ['id', 'label'], where: { label: "O'Neil" },
        orderBy: [{ field: 'id', direction: 'desc' }] })).rows, [{ id: 1, label: "O'Neil" }]);
      assert.deepEqual((await call('select_rows', { sourceId, table: 'item_view' })).rows, [{ label: "O'Neil" }]);
      assert.deepEqual((await call('mysql_explain', { ...target, where: { id: 1 } })).rows, [{ type: 'SEARCH' }]);
      await call('mysql_explain', { ...target, table: 'item_view' }, 'SCOPE_DENIED');
      await call('select_rows', { ...target, where: { internal: 'x' } }, 'SCOPE_DENIED');
    });

    await t.test('raw approval and limits, high precision, binary values and cancellation', async () => {
      const sourceId = 'raw', native = { sourceId, sql: 'SELECT id FROM main.items WHERE label = ?', params: ["O'Neil"] };
      approved = false;
      await call('mysql_select_raw_sql', native, 'APPROVAL_DENIED');
      approved = true;
      assert.deepEqual((await call('mysql_select_raw_sql', native)).rows, [{ id: 1 }]);
      assert.ok(JSON.stringify(approvals.at(-1)).includes('Neil'));
      assert.deepEqual((await call('select_rows', { sourceId, table: 'secrets' })).rows,
        [{ n: '9007199254740993', binary: { base64: '/wA=' } }]);
      const strings = await call('select_rows', { sourceId, table: 'strings', orderBy: [{ field: 'id', direction: 'asc' }] });
      assert.deepEqual(strings.rows, [{ id: 1, value: '订单\0suffix' }]);
      assert.equal(strings.reason, 'item_bytes');
      assert.deepEqual((await call('mysql_select_raw_sql', { sourceId,
        sql: 'SELECT value AS title, ? AS TITLE FROM strings WHERE id = 1', params: ['\uFEFFABC\0XYZ'] })).rows,
      [{ title: '订单\0suffix', TITLE: '\uFEFFABC\0XYZ' }]);
      assert.equal((await call('mysql_select_raw_sql', { sourceId, sql: 'SELECT n FROM big ORDER BY n LIMIT 500' })).rows.length, 2);
      await call('mysql_select_raw_sql', { sourceId, sql: 'SELECT id, id FROM items' }, 'INVALID_ARGUMENT');
      for (const sql of ['SELECT 1; SELECT 2', 'PRAGMA table_list', "SELECT * FROM pragma_table_xinfo('items')", 'UPDATE items SET label = NULL']) {
        await call('mysql_select_raw_sql', { sourceId, sql }, 'INVALID_ARGUMENT');
      }
      await call('mysql_select_raw_sql', { sourceId, sql: 'SELECT 1 FROM other.items' }, 'INVALID_ARGUMENT');
      await call('mysql_select_raw_sql', { sourceId: 'short', sql: 'SELECT COUNT(*) FROM big a CROSS JOIN big b CROSS JOIN big c' }, 'REQUEST_CANCELLED');
      // The cancelled request can return before its child process has exited.
      // Reuse the only slot first, then take the independent writer lock.
      assert.deepEqual((await call('select_rows', { sourceId: 'short', table: 'items', columns: ['id'] })).rows, [{ id: 1 }]);
      db.exec('BEGIN EXCLUSIVE');
      try { await call('select_rows', { sourceId: 'short', table: 'items', columns: ['id'] }, 'REQUEST_CANCELLED'); }
      finally { db.exec('ROLLBACK'); }
      assert.deepEqual((await call('mysql_select_raw_sql', { sourceId: 'short', sql: 'SELECT 1 AS n' })).rows, [{ n: 1 }]);
    });

    const item = { sourceId: 'writer', table: 'items', key: { id: 2 } };
    const prepare = async (args: Row) => {
      const { operationId } = await call('mysql_prepare_write', args);
      assert.ok(operationId);
      return { sourceId: args.sourceId, operationId };
    };
    await t.test('approved CRUD, repeat commit, no change, version conflict, metadata drift and rollback', async () => {
      const insert = { ...item, action: 'insert', values: { label: 'test-label' } };
      await call('mysql_prepare_write', { ...insert, sourceId: 'scoped' }, 'SCOPE_DENIED');
      await call('mysql_prepare_write', { ...insert, values: { internal: 'hidden' } }, 'SCOPE_DENIED');
      await call('mysql_prepare_write', { ...insert, values: { label: 'invalid\ud800' } }, 'INVALID_ARGUMENT');
      await call('mysql_prepare_write', { ...insert, table: 'parents' }, 'SCOPE_DENIED');
      approved = false;
      assert.equal((await call('commit_write', await prepare(insert))).code, 'APPROVAL_DENIED');
      assert.equal(db.prepare('SELECT 1 FROM items WHERE id=2').get(), undefined);
      approved = true;
      const operation = await prepare(insert);
      assert.equal((await call('commit_write', operation)).effect, 'inserted');
      const count = approvals.length;
      const approval = approvals.at(-1)!;
      assert.equal(approval.engine, 'sqlite');
      assert.match(String(approval.sql), /^INSERT OR ABORT/);
      assert.deepEqual(approval.params, [2, 'test-label', 0]);
      assert.equal((await call('commit_write', operation)).effect, 'inserted');
      assert.equal((await call('operation_status', operation)).version, 0);
      assert.equal(approvals.length, count);
      const update = { ...item, action: 'update', expectedVersion: 0, values: { label: 'changed' } };
      assert.equal((await call('commit_write', await prepare({ ...update, values: insert.values }))).effect, 'no_change');
      const stale = await prepare(update);
      assert.equal((await call('commit_write', await prepare(update))).version, 1);
      assert.equal((await call('commit_write', stale)).code, 'VERSION_CONFLICT');
      assert.equal(db.prepare('SELECT label FROM items WHERE id=2').get()?.label, 'changed');
      const conflict = await prepare({ ...insert, key: { id: 3 }, values: update.values });
      assert.equal((await call('commit_write', conflict)).code, 'WRITE_REJECTED');
      assert.equal(db.prepare('SELECT count(*) AS n FROM items').get()?.n, 2);
      const remove = { ...item, action: 'delete', expectedVersion: 1 };
      const drift = await prepare(remove);
      db.exec('ALTER TABLE items ADD COLUMN extra TEXT');
      assert.equal((await call('commit_write', drift)).code, 'SCHEMA_CHANGED');
      assert.equal((await call('commit_write', await prepare(remove))).effect, 'deleted');
      assert.equal(db.prepare('SELECT 1 FROM items WHERE id=2').get(), undefined);
      assert.ok(!(await readFile(path.join(journal, 'operations.json'), 'utf8')).includes('test-label'));
    });

    await t.test('unsafe schemas, version boundary, actual stored-value comparison and no implicit side effects', async () => {
      const insert = { sourceId: 'full', action: 'insert', key: { id: 2 }, values: { label: 'unsafe' } };
      for (const table of ['unsafe', 'nullable', 'item_view', 'composite']) {
        await call('mysql_prepare_write', { ...insert, table }, 'SCHEMA_UNSAFE');
      }
      await call('mysql_prepare_write', { ...insert, table: 'items', values: { derived: 'x' } }, 'SCHEMA_UNSAFE');
      await call('mysql_prepare_write', { sourceId: 'full', table: 'bound', key: { id: 1 }, expectedVersion: 0, action: 'delete' }, 'SCHEMA_UNSAFE');
      const count = approvals.length;
      const composite = { sourceId: 'full', action: 'update', table: 'composite', key: { region: 'CN', id: 1 },
        expectedVersion: Number.MAX_SAFE_INTEGER, values: { payload: 'different' } };
      assert.equal((await call('commit_write', await prepare(composite))).code, 'VERSION_LIMIT_REACHED');
      assert.equal(db.prepare('SELECT payload FROM composite').get()?.payload, 'x');
      const same = { sourceId: 'full', action: 'update', table: 'measures', key: { id: 1 }, expectedVersion: 0, values: { amount: '5' } };
      assert.equal((await call('commit_write', await prepare(same))).effect, 'no_change');
      const waiting = await prepare({ ...same, values: { amount: 6 } });
      db.exec('BEGIN IMMEDIATE');
      try {
        const cancelled = await call('commit_write', waiting);
        assert.equal(cancelled.state, 'not_started');
        assert.equal(cancelled.code, 'REQUEST_CANCELLED');
      } finally { db.exec('ROLLBACK'); }
      assert.deepEqual((await call('select_rows', { sourceId: 'full', table: 'measures' })).rows,
        [{ id: 1, amount: 5, version: 0 }]);
      assert.equal(approvals.length, count);
    });

    await t.test('a replacement file cannot receive a preview prepared on the old inode', async () => {
      const pending = await prepare({ ...item, action: 'insert', values: { label: 'new' } });
      await rename(filename, filename + '.old');
      const next = openSqlite(filename, false);
      try {
        next.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT, version INTEGER NOT NULL)');
        assert.equal((await call('commit_write', pending)).code, 'SCHEMA_CHANGED');
        assert.equal(next.prepare('SELECT COUNT(*) AS n FROM items').get()?.n, 0);
      } finally { next.close(); }
    });
  } finally {
    await client.close().catch(() => {});
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
