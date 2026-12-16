import assert from 'node:assert/strict';
import { verifyVersionedBatch } from './helpers/schema-writes.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import mysql from 'mysql2/promise';
import { sourceSelectionCapabilities } from './helpers/source-selection.js';
import { sshFixture } from './helpers/ssh.js';
import { verifyTableDescription } from './helpers/table-description.js';

const exec = promisify(execFile);
type Row = Record<string, unknown>;

async function docker(args: string[]) {
  try { return (await exec('docker', args, { timeout: 120000 })).stdout.trim(); }
  catch (error) {
    const detail = String((error as { stderr?: string }).stderr ?? '').replace(/test_[0-9a-f]{32}/g, '[REDACTED_SECRET]');
    throw new Error('Isolated MariaDB ' + args[0] + ' ' + detail);
  }
}

async function seed(admin: mysql.Connection, secret: string) {
  await admin.query('CREATE DATABASE reports CHARACTER SET utf8mb4');
  await admin.query('USE reports');
  await admin.query('CREATE TABLE parents (region INT, id INT, PRIMARY KEY (region, id)) ENGINE=InnoDB');
  await admin.query("CREATE TABLE items (id INT PRIMARY KEY, region INT, parent_id INT, label VARCHAR(40) COMMENT '名称', " +
    "secret VARCHAR(64) COMMENT '内部数据', version INT NOT NULL, payload JSON, " +
    'KEY ix_parent (region, parent_id), KEY ix_private (label, secret), ' +
    "CONSTRAINT fk_parent FOREIGN KEY (region, parent_id) REFERENCES parents (region, id)) ENGINE=InnoDB COMMENT='条目'");
  await admin.query('CREATE TABLE `ignored-table` (id INT)');
  await admin.query('CREATE VIEW item_view AS SELECT id FROM items');
  await admin.query('INSERT INTO parents VALUES (1,2)');
  await admin.execute('INSERT INTO items VALUES (1,1,2,?,?,0,?)', ["O'Neil", 'private-value', '{"id":9007199254740993}']);
  await admin.query('CREATE DATABASE archive');
  await admin.query('CREATE TABLE archive.items (id INT PRIMARY KEY, label VARCHAR(40))');
  await admin.query("INSERT INTO archive.items VALUES (2,'archived')");
  for (const user of ['reader', 'partial', 'writer']) {
    await admin.query("CREATE USER ?@'%' IDENTIFIED BY ? REQUIRE SSL", [user, secret]);
  }
  await admin.query("GRANT SELECT ON reports.* TO 'reader'@'%'");
  await admin.query("GRANT SELECT ON archive.* TO 'reader'@'%'");
  await admin.query("ALTER USER 'partial'@'%' WITH MAX_USER_CONNECTIONS 2 MAX_STATEMENT_TIME 2.5");
  await admin.query("GRANT SELECT (id,label) ON reports.items TO 'partial'@'%'");
  await admin.query("GRANT SELECT, INSERT, UPDATE, DELETE ON reports.items TO 'writer'@'%'");
  const guard = (await readFile('docs/mysql-write-guard.sql', 'utf8')).replace(/^DELIMITER.*$/gm, '').replace('END//', 'END');
  await admin.query(guard);
  await admin.query("GRANT EXECUTE ON PROCEDURE reports.mcp_write_metadata TO 'writer'@'%'");
}

