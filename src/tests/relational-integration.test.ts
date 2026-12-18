import { verifySchemaWrites } from './helpers/schema-writes.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { sourceSelectionCapabilities } from './helpers/source-selection.js';
import { verifyTableDescription } from './helpers/table-description.js';

const exec = promisify(execFile);
const passwordRef = 'env:DB_MCP_RELATIONAL_TEST_PASSWORD';
const hiddenValue = 'not-visible-through-mcp';
const tableComment = '报表数据';
const columnComment = '公开标签';
const hiddenComment = '仅内部可见';
const reportColumns = ['id', 'parent_region', 'parent_id', 'label'];

async function docker(args: string[]): Promise<string> {
  try {
    const { stdout } = await exec('docker', args, { timeout: 120000 });
    return stdout.trim();
  } catch (error) {
    const detail = String((error as { stderr?: string }).stderr ?? '').replace(/test_[0-9a-f]{32}/g, '[REDACTED_SECRET]');
    throw new Error('Isolated relational database operation failed: ' + args[0] + ' ' + detail);
  }
}

async function until<T>(attempt: () => Promise<T>, message: string, attempts = 120, intervalMs = 500): Promise<T> {
  for (let index = 0; index < attempts; index++) {
    try { return await attempt(); } catch { await pause(intervalMs); }
  }
  throw new Error(message);
}

async function start(name: string, nativePort: number, options: string[]): Promise<number> {
  await docker(['run', '--rm', '-d', '--name', name, '--label', 'db-mcp.isolated-test=true',
    '-p', '127.0.0.1::' + nativePort, ...options]);
  const port = Number((await docker(['port', name, String(nativePort)])).split(':').at(-1));
  assert.ok(Number.isInteger(port) && port > 0);
  return port;
}

async function seedMysql(admin: mysql.Connection, secret: string): Promise<void> {
  await admin.query('CREATE DATABASE relational CHARACTER SET utf8mb4');
  await admin.query('CREATE TABLE relational.parents (region INT, id INT, PRIMARY KEY (region,id))');
  await admin.query('CREATE TABLE relational.reports (' +
    'id INT PRIMARY KEY, parent_region INT NOT NULL, parent_id INT NOT NULL, ' +
    `label TEXT COMMENT '${columnComment}', secret TEXT COMMENT '${hiddenComment}', hidden_parent_id INT, ` +
    'KEY ix_label_parent (parent_region, label(16)), KEY ix_hidden (parent_id, secret(16)), ' +
    'CONSTRAINT fk_parent FOREIGN KEY (parent_region,parent_id) REFERENCES relational.parents (region,id), ' +
    `CONSTRAINT fk_hidden FOREIGN KEY (parent_region,hidden_parent_id) REFERENCES relational.parents (region,id)) COMMENT '${tableComment}'`);
  await admin.query('CREATE TABLE relational.hidden (id INT PRIMARY KEY)');
  await admin.query('INSERT INTO relational.parents VALUES (1,10)');
  await admin.execute('INSERT INTO relational.reports VALUES (1,1,10,?,?,10), (2,1,10,NULL,?,NULL), (99,1,10,REPEAT(?,4000),?,NULL)',
    ["O'Neil", hiddenValue, hiddenValue, '界', hiddenValue]);
  await admin.query("CREATE USER 'reader'@'%' IDENTIFIED BY ?", [secret]);
  await admin.query("CREATE USER 'raw_reader'@'%' IDENTIFIED BY ?", [secret]);
  await admin.query("CREATE USER 'partial_reader'@'%' IDENTIFIED BY ?", [secret]);
  await admin.query("GRANT SELECT ON relational.* TO 'reader'@'%'");
  await admin.query("GRANT SELECT (id,label) ON relational.reports TO 'raw_reader'@'%'");
  await admin.query("GRANT SELECT ON relational.reports TO 'partial_reader'@'%'");
}

