import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixtureSourceSelection, sourceSelectionCapabilities } from './helpers/source-selection.js';

for (const scenario of ['explicit', 'omitted-access', 'database-scope'] as const) test('real stdio entry exposes only fixed read tools and redacts startup/call errors: ' +
  scenario, { timeout: 15000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-protocol-'));
  const sentinel = 'test-only-secret-never-echo';
  const filename = path.join(dir, 'v2.json');
  const config = { version: 4, instance: { name: 'protocol', environment: 'test' },
    sources: [{ id: 'offline', engine: 'mysql', required: false, host: '127.0.0.1', port: 1, database: 'test', username: 'reader',
      passwordRef: 'env:TEST_PASSWORD', tls: { mode: 'disabled' }, budgets: { connectTimeoutMs: 100 }, databaseScope: 'default',
      access: { tables: ['reports'], columns: { reports: ['name'] } } }] };
  if (scenario === 'omitted-access') Reflect.deleteProperty(config.sources[0], 'access');
  if (scenario === 'database-scope') {
    Reflect.deleteProperty(config.sources[0].access, 'tables'); Reflect.deleteProperty(config.sources[0].access, 'columns');
  }
  await writeFile(filename, JSON.stringify(config));
  let stderr = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js'), '--config', filename],
    env: { TEST_PASSWORD: sentinel, DB_MCP_SECURITY_MODE: 'full_access' }, stderr: 'pipe' });
  const client = new Client({ name: 'db-mcp-test', version: '1.0.0' });
  transport.stderr?.on('data', chunk => { stderr += chunk; });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    for (const name of ['list_sources', 'server_runtime_status', 'mysql_select', 'mongodb_find', 'redis_type']) {
      assert.ok(tools.tools.some(tool => tool.name === name));
    }
    assert.ok(tools.tools.every(tool => tool.annotations?.readOnlyHint));
    for (const name of ['mysql_list_indexes', 'mysql_explain']) {
      assert.deepEqual(tools.tools.find(tool => tool.name === name)?.annotations,
        { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    }
    for (const name of ['mysql_connect', 'mysql_query', 'mysql_update', 'set_security_mode',
      'mysql_prepare_write', 'mongodb_prepare_write', 'redis_prepare_write', 'commit_write', 'operation_status']) {
      const denied = await client.callTool({ name, arguments: { password: sentinel } });
      assert.equal(denied.isError, true);
      assert.equal(JSON.parse((denied.content as Array<{ text: string }>)[0].text).error.code, 'SCOPE_DENIED');
    }
    const status = await client.callTool({ name: 'list_sources', arguments: {} });
    assert.ok(JSON.stringify(status).includes('disconnected'));
    assert.ok(!JSON.stringify(status).includes('127.0.0.1'));
    assert.ok(JSON.stringify(status).includes('mysql_explain'));
    for (const [name, extra, code] of [
      ['mysql_explain', { sql: 'SELECT * FROM reports' }, 'INVALID_ARGUMENT'],
      ['mysql_explain', { analyze: true }, 'INVALID_ARGUMENT'],
      ['mysql_explain', { where: { name: 'public' } }, 'SOURCE_UNAVAILABLE'],
      ['mysql_list_indexes', { database: 'other-db' }, 'INVALID_ARGUMENT'],
      ...(scenario === 'explicit' ? [['mysql_explain', { where: { private_field: 'redacted' } }, 'SCOPE_DENIED'] as const] : []),
    ] as const) {
      const result = await client.callTool({ name, arguments: { sourceId: 'offline', table: 'reports', ...extra } });
      assert.equal(result.isError, true);
      assert.equal(JSON.parse((result.content as Array<{ text: string }>)[0].text).error.code, code);
    }
    const unavailable = await client.callTool({ name: 'mysql_select', arguments: { sourceId: 'offline', table: 'reports' } });
    assert.equal(unavailable.isError, true);
    assert.ok(!JSON.stringify(unavailable).includes(sentinel));
    const alternate = await client.callTool({ name: 'mysql_list_tables', arguments: { sourceId: 'offline', database: 'other-db' } });
    assert.equal(alternate.isError, true);
    const alternateError = JSON.parse((alternate.content as Array<{ text: string }>)[0].text).error;
    assert.equal(alternateError.code, 'INVALID_ARGUMENT');
    assert.equal(alternateError.details.reason, 'database_selection_disabled');
    assert.ok(!stderr.includes(sentinel));
    const checked = await promisify(execFile)(process.execPath, [path.resolve('dist/index.js'), '--config', filename, '--check'], { env: { TEST_PASSWORD: sentinel } });
    assert.equal(checked.stdout, '');
    assert.ok(checked.stderr.includes('CONFIG_VALID'));
  } finally { await client.close(); await transport.close(); await rm(dir, { recursive: true }); }
});

