import { verifySchemaWrites } from './helpers/schema-writes.js';
import assert from 'node:assert/strict';
import { sshFixture } from './helpers/ssh.js';
import { verifyIdlePing } from './helpers/idle-ping.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { oracleTlsEnabled, oracleTlsPorts, setupOracleTls } from './helpers/oracle-tls.js';
import { sourceSelectionCapabilities } from './helpers/source-selection.js';
import { verifyTableDescription } from './helpers/table-description.js';

const exec = promisify(execFile);
const image = process.env.DB_MCP_ORACLE_TEST_IMAGE;
const tableComment = '报表数据';
const columnComment = '公开标签';
const hiddenComment = '仅内部可见';
const columns = ['ID', 'PARENT_REGION', 'PARENT_ID', 'LABEL', 'AMOUNT', 'HIGHINT'];
const preciseDecimal = '1234567890123456789012.1234567890123456';
const preciseInteger = '-9223372036854775808';
const preciseJson = '{"id":9007199254740993,"amount":0.123456789012345678901234}';
const nativePort = 1521;

type Row = Record<string, unknown>;
type AdminSession = { run: (sql: string) => Promise<void>; close: () => Promise<void> };

async function docker(args: string[], timeout = 30_000): Promise<string> {
  try { return (await exec('docker', args, { timeout })).stdout.trim(); }
  catch (error) {
    const detail = String((error as { stderr?: string }).stderr ?? '').replace(/Test_[0-9a-f]{20}_Z9/g, '[REDACTED_SECRET]');
    throw new Error('Isolated Oracle operation failed: ' + args[0] + ' ' + detail);
  }
}

async function waitForAdmin(name: string, connect: () => Promise<AdminSession>): Promise<AdminSession> {
  for (let attempt = 0; attempt < 120; attempt++) {
    try { return await connect(); }
    catch (error) {
      const { code, errorNum } = error as { code?: string; errorNum?: number };
      if (attempt === 119 || await docker(['inspect', '--format', '{{.State.Running}}', name]) !== 'true') {
        throw new Error('The isolated database did not become ready: ' + (code ?? errorNum ?? 'connection failed'));
      }
      await pause(1000);
    }
  }
  throw new Error('The isolated database did not become ready');
}

async function fixtureConnection(port: number, secret: string, database: string, user: 'sys' | 'system' | 'MCP_WRITER') {
  const { default: oracle } = await import('oracledb');
  return oracle.getConnection({ user, ...(user === 'sys' && { privilege: oracle.SYSDBA }), password: secret,
    connectString: `(DESCRIPTION=(CONNECT_TIMEOUT=2)(TRANSPORT_CONNECT_TIMEOUT=2)(ADDRESS=(PROTOCOL=TCP)(HOST=127.0.0.1)(PORT=${port}))(CONNECT_DATA=(SERVICE_NAME=${database})))` });
}

async function oracleAdmin(port: number, secret: string, database: string, sys = false): Promise<AdminSession> {
  const connection = await fixtureConnection(port, secret, database, sys ? 'sys' : 'system');
  return { run: async sql => { await connection.execute(sql, [], { autoCommit: true }); }, close: () => connection.close() };
}

async function verifyWriteFixture(port: number, secret: string, database: string) {
  // The preview's read-only snapshot can predate the freshly created table or its PK.
  // Probe with the writer and start a new snapshot on ORA-01466 before testing any writes.
  const connection = await fixtureConnection(port, secret, database, 'MCP_WRITER');
  try {
    const deadline = performance.now() + 5000;
    for (;;) {
      await connection.execute('SET TRANSACTION READ ONLY');
      try {
        await connection.execute('SELECT VERSION FROM PG_REPORTING.EDITABLE WHERE ID = :1', [12]);
        break;
      } catch (error) {
        if ((error as { errorNum?: number }).errorNum !== 1466 || performance.now() >= deadline) throw error;
      } finally { await connection.rollback(); }
      await pause(100);
    }
    // Verify the new function and its grants before charging its first load to the preview deadline.
    const guard = await connection.execute('SELECT DB_MCP_GUARD.WRITE_ALLOWED(:1, :2) FROM SYS.DUAL',
      ['PG_REPORTING', 'EDITABLE']);
    assert.deepEqual(guard.rows, [[1]], 'WRITE_ALLOWED must allow the isolated EDITABLE table');
  } finally { await connection.close(); }
}

