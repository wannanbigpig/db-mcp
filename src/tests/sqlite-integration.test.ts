import assert from 'node:assert/strict';
import { verifyIdlePing } from './helpers/idle-ping.js';
import { verifyVersionedBatch } from './helpers/schema-writes.js';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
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

test('SQLite binds cursors and native reads to the same file across capacity eviction and idle reload',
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

    source.budgets.idleTimeoutMs = 1;
    await save();
    await reload.recheck();
    for (let n = 0; n < 100 && registry.get(sourceId).status !== 'disconnected'; n++) await wait(5);
    assert.equal(registry.get(sourceId).status, 'disconnected');
    await swap();
    assertFileChanged(await api.call('mysql_select_raw_sql', { sourceId, sql: 'SELECT id FROM items' }));

    // Policy-only changes revoke access state but cannot adopt a different file.
    for (const change of [{ schemaCache: {} }, { schemaCache: { ttlMs: 1000 } },
      { masking: { fields: ['label'] }, healthCheckIntervalMs: 3000 }]) {
      const previous = registry.get(sourceId);
      Object.assign(source, change);
      await save();
      assertFileChanged(await api.call('list_tables', { sourceId }));
      assert.equal(previous.revoked.aborted, true);
    }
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
    let selected: unknown, approved = true, selections = 0;
    const approvals: Row[] = [];
    let reviewPage: ((message: string, title?: string) => boolean) | undefined;
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      if (params.mode !== 'form') throw new Error('Expected a form');
      if (Object.hasOwn(params.requestedSchema.properties, 'approved')) {
        if (reviewPage) return { action: 'accept', content: {
          approved: reviewPage(params.message, params.requestedSchema.properties.approved.title),
        } };
        approvals.push(JSON.parse(params.message.slice(params.message.indexOf('\n') + 1)));
        return { action: 'accept', content: { approved } };
      }
      selections++;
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

    await t.test('native reads without approval, limits, high precision, binary values and cancellation', async () => {
      const sourceId = 'raw', native = { sourceId, database: 'main', sql: 'SELECT id FROM main.items WHERE label = ?', params: ["O'Neil"] };
      const approvedCount = approvals.length;
      assert.deepEqual((await call('mysql_select_raw_sql', native)).rows, [{ id: 1 }]);
      const search = await call('mysql_explain', { ...native, sql: 'EXPLAIN QUERY PLAN SELECT * FROM main.items WHERE id=?', params: [1] });
      assert.match(String(search.rows[0].detail), /SEARCH/);
      const bytecode = await call('mysql_explain', { ...native, format: 'BYTECODE' });
      assert.equal(bytecode.rows[0].opcode, 'Init');
      assert.equal(bytecode.truncated, true);
      assert.equal(approvals.length, approvedCount);
      await call('mysql_explain', { ...native, sql: 'EXPLAIN ANALYZE ' + native.sql }, 'INVALID_ARGUMENT');
      assert.deepEqual((await call('select_rows', { sourceId, table: 'secrets' })).rows,
        [{ n: '9007199254740993', binary: { base64: '/wA=' } }]);
      const strings = await call('select_rows', { sourceId, table: 'strings', orderBy: [{ field: 'id', direction: 'asc' }] });
      assert.deepEqual(strings.rows, [{ id: 1, value: '订单\0suffix' }]);
      assert.equal(strings.reason, 'item_bytes');
      assert.deepEqual((await call('mysql_select_raw_sql', { sourceId,
        sql: 'SELECT value AS title, ? AS TITLE FROM strings WHERE id = 1', params: ['\uFEFFABC\0XYZ'] })).rows,
      [{ title: '订单\0suffix', TITLE: '\uFEFFABC\0XYZ' }]);
      assert.equal((await call('mysql_select_raw_sql', { sourceId, sql: 'SELECT n FROM big ORDER BY n LIMIT 500' })).rows.length, 2);
      const all = { sourceId: 'short', sql: 'SELECT * FROM big' };
      assert.equal((await call('mysql_select_raw_sql', all)).rows.length, 100);
      assert.equal((await call('mysql_select_raw_sql', { ...all, limit: 125 })).rows.length, 125);
      assert.equal((await call('select_rows', { sourceId: 'full', table: 'big' })).rows.length, 100);
      assert.deepEqual((await call('mysql_select_raw_sql', { ...all,
        sql: 'SELECT end, over, interval FROM (SELECT 1 AS end, 2 AS over, 3 AS interval) t' })).rows,
      [{ end: 1, over: 2, interval: 3 }]);
      assert.deepEqual((await call('mysql_select_raw_sql', { ...all,
        sql: 'SELECT COUNT(*) AS total FROM (SELECT n FROM big LIMIT 500) t' })).rows, [{ total: 500 }]);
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

    await t.test('SQLite conditional batch writes through stdio', async () => {
      await verifyVersionedBatch(call, 'mysql_prepare_write', { sourceId: 'writer', table: 'items' }, [{ id: 20 }, { id: 21 }], 'label');
      assert.equal(db.prepare('SELECT count(*) AS n FROM items WHERE id IN (20,21)').get()?.n, 0);
    });
    const item = { sourceId: 'writer', table: 'items', key: { id: 2 } };
    const prepare = async (args: Row) => {
      const { operationId } = await call('mysql_prepare_write', args);
      assert.ok(operationId);
      return { sourceId: args.sourceId, operationId };
    };
    await t.test('explicit source and database skip selection but each mutation still needs approval', async () => {
      const before = selections;
      const first = approvals.length;
      const reader = { sourceId: 'raw', database: 'main', sql: 'SELECT label FROM items WHERE id = 1' };
      const target = { sourceId: 'writer', database: 'main', table: 'items' };
      approved = false;
      try {
        assert.deepEqual((await call('mysql_select_raw_sql', reader)).rows, [{ label: "O'Neil" }]);
        for (const change of [
          { action: 'insert', key: { id: 2 }, values: { label: 'denied' } },
          { action: 'update', key: { id: 1 }, expectedVersion: 0, values: { label: 'denied' } },
          { action: 'delete', key: { id: 1 }, expectedVersion: 0 },
        ]) {
          const operation = await prepare({ ...target, ...change });
          assert.equal((await call('commit_write', operation)).code, 'APPROVAL_DENIED');
        }
        assert.deepEqual(approvals.slice(first).map(row => row.action), ['insert', 'update', 'delete']);
        assert.equal(selections, before);
        assert.deepEqual(db.prepare('SELECT id, label FROM items ORDER BY id').all().map(row => ({ ...row })),
          [{ id: 1, label: "O'Neil" }]);
      } finally { approved = true; }
    });
    await t.test('paged write reviews require an explicit final approval before any SQLite insert', async () => {
      const items = Array.from({ length: 16 }, (_, i) =>
        ({ action: 'insert', key: { id: 1000 + i }, values: { label: '订单-' + i } }));
      const count = () => db.prepare('SELECT count(*) AS n FROM items WHERE id BETWEEN 1000 AND 1015').get()?.n;
      try {
        for (const allow of [false, true]) {
          const args = await prepare({ sourceId: 'writer', table: 'items', items });
          const titles: string[] = [];
          reviewPage = (message, title) => {
            assert.equal(count(), 0);
            assert.ok(message.includes(String(args.operationId)));
            titles.push(title!);
            if (!allow && titles.length === 2) return false;
            return true;
          };
          const result = await call('commit_write', args);
          assert.equal(titles[0], '已核对本页，继续查看（尚未批准）');
          if (allow) {
            assert.equal(titles.at(-1), '批准本次写入');
            assert.equal(result.completed, items.length);
            assert.equal(count(), items.length);
          } else {
            assert.equal(titles.length, 2);
            assert.equal(result.code, 'APPROVAL_DENIED');
            assert.equal(count(), 0);
          }
        }
      } finally {
        reviewPage = undefined;
        db.exec('DELETE FROM items WHERE id BETWEEN 1000 AND 1015');
      }
    });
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

test('SQLite preserves the worker byte limit after masking and skips inference with missing types',
  { skip: !supported, timeout: 30000 }, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-masked-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'catalog.db');
    const db = openSqlite(filename, false);
    try {
      db.exec('CREATE TABLE users(id PRIMARY KEY); CREATE TABLE orders(user_id); CREATE TABLE notes(id INTEGER PRIMARY KEY, memo TEXT)');
      const insert = db.prepare('INSERT INTO notes(memo) VALUES (?)');
      for (let n = 0; n < 6; n++) insert.run('x'.repeat(620));
    } finally { db.close(); }
    const sourceId = 'file';
    const registry = new SourceRegistry(parseV2Config({ version: 4, instance: { name: 'notes', environment: 'test' },
      sources: [{ id: sourceId, engine: 'sqlite', filename, masking: { fields: ['memo'] }, access: { rawSql: true },
        budgets: { maxResponseBytes: 1024, maxItemBytes: 800 } }] }), createAdapterFactory());
    t.after(() => registry.close());
    const api = new Dispatcher(registry);
    const call = async (tool: string, args: object) =>
      JSON.parse((await api.call(tool, { sourceId, ...args }, undefined, async () => 'accept')).content[0].text);
    assert.equal((await call('select_rows', { table: 'notes', columns: ['id'] })).rows.length, 6);
    for (const result of [await call('select_rows', { table: 'notes', limit: 10 }),
      await call('mysql_select_raw_sql', { sql: 'SELECT id, memo FROM notes', limit: 10 })]) {
      assert.ok(result.rows.length > 0 && result.rows.length < 6);
      assert.ok(result.rows.every((item: Row) => item.memo === '[REDACTED]'));
      assert.equal(result.truncated, true);
      assert.equal(result.reason, 'response_bytes');
    }
    const description = await call('describe_table', { tables: ['users', 'orders'], include: ['inferred_relationships'] });
    assert.deepEqual(description.rows.map((item: Row) => [item.kind, item.type]), [['column', ''], ['column', '']]);
  });

test('SQLite concurrent relationship pages enforce escaped response limits independently after cache expiry',
  { skip: !supported, timeout: 30000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-sqlite-pages-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filename = path.join(dir, 'pages.db');
    const db = openSqlite(filename, false);
    // The second name fits as raw metadata but exceeds the wire limit after JSON escaping.
    try { db.exec('CREATE TABLE orders(user_id INTEGER); CREATE TABLE users("' + '\\'.repeat(260) + '" INTEGER)'); }
    finally { db.close(); }
    const sourceId = 'file';
    const registry = new SourceRegistry(parseV2Config({ version: 4, instance: { name: 'pages', environment: 'test' },
      sources: [{ id: sourceId, engine: 'sqlite', filename, schemaCache: { ttlMs: 10 },
        budgets: { maxResponseBytes: 1024, maxItemBytes: 980 } }] }), createAdapterFactory());
    t.after(() => registry.close());
    const a = new Dispatcher(registry), b = new Dispatcher(registry);
    const describe = async (app: Dispatcher, cursor?: string) => JSON.parse((await app.call('describe_table', {
      sourceId, tables: ['orders', 'users'], include: ['inferred_relationships'], limit: 1, cursor,
    })).content[0].text);
    const first = await describe(a);
    assert.ok(first.nextCursor);
    assert.equal(first.rows[0].name, 'user_id');
    await wait(20);
    const [next, other] = await Promise.all([describe(a, first.nextCursor), describe(b)]);
    assert.equal(next.error.details.reason, 'response_too_large');
    assert.deepEqual(other.rows, first.rows);
    assert.ok(other.nextCursor && first.nextCursor !== other.nextCursor);
  });

test('SQLite probe cleanup leaves room for two insert previews with one execution and one queue slot',
  { skip: !supported || !process.getuid, timeout: 30000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-sqlite-probe-'));
    const filename = path.join(dir, 'items.db'), file = path.join(dir, 'config.json');
    const journal = path.join(dir, 'journal');
    const db = openSqlite(filename, false);
    let reload: ConfigReload | undefined;
    let finish!: () => void, probing = false;
    const cleanup = new Promise<void>(resolve => { finish = resolve; });
    t.after(async () => {
      finish();
      try { await reload?.close(); }
      finally { db.close(); await rm(dir, { recursive: true, force: true }); }
    });
    await mkdir(journal, { mode: 0o700 });
    db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT, version INTEGER NOT NULL)');
    const sourceId = 'edit';
    const budgets = { maxConnections: 1, maxConcurrent: 1, maxQueued: 1 };
    const data = { version: 4, instance: { name: 'probes', environment: 'test', budgets, journal: { directory: journal } },
      sources: [{ engine: 'sqlite', id: sourceId, filename, budgets, healthCheckIntervalMs: 100, writes: { actions: ['insert'] } }] };
    await writeFile(file, JSON.stringify(data), { mode: 0o600 });
    const registry = new SourceRegistry(parseV2Config(data), createAdapterFactory());
    reload = new ConfigReload(file, registry);
    await reload.start();
    const app = new Dispatcher(registry, undefined, undefined, reload);
    const call = async (tool: string, args: object, approve?: () => Promise<'accept'>) =>
      JSON.parse((await app.call(tool, { sourceId, ...args }, undefined, approve)).content[0].text);
    assert.deepEqual((await call('ping', {})).rows, [{ ok: true }]);
    const entry = registry.get(sourceId);
    const adapter = entry.connection!.adapter;
    const read = adapter.read.bind(adapter);
    // Hold only the iterator teardown after the real background SQLite worker has replied.
    adapter.read = async function* (plan, signal) {
      try { yield* read(plan, signal); }
      finally { if (plan.tool === 'ping') { probing = true; await cleanup; } }
    };
    // Health timers are unref'ed, so keep the test alive until the probe arrives.
    for (let i = 0; i < 500 && !probing; i++) await wait(10);
    assert.ok(probing);
    const prepare = (id: number) => call('mysql_prepare_write', {
      table: 'items', action: 'insert', key: { id }, values: { label: 'item-' + id },
    });
    const previews = Promise.all([prepare(1), prepare(2)]);
    const overflow = await prepare(3);
    assert.equal(overflow.error?.details?.reason, 'queue_full');
    assert.equal(registry.globalLimiter.snapshot().queued, 1);
    finish();
    const prepared = await previews;
    assert.deepEqual(prepared.map(result => result.state ?? result.error?.details?.reason), ['prepared', 'prepared']);
    const commits = await Promise.all(prepared.map(({ operationId }) => call('commit_write', { operationId }, async () => 'accept')));
    assert.deepEqual(commits.map(result => result.state), ['success', 'success']);
    assert.deepEqual(db.prepare('SELECT * FROM items ORDER BY id').all().map(row => ({ ...row })), [
      { id: 1, label: 'item-1', version: 0 }, { id: 2, label: 'item-2', version: 0 },
    ]);
    for (const limiter of [registry.globalLimiter, entry.limiter]) {
      assert.equal(limiter.snapshot().active, 0);
      assert.equal(limiter.snapshot().queued, 0);
    }
  });