test('real stdio requires the session checkbox and reuses approval only until configuration changes', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-sql-approval-'));
  const filename = path.join(dir, 'config.json');
  const config = { version: 4, instance: { name: 'sql-approval', environment: 'test' }, sources: [{
    id: 'reports', engine: 'mysql', host: '127.0.0.1', port: 1, database: 'test', username: 'reader',
    passwordRef: 'env:TEST_PASSWORD', tls: { mode: 'disabled' }, access: { rawSql: true }, budgets: { maxRows: 2, connectTimeoutMs: 100 },
  }] };
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js'), '--config', filename],
    env: { TEST_PASSWORD: 'sql-approval-fixture' }, stderr: 'pipe' });
  const client = new Client({ name: 'sql-approval-fixture', version: '1' }, { capabilities: sourceSelectionCapabilities });
  const args = { sourceId: 'reports', sql: "SELECT '?' AS `?`, id FROM reports WHERE name = ? AND active = ? LIMIT 100",
    params: ["O'Neil?", true] };
  let approved: boolean | undefined;
  let confirmations = 0;
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    assert.equal(params.mode, 'form');
    if (params.mode !== 'form') throw new Error('Expected a form');
    assert.deepEqual(params.requestedSchema.properties.approved, { type: 'boolean', title: '允许本会话在此数据源和库内执行原生只读查询及预估计划' });
    assert.match(params.message, /本会话/);
    assert.deepEqual(JSON.parse(params.message.slice(params.message.indexOf('\n') + 1)), {
      sourceId: 'reports', database: 'test',
      sql: "SELECT '?' AS `?`, id FROM reports WHERE name = 'O''Neil?' AND active = TRUE LIMIT 2",
    });
    confirmations++;
    return { action: 'accept', content: approved === undefined ? {} : { approved } };
  });
  try {
    await writeFile(filename, JSON.stringify(config));
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'mysql_select_raw_sql'));
    for (approved of [undefined, false, true]) {
      const result = await client.callTool({ name: 'mysql_select_raw_sql', arguments: args });
      const code = JSON.parse((result.content as Array<{ text: string }>)[0].text).error.code;
      assert.equal(code, approved === true ? 'SOURCE_UNAVAILABLE' : 'APPROVAL_DENIED');
    }
    assert.equal(confirmations, 3);
    approved = false;
    const retry = () => client.callTool({ name: 'mysql_select_raw_sql', arguments: args })
      .then(result => JSON.parse((result.content as Array<{ text: string }>)[0].text).error.code);
    assert.equal(await retry(), 'SOURCE_UNAVAILABLE');
    assert.equal(confirmations, 3);
    await writeFile(filename, JSON.stringify({ ...config, sources: [{ ...config.sources[0], purpose: 'changed' }] }));
    assert.equal(await retry(), 'APPROVAL_DENIED');
    assert.equal(confirmations, 4);
  } finally { await client.close(); await transport.close(); await rm(dir, { recursive: true }); }
});

test('real stdio exposes source-specific tool arguments and actionable errors in the MCP text result', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-tool-discovery-'));
  const filename = path.join(dir, 'v2.json');
  const fixtureSecret = 'non-disclosed-mcp-fixture';
  const local = { required: false, tls: { mode: 'disabled' }, budgets: { connectTimeoutMs: 100, maxRows: 12 } };
  const redis = { ...local, engine: 'redis', host: '127.0.0.1', port: 1, passwordRef: 'env:TEST_PASSWORD' };
  const config = { version: 4, instance: { name: 'tool-discovery', environment: 'test', budgets: { maxConnections: 11 } }, sources: [
    { ...redis, id: 'scanner', purpose: 'Paginated report keys',
      access: { keyPrefixes: ['reports:'], allowKeyspaceScan: true, allowedTools: ['redis_keys', 'redis_get_range'] } },
    { ...redis, id: 'types', database: 3, databaseScope: 'default',
      access: { keyPrefixes: ['undisclosed-prefix:'], allowKeyspaceScan: true, allowedTools: ['redis_type'] } },
    { ...local, id: 'documents', engine: 'mongodb', database: 'test', connectionStringRef: 'env:TEST_MONGO', access: {} },
    { ...redis, id: 'multi-cache', database: 5, databaseScope: 'visible', databases: [6],
      access: { allowedTools: ['list_databases'] } },
  ] };
  await writeFile(filename, JSON.stringify(config));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.resolve('dist/index.js'), '--config', filename],
    env: { TEST_PASSWORD: fixtureSecret, TEST_MONGO: 'mongodb://reader:' + fixtureSecret + '@127.0.0.1:1/test' }, stderr: 'pipe',
  });
  const client = new Client({ name: 'db-mcp-discovery-test', version: '1.0.0' }, { capabilities: sourceSelectionCapabilities });
  const choose = fixtureSourceSelection(client);
  try {
    await client.connect(transport);
    assert.match(client.getInstructions() ?? '', /nextCursor.*nextOffset/);
    const { tools } = await client.listTools();
    const schemaFor = (name: string) => tools.find(tool => tool.name === name)?.inputSchema.properties;
    for (const name of ['redis_keys', 'redis_type', 'list_databases']) {
      const source = schemaFor(name)?.sourceId as { type: string; enum?: string[] };
      assert.equal(source.type, 'string');
      assert.equal(source.enum, undefined);
    }
    assert.equal((schemaFor('redis_keys')?.prefix as { default?: string }).default, undefined);

    const call = async (name: string, args: Record<string, unknown>, isError?: boolean) => {
      if (typeof args.sourceId === 'string') choose(args.sourceId);
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, isError);
      assert.equal(result.structuredContent, undefined);
      const content = result.content as Array<{ type: string; text: string }>;
      assert.equal(content[0].type, 'text');
      assert.ok(!content[0].text.includes(fixtureSecret));
      return JSON.parse(content[0].text);
    };
    const { sources } = await call('list_sources', {});
    const [scanner, types, documents, multiCache] = sources;
    assert.equal(scanner.id, 'scanner');
    assert.equal(scanner.engine, 'redis');
    assert.equal(scanner.purpose, 'Paginated report keys');
    assert.equal(scanner.status, 'disconnected');
    assert.equal(scanner.readScope, 'allowlist');
    assert.equal(scanner.maxRows, 12);
    assert.equal(scanner.defaultDatabase, 0);
    assert.equal(scanner.databaseScope, 'visible');
    assert.deepEqual(scanner.enabledTools.sort(), ['redis_get_range', 'redis_keys']);
    assert.deepEqual(scanner.scanPrefixes, ['reports:']);
    assert.deepEqual(types.enabledTools, ['redis_type']);
    assert.equal(types.defaultDatabase, 3);
    assert.equal(types.databaseScope, undefined);
    assert.equal(types.scanPrefixes, undefined);
    assert.equal(documents.readScope, 'database');
    assert.equal(documents.defaultDatabase, 'test');
    assert.equal(documents.databaseScope, 'visible');
    assert.equal(multiCache.defaultDatabase, 5);
    assert.equal(multiCache.databaseScope, 'visible');
    assert.ok(!JSON.stringify(sources).includes('127.0.0.1'));

    const sort = await call('mongodb_find', { sourceId: 'documents', collection: 'reports',
      orderBy: [{ field: 'id', direction: fixtureSecret }] }, true);
    assert.equal(sort.error.code, 'INVALID_ARGUMENT');
    assert.equal(typeof sort.error.requestId, 'string');
    assert.equal(sort.error.details.path, '$.orderBy[0].direction');
    assert.equal(sort.error.details.nextAction, 'check_arguments');
    assert.match(sort.error.message, /asc.*desc/);

    const selector = await call('mongodb_find', { sourceId: 'documents', collection: 'reports',
      filter: { [fixtureSecret + ' field']: 'not disclosed' } }, true);
    assert.equal(selector.error.code, 'SCOPE_DENIED');

    const prefix = await call('redis_keys', { sourceId: 'scanner' }, true);
    assert.equal(prefix.error.code, 'SCOPE_DENIED');
    assert.equal(prefix.error.details.path, '$.prefix');
    assert.equal(prefix.error.details.nextAction, 'check_scan_prefixes');

    const cursor = await call('redis_keys', { sourceId: 'scanner', prefix: 'reports:', cursor: fixtureSecret }, true);
    assert.equal(cursor.error.code, 'INVALID_ARGUMENT');
    assert.equal(cursor.error.details.reason, 'invalid_cursor');
    assert.equal(cursor.error.details.nextAction, 'restart_pagination');

    const unavailable = await call('redis_get_range', { sourceId: 'scanner', key: 'reports:item' }, true);
    assert.equal(unavailable.error.code, 'SOURCE_UNAVAILABLE');
    assert.equal(unavailable.error.details.nextAction, 'check_source_status');

    const alternate = await call('redis_type', { sourceId: 'types', database: 0, key: 'undisclosed-prefix:item' }, true);
    assert.equal(alternate.error.code, 'INVALID_ARGUMENT');
    assert.equal(alternate.error.details.reason, 'database_selection_disabled');
  } finally { await client.close(); await transport.close(); await rm(dir, { recursive: true }); }
});

