import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { sourceSelectionCapabilities } from './helpers/source-selection.js';

const execute = promisify(execFile);

test('unknown drivers produce a CLI diagnostic and remain inert alongside working stdio sources', { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-unknown-engine-'));
  const filename = join(directory, 'config.json');
  const args = [resolve('dist/index.js'), '--config', filename];
  const env = { DB_MCP_CONFIG: '', DB_MCP_UNKNOWN_TEST_PASSWORD: 'local-unknown-driver-fixture-secret' };
  const sockets = new Set<Socket>();
  let knownConnections = 0;
  let unknownConnections = 0;
  const redis = createServer(socket => {
    knownConnections++;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    let pending = '';
    socket.on('data', chunk => {
      const lines = (pending + chunk).split('\r\n');
      while (lines.length > 3) {
        const argumentCount = Number(lines[0].slice(1));
        if (lines.length < argumentCount * 2 + 2) break;
        const command = lines[2];
        lines.splice(0, argumentCount * 2 + 1);
        socket.write(command === 'PING' ? '+PONG\r\n' : command === 'TYPE' ? '+string\r\n' : '+OK\r\n');
      }
      pending = lines.join('\r\n');
    });
  });
  const unexpected = createServer(socket => { unknownConnections++; socket.destroy(); });
  const client = new Client({ name: 'unknown-engine-fixture', version: '1.0.0' }, { capabilities: sourceSelectionCapabilities });
  const transport = new StdioClientTransport({ command: process.execPath, args, env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk; });
  const forms: unknown[] = [];
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    forms.push(params);
    return { action: 'accept', content: { sourceId: 'cache' } };
  });

  try {
    const listening = [redis, unexpected].map(server => {
      server.listen(0, '127.0.0.1');
      return once(server, 'listening');
    });
    await Promise.all(listening);
    const common = { host: '127.0.0.1', tls: { mode: 'disabled' }, passwordRef: 'env:DB_MCP_UNKNOWN_TEST_PASSWORD' };
    await writeFile(filename, JSON.stringify({ version: 4, instance: { name: 'unknown-engine', environment: 'test',
      journal: { directory: join(directory, 'unused-journal') } }, sources: [
      { ...common, id: 'cache', engine: 'redis', port: (redis.address() as AddressInfo).port, databaseScope: 'default' },
      { ...common, id: 'unknown', engine: 'imaginary_db', port: (unexpected.address() as AddressInfo).port,
        passwordRef: 'env:UNRESOLVED_IMAGINARY_FIXTURE', writes: { actions: ['insert'] } },
      { ...common, id: 'report', engine: 'mysql', port: 1, database: 'reporting', username: 'reader', access: { rawSql: true } },
    ] }), { mode: 0o600 });

    const diagnostic = { path: '$.sources[1].engine', reason: 'UNSUPPORTED_DRIVER' };
    await assert.rejects(execute(process.execPath, [...args, '--check'], { env, timeout: 5000 }), error => {
      const failed = error as Error & { code: number; stdout: string; stderr: string };
      assert.equal(failed.code, 1);
      assert.equal(failed.stdout, '');
      const event = failed.stderr.split('\n').find(line => line.startsWith('{') && line.includes('config_diagnostics'));
      assert.ok(event, failed.stderr);
      assert.deepEqual(JSON.parse(event), { type: 'config_diagnostics', issues: [diagnostic] });
      assert.doesNotMatch(failed.stderr, /UNRESOLVED_IMAGINARY_FIXTURE|local-unknown-driver-fixture-secret/);
      return true;
    });

    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'list_tables'));
    assert.ok(tools.some(tool => tool.name === 'mysql_select_raw_sql'));
    assert.ok(!tools.some(tool => tool.name === 'commit_write'));
    const call = async (name: string, input: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: input });
      const content = result.content;
      assert.ok(Array.isArray(content) && content[0]?.type === 'text');
      return { result, value: JSON.parse(content[0].text) };
    };
    assert.equal((await call('server_runtime_status')).value.tier, 'read_only');
    assert.deepEqual(await readdir(directory), ['config.json']);
    const discovery = (await call('list_sources')).value;
    assert.deepEqual(discovery.sources.map((source: { id: string }) => source.id).sort(), ['cache', 'report', 'unknown']);
    assert.doesNotMatch(JSON.stringify(discovery), /imaginary_db|UNRESOLVED_IMAGINARY_FIXTURE/);
    const unsupported = discovery.sources.find((source: { id: string }) => source.id === 'unknown');
    assert.equal(unsupported.status, 'unsupported');
    assert.equal(unsupported.errorCode, 'UNSUPPORTED_DRIVER');
    assert.deepEqual(unsupported.enabledTools, []);

    for (const [name, input] of [
      ['list_tables', { sourceId: 'unknown' }],
      ['mysql_select_raw_sql', { sourceId: 'unknown', sql: 'SELECT id FROM reports' }],
    ] as const) {
      const { result, value } = await call(name, input);
      assert.equal(result.isError, true);
      assert.equal(value.error.code, 'UNSUPPORTED_DRIVER');
      assert.equal(value.error.details.reason, 'unsupported_driver_config');
      assert.equal(value.error.details.path, diagnostic.path);
      assert.match(value.error.message, /驱动/);
    }
    assert.deepEqual(forms, []);
    assert.equal(unknownConnections, 0);
    assert.equal(knownConnections, 0);

    const read = await call('redis_type', { sourceId: 'cache', key: 'fixture:report' });
    assert.equal(read.result.isError, undefined);
    assert.deepEqual(read.value, { rows: [{ key: 'fixture:report', type: 'string' }], truncated: false });
    assert.equal(forms.length, 1);
    const [form] = forms as Array<{ requestedSchema: { properties: { sourceId: { enum: string[] } } } }>;
    assert.deepEqual(form.requestedSchema.properties.sourceId.enum, ['cache', 'report']);
    assert.ok(knownConnections > 0);
    assert.equal(unknownConnections, 0);
    assert.doesNotMatch(stderr, /UNRESOLVED_IMAGINARY_FIXTURE|local-unknown-driver-fixture-secret/);
  } finally {
    await Promise.allSettled([client.close(), transport.close()]);
    for (const socket of sockets) socket.destroy();
    await Promise.all([redis, unexpected].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(directory, { recursive: true, force: true });
  }
});
