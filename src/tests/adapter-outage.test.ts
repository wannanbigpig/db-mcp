import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import mysql, { type Connection } from 'mysql2';
import { parseV2Config } from '../config/v2.js';
import { MongoReadAdapter } from '../runtime/adapters/mongodb.js';
import { MysqlReadAdapter, mysqlPreviewTransaction } from '../runtime/adapters/mysql.js';
import { RedisReadAdapter } from '../runtime/adapters/redis.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SafeError } from '../runtime/errors.js';
import { SourceRegistry } from '../runtime/sources.js';
import type { MysqlWritePlan, RedisWritePlan } from '../runtime/write-policy.js';

async function redisFixture(type: (peer: Socket) => void, ping = () => 'PONG') {
  const peers = new Set<Socket>();
  const info = 'redis_version:7.4.0\r\n';
  const server = createServer(peer => {
    peers.add(peer);
    peer.on('error', () => {});
    peer.once('close', () => peers.delete(peer));
    let pending = '';
    peer.on('data', chunk => {
      pending += chunk.toString('ascii');
      const lines = pending.split('\r\n');
      for (; lines.length >= 4;) {
        const frameLines = Number(lines[0].slice(1)) * 2 + 1;
        if (lines.length <= frameLines) break;
        const command = lines[2];
        lines.splice(0, frameLines);
        if (command === 'TYPE') type(peer);
        else peer.write(command === 'AUTH' ? '+OK\r\n' : command === 'PING' ? '+' + ping() + '\r\n' :
          command === 'INFO' ? '$' + Buffer.byteLength(info) + '\r\n' + info + '\r\n' : '-ERR unsupported fixture command\r\n');
      }
      pending = lines.join('\r\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { port: address.port, async close() {
    for (const peer of peers) peer.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

function redisConfig(port: number, queryTimeoutMs: number, tier: 'read_write' | 'read_only' = 'read_only') {
  return parseV2Config({ version: 4, instance: { name: 'redis-outage', environment: 'test',
    ...(tier === 'read_write' ? { journal: { directory: '/tmp/db-mcp-redis-outage-fixture' } } : {}) }, sources: [{
    id: 'cache', engine: 'redis', host: '127.0.0.1', port, username: 'reader', passwordRef: 'env:UNUSED_FIXTURE',
    tls: { mode: 'disabled' }, budgets: { maxConcurrent: 1, maxConnections: 1, queryTimeoutMs },
    access: { keyPrefixes: ['fixture:'] }, ...(tier === 'read_write' ? { writes: { actions: ['insert'] } } : {}),
  }] });
}

const typeArgs = { sourceId: 'cache', key: 'fixture:key' };

test('Redis ping requires PONG on first contact and on a reused session', async t => {
  let reply = 'OK', count = 0;
  const server = await redisFixture(() => assert.fail('ping must not inspect keys'), () => { count++; return reply; });
  const config = redisConfig(server.port, 1000);
  const source = config.sources[0];
  assert.equal(source.engine, 'redis');
  const registry = new SourceRegistry(config, async () => new RedisReadAdapter(source, 'fixture-only'));
  t.after(async () => { await registry.close(); await server.close(); });
  const app = new Dispatcher(registry);
  const ping = async () => JSON.parse((await app.call('ping', { sourceId: 'cache' })).content[0].text);
  assert.equal((await ping()).error?.code, 'SOURCE_UNAVAILABLE');
  reply = 'PONG';
  registry.replaceSources(config, new Set(['cache']));
  assert.deepEqual((await ping()).rows, [{ ok: true }]);
  reply = 'OK';
  assert.equal((await ping()).error?.code, 'SOURCE_UNAVAILABLE');
  assert.equal(count, 3);
});

test('a MongoDB writer retries a replica-set member after an election and rejects unsupported topologies', async t => {
  const config = parseV2Config({ version: 4, instance: { name: 'mongo-election', environment: 'test',
    journal: { directory: '/tmp/db-mcp-mongo-election-fixture' } }, sources: [{
    id: 'documents', engine: 'mongodb', database: 'test', connectionStringRef: 'env:UNUSED_FIXTURE',
    tls: { mode: 'disabled' }, writes: { actions: ['update'] },
  }] });
  const source = config.sources[0];
  assert.equal(source.engine, 'mongodb');
  let hello: Record<string, unknown> = { setName: 'rs0', isWritablePrimary: false };
  let probes = 0;
  const create = () => {
    const adapter = new MongoReadAdapter(source, 'mongodb://writer:fixture@localhost/test');
    const { client } = adapter as unknown as { client: { connect(): Promise<void>; db(): unknown } };
    t.mock.method(client, 'connect', async () => {});
    t.mock.method(client, 'db', () => ({ command: async (command: { hello?: number }) => {
      if (!command.hello) return { ok: 1 };
      probes++;
      return hello;
    } }));
    return adapter;
  };
  const registry = new SourceRegistry(config, async () => create());
  const acquire = () => registry.acquire(source.id, new AbortController().signal);
  try {
    await assert.rejects(acquire(), { code: 'SOURCE_UNAVAILABLE' });
    await assert.rejects(acquire(), { code: 'SOURCE_UNAVAILABLE' });
    assert.equal(probes, 1);
    hello = { setName: 'rs0', isWritablePrimary: true };
    await delay(550);
    (await acquire()).release();
    assert.equal(probes, 2);
    assert.equal(registry.get(source.id).status, 'ready');
    for (hello of [{ isWritablePrimary: true }, { msg: 'isdbgrid', isWritablePrimary: true }, { setName: 'rs0', arbiterOnly: true }]) {
      const unsupported = create();
      try { await assert.rejects(unsupported.connect(), { code: 'SCHEMA_UNSAFE' }); }
      finally { await unsupported.close(); }
    }
  } finally { await registry.close(); }
});

test('direct MySQL retires a ready source on a failed handshake or fatal read and probes again after backoff', async t => {
  const config = parseV2Config({ version: 4, instance: { name: 'mysql-loss', environment: 'test' }, sources: [{
    id: 'mysql', engine: 'mysql', host: 'localhost', database: 'test', username: 'reader',
    passwordRef: 'env:UNUSED_FIXTURE', tls: { mode: 'disabled' },
  }] });
  const source = config.sources[0];
  assert.equal(source.engine, 'mysql');
  let failure: 'handshake' | 'query' | undefined;
  const lost = Object.assign(new Error('fixture connection lost'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true });
  t.mock.method(mysql, 'createConnection', () => Object.assign(new EventEmitter(), {
    connect: (done: (error?: Error) => void) => done(failure === 'handshake' ? lost : undefined),
    promise: () => ({ query: async () => { if (failure === 'query') throw lost; return [[], []]; } }),
    destroy() {},
  }));
  const registry = new SourceRegistry(config, async () => new MysqlReadAdapter(source, {}));
  const acquire = () => registry.acquire(source.id, new AbortController().signal);
  try {
    (await acquire()).release();
    for (const stage of ['handshake', 'query'] as const) {
      failure = stage;
      const result = await new Dispatcher(registry).call('mysql_list_tables', { sourceId: source.id });
      assert.equal(JSON.parse(result.content[0].text).error.code, 'SOURCE_UNAVAILABLE');
      assert.equal(registry.get(source.id).status, 'unavailable');
      await assert.rejects(acquire(), { code: 'SOURCE_UNAVAILABLE' });
      failure = undefined;
      await delay(550);
      (await acquire()).release();
      assert.equal(registry.get(source.id).status, 'ready');
    }
  } finally { await registry.close(); }
});

test('a silent Redis read retires the connection and releases its held request budget', { timeout: 3000 }, async () => {
  let count = 0;
  const server = await redisFixture(() => { count++; });
  const config = redisConfig(server.port, 80);
  const source = config.sources[0];
  assert.equal(source.engine, 'redis');
  const adapter = new RedisReadAdapter(source, 'disposable-fixture');
  const registry = new SourceRegistry(config, async () => adapter);
  const dispatcher = new Dispatcher(registry);
  try {
    const result = await dispatcher.call('redis_type', typeArgs);
    assert.equal(JSON.parse(result.content[0].text).error.code, 'REQUEST_CANCELLED');
    for (let i = 0; i < 20 && registry.globalLimiter.snapshot().active !== 0; i++) await delay(10);
    assert.equal(count, 1);
    assert.equal(registry.globalLimiter.snapshot().active, 0);
    assert.equal(registry.list()[0].status, 'unavailable');
  } finally { await registry.close(); await server.close(); }
});

test('early caller cancellation lets a Redis command finish without closing the healthy connection', { timeout: 3000 }, async () => {
  let receive!: (peer: Socket) => void;
  const received = new Promise<Socket>(resolve => { receive = resolve; });
  let count = 0;
  const server = await redisFixture(peer => {
    if (++count === 1) receive(peer);
    else peer.write('+string\r\n');
  });
  const config = redisConfig(server.port, 1000);
  const source = config.sources[0];
  assert.equal(source.engine, 'redis');
  const adapter = new RedisReadAdapter(source, 'disposable-fixture');
  const registry = new SourceRegistry(config, async () => adapter);
  const dispatcher = new Dispatcher(registry);
  try {
    const controller = new AbortController();
    const pending = dispatcher.call('redis_type', typeArgs, controller.signal);
    const peer = await Promise.race([received, pending.then(() => { throw new Error('Redis command did not reach the fixture'); })]);
    controller.abort();
    const cancelled = await pending;
    assert.equal(JSON.parse(cancelled.content[0].text).error.code, 'REQUEST_CANCELLED');
    assert.equal(registry.globalLimiter.snapshot().active, 1);
    peer.write('+string\r\n');
    const next = await dispatcher.call('redis_type', typeArgs);
    assert.deepEqual(JSON.parse(next.content[0].text).rows, [{ key: typeArgs.key, type: 'string' }]);
    assert.equal(registry.list()[0].status, 'ready');
    assert.equal(count, 2);
  } finally { await registry.close(); await server.close(); }
});

test('a silent Redis write preview settles on the read connection deadline and reports loss once', { timeout: 3000 }, async () => {
  const fixture = await redisFixture(() => {});
  const source = redisConfig(fixture.port, 80, 'read_write').sources[0];
  assert.equal(source.engine, 'redis');
  const adapter = new RedisReadAdapter(source, 'disposable-fixture');
  const notifications: string[] = [];
  adapter.onUnavailable(code => notifications.push(code));
  const plan: RedisWritePlan = { tool: 'redis_prepare_write', engine: 'redis', sourceId: 'cache',
    action: 'create', target: typeArgs.key, value: 'next', ttl: { mode: 'clear' } };
  try {
    await adapter.connect();
    const preview = adapter.writer!.preview(plan, new AbortController().signal);
    const stalled = delay(400, undefined, { ref: false }).then(() => { throw new Error('preview remained pending'); });
    await assert.rejects(Promise.race([preview, stalled]), { code: 'REQUEST_CANCELLED' });
    assert.deepEqual(notifications, ['SOURCE_UNAVAILABLE']);
  } finally { await adapter.close(); await fixture.close(); }
});

test('MySQL cancellation and shutdown close stalled handshake transports', { timeout: 4000 }, async () => {
  const peers = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, peer => {
    peers.add(peer);
    peer.once('close', () => peers.delete(peer));
    // Send no handshake and leave the writable side open after receiving FIN.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const source = parseV2Config({ version: 4, instance: { name: 'mysql-outage', environment: 'test' }, sources: [{
    id: 'mysql', engine: 'mysql', host: '127.0.0.1', port: address.port, database: 'test', username: 'reader',
    passwordRef: 'env:UNUSED_FIXTURE', tls: { mode: 'disabled' }, access: {}, budgets: { maxConnections: 1 },
  }] }).sources[0];
  assert.equal(source.engine, 'mysql');
  const sockets: Socket[] = [];
  const adapter = new MysqlReadAdapter(source, { connectTimeout: 2000, stream: () => {
    const socket = createConnection({ host: address.address, port: address.port });
    sockets.push(socket);
    return socket;
  } });
  try {
    for (let i = 0; i < 3; i++) {
      const accepted = once(server, 'connection');
      const controller = new AbortController();
      const read = adapter.read({ tool: 'mysql_list_tables', limit: 1 }, controller.signal)[Symbol.asyncIterator]();
      const pending = assert.rejects(read.next(), { code: 'REQUEST_CANCELLED' });
      await accepted;
      controller.abort();
      await pending;
      assert.ok(sockets[i].closed, 'the driver transport must close before the adapter settles');
    }
    const accepted = once(server, 'connection');
    const starting = assert.rejects(adapter.connect(), { code: 'SOURCE_UNAVAILABLE' });
    await accepted;
    await adapter.close();
    await starting;
    assert.ok(sockets[3].closed, 'shutdown must await the startup transport close');
  } finally {
    await adapter.close();
    for (const socket of sockets) socket.destroy();
    for (const peer of peers) peer.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('MySQL preview distinguishes transport errors from rejected schema inspection', async () => {
  const source = parseV2Config({ version: 4, instance: { name: 'mysql-outage', environment: 'test', journal: { directory: '/tmp/db-mcp-mysql-outage-fixture' } }, sources: [{
    id: 'mysql', engine: 'mysql', host: '127.0.0.1', database: 'test', username: 'writer', passwordRef: 'env:UNUSED_FIXTURE',
    tls: { mode: 'disabled' }, access: { tables: ['items'], columns: { items: ['id', 'version', 'name'] } }, writes: { actions: ['insert'] },
  }] }).sources[0];
  assert.equal(source.engine, 'mysql');
  const plan: MysqlWritePlan = { tool: 'mysql_prepare_write', engine: 'mysql', sourceId: 'mysql', target: 'items',
    action: 'insert', key: { id: 1 }, versionColumn: 'version', values: { name: 'next' } };
  const failures = [
    [Object.assign(new Error('fixture protocol connection lost'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true }), 'SOURCE_UNAVAILABLE'],
    [Object.assign(new Error('fixture guard unavailable'), { code: 'ER_SP_DOES_NOT_EXIST' }), 'SCHEMA_UNSAFE'],
    [new SafeError('REQUEST_CANCELLED'), 'REQUEST_CANCELLED'],
  ] as const;
  for (const [failure, code] of failures) {
    let destroyed = false;
    const connection = { promise: () => ({ query: async (sql: string) => {
      if (sql.startsWith('CALL')) throw failure;
      return [[], []];
    }, execute: async () => [[], []] }), destroy: () => { destroyed = true; } } as unknown as Connection;
    await assert.rejects(mysqlPreviewTransaction(connection, source, plan, new AbortController().signal), { code });
    assert.equal(destroyed, true);
  }
});

test('MySQL rejects cascading writes when caller casing differs from native metadata', async () => {
  const source = parseV2Config({ version: 4, instance: {
    name: 'mysql-write-casing', environment: 'test', journal: { directory: '/tmp/db-mcp-mysql-write-fixture' },
  }, sources: [{
    id: 'mysql', engine: 'mysql', host: '127.0.0.1', database: 'test', username: 'writer', passwordRef: 'env:UNUSED_FIXTURE',
    tls: { mode: 'disabled' }, writes: { actions: ['delete'] },
  }] }).sources[0];
  assert.equal(source.engine, 'mysql');
  const plan: MysqlWritePlan = { tool: 'mysql_prepare_write', engine: 'mysql', sourceId: 'mysql', database: 'Other', target: 'Items',
    action: 'delete', key: { id: 1 }, versionColumn: 'version', expectedVersion: 0 };
  const metadata = [
    [{ ENGINE: 'InnoDB', TABLE_TYPE: 'BASE TABLE' }],
    ['id', 'version'].map(COLUMN_NAME => ({ COLUMN_NAME, DATA_TYPE: 'int', IS_NULLABLE: 'NO', EXTRA: '' })),
    [{ INDEX_NAME: 'PRIMARY', COLUMN_NAME: 'id', NON_UNIQUE: 0 }],
    [{ TABLE_SCHEMA: 'other', TABLE_NAME: 'child', COLUMN_NAME: 'item_id',
      REFERENCED_TABLE_SCHEMA: 'other', REFERENCED_TABLE_NAME: 'items', REFERENCED_COLUMN_NAME: 'id', DELETE_RULE: 'CASCADE' }],
    [],
    {},
  ];
  let selected = false;
  const connection = { promise: () => ({
    query: async (sql: string) => sql.startsWith('CALL') ? [metadata] : [],
    execute: async () => { selected = true; return [[{ current_version: 0 }]]; },
  }), destroy: () => {} } as unknown as Connection;
  await assert.rejects(mysqlPreviewTransaction(connection, source, plan, new AbortController().signal), { code: 'SCHEMA_UNSAFE' });
  assert.equal(selected, false);
});

test('MySQL permits auto_increment in locating existing rows but rejects an insert using it', async () => {
  const config = parseV2Config({ version: 4, instance: { name: 'mysql-id', environment: 'test',
    journal: { directory: '/tmp/db-mcp-mysql-id-fixture' } }, sources: [{
    id: 'mysql', engine: 'mysql', host: 'localhost', database: 'test', username: 'writer',
    passwordRef: 'env:UNUSED_FIXTURE', tls: { mode: 'disabled' }, writes: { actions: ['insert', 'update', 'delete'] },
  }] });
  const source = config.sources[0];
  assert.equal(source.engine, 'mysql');
  const metadata = [
    [{ ENGINE: 'InnoDB', TABLE_TYPE: 'BASE TABLE' }],
    [{ COLUMN_NAME: 'id', DATA_TYPE: 'int', IS_NULLABLE: 'NO', EXTRA: 'auto_increment' },
      { COLUMN_NAME: 'version', DATA_TYPE: 'int', IS_NULLABLE: 'NO' }, { COLUMN_NAME: 'name', DATA_TYPE: 'varchar' }],
    [{ INDEX_NAME: 'PRIMARY', COLUMN_NAME: 'id', NON_UNIQUE: 0 }], [], [], {},
  ];
  const connection = { promise: () => ({
    query: async (sql: string) => sql.startsWith('CALL') ? [metadata] : [],
    execute: async () => [[{ current_version: 0 }]],
  }), destroy() {} } as unknown as Connection;
  const base = { engine: 'mysql' as const, tool: 'mysql_prepare_write', sourceId: source.id, target: 'items',
    key: { id: 1 }, versionColumn: 'version' };
  const preview = (plan: MysqlWritePlan) => mysqlPreviewTransaction(connection, source, plan, new AbortController().signal);
  await assert.rejects(preview({ ...base, action: 'insert', values: { name: 'new' } }), { code: 'SCHEMA_UNSAFE' });
  assert.equal((await preview({ ...base, action: 'update', expectedVersion: 0, values: { name: 'new' } })).condition, 'match');
  assert.equal((await preview({ ...base, action: 'delete', expectedVersion: 0 })).condition, 'match');
});