test('SQLite cached reads, policy revocation and duplicate commits during a timer reload',
  { skip: !supported || !process.getuid, timeout: 30000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-sqlite-policy-'));
    let service: ConfigReload | undefined;
    t.after(async () => {
      try { await service?.close(); }
      finally { await rm(dir, { recursive: true, force: true }); }
    });
    const filename = path.join(dir, 'items.db'), file = path.join(dir, 'config.json');
    const journal = path.join(dir, 'journal');
    await mkdir(journal, { mode: 0o700 });
    const db = openSqlite(filename, false);
    t.after(() => db.close());
    db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT, version INTEGER NOT NULL)');
    const sourceId = 'edit';
    const save = async (ttlMs: number, timers = false) => {
      const data = { version: 4, instance: { name: 'policy', environment: 'test', journal: { directory: journal } },
        sources: [{ engine: 'sqlite', id: sourceId, filename, schemaCache: { ttlMs }, masking: { fields: ['label'] },
          healthCheckIntervalMs: timers ? 10 : 0, budgets: { idleTimeoutMs: timers ? 40 : 0, maxConnections: 1 },
          writes: { actions: ['insert'] } }] };
      await writeFile(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
      await rename(file + '.tmp', file);
      return parseV2Config(data);
    };
    const registry = new SourceRegistry(await save(60000), createAdapterFactory());
    const reload = service = new ConfigReload(file, registry);
    await reload.start();
    const app = new Dispatcher(registry, undefined, undefined, reload);
    const call = async (tool: string, args: object, approve?: () => Promise<'accept'>) =>
      JSON.parse((await app.call(tool, { sourceId, ...args }, undefined, approve)).content[0].text);
    const prepare = async (id: number) => {
      const { operationId } = await call('mysql_prepare_write', { table: 'items', action: 'insert', key: { id }, values: { label: 'demo' } });
      assert.ok(operationId);
      return { operationId };
    };
    const table = { table: 'items' };
    const cached = await call('describe_table', table);
    assert.equal(cached.rows.length, 3);
    const stale = await prepare(1);
    const denied = await call('commit_write', stale, async () => {
      await save(30000);
      return 'accept';
    });
    assert.equal(denied.state, 'not_started');
    assert.equal(denied.code, 'SCOPE_DENIED');
    const current = await prepare(2);
    assert.deepEqual(await call('describe_table', table), cached);
    const live = registry.get(sourceId).connection;
    let approvals = 0;
    const commit = () => call('commit_write', current, async () => {
      approvals++;
      await save(30000, true);
      assert.deepEqual(await call('describe_table', table), cached);
      await wait(100);
      assert.ok(live && !live.signal.aborted && registry.get(sourceId).connection === live);
      return 'accept';
    });
    const [first, second] = await Promise.all([commit(), commit()]);
    assert.equal(first.state, 'success');
    assert.deepEqual(second, first);
    for (let i = 0; i < 100 && registry.connectionStatus().reserved; i++) await wait(10);
    assert.equal(registry.connectionStatus().reserved, 0);
    assert.deepEqual(await commit(), first);
    assert.equal(approvals, 1);
    assert.deepEqual(db.prepare('SELECT * FROM items').all().map(row => ({ ...row })), [{ id: 2, label: 'demo', version: 0 }]);
    assert.equal((await call('select_rows', table)).rows[0].label, '[REDACTED]');

    const batch = await call('mysql_prepare_write', { ...table, items: [3, 4, 5].map(id =>
      ({ action: 'insert', key: { id }, values: { label: 'batch' } })) });
    const writer = registry.get(sourceId).connection!.adapter.writer!;
    const write = writer.write.bind(writer);
    let sent = 0;
    writer.write = async (...args) => {
      const result = await write(...args);
      if (++sent === 1) await save(20000, true);
      return result;
    };
    const submit = () => call('commit_write', { operationId: batch.operationId }, async () => 'accept');
    const [partial, repeated] = await Promise.all([submit(), submit()]);
    assert.deepEqual([partial.state, partial.code, partial.completed, partial.directAffected], ['failed', 'SCOPE_DENIED', 1, 1]);
    assert.deepEqual(repeated, partial);
    assert.equal(sent, 1);
    assert.deepEqual(db.prepare('SELECT id FROM items ORDER BY id').all().map(row => row.id), [2, 3]);
    assert.deepEqual(await submit(), partial);
    for (let i = 0; i < 100 && registry.connectionStatus().reserved; i++) await wait(10);
    assert.equal(registry.connectionStatus().reserved, 0);
  });

