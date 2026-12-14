import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixtureSourceSelection, sourceSelectionCapabilities } from './helpers/source-selection.js';

const entry = path.resolve('dist/index.js');
const token = 'an-isolated-mcp-fixture-token-only-for-tests';
const env = { ...process.env, DB_MCP_CONFIG: '', FIXTURE_HTTP_TOKEN: token, FIXTURE_REDIS_PASSWORD: 'fixture' };
const httpArgs = (filename: string, port = 0) =>
  [entry, '--config', filename, '--http-port', String(port), '--http-token-ref', 'env:FIXTURE_HTTP_TOKEN'];

const source = (id: string, port: number) => ({
  id, engine: 'redis', host: '127.0.0.1', port, databaseScope: 'default', database: 0,
  passwordRef: 'env:FIXTURE_REDIS_PASSWORD', tls: { mode: 'disabled' },
});
const base = { version: 4, instance: { name: 'http-fixture', environment: 'test', budgets: { maxRequestBytes: 32768 } } };

async function startFixture() {
  const sockets = new Set<Socket>();
  let accepted = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    accepted++;
    socket.on('close', () => sockets.delete(socket));
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffered += chunk;
      const lines = buffered.split('\r\n');
      while (lines.length > 3) {
        const fields = Number(lines[0].slice(1));
        if (lines.length < fields * 2 + 2) break;
        const command = lines[2];
        lines.splice(0, fields * 2 + 1);
        socket.write(command === 'PING' ? '+PONG\r\n' : command === 'TYPE' ? '+string\r\n' : '+OK\r\n');
      }
      buffered = lines.join('\r\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as { port: number }).port,
    accepted: () => accepted,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function rawStatus(port: number, headers: Record<string, string>, payload = '') {
  return new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers }, res => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('two HTTP sessions share lazy database connections, capacity and hot additions', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-http-'));
  const filename = path.join(directory, 'config.json');
  const redis = await startFixture();
  const sources = Array.from({ length: 9 }, (_, index) => source('cache' + index, redis.port));
  const save = async (current: unknown[]) => {
    await writeFile(filename + '.tmp', JSON.stringify({ ...base, sources: current }));
    await rename(filename + '.tmp', filename);
  };
  await save(sources.slice(0, 8));

  const child = spawn(process.execPath, httpArgs(filename), { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.resume();
  const stopped = once(child, 'exit');
  const clients: Client[] = [];
  const header = { Authorization: 'Bearer ' + token };
  try {
    const lines = createInterface({ input: child.stderr });
    let port: number | undefined;
    for await (const line of lines) {
      const record = line.startsWith('{') ? JSON.parse(line) : undefined;
      if (record?.type === 'http_listening') { port = record.port; break; }
    }
    assert.ok(port, 'HTTP entry must listen');

    const reserved = await rawStatus(port, {});
    assert.equal(reserved, 401);
    assert.equal(await rawStatus(port, { ...header, Host: 'external.invalid' }), 403);
    assert.equal(await rawStatus(port, { ...header, Origin: 'http://external.invalid' }), 403);
    assert.equal(await rawStatus(port, { ...header, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'Content-Length': '32769' }, 'x'.repeat(32769)), 413);

    const endpoint = new URL('http://127.0.0.1:' + port + '/mcp');
    const transports = [0, 1].map(() => new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: header } }));
    const choose = new Map<Client, (sourceId: string) => void>();
    for (const transport of transports) {
      const client = new Client({ name: 'shared-http-fixture', version: '1' }, { capabilities: sourceSelectionCapabilities });
      choose.set(client, fixtureSourceSelection(client));
      clients.push(client);
      await client.connect(transport);
    }
    const [a, b] = clients;
    const changes = [0, 0];
    const notified = clients.map((client, index) => new Promise<void>(resolve => {
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes[index]++; resolve(); });
    }));
    assert.equal(a.getServerCapabilities()?.tools?.listChanged, true);
    assert.ok(!(await b.listTools()).tools.some(tool => tool.name === 'list_tables'));
    assert.ok(transports[0].sessionId && transports[1].sessionId);
    assert.notEqual(transports[0].sessionId, transports[1].sessionId);
    const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
      if (typeof args.sourceId === 'string') choose.get(client)!(args.sourceId);
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return JSON.parse((result.content as [{ text: string }])[0].text);
    };
    const status = (client: Client) => call(client, 'server_runtime_status');
    const list = (client: Client) => call(client, 'list_sources');
    const type = (client: Client, sourceId: string) => call(client, 'redis_type', { sourceId, key: 'fixture' });

    assert.deepEqual((await status(a)).connections, { reserved: 0, queued: 0, maxConnections: 8 });
    assert.equal((await list(b)).sources[0].status, 'disconnected');
    assert.equal(redis.accepted(), 0);
    await Promise.all([type(a, 'cache0'), type(b, 'cache0')]);
    assert.equal(redis.accepted(), 1);
    assert.equal((await status(b)).connections.reserved, 1);
    for (let index = 1; index < 8; index++) await type(clients[index % 2], 'cache' + index);
    assert.equal((await status(a)).connections.reserved, 8);
    assert.equal((await list(a)).selectedSourceId, 'cache6');
    assert.equal((await list(b)).selectedSourceId, 'cache7');

    await save(sources);
    assert.equal((await list(a)).sources[8].status, 'disconnected');
    await type(b, 'cache8');
    const names = (await list(a)).sources as Array<{ status: string }>;
    assert.equal(names[0].status, 'disconnected');
    assert.equal(names[8].status, 'ready');
    assert.equal((await status(b)).connections.reserved, 8);

    assert.deepEqual(changes, [0, 0]);
    await save([...sources, { ...source('reports', 1), engine: 'postgres', database: 'reports', username: 'reader' }]);
    assert.equal((await list(a)).sources[9].status, 'disconnected');
    await Promise.all(notified);
    for (const client of clients) assert.ok((await client.listTools()).tools.some(tool => tool.name === 'list_tables'));
    assert.deepEqual(changes, [1, 1]);
    assert.equal((await status(b)).connections.reserved, 8);

    const removeNotice = clients.map(client => new Promise<void>(resolve => {
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve());
    }));
    await save(sources.map(s => s.id === 'cache6' ? { ...s, access: { allowedTools: ['redis_get'] } } : s));
    const before = redis.accepted();
    assert.equal((await list(b)).selectedSourceId, 'cache8');
    assert.equal((await list(a)).selectedSourceId, undefined);
    await Promise.all(removeNotice);
    for (const client of clients) {
      assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'list_tables'));
      const denied = await client.callTool({ name: 'redis_type', arguments: { sourceId: 'cache6', key: 'fixture' } });
      assert.equal(JSON.parse((denied.content as [{ text: string }])[0].text).error.code, 'SCOPE_DENIED');
    }
    await type(b, 'cache8');
    assert.equal(redis.accepted(), before);
    await writeFile(filename, JSON.stringify({ ...base, instance: { ...base.instance, journal: { directory } },
      sources: [{ ...source('writer', 1), username: 'fixture-writer', writes: { actions: ['insert'] } }] }));
    assert.equal((await list(a)).configReloadError, 'HTTP_READ_ONLY');
    assert.equal((await status(b)).tier, 'read_only');
    assert.ok(!(await b.listTools()).tools.some(tool => tool.name === 'commit_write'));
    assert.equal((await list(b)).sources[8].status, 'ready');

    const unknownSession = await rawStatus(port, { ...header, 'Mcp-Session-Id': 'unknown' });
    assert.equal(unknownSession, 404);
    await transports[0].terminateSession();
    await a.close();
    assert.equal((await status(b)).connections.reserved, 7);
    assert.equal((await type(b, 'cache8')).rows[0].type, 'string');
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    child.kill('SIGTERM');
    await stopped;
    await redis.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('HTTP startup rejects writable profiles before creating a journal', { timeout: 6000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-http-write-'));
  const filename = path.join(directory, 'config.json');
  try {
    await writeFile(filename, JSON.stringify({ ...base, instance: { ...base.instance, journal: { directory } },
      sources: [{ ...source('writer', 1), username: 'fixture-writer', writes: { actions: ['insert'] } }] }));
    await assert.rejects(promisify(execFile)(process.execPath, httpArgs(filename), { env, timeout: 4000 }), error => {
      assert.match((error as { stderr: string }).stderr, /HTTP_READ_ONLY/);
      return true;
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