async function seedPostgres(admin: pg.Client, secret: string): Promise<void> {
  assert.match(secret, /^test_[0-9a-f]{32}$/);
  await admin.query(`
    REVOKE CREATE, TEMPORARY ON DATABASE relational FROM PUBLIC;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    CREATE SCHEMA history;
    CREATE SCHEMA restricted;
    CREATE SCHEMA "PG_SALES";
    CREATE TABLE "PG_SALES".orders (id INTEGER);
    INSERT INTO "PG_SALES".orders VALUES (7);
    CREATE TABLE public.sales (id INTEGER);
    CREATE TABLE public.archived_sales () INHERITS (public.sales);
    INSERT INTO public.sales VALUES (1);
    INSERT INTO public.archived_sales VALUES (2);
    CREATE TABLE public.customers (id INTEGER PRIMARY KEY) PARTITION BY RANGE (id);
    CREATE TABLE public.customers_a PARTITION OF public.customers FOR VALUES FROM (1) TO (100);
    CREATE TABLE public.customers_b PARTITION OF public.customers FOR VALUES FROM (100) TO (200);
    CREATE TABLE public.events (customer_id INTEGER CONSTRAINT fk_customer REFERENCES public.customers);
    CREATE TABLE public.shipments (customer_id INTEGER CONSTRAINT fk_customer REFERENCES public.customers)
      PARTITION BY RANGE (customer_id);
    CREATE TABLE public.shipments_a PARTITION OF public.shipments FOR VALUES FROM (1) TO (100);
    COMMENT ON SCHEMA history IS 'History schema';
    CREATE TABLE public.parents (region INTEGER, id INTEGER, PRIMARY KEY (region,id));
    CREATE TABLE restricted.parents (region INTEGER, id INTEGER, PRIMARY KEY (region,id));
    CREATE TABLE public.reports (
      id INTEGER PRIMARY KEY, parent_region INTEGER NOT NULL, parent_id INTEGER NOT NULL,
      label TEXT, secret TEXT, hidden_parent_id INTEGER,
      CONSTRAINT fk_parent FOREIGN KEY (parent_region,parent_id) REFERENCES public.parents (region,id),
      CONSTRAINT fk_hidden FOREIGN KEY (parent_region,hidden_parent_id) REFERENCES public.parents (region,id),
      CONSTRAINT fk_restricted FOREIGN KEY (parent_region,parent_id) REFERENCES restricted.parents (region,id)
    );
    CREATE INDEX ix_label_parent ON public.reports (parent_region,label);
    CREATE INDEX ix_hidden ON public.reports (parent_id,secret);
    CREATE DOMAIN public.required_label AS text NOT NULL;
    CREATE TABLE public.tags (id INTEGER PRIMARY KEY, code TEXT, label public.required_label, priority INTEGER, secret TEXT);
    CREATE UNIQUE INDEX ix_code ON public.tags (code) INCLUDE (priority, label);
    CREATE INDEX ix_partial ON public.tags (priority, id) WHERE code IS NOT NULL;
    CREATE INDEX ix_hidden_include ON public.tags (id) INCLUDE (secret);
    COMMENT ON TABLE public.reports IS '${tableComment}';
    COMMENT ON COLUMN public.reports.label IS '${columnComment}';
    COMMENT ON COLUMN public.reports.secret IS '${hiddenComment}';
    CREATE TABLE history.reports (id INTEGER PRIMARY KEY, label TEXT, secret TEXT);
    CREATE VIEW public.report_view AS SELECT id FROM public.reports;
    CREATE TABLE restricted.reports (id INTEGER PRIMARY KEY, label TEXT);
    INSERT INTO public.parents VALUES (1,10);
    INSERT INTO restricted.parents VALUES (1,10);
    CREATE ROLE reader LOGIN PASSWORD '${secret}';
    CREATE ROLE raw_reader LOGIN PASSWORD '${secret}';
    CREATE ROLE plan_reader LOGIN PASSWORD '${secret}';
    CREATE ROLE writer LOGIN PASSWORD '${secret}';
    GRANT USAGE ON SCHEMA history, restricted TO reader, raw_reader;
    GRANT USAGE ON SCHEMA "PG_SALES" TO raw_reader;
    GRANT SELECT ON "PG_SALES".orders, public.sales, public.archived_sales TO raw_reader;
    GRANT SELECT ON ALL TABLES IN SCHEMA public, history, restricted TO reader;
    GRANT SELECT ON public.reports, history.reports, restricted.reports TO raw_reader;
    GRANT SELECT (id,label) ON public.reports TO plan_reader;
    GRANT SELECT, UPDATE ON public.reports TO writer;
  `);
  await admin.query(`INSERT INTO public.reports VALUES
    (1,1,10,$1,$2,10), (2,1,10,NULL,$2,NULL), (99,1,10,repeat($3,4000),$2,NULL)`, ["O'Neil", hiddenValue, '界']);
  await admin.query('INSERT INTO history.reports VALUES (1,$1,$2)', ['history', hiddenValue]);
  await admin.query("INSERT INTO restricted.reports VALUES (1,'restricted')");
}

type Input = Record<string, unknown>;
type ReadResult = { rows: Input[]; truncated: boolean; reason?: string; nextCursor?: string; error?: { details?: { reason?: string } } };