test('isolated MariaDB: shared tools, TLS/SSH, native grants and versioned writes via stdio',
  { skip: process.env.DB_MCP_DOCKER_TESTS !== '1', timeout: 300000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-maria-'));
    const certs = path.join(dir, 'certs');
    const caFile = path.join(certs, 'server.pem');
    const key = path.join(certs, 'server.key');
    const container = 'db-mcp-test-maria-' + randomUUID().slice(0, 8);
    const secret = 'test_' + randomUUID().replaceAll('-', '');
    const client = new Client({ name: 'mariadb-test', version: '1' }, { capabilities: sourceSelectionCapabilities });
    let admin: mysql.Connection | undefined;
    let ssh: Awaited<ReturnType<typeof sshFixture>> | undefined;
    try {
      await mkdir(certs);
      await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', caFile]);
      await chmod(certs, 0o755);
      await chmod(key, 0o644); // only this disposable certificate directory is mounted
      await docker(['run', '--rm', '-d', '--name', container, '--label', 'db-mcp.isolated-test=true',
        '-p', '127.0.0.1::3306', '-v', certs + ':/certs:ro', '-e', 'MARIADB_ROOT_PASSWORD=' + secret,
        process.env.DB_MCP_MARIADB_TEST_IMAGE ?? 'mariadb:11.4.14', '--ssl-cert=/certs/server.pem', '--ssl-key=/certs/server.key']);
      const port = Number((await docker(['port', container, '3306'])).split(':').at(-1));
      assert.ok(Number.isInteger(port) && port > 0);
      for (let i = 0; i < 120 && !admin; i++) {
        try { admin = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', password: secret, connectTimeout: 1000 }); }
        catch { await pause(500); }
      }
      assert.ok(admin, 'Isolated MariaDB did not become ready');
      const db = admin;
      await seed(db, secret);
      ssh = await sshFixture({ port });
      const source = { engine: 'mariadb', host: 'localhost', port, database: 'reports', username: 'reader',
        passwordRef: 'env:DB_MCP_MARIA_PASSWORD', tls: { mode: 'verify_identity', caFile }, budgets: { maxConnections: 1 } };
      const access = { tables: ['parents', 'items'], columns: { items: ['id', 'region', 'parent_id', 'label', 'version'] } };
      const journalDir = path.join(dir, 'journal');
      await mkdir(journalDir, { mode: 0o700 });
      const filename = path.join(dir, 'config.json');
      await writeFile(filename, JSON.stringify({ version: 4,
        instance: { name: 'mariadb', environment: 'test', journal: { directory: journalDir } }, sources: [
          { ...source, id: 'scoped', access, excludeDatabases: ['archive'] },
          { ...source, id: 'masked', access, masking: { fields: ['label'] }, schemaCache: {}, healthCheckIntervalMs: 2000 },
          { ...source, id: 'via_ssh', ssh: ssh.config, access: { rawSql: true } },
          { ...source, id: 'partial', username: 'partial', access: { rawSql: true } },
          { ...source, id: 'writer_readonly', username: 'writer', access: { rawSql: true } },
          { ...source, id: 'writer', username: 'writer', access,
            writes: { actions: ['insert', 'update', 'delete'], excludeTables: { reports: ['parents'] } } },
          { ...source, id: 'short', budgets: { maxConnections: 1, queryTimeoutMs: 500 } },
        ] }), { mode: 0o600 });
      let selected: unknown;
      let approve = true;
      const prompts: Row[] = [];
      client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
        if (params.mode !== 'form') throw new Error('Expected a form');
        if (Object.hasOwn(params.requestedSchema.properties, 'approved')) {
          prompts.push(JSON.parse(params.message.slice(params.message.indexOf('\n') + 1)));
          return { action: 'accept', content: { approved: approve } };
        }
        assert.equal(typeof selected, 'string');
        return { action: 'accept', content: { sourceId: selected as string } };
      });
      const entry = fileURLToPath(new URL('../index.js', import.meta.url));
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--config', filename],
        env: { DB_MCP_MARIA_PASSWORD: secret, DB_MCP_SSH_FIXTURE: 'fixture-ssh-password' }, stderr: 'pipe' }));
      const call = async (name: string, args: Row = {}, error?: string) => {
        selected = args.sourceId;
        const result = await client.callTool({ name, arguments: args });
        const text = (result.content as Array<{ text: string }>)[0].text;
        assert.ok(!text.includes(secret) && !text.includes('private-value') && !text.includes('内部数据'));
        const data = JSON.parse(text);
        assert.equal(result.isError, error ? true : undefined, name + ' ' + text);
        if (error) assert.equal(data.error.code, error, name + ' ' + text);
        return data;
      };

      await t.test('startup stays offline and shared metadata is paged within grants', async () => {
        const { sources } = await call('list_sources');
        assert.ok(sources.every((item: Row) => item.status === 'disconnected'));
        assert.equal((await call('server_runtime_status')).connections.reserved, 0);
        assert.equal(ssh!.authAttempts(), 0);
        const target = { sourceId: 'scoped', table: 'items' };
        const batch = { sourceId: 'masked', tables: ['items', 'parents'] };
        const multi = await call('describe_table', batch);
        assert.deepEqual(multi.rows.map((row: Row) => row.table + '.' + row.name),
          [...access.columns.items.map(name => 'items.' + name), 'parents.region', 'parents.id']);
        assert.deepEqual(await call('describe_table', batch), multi);
        const graph = await call('describe_table', { ...batch, include: ['foreign_keys', 'inferred_relationships'] });
        assert.ok(graph.rows.some((row: Row) => row.kind === 'foreign_key'));
        assert.ok(!graph.rows.some((row: Row) => row.kind === 'inferred_relationship'));
        assert.deepEqual((await call('select_rows', { sourceId: 'masked', table: 'items', columns: ['label'] })).rows,
          [{ label: '[REDACTED]' }]);
        const first = await call('list_tables', { sourceId: 'scoped', limit: 1 });
        assert.deepEqual(first.rows, [{ name: 'items', type: 'BASE TABLE', comment: '条目' }]);
        assert.ok(first.nextCursor);
        assert.deepEqual((await call('list_tables', { sourceId: 'scoped', cursor: first.nextCursor })).rows,
          [{ name: 'parents', type: 'BASE TABLE' }]);
        const columns = (await call('describe_table', target)).rows as Row[];
        assert.deepEqual(columns.map(column => column.name), access.columns.items);
        assert.equal(columns[3].comment, '名称');
        const indexes = (await call('list_indexes', target)).rows as Row[];
        assert.deepEqual(indexes.map(index => index.name), ['PRIMARY', 'ix_parent']);
        assert.deepEqual(indexes[1].columns, ['region', 'parent_id']);
        const foreignKeys = (await call('list_foreign_keys', target)).rows;
        assert.deepEqual(foreignKeys, [{ name: 'fk_parent', columns: ['region', 'parent_id'], referencedSchema: 'reports',
          referencedTable: 'parents', referencedColumns: ['region', 'id'] }]);
        await verifyTableDescription(args => call('describe_table', { ...target, ...args }), {
          table: first.rows[0], columns, indexes, foreignKeys,
        });
        for (const name of ['mysql_select', 'select_rows']) {
          assert.deepEqual((await call(name, { ...target, columns: ['id'], where: { label: "O'Neil" } })).rows, [{ id: 1 }]);
          await call(name, { ...target, columns: ['secret'] }, 'SCOPE_DENIED');
        }
        await call('select_rows', { ...target, database: 'archive' }, 'SCOPE_DENIED');
        assert.ok(!(await call('list_databases', { sourceId: 'scoped' })).rows.some((r: Row) => r.database === 'archive'));
        assert.ok((await call('mysql_explain', { ...target, columns: ['id'], where: { id: 1 } })).rows.length);
        assert.equal(ssh!.authAttempts(), 0);
      });

      await t.test('TLS via SSH, quoted parameters, user confirmations and direct read grants', async () => {
        const raw = { sourceId: 'via_ssh', sql: 'SELECT payload FROM items WHERE label = ?', params: ["O'Neil"] };
        approve = false;
        await call('mysql_select_raw_sql', raw, 'APPROVAL_DENIED');
        assert.equal(ssh!.authAttempts(), 0);
        approve = true;
        assert.deepEqual((await call('mysql_select_raw_sql', raw)).rows, [{ payload: '{"id":9007199254740993}' }]);
        assert.ok(ssh!.authAttempts() > 0);
        assert.match(String(prompts.at(-1)?.sql), /'O''Neil'/);
        assert.equal((await call('mysql_explain', raw)).rows[0].table, 'items');
        const plan = await call('mysql_explain', { ...raw, sql: 'EXPLAIN FORMAT=JSON ' + raw.sql });
        // MariaDB can use SQL-style escaping for apostrophes inside attached_condition.
        assert.match(String(plan.rows[0].EXPLAIN), /"query_block"\s*:/);
        assert.match(String(plan.rows[0].EXPLAIN), /"table_name"\s*:\s*"items"/);
        await call('mysql_explain', { ...raw, sql: 'ANALYZE ' + raw.sql }, 'INVALID_ARGUMENT');
        assert.deepEqual((await call('select_rows', { sourceId: 'via_ssh', database: 'archive', table: 'items' })).rows,
          [{ id: 2, label: 'archived' }]);
        assert.deepEqual((await call('list_tables', { sourceId: 'via_ssh' })).rows.map((row: Row) => row.name),
          ['item_view', 'items', 'parents']);
        const partial = { sourceId: 'partial', sql: 'SELECT id FROM items' };
        assert.deepEqual((await call('mysql_select_raw_sql', partial)).rows, [{ id: 1 }]);
        await call('mysql_select_raw_sql', { ...partial, sql: 'SELECT secret FROM items' }, 'SOURCE_UNAVAILABLE');
        const mixed = { ...partial, sourceId: 'writer_readonly' };
        assert.deepEqual((await call('mysql_select_raw_sql', mixed)).rows, [{ id: 1 }]);
        assert.equal((await call('mysql_explain', mixed)).rows[0].table, 'items');
        await call('mysql_select_raw_sql', { ...mixed, sql: 'DELETE FROM items' }, 'INVALID_ARGUMENT');
        await call('mysql_select_raw_sql', { ...partial, sql: 'DELETE FROM items' }, 'INVALID_ARGUMENT');
      });

      await t.test('MariaDB conditional batch writes through stdio', async () => {
        await verifyVersionedBatch(call, 'mysql_prepare_write', { sourceId: 'writer', table: 'items' }, [{ id: 20 }, { id: 21 }], 'label');
        assert.deepEqual((await db.query('SELECT id FROM items WHERE id IN (20,21)'))[0], []);
      });
      await t.test('single-target writes, exact approval, stale versions, schema changes and no replay', async () => {
        const target = { sourceId: 'writer', table: 'items', key: { id: 2 } };
        const insert = { action: 'insert', values: { label: 'added' } };
        const prepare = async (changes: Row) => {
          const result = await call('mysql_prepare_write', { ...target, ...changes });
          assert.ok(result.operationId);
          return { sourceId: target.sourceId, operationId: result.operationId };
        };
        await call('mysql_prepare_write', { ...target, ...insert, values: { secret: 'hidden' } }, 'SCOPE_DENIED');
        await call('mysql_prepare_write', { ...target, ...insert, table: 'parents' }, 'SCOPE_DENIED');
        await call('mysql_prepare_write', { ...target, ...insert, sourceId: 'scoped' }, 'SCOPE_DENIED');
        const rows = async () => (await db.query('SELECT id,label,version FROM items WHERE id=2'))[0];
        const cancelled = await prepare(insert);
        approve = false;
        assert.equal((await call('commit_write', cancelled)).code, 'APPROVAL_DENIED');
        approve = true;
        assert.deepEqual(await rows(), []);
        const operation = await prepare(insert);
        assert.equal((await call('commit_write', operation)).effect, 'inserted');
        assert.deepEqual(prompts.at(-1), { ...operation, engine: 'mariadb', database: 'reports', table: 'items', action: 'insert',
          sql: 'INSERT INTO `items` (`id`,`label`,`version`) VALUES (?,?,?)', params: [2, 'added', 0] });
        const count = prompts.length;
        assert.equal((await call('commit_write', operation)).state, 'success');
        assert.equal((await call('operation_status', operation)).effect, 'inserted');
        assert.equal(prompts.length, count);
        assert.deepEqual(await rows(), [{ id: 2, label: 'added', version: 0 }]);
        const update = { action: 'update', expectedVersion: 0, values: { label: 'changed' } };
        assert.equal((await call('commit_write', await prepare({ ...update, values: insert.values }))).effect, 'no_change');
        const stale = await prepare(update);
        assert.equal((await call('commit_write', await prepare(update))).version, 1);
        assert.equal((await call('commit_write', stale)).code, 'VERSION_CONFLICT');
        assert.deepEqual(await rows(), [{ id: 2, label: 'changed', version: 1 }]);
        const remove = { action: 'delete', expectedVersion: 1 };
        const drift = await prepare(remove);
        await db.query('ALTER TABLE items ADD COLUMN other_value INT');
        assert.equal((await call('commit_write', drift)).code, 'SCHEMA_CHANGED');
        assert.equal((await call('commit_write', await prepare(remove))).effect, 'deleted');
        assert.deepEqual(await rows(), []);
        await db.query('CREATE TRIGGER modify BEFORE INSERT ON items FOR EACH ROW SET NEW.version=3');
        await call('mysql_prepare_write', { ...target, ...insert }, 'SCHEMA_UNSAFE');
      });

      await t.test('bounded lock wait followed by a successful request', async () => {
        const input = { sourceId: 'short', table: 'items', columns: ['id'] };
        await call('select_rows', input);
        await db.query('LOCK TABLES items WRITE');
        try { await call('select_rows', input, 'REQUEST_CANCELLED'); }
        finally { await db.query('UNLOCK TABLES'); }
        assert.deepEqual((await call('select_rows', input)).rows, [{ id: 1 }]);
      });
    } finally {
      await client.close().catch(() => {});
      await ssh?.close();
      await admin?.end().catch(() => {});
      await docker(['rm', '-f', container]).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });
