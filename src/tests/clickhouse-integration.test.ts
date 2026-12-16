import { verifySchemaWrites } from './helpers/schema-writes.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ClickHouseLogLevel, createClient } from '@clickhouse/client';
import { parseV2Config } from '../config/v2.js';
import { createReadAdapter } from '../runtime/adapters.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SourceRegistry } from '../runtime/sources.js';
import { verifyTableDescription } from './helpers/table-description.js';

const exec = promisify(execFile);
const image = process.env.DB_MCP_CLICKHOUSE_TEST_IMAGE ?? 'clickhouse/clickhouse-server:25.8.33.6-alpine';

test('isolated ClickHouse: metadata, precision and approved native reads',
  { skip: process.env.DB_MCP_DOCKER_TESTS !== '1', timeout: 180_000 }, async () => {
    const name = 'db-mcp-test-clickhouse-' + randomUUID().slice(0, 8);
    const password = 'test_' + randomUUID().replaceAll('-', '');
    const docker = async (...args: string[]) => (await exec('docker', args, { timeout: 120_000 })).stdout.trim();
    let registry: SourceRegistry | undefined;
    let admin: ReturnType<typeof createClient> | undefined;
    try {
      await docker('run', '--rm', '-d', '--name', name, '--label', 'db-mcp.isolated-test=true', '-p', '127.0.0.1::8123',
        '-e', 'CLICKHOUSE_DB=pg_reporting', '-e', 'CLICKHOUSE_USER=fixture_admin', '-e', 'CLICKHOUSE_PASSWORD=' + password,
        '-e', 'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1', image);
      const port = Number((await docker('port', name, '8123')).split(':').at(-1));
      assert.ok(Number.isSafeInteger(port) && port > 0);
      admin = createClient({ url: 'http://127.0.0.1:' + port, database: 'pg_reporting', username: 'fixture_admin', password,
        request_timeout: 1000, log: { level: ClickHouseLogLevel.OFF } });
      let started = false;
      for (let attempt = 0; attempt < 100 && !started; attempt++) {
        try { await admin.command({ query: 'SELECT 1' }); started = true; }
        catch { await sleep(100); }
      }
      assert.equal(started, true, 'isolated ClickHouse did not start');
      for (const query of [
        `CREATE TABLE reports (id UInt64 COMMENT 'Public ID', amount Decimal(22, 4), enabled Bool, label String, optional Nullable(UInt32), ` +
        `secret String COMMENT 'Private column', INDEX ix_amount amount TYPE minmax GRANULARITY 1, ` +
        `INDEX ix_hidden secret TYPE bloom_filter GRANULARITY 1, INDEX ix_expression length(label) TYPE minmax GRANULARITY 1) ` +
        `ENGINE MergeTree ORDER BY id COMMENT 'Fixture table'`,
        `INSERT INTO reports VALUES (9007199254740993, 123456789101112.1234, true, 'O\\'Neil', NULL, 'private')`,
        `CREATE TABLE hidden (id UInt8) ENGINE Memory`,
        `CREATE VIEW delayed AS SELECT number AS id, sleepEachRow(0.1) AS delay FROM numbers(10)`,
        `CREATE TABLE native_items (id UInt64, amount Decimal(22,4), label String) ENGINE MergeTree ORDER BY id`,
        `INSERT INTO native_items VALUES (9007199254740993, 123456789101112.1234, 'exact-row')`,
        `CREATE TABLE measures (id UInt8, price Decimal(10,2), discount Nullable(Decimal(10,2)), reading Nullable(Float64), f Float32, label String) ENGINE Memory`,
        `INSERT INTO measures VALUES (1,1.23,1.23,nan,inf,'nan'), (2,0,0,inf,-inf,'inf'), (3,-1.20,NULL,-inf,-nan,'-inf'), (4,4.5,NULL,NULL,0.5,'1.239')`,
        ...['0invalid', 'constructor', 'order-items', 'r'.repeat(64)].map(table =>
          'CREATE TABLE `' + table + '` (id UInt8) ENGINE Memory'),
        `CREATE TABLE native_alias (id UInt64, calculated UInt64 ALIAS id+id) ENGINE Memory`,
        `CREATE TABLE native_file (id UInt64) ENGINE File(TSV)`,
        `CREATE TABLE native_policy (id UInt64) ENGINE Memory`,
        `CREATE ROW POLICY filter_native ON pg_reporting.native_policy FOR SELECT USING id > 0 TO ALL`,
        `CREATE USER fixture_reader IDENTIFIED WITH sha256_password BY '${password}' SETTINGS readonly = 2`,
        'GRANT SELECT (id, amount, enabled, label, optional) ON pg_reporting.reports TO fixture_reader',
        'GRANT SELECT ON pg_reporting.delayed TO fixture_reader',
        ...['0invalid', 'constructor', 'order-items', 'r'.repeat(64)].map(table =>
          'GRANT SELECT ON pg_reporting.`' + table + '` TO fixture_reader'),
        'GRANT SELECT ON system.databases TO fixture_reader',
        'GRANT SELECT ON system.tables TO fixture_reader',
        'GRANT SELECT ON system.columns TO fixture_reader',
        'GRANT SELECT ON system.data_skipping_indices TO fixture_reader',
        ...['raw_reader', 'raw_writer', 'raw_role', 'raw_column'].flatMap(user => [
          `CREATE USER ${user} IDENTIFIED WITH sha256_password BY '${password}' SETTINGS readonly = 2`,
          ...['databases', 'tables', 'columns'].map(table => `GRANT SELECT ON system.${table} TO ${user}`),
          `GRANT SELECT(database, table) ON system.row_policies TO ${user}`,
        ]),
        'GRANT SELECT ON pg_reporting.* TO raw_reader',
        'GRANT SELECT, INSERT ON pg_reporting.native_items TO raw_writer',
        'CREATE ROLE native_reader_role',
        'GRANT SELECT ON pg_reporting.native_items TO native_reader_role',
        'GRANT native_reader_role TO raw_role',
        'GRANT SELECT(id) ON pg_reporting.native_items TO raw_column',
      ]) await admin.command({ query });

      const source = { engine: 'clickhouse', host: '127.0.0.1', port, database: 'pg_reporting', username: 'fixture_reader', password,
        tls: { mode: 'disabled' }, budgets: { maxConnections: 1, queryTimeoutMs: 5000 } };
      for (const query of [
        `CREATE USER appender IDENTIFIED WITH sha256_password BY '${password}'`,
        'CREATE TABLE editable (id UInt32, label String) ENGINE MergeTree ORDER BY id',
        'GRANT SELECT, INSERT ON pg_reporting.editable TO appender',
        ...['tables', 'columns', 'databases'].map(table => 'GRANT SELECT ON system.' + table + ' TO appender'),
      ]) await admin.command({ query });
      await verifySchemaWrites({ ...source, username: 'appender' }, 'pg_reporting', async () => {
        await admin!.command({ query: 'REVOKE SELECT ON pg_reporting.editable FROM appender' });
        await admin!.command({ query: 'GRANT SELECT(id) ON pg_reporting.editable TO appender' });
      });
      const config = parseV2Config({ version: 4, instance: { name: 'test-clickhouse', environment: 'test' }, sources: [
        { ...source, id: 'reports', access: { tables: ['pg_reporting.reports'], columns: { 'pg_reporting.reports': ['id', 'amount', 'enabled', 'label', 'optional'] } } },
        { ...source, id: 'narrow', access: { tables: ['pg_reporting.reports'], columns: { 'pg_reporting.reports': ['id'] } } },
        { ...source, id: 'wide' },
        { ...source, id: 'masked', masking: { fields: ['label'] }, schemaCache: {}, healthCheckIntervalMs: 2000,
          access: { tables: ['pg_reporting.reports', 'pg_reporting.delayed'],
            columns: { 'pg_reporting.reports': ['label'], 'pg_reporting.delayed': ['id'] } } },
        ...['raw_reader', 'raw_writer', 'raw_role', 'raw_column'].map(username => ({
          ...source, id: username, username, access: { rawSql: true },
        })),
      ] });
      registry = new SourceRegistry(config, createReadAdapter);
      const dispatcher = new Dispatcher(registry);
      const call = async (name: string, args: Record<string, unknown> = {}, id = 'reports', signal?: AbortSignal) => {
        const reply = await dispatcher.call(name, { sourceId: id, ...args }, signal);
        return JSON.parse(reply.content[0].text);
      };

      assert.deepEqual((await call('list_schemas')).rows, [{ schema: 'pg_reporting' }]);
      const batch = { tables: ['reports', 'delayed'] };
      const meta = await call('describe_table', batch, 'masked');
      assert.deepEqual(meta.rows.map((row: { table: string; name: string }) => row.table + '.' + row.name),
        ['delayed.id', 'reports.label']);
      assert.deepEqual(await call('describe_table', batch, 'masked'), meta);
      assert.deepEqual((await call('select_rows', { table: 'reports', columns: ['label'], limit: 1 }, 'masked')).rows,
        [{ label: '[REDACTED]' }]);
      assert.deepEqual((await call('list_tables')).rows, [{ name: 'reports', type: 'MergeTree', comment: 'Fixture table' }]);
      assert.deepEqual((await call('list_tables', {}, 'wide')).rows.map((row: { name: string }) => row.name), ['delayed', 'reports']);
      const firstTable = await call('list_tables', { limit: 1 }, 'wide');
      assert.equal(firstTable.rows[0].name, 'delayed');
      assert.ok(firstTable.nextCursor);
      const lastTable = await call('list_tables', { limit: 1, cursor: firstTable.nextCursor }, 'wide');
      assert.deepEqual(lastTable.rows, [{ name: 'reports', type: 'MergeTree', comment: 'Fixture table' }]);
      assert.equal(lastTable.nextCursor, undefined);
      const table = { table: 'reports' };
      const columns = (await call('describe_table', table, 'wide')).rows;
      assert.deepEqual(columns.map((row: { name: string }) => row.name), ['id', 'amount', 'enabled', 'label', 'optional']);
      assert.deepEqual(columns[0], { name: 'id', type: 'UInt64', nullable: false, comment: 'Public ID' });
      assert.deepEqual(columns[4], { name: 'optional', type: 'Nullable(UInt32)', nullable: true });

      const first = await call('list_indexes', { ...table, limit: 1 });
      assert.deepEqual(first.rows, [{ name: 'PRIMARY', columns: ['id'], unique: false, type: 'primary' }]);
      assert.equal(typeof first.nextCursor, 'string');
      const second = await call('list_indexes', { ...table, cursor: first.nextCursor });
      assert.deepEqual(second.rows, [{ name: 'ix_amount', columns: ['amount'], unique: false, type: 'minmax' }]);
      assert.deepEqual((await call('list_indexes', table, 'narrow')).rows, first.rows);
      assert.deepEqual((await call('list_indexes', table, 'wide')).rows, [...first.rows, ...second.rows]);
      await verifyTableDescription(args => call('describe_table', { ...table, ...args }, 'wide'), {
        table: { name: 'reports', type: 'MergeTree', comment: 'Fixture table' }, columns, indexes: [...first.rows, ...second.rows],
      });

      const rows = await call('select_rows', { ...table, columns: ['id', 'amount', 'enabled'],
        where: { enabled: true, optional: null, label: "O'Neil", amount: '123456789101112.1234' },
        orderBy: [{ field: 'id', direction: 'desc' }] });
      assert.deepEqual(rows.rows, [{ id: '9007199254740993', amount: '123456789101112.1234', enabled: true }]);
      for (const [amount, count] of [['123456789101112.123400', 1], ['123456789101112.1234001', 0]] as const) {
        const matches = await call('select_rows', { ...table, columns: ['id'], where: { amount } });
        assert.equal(matches.rows.length, count);
      }
      assert.deepEqual((await call('select_rows', { ...table, columns: ['id'], where: { label: 'no match' } })).rows, []);
      assert.equal((await call('select_rows', { ...table, columns: ['secret'] }, 'wide')).error.details.reason, 'query_rejected');
      assert.equal((await call('select_rows', { ...table, columns: ['secret'] })).error.code, 'SCOPE_DENIED');
      assert.equal((await call('list_foreign_keys', table)).error.code, 'SCOPE_DENIED');
      assert.equal((await call('mysql_select_raw_sql', { sql: 'SELECT 1' })).error.code, 'SCOPE_DENIED');

      const raw = async (sourceId: string, sql: string, params?: readonly unknown[], approve?: 'accept' | 'decline') => {
        const reply = await dispatcher.call('mysql_select_raw_sql', { sourceId, sql, params }, undefined,
          approve ? async message => {
            assert.match(message, /clickhouse/i);
            const preview = JSON.parse(message.slice(message.indexOf('\n') + 1));
            assert.equal(preview.sourceId, sourceId);
            assert.deepEqual(preview.params, params ?? []);
            if (params?.length) assert.match(preview.sql, /\{p1:String\}/);
            return approve;
          } : undefined);
        return JSON.parse(reply.content[0].text);
      };
      const rawSql = 'SELECT id, amount FROM pg_reporting.native_items WHERE label = {p1:String}';
      assert.equal((await raw('raw_reader', rawSql, ['exact-row'])).error.code, 'APPROVAL_UNAVAILABLE');
      assert.equal((await raw('raw_reader', rawSql, ['exact-row'], 'decline')).error.code, 'APPROVAL_DENIED');
      assert.equal(registry.get('raw_reader').status, 'disconnected');
      assert.deepEqual((await raw('raw_reader', rawSql, ['exact-row'], 'accept')).rows,
        [{ id: '9007199254740993', amount: '123456789101112.1234' }]);
      const union = await dispatcher.call('mysql_select_raw_sql', {
        sourceId: 'raw_reader', sql: 'SELECT id FROM native_items UNION ALL SELECT id FROM reports LIMIT 1', limit: 1,
      }, undefined, async message => {
        const { sql } = JSON.parse(message.slice(message.indexOf('\n') + 1));
        assert.match(sql, /^SELECT \* FROM \( .* UNION ALL .* LIMIT 1 \) LIMIT 1$/);
        return 'accept';
      });
      assert.deepEqual(JSON.parse(union.content[0].text).rows, [{ id: '9007199254740993' }]);
      for (const format of ['PLAN', 'PIPELINE', 'AST', 'SYNTAX', 'ESTIMATE']) {
        const plan = await dispatcher.call('mysql_explain', {
          sourceId: 'raw_reader', sql: 'EXPLAIN ' + format + ' ' + rawSql, params: ['exact-row'],
        }, undefined, async () => 'accept');
        assert.equal(plan.isError, undefined, format + ' ' + plan.content[0].text);
        assert.ok(JSON.parse(plan.content[0].text).rows.length, format);
      }
      const matchMeasure = async (where: Record<string, unknown>) =>
        (await call('select_rows', { table: 'measures', columns: ['id'], where }, 'raw_reader')).rows;
      for (const price of [1.239, '1.239', '1239e-3', 1e-7, '-1.201']) {
        assert.deepEqual(await matchMeasure({ price }), [], String(price));
      }
      for (const price of [1.23, '1.2300', '1230e-3']) {
        assert.deepEqual(await matchMeasure({ price }), [{ id: 1 }], String(price));
      }
      assert.deepEqual(await matchMeasure({ price: '0.000' }), [{ id: 2 }]);
      assert.deepEqual(await matchMeasure({ price: '-1.2000' }), [{ id: 3 }]);
      assert.deepEqual(await matchMeasure({ discount: '1.239' }), []);
      assert.deepEqual(await matchMeasure({ discount: '1.2300' }), [{ id: 1 }]);
      assert.deepEqual(await matchMeasure({ label: '1.239' }), [{ id: 4 }]);
      const values = [
        { reading: 'NaN', f: 'Infinity', label: 'nan' },
        { reading: 'Infinity', f: '-Infinity', label: 'inf' },
        { reading: '-Infinity', f: 'NaN', label: '-inf' },
        { reading: null, f: 0.5, label: '1.239' },
      ];
      assert.deepEqual((await call('select_rows', { table: 'measures', columns: ['reading', 'f', 'label'],
        orderBy: [{ field: 'id', direction: 'asc' }] }, 'raw_reader')).rows, values);
      assert.deepEqual((await raw('raw_reader', 'SELECT reading, f, label FROM measures ORDER BY id', [], 'accept')).rows, values);
      for (const user of ['raw_writer', 'raw_role']) {
        assert.deepEqual((await raw(user, 'SELECT id FROM pg_reporting.native_items', [], 'accept')).rows, [{ id: '9007199254740993' }]);
      }
      assert.equal((await raw('raw_writer', 'INSERT INTO native_items (id) VALUES (1)', [], 'accept')).error.code, 'INVALID_ARGUMENT');
      assert.equal((await raw('raw_column', 'SELECT id FROM pg_reporting.native_items', [], 'accept')).error.code, 'SCOPE_DENIED');
      for (const object of ['delayed', 'native_alias', 'native_file', 'native_policy']) {
        assert.equal((await raw('raw_reader', 'SELECT id FROM pg_reporting.' + object, [], 'accept')).error.code, 'SCOPE_DENIED');
      }
      assert.equal((await raw('raw_reader', 'SELECT id, id FROM pg_reporting.native_items', [], 'accept')).error.code, 'INVALID_ARGUMENT');

      const controller = new AbortController();
      const pending = call('select_rows', { table: 'delayed' }, 'wide', controller.signal);
      await sleep(50);
      controller.abort();
      assert.equal((await pending).error.code, 'REQUEST_CANCELLED');
      assert.equal((await call('select_rows', table)).rows.length, 1);
    } finally {
      await registry?.close();
      await admin?.close();
      await docker('stop', name).catch(() => {});
    }
  });