async function seed(admin: AdminSession, secret: string): Promise<void> {
  // Keep DDL out of the live grants test. A new read-only Oracle snapshot
  // immediately after CREATE TABLE can fail with ORA-01466.
  await admin.run('CREATE USER MCP_ARCHIVE NO AUTHENTICATION');
  await admin.run('GRANT UNLIMITED TABLESPACE TO MCP_ARCHIVE');
  await admin.run('CREATE TABLE MCP_ARCHIVE.OLD_IDS (ID INT)');
  await admin.run('INSERT INTO MCP_ARCHIVE.OLD_IDS VALUES (9)');
  assert.match(secret, /^Test_[0-9a-f]{20}_Z9$/);
  await admin.run(`CREATE USER PG_REPORTING IDENTIFIED BY "${secret}"`);
  await admin.run(`CREATE USER MCP_READER IDENTIFIED BY "${secret}"`);
  await admin.run('GRANT CREATE SESSION TO MCP_READER');
  await admin.run('GRANT UNLIMITED TABLESPACE TO PG_REPORTING');
  await admin.run('CREATE TABLE PG_REPORTING.PARENTS (REGION INT, ID INT, PRIMARY KEY (REGION,ID))');
  await admin.run('CREATE TABLE PG_REPORTING.REPORTS (ID INT PRIMARY KEY, PARENT_REGION INT NOT NULL, PARENT_ID INT NOT NULL, ' +
    'LABEL VARCHAR2(90), SECRET VARCHAR2(90), HIDDEN_PARENT_ID INT, AMOUNT DECIMAL(38,16), HIGHINT NUMBER(19,0), ' +
    'CONSTRAINT FK_PARENT FOREIGN KEY (PARENT_REGION,PARENT_ID) REFERENCES PG_REPORTING.PARENTS (REGION,ID), ' +
    'CONSTRAINT FK_HIDDEN FOREIGN KEY (PARENT_REGION,HIDDEN_PARENT_ID) REFERENCES PG_REPORTING.PARENTS (REGION,ID))');
  await admin.run('CREATE TABLE PG_REPORTING.HIDDEN (ID INT PRIMARY KEY)');
  await admin.run(`CREATE TABLE PG_REPORTING.SAMPLES (
    ID INT PRIMARY KEY, DT DATE, TS TIMESTAMP(6), TZ_TS TIMESTAMP(9) WITH TIME ZONE,
    LOCAL_TS TIMESTAMP(6) WITH LOCAL TIME ZONE, F32 BINARY_FLOAT, F64 BINARY_DOUBLE)`);
  await admin.run(`INSERT INTO PG_REPORTING.SAMPLES VALUES (
    1, TIMESTAMP '2026-12-12 08:00:01', TIMESTAMP '2026-12-12 08:00:01.123456',
    TIMESTAMP '2026-12-12 08:00:01.123456789 +08:00', TIMESTAMP '2026-12-12 08:00:01.123456 +08:00',
    BINARY_FLOAT_NAN, BINARY_DOUBLE_INFINITY)`);
  await admin.run(`INSERT INTO PG_REPORTING.SAMPLES (ID, TS, F32, F64)
    VALUES (2, TIMESTAMP '2026-12-12 08:00:01.123987', -BINARY_FLOAT_INFINITY, BINARY_DOUBLE_NAN)`);
  await admin.run('INSERT INTO PG_REPORTING.SAMPLES (ID, F32, F64) VALUES (3, 0, -1.25)');
  await admin.run('INSERT INTO PG_REPORTING.SAMPLES (ID) VALUES (4)');
  await admin.run(`CREATE TABLE PG_REPORTING.COL_TYPES (
    B VARCHAR2(10 BYTE), C VARCHAR2(10 CHAR), FIXED CHAR(4 BYTE), NATIONAL NVARCHAR2(6),
    SMALL_RAW RAW(16), LARGE_RAW RAW(1000), COST NUMBER(*,2), UNBOUNDED NUMBER, RATIO FLOAT(32))`);
  await admin.run(`CREATE VIEW PG_REPORTING.DOCS AS
    SELECT ID, CASE ID WHEN 1 THEN JSON('${preciseJson}') WHEN 2 THEN JSON('null')
      WHEN 4 THEN JSON_OBJECT('a' VALUE RPAD('a', 3000, 'a'), 'b' VALUE RPAD('b', 3000, 'b') RETURNING JSON)
      END PAYLOAD, JSON('13812345678') JS_VALUE FROM PG_REPORTING.SAMPLES`);
  await admin.run('CREATE TABLE PG_REPORTING."0-invalid" (ID INT)');
  await admin.run('CREATE INDEX PG_REPORTING.REPORTING_PUBLIC_IDX ON PG_REPORTING.REPORTS (PARENT_REGION,LABEL)');
  await admin.run('CREATE INDEX PG_REPORTING.REPORTING_HIDDEN_IDX ON PG_REPORTING.REPORTS (PARENT_ID,SECRET)');
  const addComment = (field: string, comment: string) =>
    `COMMENT ON ${field ? 'COLUMN' : 'TABLE'} PG_REPORTING.REPORTS${field ? '.' + field : ''} IS '${comment}'`;
  await admin.run(addComment('', tableComment));
  await admin.run(addComment('LABEL', columnComment));
  await admin.run(addComment('SECRET', hiddenComment));
  await admin.run('INSERT INTO PG_REPORTING.PARENTS VALUES (1,10)');
  await admin.run(`INSERT INTO PG_REPORTING.REPORTS VALUES (1,1,10,'O''Neil','fixture-private',10,${preciseDecimal},${preciseInteger})`);
  await admin.run("INSERT INTO PG_REPORTING.REPORTS VALUES (2,1,10,NULL,'fixture-private',10,NULL,NULL)");
  for (const table of ['PARENTS', 'REPORTS', 'HIDDEN', 'SAMPLES', 'COL_TYPES', 'DOCS', '"0-invalid"']) {
    await admin.run('GRANT SELECT ON PG_REPORTING.' + table + ' TO MCP_READER');
  }
  await admin.run('CREATE TABLE PG_REPORTING."reports" (ID INT PRIMARY KEY)');
  await admin.run('GRANT SELECT ON PG_REPORTING."reports" TO MCP_READER');
  await admin.run(`CREATE VIEW PG_REPORTING.REPORT_VIEW AS
    SELECT ID, SYS_CONTEXT('USERENV','NETWORK_PROTOCOL') AS PROTOCOL FROM PG_REPORTING.REPORTS`);
  await admin.run('GRANT SELECT ON PG_REPORTING.REPORT_VIEW TO MCP_READER');
  await admin.run('CREATE SYNONYM PG_REPORTING.REPORT_ALIAS FOR PG_REPORTING.REPORTS');
  await admin.run('CREATE TABLE PG_REPORTING.REPORT_VIRTUAL (ID INT, MIRROR_ID GENERATED ALWAYS AS (ID + 1) VIRTUAL)');
  await admin.run('GRANT SELECT ON PG_REPORTING.REPORT_VIRTUAL TO MCP_READER');
  await admin.run('CREATE TABLE PG_REPORTING.REPORT_UNGRANTED (ID INT)');
  await admin.run(`CREATE USER MCP_WRITER IDENTIFIED BY "${secret}"`);
  await admin.run('GRANT CREATE SESSION TO MCP_WRITER');
  await admin.run('GRANT SELECT, UPDATE ON PG_REPORTING.REPORTS TO MCP_WRITER');
  await admin.run("CREATE TABLE PG_REPORTING.EDITABLE (ID INT PRIMARY KEY, LABEL VARCHAR2(80) CHECK (LABEL <> 'forbidden'), VERSION INT NOT NULL) SEGMENT CREATION IMMEDIATE");
  await admin.run('GRANT SELECT, INSERT, UPDATE, DELETE ON PG_REPORTING.EDITABLE TO MCP_WRITER');
  await admin.run('ALTER TABLE PG_REPORTING.REPORTS ADD "label" VARCHAR2(90)');
  await admin.run(addComment('"label"', hiddenComment));
  await admin.run(`CREATE TRIGGER MCP_LINGUISTIC_SESSION AFTER LOGON ON DATABASE
      BEGIN
        IF SYS_CONTEXT('USERENV','SESSION_USER') = 'MCP_READER' THEN
          EXECUTE IMMEDIATE 'ALTER SESSION SET NLS_COMP=LINGUISTIC';
          EXECUTE IMMEDIATE 'ALTER SESSION SET NLS_SORT=BINARY_CI';
        END IF;
      END;`);
}