test('SQLite batches, relationship evidence, cached schema refresh and revocation share the same source lifecycle',
  { skip: !supported, timeout: 30000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-catalog-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const filename = path.join(dir, 'fixture.db'), config = path.join(dir, 'sources.json');
    const db = openSqlite(filename, false);
    try {
      db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, email TEXT, private TEXT);
        INSERT INTO users VALUES(1,'alice@example.test','original');
        CREATE TABLE orders(id INTEGER PRIMARY KEY, user_id INTEGER, secret TEXT);
        CREATE TABLE audit(id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id));
        CREATE TABLE events(id INTEGER PRIMARY KEY, user_id TEXT);`);
    } finally { db.close(); }
    const sourceId = 'file';
    const source = { id: sourceId, engine: 'sqlite', filename, masking: { fields: ['private'] }, schemaCache: {},
      healthCheckIntervalMs: 2000, budgets: { maxConnections: 1, idleTimeoutMs: 0 } };
    const save = async (extra = {}) => {
      const value = { version: 4, instance: { name: 'cache', environment: 'test' }, sources: [{ ...source, ...extra }] };
      await writeFile(config + '.tmp', JSON.stringify(value), { mode: 0o600 });
      await rename(config + '.tmp', config);
      return parseV2Config(value);
    };
    const registry = new SourceRegistry(await save(), createAdapterFactory());
    const reload = new ConfigReload(config, registry);
    t.after(() => reload.close());
    await reload.start();
    const api = new Dispatcher(registry, undefined, undefined, reload);
    const call = async (args: object, tool = 'describe_table') => JSON.parse((await api.call(tool, { sourceId, ...args })).content[0].text);
    assert.deepEqual((await call({ table: 'users' }, 'select_rows')).rows, [{ id: 1, email: 'al***@example.test', private: '[REDACTED]' }]);
    const adapter = registry.get(sourceId).connection!.adapter as unknown as { startWorker(): unknown };
    const workers = t.mock.method(adapter, 'startWorker');
    const tables = ['orders', 'users', 'audit', 'events'];
    const analysis = await call({ tables, include: ['table_comment', 'indexes', 'foreign_keys', 'inferred_relationships'] });
    assert.equal(analysis.error, undefined, JSON.stringify(analysis.error));
    assert.equal(workers.mock.callCount(), 1);
    assert.equal(analysis.truncated, false);
    assert.deepEqual(analysis.rows.filter((r: Row) => r.kind === 'inferred_relationship'), [{
      kind: 'inferred_relationship', inferred: true, table: 'orders', columns: ['user_id'],
      referencedTable: 'users', referencedColumns: ['id'], confidence: 'high', evidence: ['name', 'type', 'unique_index'],
    }]);
    assert.equal(analysis.rows.find((r: Row) => r.kind === 'foreign_key').table, 'audit');
    const args = { tables, include: ['table_comment', 'indexes', 'foreign_keys'] };
    const full = await call(args);
    assert.equal(full.error, undefined, JSON.stringify(full.error));
    assert.equal(full.rows.filter((row: Row) => row.kind === 'table').length, 4);
    const small = await call({ ...args, limit: 2 });
    assert.ok(small.nextCursor, JSON.stringify(small.error));
    const combined = [...small.rows];
    let cursor = small.nextCursor;
    while (cursor) {
      const before = workers.mock.callCount();
      const page = await call({ ...args, limit: 3, cursor });
      assert.ok(Array.isArray(page.rows), JSON.stringify(page.error));
      assert.equal(workers.mock.callCount() - before, 1);
      combined.push(...page.rows);
      assert.ok(combined.length <= full.rows.length);
      cursor = page.nextCursor;
    }
    assert.deepEqual(combined, full.rows);
    const cached = await call({ tables });
    const edit = openSqlite(filename, false);
    try { edit.exec('ALTER TABLE users ADD COLUMN added TEXT'); } finally { edit.close(); }
    assert.deepEqual(await call({ tables }), cached);
    const fresh = await call({ tables, refresh: true });
    assert.ok(fresh.rows.some((row: Row) => row.name === 'added'));
    assert.deepEqual(await call({ tables }), fresh);
    await rename(filename, filename + '.original');
    openSqlite(filename, false).close();
    assert.equal((await call({ tables })).error.code, 'SCHEMA_CHANGED');
    await rename(filename + '.original', filename);
    const entry = registry.get(sourceId);
    await save({ access: { tables: ['users'], columns: { users: ['id'] }, allowedTools: ['describe_table'] } });
    assert.equal((await call({ tables })).error.code, 'SCOPE_DENIED');
    assert.equal(entry.revoked.aborted, true);
    assert.equal(registry.get(sourceId).status, 'disconnected');
    assert.deepEqual((await call({ tables: ['users'] })).rows.map((row: Row) => row.name), ['id']);
    await save();
    assert.equal((await call({ ...args, cursor: small.nextCursor })).error.details.reason, 'invalid_cursor');
    assert.deepEqual(await call({ tables }), fresh);
    await save({ budgets: { ...source.budgets, idleTimeoutMs: 10 }, healthCheckIntervalMs: 0 });
    await reload.recheck();
    for (let i = 0; i < 100 && registry.connectionStatus().reserved; i++) await wait(10);
    assert.equal(registry.connectionStatus().reserved, 0);
    const offline = openSqlite(filename, false);
    try { offline.exec('ALTER TABLE users ADD COLUMN later TEXT'); } finally { offline.close(); }
    assert.ok((await call({ tables })).rows.some((row: Row) => row.name === 'later'));
  });

test('SQLite deadline reaps a batch worker stalled after its final reply and returns idle capacity',
  { skip: !supported || !process.getuid, timeout: 10000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-sqlite-teardown-'));
    const filename = path.join(dir, 'items.db'), file = path.join(dir, 'config.json');
    const db = openSqlite(filename, false);
    let service: ConfigReload | undefined;
    t.after(async () => { await service?.close(); db.close(); await rm(dir, { recursive: true, force: true }); });
    db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT, version INTEGER NOT NULL)');
    const sourceId = 'edit';
    const config = { version: 4, instance: { name: 'worker', environment: 'test', journal: { directory: dir } },
      sources: [{ id: sourceId, engine: 'sqlite', filename, writes: { actions: ['insert'] },
        budgets: { maxConcurrent: 1, maxConnections: 1, queryTimeoutMs: 1000, idleTimeoutMs: 100 } }] };
    await writeFile(file, JSON.stringify(config), { mode: 0o600 });
    const registry = new SourceRegistry(parseV2Config(config), createAdapterFactory());
    const reload = service = new ConfigReload(file, registry);
    await reload.start();
    const api = new Dispatcher(registry, undefined, undefined, reload);
    assert.ok(!(await api.call('ping', { sourceId })).isError);
    const adapter = registry.get(sourceId).connection!.adapter;
    const writer = adapter.writer!;
    const preview = writer.preview.bind(writer);
    let stalled = false;
    t.mock.method(writer, 'preview', async (...args: Parameters<typeof preview>) => {
      const result = await preview(...args);
      const worker = Reflect.get(adapter, 'batches').get(args[1]);
      // The database has closed. Simulate a child that never handles the finish message.
      t.mock.method(worker, 'send', (command: string) => {
        assert.equal(command, 'finish'); stalled = true; return true;
      });
      return result;
    });
    const response = await api.call('mysql_prepare_write', { sourceId, table: 'items',
      items: [{ action: 'insert', key: { id: 1 }, values: { label: 'one' } }] });
    assert.equal(JSON.parse(response.content[0].text).error.code, 'REQUEST_CANCELLED');
    assert.equal(stalled, true);
    const deadline = Date.now() + 2000;
    while (registry.connectionStatus().reserved && Date.now() < deadline) await wait(10);
    assert.equal(registry.globalLimiter.snapshot().active, 0);
    assert.equal(registry.connectionStatus().reserved, 0);
    assert.equal(Reflect.get(adapter, 'workers').size, 0);
    assert.ok(!(await api.call('ping', { sourceId })).isError);
  });

test('SQLite full batch uses default limits, preserves individual transactions and rejects reused keys in held operations',
  { skip: !supported, timeout: 30000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-sqlite-batch-'));
    const file = path.join(dir, 'fixture.json'), filename = path.join(dir, 'items.db');
    const db = openSqlite(filename, false);
    let service: ConfigReload | undefined;
    t.after(async () => { await service?.close(); db.close(); await rm(dir, { recursive: true, force: true }); });
    db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT, version INTEGER NOT NULL)');
    const sourceId = 'test';
    const config = { version: 4, instance: { name: 'batch', environment: 'test', journal: { directory: dir } },
      sources: [{ id: sourceId, engine: 'sqlite', filename, writes: { actions: ['insert', 'update', 'delete'] } }] };
    await writeFile(file, JSON.stringify(config), { mode: 0o600 });
    const registry = new SourceRegistry(parseV2Config(config), createAdapterFactory());
    const reload = service = new ConfigReload(file, registry);
    await reload.start();
    const api = new Dispatcher(registry, undefined, undefined, reload);
    const call = async (name: string, args: object) =>
      JSON.parse((await api.call(name, { sourceId, ...args }, undefined, async () => 'accept')).content[0].text);
    const prepare = async (request: object) => {
      const result = await call('mysql_prepare_write', { table: 'items', ...request });
      assert.ok(result.operationId, JSON.stringify(result));
      return { operationId: result.operationId };
    };
    const commit = (id: object) => call('commit_write', id);
    const insert = (id: number, label = 'created') => ({ action: 'insert', key: { id }, values: { label } });
    const remove = (id: number) => ({ action: 'delete', key: { id }, expectedVersion: 0 });
    const fullId = await prepare({ items: Array.from({ length: 100 }, (_, i) => insert(i)) });
    const checkpoints = new Set<bigint>();
    const storage = reload.operations!.journal;
    const save = storage.progress.bind(storage);
    const saves = t.mock.method(storage, 'progress', async (...args: Parameters<typeof save>) => {
      await save(...args);
      const detail = await stat(path.join(dir, 'write-v2-' + args[0] + '.json'), { bigint: true });
      checkpoints.add(detail.ino);
      assert.equal(storage.get(args[0])?.completed, args[1]);
    });
    const full = await commit(fullId);
    assert.equal(full.completed, 100, JSON.stringify(full));
    assert.equal(saves.mock.callCount(), 99);
    saves.mock.restore();
    assert.equal(checkpoints.size, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM items').get()?.n, 100);
    const stale = await prepare(remove(2));
    const batch = await prepare({ items: [remove(1), remove(2), remove(3)] });
    const journal = reload.operations!.journal;
    const progress = journal.progress.bind(journal);
    t.mock.method(journal, 'progress', async (...args: Parameters<typeof progress>) => {
      await progress(...args);
      if (args[0] === batch.operationId && args[1] === 1) {
        assert.equal((await commit(await prepare(remove(2)))).state, 'success');
        assert.equal((await commit(await prepare(insert(2, 'replacement')))).state, 'success');
      }
    });
    const partial = await commit(batch);
    assert.deepEqual([partial.state, partial.completed, partial.code], ['failed', 1, 'VERSION_CONFLICT']);
    assert.deepEqual(await commit(batch), partial);
    assert.equal((await commit(stale)).code, 'VERSION_CONFLICT');
    assert.deepEqual(db.prepare('SELECT id, label FROM items WHERE id BETWEEN 1 AND 3 ORDER BY id').all()
      .map(row => [row.id, row.label]), [[2, 'replacement'], [3, 'created']]);
    assert.equal((await commit(await prepare(remove(2)))).state, 'success');
  });