test('real stdio reports write actions and rejects unlisted actions or blacklisted targets before connecting', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-write-discovery-'));
  const filename = path.join(dir, 'config.json');
  await writeFile(filename, JSON.stringify({ version: 4, instance: {
    name: 'write-discovery', environment: 'test', journal: { directory: dir },
  }, sources: [{
    id: 'offline', engine: 'mysql', required: false, host: '127.0.0.1', port: 1, database: 'test', username: 'writer',
    passwordRef: 'env:TEST_PASSWORD', tls: { mode: 'disabled' }, budgets: { connectTimeoutMs: 100 },
    writes: { actions: ['insert', 'update'], excludeDatabases: ['audit'], excludeTables: { test: ['locked'] } },
  }] }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js'), '--config', filename],
    env: { TEST_PASSWORD: 'fixture-only' }, stderr: 'pipe' });
  const client = new Client({ name: 'db-mcp-write-discovery', version: '1.0.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.find(tool => tool.name === 'mysql_prepare_write')?.inputSchema.properties?.database);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };
    const { sources } = await call('list_sources');
    assert.deepEqual(sources[0].writeActions, ['insert', 'update']);
    assert.equal(sources[0].defaultDatabase, 'test');
    assert.equal(sources[0].status, 'disconnected');
    const args = { sourceId: 'offline', table: 'items', key: { id: 1 }, expectedVersion: 0 };
    const update = { ...args, action: 'update', values: { name: 'new' } };
    assert.equal((await call('mysql_prepare_write', { ...args, action: 'delete' })).error.code, 'SCOPE_DENIED');
    assert.equal((await call('mysql_prepare_write', { ...update, database: 'audit' })).error.code, 'SCOPE_DENIED');
    assert.equal((await call('mysql_prepare_write', { ...update, table: 'locked' })).error.code, 'SCOPE_DENIED');
    assert.equal((await call('mysql_prepare_write', { ...update, database: 'other' })).error.code, 'SOURCE_UNAVAILABLE');
  } finally { await client.close(); await transport.close(); await rm(dir, { recursive: true }); }
});

test('real stdio stays available after only the stderr receiver closes', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-stderr-'));
  const filename = path.join(dir, 'v2.json');
  const config = { version: 4, instance: { name: 'stderr-fault', environment: 'test' },
    sources: [{ id: 'offline', engine: 'mysql', required: false, host: '127.0.0.1', port: 1, database: 'test', username: 'reader',
      passwordRef: 'env:TEST_PASSWORD', tls: { mode: 'disabled' }, budgets: { connectTimeoutMs: 100 },
      access: { tables: ['reports'], columns: { reports: ['name'] } } }] };
  await writeFile(filename, JSON.stringify(config));
  const child = spawn(process.execPath, [path.resolve('dist/index.js'), '--config', filename], {
    env: { TEST_PASSWORD: 'test-only-stderr-secret' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const output = createInterface({ input: child.stdout });
  type StdioResponse = { id: number; result: { serverInfo?: { name: string }; isError?: boolean; content?: unknown[] } };
  const pending = new Map<number, { resolve(value: StdioResponse): void; reject(error: Error): void }>();
  let nextId = 1;
  const rejectPending = (error: Error) => { for (const request of pending.values()) request.reject(error); pending.clear(); };
  child.on('error', rejectPending);
  child.stdin.on('error', rejectPending);
  child.once('close', (code, signal) => rejectPending(new Error(`stdio child closed: ${code ?? signal}`)));
  child.stderr.on('error', () => {});
  child.stderr.resume();
  output.on('line', line => {
    try {
      const message: StdioResponse = JSON.parse(line);
      const request = pending.get(message.id);
      if (request) { pending.delete(message.id); request.resolve(message); }
    } catch { rejectPending(new Error('invalid stdio response')); }
  });
  const request = (method: string, params: unknown) => new Promise<StdioResponse>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) { reject(new Error('stdio child already exited')); return; }
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`stdio request timed out: ${method}`)); }, 5000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    const initialized = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'stderr-fault-test', version: '1.0.0' } });
    assert.equal(initialized.result.serverInfo?.name, 'db-mcp');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    assert.ok((await request('tools/call', { name: 'list_sources', arguments: {} })).result);
    const stderrClosed = once(child.stderr, 'close');
    child.stderr.destroy();
    await stderrClosed;
    // Every call emits an audit event. Later responses prove the process survived the
    // asynchronous pipe error, rather than just replying before the error was raised.
    for (let i = 0; i < 3; i++) {
      const response = await request('tools/call', { name: 'list_sources', arguments: {} });
      assert.equal(response.result.isError, undefined);
      assert.ok(JSON.stringify(response.result).includes('disconnected'));
    }
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  } finally {
    child.stdin.end();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await closed; } finally { clearTimeout(deadline); output.close(); rejectPending(new Error('test cleanup')); await rm(dir, { recursive: true }); }
  }
});