test('isolated Oracle exposes bounded read-only tools', { skip: !image, timeout: 300_000 }, async t => {
  assert.ok(image);
  const secret = 'Test_' + randomUUID().replaceAll('-', '').slice(0, 20) + '_Z9';
  const database = 'reports.ci.example';
  const options = ['--shm-size=1g', '--env=ORACLE_PWD=' + secret, '--env=ORACLE_PASSWORD=' + secret];
  const name = 'db-mcp-test-oracle-' + randomUUID().slice(0, 8);
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-oracle-'));
  const client = new Client({ name: 'oracle-integration', version: '1.0.0' }, { capabilities: sourceSelectionCapabilities });
  let transport: StdioClientTransport | undefined;
  let admin: AdminSession | undefined;
  let container: string | undefined;
  let tunnel: Awaited<ReturnType<typeof sshFixture>> | undefined;
  let serverTunnel: Awaited<ReturnType<typeof sshFixture>> | undefined;
  try {
    container = await docker(['run', '-d', '--pull=never', '--name', name, '--label', 'db-mcp.isolated-test=true',
      '--memory=3g', '--cpus=2', '-p', '127.0.0.1::' + nativePort, ...oracleTlsPorts, ...options, image]);
    const port = Number((await docker(['port', name, String(nativePort)])).split(':').at(-1));
    assert.ok(Number.isInteger(port) && port > 0);
    admin = await waitForAdmin(name, () => oracleAdmin(port, secret, 'FREEPDB1'));
    await admin.run(`BEGIN
        DBMS_SERVICE.CREATE_SERVICE('mcp_reports', '${database}');
        DBMS_SERVICE.START_SERVICE('mcp_reports');
      END;`);
    await (await waitForAdmin(name, () => oracleAdmin(port, secret, database))).close();
    await seed(admin, secret);
    const tls = oracleTlsEnabled ? await setupOracleTls(dir, name, docker) : undefined;

    if (tls) {
      serverTunnel = await sshFixture({ port: tls.sources[0].port });
      tunnel = await sshFixture({ port: tls.sources[1].port });
    }
    const filename = path.join(dir, 'config.json');
    const base = { engine: 'oracle', host: '127.0.0.1', port, database, username: 'MCP_READER',
      passwordRef: 'env:DB_MCP_ORACLE_TEST_PASSWORD', tls: { mode: 'disabled' }, budgets: { maxRows: 12, maxConnections: 1 },
    };
    const installer = await oracleAdmin(port, secret, 'FREEPDB1', true);
    try {
      await installer.run('CREATE USER DB_MCP_GUARD NO AUTHENTICATION');
      await installer.run('GRANT SELECT ON SYS.DBA_TRIGGERS TO DB_MCP_GUARD');
      await installer.run('GRANT SELECT ON SYS.DBA_CONSTRAINTS TO DB_MCP_GUARD');
      const guard = await readFile(new URL('../../docs/oracle-write-guard.sql', import.meta.url), 'utf8');
      await installer.run(guard.slice(guard.indexOf('CREATE OR REPLACE'), guard.lastIndexOf('/')).trim());
      await installer.run('GRANT EXECUTE ON DB_MCP_GUARD.WRITE_ALLOWED TO MCP_WRITER');
    } finally { await installer.close(); }
    await t.test('Oracle versioned writes', async () => {
      await verifyWriteFixture(port, secret, database);
      await verifySchemaWrites({
        ...base, username: 'MCP_WRITER', passwordRef: undefined, password: secret,
      }, 'PG_REPORTING', () => admin!.run('UPDATE PG_REPORTING.EDITABLE SET VERSION=9007199254740991 WHERE ID=12'));
    });
    await t.test('concurrent ping, idle reload and reconnect', () => verifyIdlePing({ ...base, passwordRef: undefined, password: secret }));
    const raw = { ...base, access: { schemas: ['PG_REPORTING'], rawSql: true } };
    await writeFile(filename, JSON.stringify({ version: 4, instance: { name: 'oracle', environment: 'test' }, sources: [
      { ...base, id: 'reports', access: { schemas: ['PG_REPORTING'], tables: ['PG_REPORTING.PARENTS', 'PG_REPORTING.REPORTS'],
        columns: { 'PG_REPORTING.REPORTS': columns } } },
      { ...raw, id: 'raw' }, { ...raw, id: 'writer', username: 'MCP_WRITER' },
      { ...base, id: 'discover', access: { discoverSchemas: true } },
      { ...raw, id: 'masked', masking: { fields: ['LABEL'] }, healthCheckIntervalMs: 2000,
        budgets: { ...base.budgets, idleTimeoutMs: 3000 } },
      { ...base, id: 'small', access: { schemas: ['PG_REPORTING'] }, budgets: { ...base.budgets, maxItemBytes: 1024 } },
      ...(tls && serverTunnel ? [{ ...base, ...tls.sources[0], id: 'server_tunnel', host: 'db.example.org', database: 'FREEPDB1',
        ssh: serverTunnel.config, sslServerCertDN: 'CN=localhost', access: { schemas: ['PG_REPORTING'], tables: ['PG_REPORTING.REPORT_VIEW'] },
      }] : []),
      ...(tls && tunnel ? ['CN=localhost', 'CN=wrong'].map((sslServerCertDN, index) => ({
        ...base, ...tls.sources[1], id: index ? 'wrong_dn' : 'tunnel', host: 'db.example.org', database: 'FREEPDB1',
        ssh: tunnel!.config, sslServerCertDN, access: { schemas: ['PG_REPORTING'], tables: ['PG_REPORTING.REPORT_VIEW'] },
      })) : []),
      ...(tls?.sources ?? []).map(source => ({ ...base, ...source, database: 'FREEPDB1',
        access: { schemas: ['PG_REPORTING'], tables: ['PG_REPORTING.REPORT_VIEW'] } })),
    ] }), { mode: 0o600 });
    const entry = fileURLToPath(new URL('../index.js', import.meta.url));
    const env = { DB_MCP_SSH_FIXTURE: 'fixture-ssh-password', DB_MCP_ORACLE_TEST_PASSWORD: secret, ...(tls && { NODE_EXTRA_CA_CERTS: tls.caFile }) };
    if (tls) {
      // Even the untrusted remote cases must pass the local checks before probing the listener.
      const check = await exec(process.execPath, [entry, '--config', filename, '--check'], { env });
      assert.match(check.stderr, /CONFIG_VALID/);
    }
    transport = new StdioClientTransport({ command: process.execPath, args: [entry, '--config', filename], env, stderr: 'pipe' });
    let selected = 'reports';
    let approved = false;
    const approvals: Array<{ sourceId: string; database: string; sql: string; params: unknown[] }> = [];
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      assert.equal(params.mode, 'form');
      if (params.mode !== 'form') throw new Error('Expected elicitation form');
      if (Object.hasOwn(params.requestedSchema.properties, 'approved')) {
        approvals.push(JSON.parse(params.message.slice(params.message.indexOf('\n') + 1)));
        return { action: 'accept', content: { approved } };
      }
      return { action: 'accept', content: { sourceId: selected } };
    });
    await client.connect(transport);
    const call = async (tool: string, args: Row = {}, errorCode?: string) => {
      selected = typeof args.sourceId === 'string' ? args.sourceId : 'reports';
      const result = await client.callTool({ name: tool, arguments: { ...args, sourceId: selected } });
      const { content } = result;
      assert.ok(Array.isArray(content) && content[0]?.type === 'text');
      const text = content[0].text;
      assert.ok(!text.includes(secret) && !text.includes('fixture-private') && !text.includes(hiddenComment));
      assert.equal(result.isError, errorCode ? true : undefined, tool + ': ' + text);
      const data = JSON.parse(text) as { rows: Row[]; truncated: boolean; nextCursor?: string; error?: { code: string; details?: { reason?: string } } };
      if (errorCode) assert.equal(data.error?.code, errorCode, tool + ': ' + text);
      return data;
    };
    assert.deepEqual((await call('ping')).rows, [{ ok: true }]);
    assert.deepEqual((await call('list_schemas')).rows.map(row => row.schema), ['PG_REPORTING']);
    await t.test('Oracle discovery respects owner type and live object grants even with linguistic comparisons', async () => {
      const sourceId = 'discover';
      const names = async () => (await call('list_schemas', { sourceId })).rows.map(row => row.schema);
      const owners = await names();
      assert.ok(owners.includes('PG_REPORTING'));
      assert.ok(!owners.includes('SYS') && !owners.includes('SYSTEM'));
      await call('select_rows', { sourceId, schema: 'SYS', table: 'DUAL' }, 'SCOPE_DENIED');
      await call('list_tables', { sourceId, schema: 'pg_reporting' }, 'SCOPE_DENIED');
      await call('select_rows', { sourceId, schema: 'PG_REPORTING', table: 'REPORT_UNGRANTED' }, 'SCOPE_DENIED');
      const target = { sourceId, schema: 'PG_REPORTING', table: 'REPORTS' };
      const keys = (await call('list_foreign_keys', target)).rows;
      assert.ok(keys.some(row => row.name === 'FK_PARENT' && row.referencedSchema === 'PG_REPORTING'));
      const archive = { sourceId, schema: 'MCP_ARCHIVE', table: 'OLD_IDS' };
      assert.ok(!owners.includes('MCP_ARCHIVE'));
      await call('select_rows', archive, 'SCOPE_DENIED');
      await admin!.run('GRANT SELECT ON MCP_ARCHIVE.OLD_IDS TO MCP_READER');
      assert.ok((await names()).includes('MCP_ARCHIVE'));
      assert.deepEqual((await call('select_rows', archive)).rows, [{ ID: '9' }]);
      await admin!.run('REVOKE SELECT ON MCP_ARCHIVE.OLD_IDS FROM MCP_READER');
      assert.ok(!(await names()).includes('MCP_ARCHIVE'));
      await call('select_rows', archive, 'SCOPE_DENIED');
    });
    assert.deepEqual((await call('ping')).rows, [{ ok: true }]);
    const first = await call('list_tables', { database, limit: 1 });
    assert.deepEqual(first.rows.map(row => row.name), ['PARENTS']);
    assert.ok(first.nextCursor);
    assert.deepEqual((await call('list_tables', { limit: 1, cursor: first.nextCursor })).rows,
      [{ name: 'REPORTS', type: 'BASE TABLE', comment: tableComment }]);
    const report = { table: 'REPORTS' };
    const metadata = (await call('describe_table', report)).rows;
    assert.deepEqual(metadata.map(row => row.name), columns);
    assert.equal(metadata.find(row => row.name === 'LABEL')?.comment, columnComment);
    const batch = { tables: ['REPORTS', 'PARENTS'] };
    const part = await call('describe_table', { ...batch, limit: 3 });
    assert.ok(part.nextCursor);
    const rest = await call('describe_table', { ...batch, cursor: part.nextCursor });
    assert.equal(rest.truncated, false);
    const parents = (await call('describe_table', { table: 'PARENTS' })).rows;
    assert.deepEqual([...part.rows, ...rest.rows], [
      ...parents.map(row => ({ kind: 'column', table: 'PARENTS', ...row })),
      ...metadata.map(row => ({ kind: 'column', table: 'REPORTS', ...row })),
    ]);
    await call('describe_table', { tables: ['REPORTS', 'HIDDEN'] }, 'SCOPE_DENIED');
    const indexes = (await call('list_indexes', report)).rows;
    assert.deepEqual(indexes.find(row => row.name === 'REPORTING_PUBLIC_IDX')?.columns, ['PARENT_REGION', 'LABEL']);
    assert.ok(!indexes.some(row => row.name === 'REPORTING_HIDDEN_IDX'));
    const hiddenForeignKey = await call('list_foreign_keys', { ...report, limit: 1 });
    assert.deepEqual(hiddenForeignKey.rows, []);
    assert.ok(hiddenForeignKey.nextCursor);
    const foreignKeys = (await call('list_foreign_keys', { ...report, limit: 1, cursor: hiddenForeignKey.nextCursor })).rows;
    assert.deepEqual(foreignKeys,
      [{ name: 'FK_PARENT', columns: ['PARENT_REGION', 'PARENT_ID'],
      referencedSchema: 'PG_REPORTING', referencedTable: 'PARENTS', referencedColumns: ['REGION', 'ID'] }]);
    await verifyTableDescription(args => call('describe_table', { ...report, ...args }), {
      table: { name: 'REPORTS', type: 'BASE TABLE', comment: tableComment }, columns: metadata, indexes, foreignKeys,
    }, 1);
    const read = (await call('select_rows', { ...report, columns: ['ID', 'LABEL'], where: { LABEL: "O'Neil" } })).rows;
    assert.deepEqual(read.map(row => ({ id: Number(row.ID), label: row.LABEL })), [{ id: 1, label: "O'Neil" }]);
    assert.deepEqual((await call('select_rows', { ...report, columns: ['LABEL'], where: { LABEL: null } })).rows, [{ LABEL: null }]);
    const numerics = ['AMOUNT', 'HIGHINT'];
    const precise = { AMOUNT: preciseDecimal, HIGHINT: preciseInteger };
    assert.deepEqual((await call('select_rows', { ...report, columns: numerics, where: { ID: 1 } })).rows, [precise]);
    assert.deepEqual((await call('select_rows', { ...report, columns: numerics, where: { ID: 2 } })).rows,
      [Object.fromEntries(numerics.map(column => [column, null]))]);
    await call('select_rows', { ...report, columns: ['SECRET'] }, 'SCOPE_DENIED');
    await call('select_rows', { ...report, columns: ['label'] }, 'SCOPE_DENIED');
    await call('select_rows', { ...report, where: { label: 'anything' } }, 'SCOPE_DENIED');
    await call('select_rows', { ...report, orderBy: [{ field: 'label', direction: 'asc' }] }, 'SCOPE_DENIED');
    await call('select_rows', { ...report, schema: 'OUTSIDE' }, 'SCOPE_DENIED');
    await call('select_rows', { table: 'HIDDEN' }, 'SCOPE_DENIED');
    await call('mysql_select_raw_sql', { sql: 'SELECT ID FROM REPORTS' }, 'SCOPE_DENIED');

    const samples = [
      { ID: '1', DT: '2026-12-12T08:00:01', TS: '2026-12-12T08:00:01.123456000',
        TZ_TS: '2026-12-12T08:00:01.123456789+08:00', LOCAL_TS: '2026-12-12T00:00:01.123456000Z', F32: 'NaN', F64: 'Infinity' },
      { ID: '2', DT: null, TS: '2026-12-12T08:00:01.123987000', TZ_TS: null, LOCAL_TS: null, F32: '-Infinity', F64: 'NaN' },
      { ID: '3', DT: null, TS: null, TZ_TS: null, LOCAL_TS: null, F32: 0, F64: -1.25 },
      { ID: '4', DT: null, TS: null, TZ_TS: null, LOCAL_TS: null, F32: null, F64: null },
    ];
    const sampleRows = (await call('select_rows', {
      sourceId: 'raw', table: 'SAMPLES', orderBy: [{ field: 'ID', direction: 'asc' }],
    })).rows;
    assert.deepEqual(sampleRows, samples);
    const sampleFilter = (where: Row, errorCode?: string) =>
      call('select_rows', { sourceId: 'raw', table: 'SAMPLES', columns: ['ID'], where }, errorCode);
    for (const key of ['DT', 'TS', 'TZ_TS', 'LOCAL_TS'] as const) {
      assert.deepEqual((await sampleFilter({ [key]: sampleRows[0][key] })).rows, [{ ID: '1' }], key);
    }
    assert.deepEqual((await sampleFilter({ TS: sampleRows[1].TS, DT: null })).rows, [{ ID: '2' }]);
    assert.equal((await sampleFilter({ DT: '2026-13-01T12:00:00' }, 'INVALID_ARGUMENT')).error?.details?.reason, 'invalid_value');

    const catalogNames: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await call('list_tables', { sourceId: 'raw', limit: 2, cursor });
      catalogNames.push(...page.rows.map(row => row.name));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(catalogNames, ['COL_TYPES', 'DOCS', 'HIDDEN', 'PARENTS', 'REPORTS', 'REPORT_VIEW', 'REPORT_VIRTUAL', 'SAMPLES', 'reports']);
    assert.deepEqual((await call('describe_table', { sourceId: 'raw', table: 'COL_TYPES' })).rows.map(row => row.type),
      ['VARCHAR2(10 BYTE)', 'VARCHAR2(10 CHAR)', 'CHAR(4 BYTE)', 'NVARCHAR2(6)', 'RAW(16)', 'RAW(1000)', 'NUMBER(*,2)', 'NUMBER', 'FLOAT(32)']);
    const docs = await call('select_rows', { sourceId: 'raw', table: 'DOCS', orderBy: [{ field: 'ID', direction: 'asc' }] });
    assert.deepEqual(docs.rows.map(row => row.PAYLOAD), [preciseJson, 'null', null, JSON.stringify({ a: 'a'.repeat(3000), b: 'b'.repeat(3000) })]);
    assert.equal(docs.rows[0].JS_VALUE, '13812345678');
    const oversized = await call('select_rows', { sourceId: 'small', table: 'DOCS', where: { ID: 4 } }, 'BUDGET_EXCEEDED');
    assert.equal(oversized.error?.details?.reason, 'item_too_large');

    const tool = 'mysql_select_raw_sql';
    const input = { sourceId: 'raw', database,
      sql: 'SELECT id, label, amount FROM reports WHERE label = :2 AND (id = :1 OR id = :1)', params: [true, "O'Neil"] };
    await call(tool, input, 'APPROVAL_DENIED');
    approved = true;
    for (let index = 0; index < 2; index++) {
      assert.deepEqual((await call(tool, input)).rows, [{ ID: '1', LABEL: "O'Neil", AMOUNT: preciseDecimal }]);
    }
    assert.equal(approvals.length, 2);
    for (const item of approvals) {
      assert.equal(item.sourceId, 'raw');
      assert.equal(item.database, database);
      assert.match(item.sql, /"PG_REPORTING"\s*\.\s*"REPORTS"/);
      assert.match(item.sql, /:1.*:2.*:3/);
      assert.deepEqual(item.params, ["O'Neil", 1, 1]);
      assert.match(item.sql, /FETCH FIRST 12 ROWS ONLY$/);
    }
    assert.deepEqual((await call(tool, { sourceId: 'raw', sql: 'SELECT * FROM PG_REPORTING.SAMPLES ORDER BY ID' })).rows, samples);
    assert.deepEqual((await call(tool, { sourceId: 'raw',
      sql: 'SELECT LOWER(label) AS title FROM reports WHERE id IN (SELECT id FROM reports WHERE id=:1)', params: [1],
    })).rows, [{ TITLE: "o'neil" }]);
    await call('mysql_explain', { sourceId: 'raw', sql: 'SELECT ID FROM REPORTS' }, 'SCOPE_DENIED');
    assert.deepEqual((await call(tool, { sourceId: 'raw',
      sql: 'SELECT MIN(TS) AS "earliest", COUNT(*) AS N FROM SAMPLES WHERE ID >= :1', params: [2],
    })).rows, [{ earliest: samples[1].TS, N: '3' }]);
    for (const table of ['REPORT_VIEW', 'REPORT_ALIAS', 'REPORT_VIRTUAL', 'REPORT_UNGRANTED']) {
      const result = await call(tool, { sourceId: 'raw', sql: 'SELECT ID FROM ' + table }, 'SCOPE_DENIED');
      assert.equal(result.error?.details?.reason, 'unsupported_oracle_relation');
    }
    const writer = await call(tool, { sourceId: 'writer', sql: 'SELECT ID FROM REPORTS WHERE ID = 1' });
    assert.deepEqual(writer.rows, [{ ID: '1' }]);
    const previous = approvals.length;
    await call(tool, { sourceId: 'writer', sql: 'UPDATE REPORTS SET ID = 3' }, 'INVALID_ARGUMENT');
    await call(tool, { sourceId: 'raw', sql: 'SELECT report_format(LABEL) FROM REPORTS' }, 'INVALID_ARGUMENT');
    assert.equal(approvals.length, previous);
    await t.test('Oracle masks structured and native results across idle health checks and reconnects', async () => {
      const sourceId = 'masked';
      const expected = [{ ID: '1', LABEL: '[REDACTED]' }];
      const query = { sourceId, table: 'REPORTS', columns: ['ID', 'LABEL'], where: { ID: 1 } };
      const scalar = await call('select_rows', { sourceId, table: 'DOCS', columns: ['JS_VALUE'], where: { ID: 1 } });
      assert.equal(JSON.parse(String(scalar.rows[0].JS_VALUE)), '138****5678');
      await call(tool, { sourceId, sql: 'SELECT JS_VALUE FROM DOCS' }, 'SCOPE_DENIED');
      assert.deepEqual((await call('select_rows', query)).rows, expected);
      assert.deepEqual((await call(tool, { sourceId, sql: 'SELECT id, label FROM reports WHERE id = :1', params: [1] })).rows, expected);
      await pause(3500);
      const { content } = await client.callTool({ name: 'list_sources', arguments: {} });
      assert.ok(Array.isArray(content) && content[0]?.type === 'text');
      const status: Array<{ id: string; status: string }> = JSON.parse(content[0].text).sources;
      assert.equal(status.find(source => source.id === sourceId)?.status, 'disconnected');
      assert.deepEqual((await call('select_rows', query)).rows, expected);
    });
    await t.test('Oracle verifies server-only TCPS and mandatory mutual TLS', {
      skip: tls ? false : 'Set DB_MCP_ORAPKI or DB_MCP_ORACLE_PKI_JAR to create Oracle listener wallets',
    }, async () => {
      const protocol = (sourceId: string, code?: string) =>
        call('select_rows', { sourceId, table: 'REPORT_VIEW', columns: ['PROTOCOL'], where: { ID: 1 } }, code);
      assert.deepEqual((await protocol('raw')).rows, [{ PROTOCOL: 'tcp' }]);
      assert.deepEqual((await protocol('tcps')).rows, [{ PROTOCOL: 'tcps' }]);
      assert.deepEqual((await protocol('mutual')).rows, [{ PROTOCOL: 'tcps' }]);
      assert.deepEqual((await call('ping', { sourceId: 'mutual' })).rows, [{ ok: true }]);
      assert.deepEqual((await protocol('separate')).rows, [{ PROTOCOL: 'tcps' }]);
      assert.deepEqual((await protocol('server_tunnel')).rows, [{ PROTOCOL: 'tcps' }]);
      assert.deepEqual((await protocol('tunnel')).rows, [{ PROTOCOL: 'tcps' }]);
      assert.ok(tunnel!.targets.some(target => target.destIP === 'db.example.org'));
      await protocol('wrong_dn', 'DATABASE_TLS_INVALID');
      await protocol('missing', 'DATABASE_TLS_INVALID');
      await protocol('untrusted', 'DATABASE_TLS_INVALID');
      await protocol('outsider', 'DATABASE_TLS_INVALID');
      assert.deepEqual((await protocol('mutual')).rows, [{ PROTOCOL: 'tcps' }]);
    });
  } finally {
    await Promise.allSettled([client.close(), transport?.close(), admin?.close()]);
    await Promise.all([tunnel?.close(), serverTunnel?.close()]);
    try { if (container) await docker(['rm', '-fv', container]); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});