test('isolated MySQL and PostgreSQL: shared relational tools, native approvals, compatibility and cancellation',
  { skip: process.env.DB_MCP_DOCKER_TESTS !== '1', timeout: 360000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-relational-'));
    const names = ['mysql', 'pg'].map(engine => 'db-mcp-test-relational-' + engine + '-' + randomUUID().slice(0, 8));
    const secret = 'test_' + randomUUID().replaceAll('-', '');
    let mysqlAdmin: mysql.Connection | undefined;
    let postgresAdmin: pg.Client | undefined;
    let transport: StdioClientTransport | undefined;
    const client = new Client({ name: 'relational-integration', version: '1.0.0' }, { capabilities: sourceSelectionCapabilities });
    try {
      const started = await Promise.allSettled([
        start(names[0], 3306, ['-e', 'MYSQL_ROOT_PASSWORD=' + secret, 'mysql:8.4.8']),
        start(names[1], 5432, ['-e', 'POSTGRES_PASSWORD=' + secret, '-e', 'POSTGRES_DB=relational', 'postgres:17.9-alpine']),
      ]);
      for (const result of started) if (result.status === 'rejected') throw result.reason;
      const [mysqlPort, pgPort] = started.map(result => (result as PromiseFulfilledResult<number>).value);
      const initialize = await Promise.allSettled([
        (async () => {
          mysqlAdmin = await until(() => mysql.createConnection({ host: '127.0.0.1', port: mysqlPort, user: 'root',
            password: secret, connectTimeout: 1000 }), 'Isolated MySQL did not become ready');
          await seedMysql(mysqlAdmin, secret);
        })(),
        (async () => {
          postgresAdmin = await until(async () => {
            const pgAdmin = new pg.Client({ host: '127.0.0.1', port: pgPort, user: 'postgres',
              password: secret, database: 'relational', connectionTimeoutMillis: 1000 });
            try { await pgAdmin.connect(); return pgAdmin; } catch (error) { await pgAdmin.end(); throw error; }
          }, 'Isolated PostgreSQL did not become ready');
          await seedPostgres(postgresAdmin, secret);
        })(),
      ]);
      for (const result of initialize) if (result.status === 'rejected') throw result.reason;

      const common = { host: '127.0.0.1', database: 'relational', username: 'reader', passwordRef,
        tls: { mode: 'disabled' }, budgets: { maxRows: 12, maxItemBytes: 2048, queryTimeoutMs: 3500, maxConnections: 1 } };
      const mysqlSource = { ...common, engine: 'mysql', port: mysqlPort, access: {
        tables: ['parents', 'reports'], columns: { reports: reportColumns },
      } };
      const pgSource = { ...common, engine: 'postgres', port: pgPort };
      await postgresAdmin!.query('CREATE TABLE public.editable (id int PRIMARY KEY, label text CHECK (label <> \'forbidden\'), version int NOT NULL); ' +
        'GRANT SELECT, INSERT, UPDATE, DELETE ON public.editable TO writer');
      await t.test('PostgreSQL versioned writes', () => verifySchemaWrites({
        ...pgSource, username: 'writer', passwordRef: undefined, password: secret,
      }, 'public', async () => { await postgresAdmin!.query('UPDATE public.editable SET version=2147483647 WHERE id=12'); }));
      const protectedReader = { username: 'raw_reader', access: { rawSql: true }, masking: { fields: ['label'] },
        healthCheckIntervalMs: 2000, budgets: { ...common.budgets, idleTimeoutMs: 3000 } };
      const filename = path.join(dir, 'config.json');
      await writeFile(filename, JSON.stringify({ version: 4, instance: { name: 'relational', environment: 'test' }, sources: [
        { ...mysqlSource, id: 'mysql' },
        { ...mysqlSource, id: 'mysql_old_tool', access: { ...mysqlSource.access, allowedTools: ['mysql_select'] } },
        { ...mysqlSource, id: 'mysql_common_tool', access: { ...mysqlSource.access, allowedTools: ['select_rows'] } },
        { ...mysqlSource, id: 'mysql_partial', username: 'partial_reader' },
        { ...mysqlSource, id: 'mysql_raw', username: 'raw_reader', access: { rawSql: true } },
        { ...mysqlSource, ...protectedReader, id: 'mysql_masked' },
        { ...pgSource, ...protectedReader, id: 'pg_masked' },
        { ...pgSource, id: 'pg', access: { schemas: ['public', 'history'],
          tables: ['public.parents', 'public.reports', 'public.tags', 'history.reports'],
          columns: { 'public.reports': reportColumns, 'public.tags': ['id', 'code', 'label', 'priority'], 'history.reports': ['id', 'label'] } } },
        { ...pgSource, id: 'pg_default' },
        { ...pgSource, id: 'pg_discover', access: { discoverSchemas: true } },
        { ...pgSource, id: 'pg_ping', username: 'probe_reader', access: { allowedTools: ['ping'] } },
        { ...pgSource, id: 'pg_plan', username: 'plan_reader', access: { allowedTools: ['mysql_explain'] } },
        { ...pgSource, id: 'pg_raw', username: 'raw_reader', access: { schemas: ['public', 'history', 'PG_SALES'], rawSql: true } },
        { ...pgSource, id: 'pg_writer_readonly', username: 'writer', access: { rawSql: true } },
      ] }), { mode: 0o600 });
      transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js'), '--config', filename],
        env: { DB_MCP_RELATIONAL_TEST_PASSWORD: secret }, stderr: 'pipe' });
      let selected: unknown;
      let approveSql = true;
      const approvals: Array<{ sourceId: string; sql: string }> = [];
      client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
        assert.equal(params.mode, 'form');
        if (params.mode !== 'form') throw new Error('Expected an elicitation form');
        if (Object.hasOwn(params.requestedSchema.properties, 'approved')) {
          approvals.push(JSON.parse(params.message.slice(params.message.indexOf('\n') + 1)));
          return { action: 'accept', content: { approved: approveSql } };
        }
        assert.equal(typeof selected, 'string');
        return { action: 'accept', content: { sourceId: selected as string } };
      });
      await client.connect(transport);

      const call = async (name: string, input: Input = {}, errorCode?: string): Promise<ReadResult> => {
        selected = input.sourceId;
        const result = await client.callTool({ name, arguments: input });
        const { content } = result;
        assert.ok(Array.isArray(content) && content[0]?.type === 'text');
        const text = content[0].text;
        assert.ok(!text.includes(secret) && !text.includes(hiddenValue));
        const data = JSON.parse(text);
        assert.equal(result.isError, errorCode ? true : undefined, name + ' ' + String(input.sourceId) + ': ' + text);
        if (errorCode) assert.equal(data.error.code, errorCode, name + ': ' + text);
        return data as ReadResult;
      };

      await t.test('shared metadata and selection enforce table and column scope and expose comments and complete foreign keys', async () => {
        const { tools } = await client.listTools();
        for (const name of ['list_schemas', 'list_tables', 'describe_table', 'list_indexes', 'list_foreign_keys', 'select_rows',
          'mysql_list_tables', 'mysql_describe_table', 'mysql_list_indexes', 'mysql_select']) {
          assert.ok(tools.some(tool => tool.name === name && tool.annotations?.readOnlyHint), name);
        }
        for (const sourceId of ['mysql', 'pg']) {
          const first = await call('list_tables', { sourceId, limit: 1 });
          assert.deepEqual(first.rows, [{ name: 'parents', type: 'BASE TABLE' }]);
          assert.ok(first.nextCursor);
          const second = await call('list_tables', { sourceId, limit: 1, cursor: first.nextCursor });
          assert.deepEqual(second.rows.map(row => row.name), ['reports']);
          assert.equal(second.rows[0].comment, tableComment);

          const target = { sourceId, table: 'reports' };
          const described = (await call('describe_table', target)).rows;
          assert.deepEqual(described.map(row => row.name), reportColumns);
          assert.equal(described.find(row => row.name === 'label')?.comment, columnComment);
          assert.ok(!JSON.stringify(described).includes(hiddenComment));
          const batch = { sourceId, tables: ['reports', 'parents'] };
          const part = await call('describe_table', { ...batch, limit: 3 });
          assert.ok(part.nextCursor);
          const rest = await call('describe_table', { ...batch, cursor: part.nextCursor });
          assert.equal(rest.truncated, false);
          const parents = (await call('describe_table', { sourceId, table: 'parents' })).rows;
          assert.deepEqual([...part.rows, ...rest.rows], [
            ...parents.map(row => ({ kind: 'column', table: 'parents', ...row })),
            ...described.map(row => ({ kind: 'column', table: 'reports', ...row })),
          ]);
          await call('describe_table', { sourceId, tables: ['reports', 'hidden'] }, 'SCOPE_DENIED');
          const indexes = (await call('list_indexes', target)).rows;
          assert.ok(indexes.some(row => row.name === 'ix_label_parent'), JSON.stringify(indexes));
          assert.ok(!indexes.some(row => row.name === 'ix_hidden'));
          const foreignKeys = (await call('list_foreign_keys', target)).rows;
          assert.deepEqual(foreignKeys.map(({ name, columns, referencedTable, referencedColumns }) =>
            ({ name, columns, referencedTable, referencedColumns })), [
            { name: 'fk_parent', columns: ['parent_region', 'parent_id'], referencedTable: 'parents', referencedColumns: ['region', 'id'] },
          ]);
          if (sourceId === 'pg') assert.equal(foreignKeys[0].referencedSchema, 'public');
          await verifyTableDescription(args => call('describe_table', { ...target, ...args }), {
            table: second.rows[0], columns: described, indexes, foreignKeys,
          });

          const query = { ...target, columns: ['id', 'label'], where: { label: "O'Neil" } };
          assert.deepEqual((await call('select_rows', query)).rows, [{ id: 1, label: "O'Neil" }]);
          assert.deepEqual((await call('select_rows', { ...query, where: { label: null } })).rows, [{ id: 2, label: null }]);
          await call('select_rows', { ...query, columns: ['secret'] }, 'SCOPE_DENIED');
          await call('select_rows', { ...query, where: { secret: 'ordinary-filter' } }, 'SCOPE_DENIED');
          await call('select_rows', { ...query, orderBy: [{ field: 'secret', direction: 'asc' }] }, 'SCOPE_DENIED');
          assert.deepEqual(await call('select_rows', { ...query, where: { id: 99 } }),
            { rows: [], truncated: true, reason: 'item_bytes' });
        }
        assert.deepEqual((await call('list_foreign_keys', { sourceId: 'mysql_partial', table: 'reports' })).rows, []);
      });

      await t.test('PostgreSQL reports domain nullability, index keys, included columns and partial indexes in both metadata paths', async () => {
        const target = { sourceId: 'pg', table: 'tags' };
        const columns = [
          { name: 'id', type: 'integer', nullable: false },
          { name: 'code', type: 'text', nullable: true },
          { name: 'label', type: 'public.required_label', nullable: false },
          { name: 'priority', type: 'integer', nullable: true },
        ];
        const indexes = [
          { name: 'ix_code', columns: ['code'], includedColumns: ['priority', 'label'], unique: true, type: 'btree' },
          { name: 'ix_partial', columns: ['priority', 'id'], unique: false, type: 'btree', partial: true },
          { name: 'tags_pkey', columns: ['id'], unique: true, type: 'btree' },
        ];
        assert.deepEqual((await call('describe_table', target)).rows, columns);
        assert.deepEqual((await call('list_indexes', target)).rows, indexes);
        const unrestricted = await call('list_indexes', { ...target, sourceId: 'pg_default' });
        assert.deepEqual(unrestricted.rows.find(row => row.name === 'ix_hidden_include')?.includedColumns, ['secret']);
        await verifyTableDescription(args => call('describe_table', { ...target, ...args }), {
          table: { name: 'tags', type: 'BASE TABLE' }, columns, indexes, foreignKeys: [],
        });
      });

      await t.test('PostgreSQL lists one logical foreign key even when the referenced table is partitioned', async () => {
        const key = { name: 'fk_customer', columns: ['customer_id'], referencedSchema: 'public',
          referencedTable: 'customers', referencedColumns: ['id'] };
        for (const table of ['events', 'shipments', 'shipments_a']) {
          const target = { sourceId: 'pg_default', table };
          const page = await call('list_foreign_keys', { ...target, limit: 1 });
          assert.deepEqual(page.rows, [key]);
          assert.equal(page.nextCursor, undefined);
          const description = await call('describe_table', { ...target, include: ['foreign_keys'] });
          assert.deepEqual(description.rows.filter(row => row.kind === 'foreign_key'), [{ kind: 'foreign_key', ...key }]);
        }
      });

      await t.test('PostgreSQL native reads respect quoted schema names and reject incomplete inheritance results', async () => {
        const sourceId = 'pg_raw';
        const target = { sourceId, schema: 'PG_SALES' };
        assert.deepEqual((await call('select_rows', { ...target, table: 'orders' })).rows, [{ id: 7 }]);
        for (const sql of ['SELECT id FROM orders', 'SELECT id FROM "PG_SALES".orders']) {
          assert.deepEqual((await call('mysql_select_raw_sql', { ...target, sql })).rows, [{ id: 7 }]);
        }
        const orderBy = [{ field: 'id', direction: 'asc' }];
        assert.deepEqual((await call('select_rows', { sourceId, table: 'sales', orderBy })).rows, [{ id: 1 }, { id: 2 }]);
        const denied = await call('mysql_select_raw_sql', { sourceId, sql: 'SELECT id FROM sales ORDER BY id' }, 'SCOPE_DENIED');
        assert.equal(denied.error?.details?.reason, 'postgres_inheritance_parent');
        assert.deepEqual((await call('mysql_select_raw_sql', { sourceId, sql: 'SELECT id FROM archived_sales' })).rows, [{ id: 2 }]);
      });

      await t.test('PostgreSQL scopes the default schema, explicit schema and paging cursor independently', async () => {
        const schemas = (await call('list_schemas', { sourceId: 'pg' })).rows;
        assert.deepEqual(schemas.map(row => row.schema), ['history', 'public']);
        assert.equal(schemas[0].comment, 'History schema');
        assert.deepEqual((await call('list_schemas', { sourceId: 'pg_default' })).rows.map(row => row.schema), ['public']);
        const history = { sourceId: 'pg', schema: 'history', table: 'reports' };
        assert.deepEqual((await call('select_rows', history)).rows, [{ id: 1, label: 'history' }]);
        await call('select_rows', { ...history, sourceId: 'pg_default' }, 'SCOPE_DENIED');
        await call('select_rows', { ...history, schema: 'restricted' }, 'SCOPE_DENIED');
        await call('select_rows', { ...history, database: 'other' }, 'INVALID_ARGUMENT');
        const page = await call('list_tables', { sourceId: 'pg', limit: 1, schema: 'public' });
        assert.ok(page.nextCursor);
        await call('list_tables', { sourceId: 'pg', limit: 1, schema: 'history', cursor: page.nextCursor }, 'INVALID_ARGUMENT');
      });

      await t.test('PostgreSQL discovery requires USAGE and a readable relation, including after grants change', async () => {
        const sourceId = 'pg_discover';
        const names = async () => (await call('list_schemas', { sourceId })).rows.map(row => row.schema);
        const available = ['history', 'public', 'restricted'];
        assert.deepEqual(await names(), available);
        const first = await call('list_schemas', { sourceId, limit: 1 });
        assert.deepEqual(first.rows, [{ schema: 'history', comment: 'History schema' }]);
        assert.ok(first.nextCursor);
        assert.deepEqual((await call('list_schemas', { sourceId, cursor: first.nextCursor })).rows.map(row => row.schema), available.slice(1));
        const keys = (await call('list_foreign_keys', { sourceId, table: 'reports' })).rows;
        assert.ok(keys.some(row => row.referencedSchema === 'restricted'));
        await call('list_tables', { sourceId, schema: 'pg_catalog' }, 'SCOPE_DENIED');
        await call('select_rows', { sourceId, schema: 'information_schema', table: 'tables' }, 'SCOPE_DENIED');
        const orders = { sourceId, schema: 'PG_SALES', table: 'orders' };
        await postgresAdmin!.query('GRANT USAGE ON SCHEMA "PG_SALES" TO reader');
        assert.deepEqual(await names(), available);
        await postgresAdmin!.query('GRANT SELECT ON "PG_SALES".orders TO reader');
        assert.deepEqual(await names(), ['PG_SALES', ...available]);
        assert.deepEqual((await call('select_rows', orders)).rows, [{ id: 7 }]);
        await postgresAdmin!.query('REVOKE USAGE ON SCHEMA "PG_SALES" FROM reader');
        assert.deepEqual(await names(), available);
        assert.deepEqual((await call('describe_table', orders)).rows, []);
        await postgresAdmin!.query('REVOKE SELECT ON "PG_SALES".orders FROM reader');
      });

      await t.test('MySQL aliases preserve their legacy response and authorization keeps exact tool names', async () => {
        assert.deepEqual((await call('mysql_list_tables', { sourceId: 'mysql' })).rows, [
          { TABLE_NAME: 'parents', TABLE_TYPE: 'BASE TABLE' }, { TABLE_NAME: 'reports', TABLE_TYPE: 'BASE TABLE' },
        ]);
        const query = { table: 'reports', columns: ['id', 'label'], where: { id: 1 } };
        assert.deepEqual(await call('mysql_select', { sourceId: 'mysql_old_tool', ...query }),
          await call('select_rows', { sourceId: 'mysql_common_tool', ...query }));
        await call('select_rows', { sourceId: 'mysql_old_tool', ...query }, 'SCOPE_DENIED');
        await call('mysql_select', { sourceId: 'mysql_common_tool', ...query }, 'SCOPE_DENIED');
        await call('mysql_select', { sourceId: 'pg', ...query }, 'SCOPE_DENIED');
      });

      await t.test('mysql_explain returns only PostgreSQL plan estimates for authorized structured queries on base tables', async () => {
        const query = { table: 'reports', columns: ['id'], where: { id: 1 }, orderBy: [{ field: 'id', direction: 'asc' }], limit: 1 };
        for (const args of [{ sourceId: 'pg', schema: 'history' }, { sourceId: 'pg_plan' }]) {
          const plan = await call('mysql_explain', { ...args, ...query });
          assert.equal(plan.truncated, false);
          assert.equal(plan.rows.length, 1);
          const [row] = plan.rows;
          assert.deepEqual(Object.keys(row).sort(), ['rows', 'type']);
          assert.match(String(row.type), /Scan$/);
          assert.equal(row.rows, 1);
        }
        await call('mysql_explain', { ...query, sourceId: 'pg', where: { secret: 'private' } }, 'SCOPE_DENIED');
        await call('mysql_explain', { ...query, sourceId: 'pg_plan', columns: ['secret'] }, 'SOURCE_UNAVAILABLE');
        await call('select_rows', { ...query, sourceId: 'pg_plan' }, 'SCOPE_DENIED');
        await call('mysql_explain', { ...query, sourceId: 'pg_default', table: 'report_view' }, 'SCOPE_DENIED');
        for (const extra of [{ sql: 'SELECT 1' }, { analyze: true }]) {
          await call('mysql_explain', { ...query, sourceId: 'pg', ...extra }, 'INVALID_ARGUMENT');
        }
      });

      await t.test('native SQL and plans share approval until switching sources and preserve native privileges', async () => {
        const cte = 'WITH selected AS (SELECT id, label FROM reports WHERE id IN (SELECT id FROM reports WHERE id = $1)) ' +
          'SELECT UPPER(label) AS title FROM selected';
        const inputPg = { sourceId: 'pg_raw', schema: 'public', sql: cte, params: [1] };
        assert.deepEqual((await call('mysql_select_raw_sql', inputPg)).rows, [{ title: "O'NEIL" }]);
        const count = approvals.length;
        const plan = await call('mysql_explain', { ...inputPg, sql: 'EXPLAIN (VERBOSE, FORMAT JSON) ' + cte });
        assert.ok(JSON.parse(String(plan.rows[0]['QUERY PLAN']))[0].Plan);
        assert.match(approvals.at(-1)!.sql, /id = 1/);
        assert.equal(approvals.length, count);
        for (const [format, signature] of [['TEXT', /cost=/], ['YAML', /Plan:/], ['XML', /<explain\b/]] as const) {
          const { rows } = await call('mysql_explain', { ...inputPg, format });
          assert.match(String(rows[0]['QUERY PLAN']), signature, format);
        }
        await call('mysql_explain', { ...inputPg, sql: 'EXPLAIN (ANALYZE, FORMAT JSON) ' + cte }, 'INVALID_ARGUMENT');
        await call('mysql_explain', { ...inputPg, sql: cte.replace('FROM reports', 'FROM restricted.reports') }, 'INVALID_ARGUMENT');
        const rawNames = (await client.listTools()).tools.map(tool => tool.name).filter(name => name.includes('raw_sql'));
        assert.deepEqual(rawNames, ['mysql_select_raw_sql']);
        for (const [sourceId, placeholder, unauthorizedSql] of [
          ['mysql_raw', '?', 'SELECT secret FROM reports'], ['pg_raw', '$1', 'SELECT id FROM parents'],
        ]) {
          const sourceArgs = sourceId === 'pg_raw' ? { sourceId, schema: 'public' } : { sourceId };
          const input = { ...sourceArgs, sql: `SELECT id, label FROM reports WHERE label = ${placeholder}`, params: ["O'Neil"] };
          const previous = approvals.length;
          approveSql = false;
          await call('mysql_select_raw_sql', input, 'APPROVAL_DENIED');
          approveSql = true;
          for (let index = 0; index < 2; index++) {
            assert.deepEqual((await call('mysql_select_raw_sql', input)).rows, [{ id: 1, label: "O'Neil" }]);
          }
          assert.equal(approvals.length, previous + 2);
          assert.deepEqual(approvals.slice(previous).map(item => item.sourceId), [sourceId, sourceId]);
          for (const item of approvals.slice(previous)) assert.ok(item.sql.includes("'O''Neil'"), item.sql);
          await call('mysql_select_raw_sql', { ...sourceArgs, sql: unauthorizedSql }, 'SOURCE_UNAVAILABLE');
        }
        const mixed = { sourceId: 'pg_writer_readonly', sql: 'SELECT id FROM reports WHERE id = 1' };
        assert.deepEqual((await call('mysql_select_raw_sql', mixed)).rows, [{ id: 1 }]);
        assert.ok((await call('mysql_explain', mixed)).rows[0]['QUERY PLAN']);
        const previous = approvals.length;
        await call('mysql_select_raw_sql', { ...mixed, sql: 'UPDATE reports SET id = 9' }, 'INVALID_ARGUMENT');
        await call('mysql_select_raw_sql', { sourceId: 'pg_raw', sql: 'SELECT id FROM restricted.reports' }, 'INVALID_ARGUMENT');
        await call('mysql_select_raw_sql', { sourceId: 'pg_raw', schema: 'restricted', sql: 'SELECT id FROM reports' }, 'SCOPE_DENIED');
        await call('mysql_select_raw_sql', { sourceId: 'pg_default', sql: 'SELECT id FROM reports' }, 'SCOPE_DENIED');
        assert.equal(approvals.length, previous);
      });

      await t.test('MySQL and PostgreSQL mask structured and native results across idle health checks and reconnects', async () => {
        const expected = [{ id: 1, label: '[REDACTED]' }];
        const query = { table: 'reports', columns: ['id', 'label'], where: { id: 1 } };
        const sources = ['mysql_masked', 'pg_masked'];
        for (const sourceId of sources) {
          assert.deepEqual((await call('select_rows', { sourceId, ...query })).rows, expected);
          if (sourceId === 'mysql_masked') assert.deepEqual((await call('mysql_select', { sourceId, ...query })).rows, expected);
          const sql = 'SELECT id, label FROM reports WHERE id = ' + (sourceId === 'mysql_masked' ? '?' : '$1');
          assert.deepEqual((await call('mysql_select_raw_sql', { sourceId, sql, params: [1] })).rows, expected);
        }
        await pause(3500);
        const { content } = await client.callTool({ name: 'list_sources', arguments: {} });
        assert.ok(Array.isArray(content) && content[0]?.type === 'text');
        const status: Array<{ id: string; status: string }> = JSON.parse(content[0].text).sources;
        for (const sourceId of sources) {
          assert.equal(status.find(source => source.id === sourceId)?.status, 'disconnected');
          assert.deepEqual((await call('select_rows', { sourceId, ...query })).rows, expected);
        }
      });

      await t.test('PostgreSQL masking preserves JSON and JSONB scalars, text and exact numbers', async () => {
        await postgresAdmin!.query(`
          CREATE TABLE public.payloads (j JSON, b JSONB, plain TEXT, data JSONB);
          INSERT INTO public.payloads VALUES ('13812345678','13812345678','13812345678',
            '{"label":"example","n":90071992547409931234567,"card":"4111111111111111"}');
          GRANT SELECT ON public.payloads TO raw_reader;
        `);
        for (const sourceId of ['pg_raw', 'pg_masked']) {
          const masked = sourceId === 'pg_masked';
          const phone = masked ? '138****5678' : '13812345678';
          for (const [tool, input] of [
            ['select_rows', { table: 'payloads' }],
            ['mysql_select_raw_sql', { sql: 'SELECT j, b, plain, data FROM payloads' }],
          ] as const) {
            const { rows } = await call(tool, { sourceId, ...input });
            assert.equal(rows[0].j, masked ? JSON.stringify(phone) : phone);
            assert.equal(rows[0].b, rows[0].j);
            assert.equal(rows[0].plain, phone);
            const data = JSON.parse(String(rows[0].data));
            assert.equal(data.label, masked ? '[REDACTED]' : 'example');
            assert.equal(data.card, masked ? '4111 **** **** 1111' : '4111111111111111');
            assert.match(String(rows[0].data), /"n":\s*90071992547409931234567\b/);
          }
        }
      });

      await t.test('a timed-out PostgreSQL read releases the backend wait without ending the MCP session', async () => {
        const admin = postgresAdmin!;
        const report = { sourceId: 'pg', table: 'reports', columns: ['id'], where: { id: 1 } };
        assert.deepEqual((await call('select_rows', report)).rows, [{ id: 1 }]);
        const isLockWaiting = async () => {
          await admin.query('SELECT pg_stat_clear_snapshot()');
          const result = await admin.query<{ waiting: boolean }>("SELECT EXISTS (SELECT 1 FROM pg_stat_activity " +
            "WHERE datname = current_database() AND usename = 'reader' AND wait_event_type = 'Lock') AS waiting");
          return result.rows[0].waiting;
        };
        await admin.query('BEGIN');
        try {
          await admin.query('LOCK TABLE public.reports IN ACCESS EXCLUSIVE MODE');
          const pending = call('select_rows', report, 'REQUEST_CANCELLED');
          const wait = until(async () => {
            assert.ok(await isLockWaiting());
          }, 'The relational read never reached the PostgreSQL lock', 30, 100);
          const results = await Promise.allSettled([pending, wait]);
          for (const result of results) if (result.status === 'rejected') throw result.reason;
          await until(async () => {
            assert.ok(!await isLockWaiting());
          }, 'A cancelled relational read still held a PostgreSQL backend wait', 40, 100);
        } finally { await admin.query('ROLLBACK'); }
        assert.deepEqual((await call('select_rows', report)).rows, [{ id: 1 }]);
      });

      await t.test('the first PostgreSQL ping after login revocation reports the authentication failure', async () => {
        const admin = postgresAdmin!;
        const target = { sourceId: 'pg_ping' };
        await admin.query(`CREATE ROLE probe_reader LOGIN PASSWORD '${secret}'`);
        try {
          assert.deepEqual((await call('ping', target)).rows, [{ ok: true }]);
          await admin.query('ALTER ROLE probe_reader NOLOGIN');
          await call('ping', target, 'DATABASE_AUTH_FAILED');
          await call('ping', target, 'DATABASE_AUTH_FAILED');
        } finally { await admin.query('DROP ROLE probe_reader'); }
      });
    } finally {
      await Promise.allSettled([client.close(), transport?.close(), mysqlAdmin?.end(), postgresAdmin?.end()]);
      await Promise.allSettled(names.map(name => docker(['rm', '-f', name])));
      await rm(dir, { recursive: true, force: true });
    }
  });
