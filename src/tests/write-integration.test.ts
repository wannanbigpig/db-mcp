import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyVersionedBatch } from './helpers/schema-writes.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer, connect as tcpConnect, type Socket } from 'node:net';
import mysql from 'mysql2/promise';
import { createClient } from 'redis';
import { MongoClient, BSON } from 'mongodb';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { parseV2Config, type SshConfig } from '../config/v2.js';
import { createAdapterFactory } from '../runtime/adapters.js';
import { SourceRegistry } from '../runtime/sources.js';
import { OperationJournal } from '../runtime/journal.js';
import { Operations } from '../runtime/operations.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { sshFixture } from './helpers/ssh.js';

const exec = promisify(execFile);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(action: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 120; i++) { try { return await action(); } catch { await pause(500); } }
  throw new Error('Disposable write database startup timed out');
}

// Drop a server reply only AFTER it has arrived at the proxy. Admin readback proves the
// write happened, while the MCP caller cannot infer that from its lost acknowledgement.
async function lostReplyProxy(engine: string, targetPort: number) {
  const sockets = new Set<Socket>(); let lost = 0;
  const server = createServer(front => {
    const back = tcpConnect({ host: '127.0.0.1', port: targetPort });
    sockets.add(front); sockets.add(back);
    let input = Buffer.alloc(0), drop = false, requestId = 0;
    front.on('data', chunk => {
      input = Buffer.concat([input, chunk]);
      if (engine === 'mysql') {
        while (input.length >= 4) {
          const size = input.readUIntLE(0, 3) + 4; if (input.length < size) break;
          // mysql2 may include CLIENT_QUERY_ATTRIBUTES parameter/set counts before SQL.
          if (input[4] === 3 && input.subarray(5, size).toString().replace(/^[\x00\x01]+/, '').trim().toUpperCase() === 'COMMIT') drop = true;
          input = input.subarray(size);
        }
      } else if (engine === 'mongo') {
        while (input.length >= 16) {
          const size = input.readInt32LE(0); if (input.length < size) break;
          if (input.readInt32LE(12) === 2013 && input[20] === 0) {
            const doc = BSON.deserialize(input.subarray(21, 21 + input.readInt32LE(21)));
            if (doc.commitTransaction) { drop = true; requestId = input.readInt32LE(4); }
          }
          input = input.subarray(size);
        }
      } else {
        // Dedicated write socket sends AUTH/SELECT then a single EVAL; no pipelined writes.
        if (input.includes(Buffer.from('\r\nEVAL\r\n'))) drop = true;
        if (input.length > 65536) input = Buffer.alloc(0);
      }
      back.write(chunk);
    });
    back.on('data', chunk => {
      if (drop && (engine !== 'mongo' || (chunk.length >= 16 && chunk.readInt32LE(8) === requestId))) {
        lost++; front.destroy(); back.destroy();
      } else front.write(chunk);
    });
    front.on('error', () => {}); back.on('error', () => front.destroy());
    front.on('close', () => { sockets.delete(front); back.destroy(); });
    back.on('close', () => { sockets.delete(back); front.destroy(); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, count: () => lost,
    close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

test('isolated controlled writes: native scopes, CAS/TTL, schema drift, transactions, lost replies and real MCP',
  { skip: process.env.DB_MCP_DOCKER_TESTS !== '1', timeout: 360000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-write-integration-'));
    const containers: string[] = [], resources: Array<{ close(): Promise<void> }> = [];
    const secret = 'test_' + randomUUID().replaceAll('-', '');
    const envNames = ['DB_MCP_WRITE_MYSQL', 'DB_MCP_WRITE_REDIS', 'DB_MCP_WRITE_MONGO'];
    const previous = envNames.map(name => process.env[name]);
    let sql: mysql.Connection | undefined, redis: ReturnType<typeof createClient> | undefined, mongo: MongoClient | undefined;
    const docker = async (args: string[]) => {
      try { return (await exec('docker', args, { timeout: 120000, maxBuffer: 1024 * 1024 })).stdout.trim(); }
      catch (error) { throw new Error('Disposable Docker ' + args[0] + ': ' + String((error as { stderr?: string }).stderr ?? '').replaceAll(secret, '[REDACTED_SECRET]')); }
    };
    const start = async (engine: string, port: number, args: string[]) => {
      const id = await docker(['run', '-d', '--name', 'db-mcp-write-' + engine + '-' + randomUUID().slice(0, 8), '--label', 'db-mcp.isolated-test=true', '-p', '127.0.0.1::' + port, ...args]);
      containers.push(id); return { id, port: Number((await docker(['port', id, String(port)])).split(':').at(-1)) };
    };
    try {
      await writeFile(path.join(dir, 'rs.key'), Buffer.from(randomUUID() + randomUUID()).toString('base64'), { mode: 0o400 });
      const started = await Promise.allSettled([
        start('mysql', 3306, ['-e', 'MYSQL_ROOT_PASSWORD=' + secret, 'mysql:8.4.8']),
        start('redis', 6379, ['redis:7.4.7', 'redis-server', '--requirepass', secret, '--save', '', '--appendonly', 'no']),
        start('mongo', 27017, ['--user', '0:0', '--entrypoint', 'mongod', '--mount', 'type=bind,src=' + path.join(dir, 'rs.key') + ',dst=/rs.key,readonly', 'mongo:7.0.31', '--bind_ip_all', '--replSet', 'rs0', '--keyFile', '/rs.key']),
      ]);
      if (started.some(r => r.status === 'rejected')) throw new Error('Disposable write database launch failed');
      const [s, r, m] = started.map(v => (v as PromiseFulfilledResult<{ id: string; port: number }>).value);
      await until(() => docker(['exec', m.id, 'mongosh', '--quiet', '--eval', 'db.adminCommand({ping:1})']));
      await docker(['exec', m.id, 'mongosh', '--quiet', '--eval', 'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})']);
      await until(async () => { const out = await docker(['exec', m.id, 'mongosh', '--quiet', '--eval', 'db.hello().isWritablePrimary']); if (out !== 'true') throw new Error(); });
      await docker(['exec', m.id, 'mongosh', '--quiet', '--eval', 'db.getSiblingDB("admin").createUser({user:"test_admin",pwd:' + JSON.stringify(secret) + ',roles:["root"]})']);
      sql = await until(() => mysql.createConnection({ host: '127.0.0.1', port: s.port, user: 'root', password: secret, connectTimeout: 1000 }));
      redis = createClient({ password: secret, socket: { host: '127.0.0.1', port: r.port, reconnectStrategy: false, connectTimeout: 1000 } });
      redis.on('error', () => {}); await until(() => redis!.connect());
      mongo = new MongoClient(`mongodb://test_admin:${secret}@127.0.0.1:${m.port}/admin`, { directConnection: true, serverSelectionTimeoutMS: 1000 });
      await mongo.connect();
      await sql.query('CREATE DATABASE test'); await sql.query('USE test');
      await sql.query('CREATE TABLE items (tenant INT NOT NULL, id INT NOT NULL, version BIGINT NOT NULL DEFAULT 0, name VARCHAR(128), PRIMARY KEY(tenant,id)) ENGINE=InnoDB');
      await sql.query("CREATE TABLE storage_checks (tenant INT NOT NULL, id INT NOT NULL, version SMALLINT NOT NULL DEFAULT 0, name VARCHAR(128) COLLATE utf8mb4_0900_ai_ci, fixed CHAR(8), amount DECIMAL(6,2), quantity INT, nullable_name VARCHAR(128), payload TEXT, fraction FLOAT, choice ENUM('alpha','beta') COLLATE utf8mb4_0900_ai_ci, selection SET('alpha','beta') COLLATE utf8mb4_0900_ai_ci, moment TIMESTAMP(6) NULL DEFAULT NULL, PRIMARY KEY(tenant,id), CHECK(id<>10 OR quantity=version)) ENGINE=InnoDB");
      await sql.query('CREATE TABLE hidden (id INT)');
      await sql.query("CREATE USER 'writer'@'%' IDENTIFIED BY ?", [secret]);
      await sql.query("GRANT SELECT, INSERT, UPDATE, DELETE ON test.items TO 'writer'@'%'");
      await sql.query("GRANT SELECT, UPDATE ON test.storage_checks TO 'writer'@'%'");
      const guard = (await readFile(path.resolve('docs/mysql-write-guard.sql'), 'utf8')).replace(/^DELIMITER.*$/gm, '').replace('END//', 'END');
      await sql.query(guard); await sql.query("GRANT EXECUTE ON PROCEDURE test.mcp_write_metadata TO 'writer'@'%'");
      await sql.query("INSERT INTO items VALUES (1,1,0,'old'), (1,2,0,'same')");
      await sql.query("INSERT INTO storage_checks (tenant,id,name,fixed,amount,quantity,nullable_name) VALUES (1,1,'old',NULL,NULL,NULL,NULL),(1,2,'cafe',NULL,NULL,NULL,NULL),(1,3,'tail',NULL,NULL,NULL,NULL),(1,4,NULL,'same',NULL,NULL,NULL),(1,5,NULL,NULL,NULL,1,NULL),(1,6,NULL,NULL,1.23,NULL,NULL),(1,7,NULL,NULL,NULL,NULL,NULL),(1,8,NULL,NULL,NULL,1,NULL),(1,9,NULL,NULL,NULL,1,NULL),(1,10,NULL,NULL,NULL,0,NULL),(1,11,NULL,NULL,NULL,NULL,NULL)");
      await sql.query('UPDATE storage_checks SET version=32767 WHERE tenant=1 AND id=9');
      await sql.query('UPDATE storage_checks SET payload=? WHERE tenant=1 AND id=11', ['x'.repeat(1024)]);
      await sql.query("INSERT INTO storage_checks (tenant,id,fraction,choice,selection,moment) VALUES (1,12,1.000001,NULL,NULL,NULL),(1,13,NULL,'alpha',NULL,NULL),(1,14,NULL,NULL,'alpha',NULL),(1,15,NULL,NULL,NULL,'2026-01-01 00:00:00.123456')");
      await redis.sendCommand(['ACL', 'SETUSER', 'writer', 'on', '>' + secret]);
      // Exercise the published permission recipe, so missing internal commands
      // cannot be concealed by a separately maintained, more permissive fixture.
      const aclTemplate = (await readFile(path.resolve('docs/WRITES.md'), 'utf8')).match(/^ACL SETUSER db_mcp_writer .+$/m)?.[0];
      assert.ok(aclTemplate, 'The documented Redis write ACL template must exist');
      await redis.sendCommand(aclTemplate.split(' ').map(token => token === 'db_mcp_writer' ? 'writer' : token === '~dev:*' ? '~tenant:*' : token));
      const db = mongo.db('test'); await db.createCollection('items'); await db.collection<{ _id: string; version: number; name: string }>('items').insertMany([{ _id: 'one', version: 0, name: 'old' }, { _id: 'two', version: 0, name: 'same' }]);
      await db.command({ createRole: 'mcp_writer', privileges: [
        { resource: { db: 'test', collection: 'items' }, actions: ['find','insert','update','remove','listIndexes'] },
        { resource: { db: 'test', collection: '' }, actions: ['listCollections'] },
      ], roles: [] });
      await db.command({ createUser: 'writer', pwd: secret, roles: ['mcp_writer'] });
      process.env[envNames[0]] = secret; process.env[envNames[1]] = secret;
      process.env[envNames[2]] = `mongodb://writer:${secret}@127.0.0.1:${m.port}/test?authSource=test&replicaSet=rs0`;
      const sourceConfigs = [
        { id: 'mysql', engine: 'mysql', host: '127.0.0.1', port: s.port, database: 'test', username: 'writer', passwordRef: 'env:' + envNames[0], access: { tables: ['items','storage_checks'], columns: { items: ['tenant','id','version','name'], storage_checks: ['tenant','id','version','name','fixed','amount','quantity','nullable_name','payload','fraction','choice','selection','moment'] } }, writes: { approvalMode: 'full_access', actions: ['insert', 'update', 'delete'] } },
        { id: 'redis', engine: 'redis', host: '127.0.0.1', port: r.port, username: 'writer', passwordRef: 'env:' + envNames[1], access: { keyPrefixes: ['tenant:'] }, writes: { approvalMode: 'full_access', actions: ['insert', 'update', 'delete'] } },
        { id: 'mongo', engine: 'mongodb', database: 'test', connectionStringRef: 'env:' + envNames[2], access: { collections: ['items'], fields: { items: ['_id','version','name'] } }, writes: { approvalMode: 'full_access', actions: ['insert', 'update', 'delete'] } },
      ];
      const runtime = async (sources: Array<Record<string, unknown> & { id: string; ssh?: SshConfig }> = sourceConfigs, suffix = randomUUID(), budgets: { maxItemBytes?: number } = {}) => {
        const journalDir = path.join(dir, suffix); await mkdir(journalDir, { mode: 0o700 });
        const config = parseV2Config({ version: 4, instance: { name: 'write-integration', environment: 'test', journal: { directory: journalDir }, budgets: { maxConnections: 12 } },
          sources: sources.map(source => ({ ...source, tls: { mode: 'disabled' }, budgets: { queryTimeoutMs: 2000, connectTimeoutMs: 2000, ...budgets } })) });
        const registry = new SourceRegistry(config, createAdapterFactory()); const journal = await OperationJournal.open(config.instance.journal!, config.instance.name);
        const operations = new Operations(registry, journal); resources.push({ close: () => operations.stop() });
        return { config, registry, operations, dispatcher: new Dispatcher(registry, () => {}, operations) };
      };
      const f = await runtime();
      const call = async (name: string, args: Record<string, unknown>, dispatcher = f.dispatcher) => {
        const result = await dispatcher.call(name, args); return JSON.parse(result.content[0].text);
      };
      const prepare = async (sourceId: string, input: Record<string, unknown>, dispatcher = f.dispatcher) => {
        const tool = sourceId === 'mongo' ? 'mongodb_prepare_write' : sourceId + '_prepare_write';
        const data = await call(tool, { sourceId, ...input }, dispatcher); assert.ok(data.operationId, JSON.stringify(data)); return data.operationId;
      };
      const commit = (sourceId: string, operationId: string, dispatcher = f.dispatcher) => call('commit_write', { sourceId, operationId }, dispatcher);
      await t.test('one source per engine writes across databases with insert/update only, native grants and blacklists', async () => {
        for (const database of ['write_other', 'write_blocked']) {
          const schema = mysql.escapeId(database);
          await sql!.query('CREATE DATABASE ' + schema);
          await sql!.query('USE ' + schema);
          await sql!.query('CREATE TABLE items LIKE test.items');
          await sql!.query('CREATE TABLE sealed LIKE test.items');
          await sql!.query(guard);
          await sql!.query("GRANT EXECUTE ON PROCEDURE " + schema + ".mcp_write_metadata TO 'writer'@'%'");
          await sql!.query("GRANT SELECT,INSERT,UPDATE,DELETE ON " + schema + ".* TO 'writer'@'%'");
          const target = mongo!.db(database);
          await target.createCollection('items');
          await target.createCollection('sealed');
          await target.command({ createRole: 'mcp_writer', privileges: [
            { resource: { db: database, collection: '' }, actions: ['find', 'insert', 'update', 'remove', 'listIndexes', 'listCollections'] },
          ], roles: [] });
        }
        await sql!.query('USE test');
        await db.command({ grantRolesToUser: 'writer', roles: ['write_other', 'write_blocked'].map(database => ({ role: 'mcp_writer', db: database })) });
        await redis!.sendCommand(['ACL', 'SETUSER', 'writer', '+select']);

        const actions = ['insert', 'update'];
        const databasePolicy = { approvalMode: 'full_access', actions, excludeDatabases: ['write_blocked'], excludeTables: { write_other: ['sealed'] } };
        const sources = sourceConfigs.map(source => ({
          ...source, access: undefined,
          writes: source.engine === 'redis' ? { approvalMode: 'full_access', actions, excludeDatabases: [2], excludeKeyPrefixes: ['tenant:sealed:'] } : databasePolicy,
        }));
        const { dispatcher } = await runtime(sources);
        const mysqlInput = { database: 'write_other', table: 'items', key: { tenant: 1, id: 1 }, values: { name: 'first' } };
        const mongoInput = { database: 'write_other', collection: 'items', key: { _id: 'one' }, values: { name: 'first' } };
        for (const [sourceId, input] of [['mysql', mysqlInput], ['mongo', mongoInput]] as const) {
          const tool = sourceId === 'mysql' ? 'mysql_prepare_write' : 'mongodb_prepare_write';
          const targetField = sourceId === 'mysql' ? 'table' : 'collection';
          const insert = await prepare(sourceId, { ...input, action: 'insert' }, dispatcher);
          const retarget = await call('commit_write', { sourceId, operationId: insert, database: 'test' }, dispatcher);
          assert.equal(retarget.error.code, 'INVALID_ARGUMENT');
          assert.equal((await commit(sourceId, insert, dispatcher)).effect, 'inserted');
          const update = await prepare(sourceId, { ...input, action: 'update', expectedVersion: 0, values: { name: 'changed' } }, dispatcher);
          assert.equal((await commit(sourceId, update, dispatcher)).effect, 'updated');
          for (const denied of [
            { ...input, action: 'delete', values: undefined, expectedVersion: 1 },
            { ...input, action: 'insert', database: 'write_blocked' },
            { ...input, action: 'insert', [targetField]: 'sealed' },
          ]) assert.equal((await call(tool, { sourceId, ...denied }, dispatcher)).error.code, 'SCOPE_DENIED');
        }
        const [rows] = await sql!.query<mysql.RowDataPacket[]>('SELECT name, version FROM write_other.items WHERE tenant=1 AND id=1');
        assert.deepEqual(rows.map(({ name, version }) => [name, Number(version)]), [['changed', 1]]);
        const [original] = await sql!.query<mysql.RowDataPacket[]>('SELECT name FROM test.items WHERE tenant=1 AND id=1');
        assert.equal(original[0].name, 'old');
        assert.equal((await mongo!.db('write_other').collection<{ _id: string; name: string }>('items').findOne({ _id: 'one' }))?.name, 'changed');
        assert.equal((await db.collection<{ _id: string; name: string }>('items').findOne({ _id: 'one' }))?.name, 'old');

        const cache = { database: 1, key: 'tenant:cross-db' };
        const create = { ...cache, action: 'create', value: 'first', ttl: { mode: 'clear' } };
        const replace = { ...cache, action: 'replace', value: 'changed', expectedValue: 'first', expectedTtl: { mode: 'persistent' }, ttl: { mode: 'keep' } };
        assert.equal((await commit('redis', await prepare('redis', create, dispatcher), dispatcher)).effect, 'inserted');
        assert.equal((await commit('redis', await prepare('redis', replace, dispatcher), dispatcher)).effect, 'updated');
        for (const denied of [
          { ...create, database: 2 }, { ...create, key: 'tenant:sealed:one' },
          { ...cache, action: 'delete', expectedValue: 'changed', expectedTtl: { mode: 'persistent' } },
        ]) assert.equal((await call('redis_prepare_write', { sourceId: 'redis', ...denied }, dispatcher)).error.code, 'SCOPE_DENIED');
        assert.equal(await redis!.get(cache.key), null);
        await redis!.select(1);
        assert.equal(await redis!.get(cache.key), 'changed');
        await redis!.select(0);

        const partialKey = await call('mysql_prepare_write', { sourceId: 'mysql', ...mysqlInput, key: { id: 1 },
          action: 'update', expectedVersion: 1 }, dispatcher);
        assert.equal(partialKey.error.code, 'SCHEMA_UNSAFE');
        const deniedInsert = await prepare('mysql', { table: 'storage_checks', action: 'insert', key: { tenant: 1, id: 889 },
          values: { name: 'native-denied' } }, dispatcher);
        assert.equal((await commit('mysql', deniedInsert, dispatcher)).code, 'WRITE_REJECTED');
      });
      await t.test('MySQL, MongoDB and Redis batches retain row, document and key conditions', async () => {
        await verifyVersionedBatch(call, 'mysql_prepare_write', { sourceId: 'mysql', table: 'items' },
          [20, 21].map(id => ({ tenant: 1, id })), 'name');
        await verifyVersionedBatch(call, 'mongodb_prepare_write', { sourceId: 'mongo', collection: 'items' },
          [{ _id: 'batch-a' }, { _id: 'batch-b' }], 'name');
        const keys = ['tenant:batch-a', 'tenant:batch-b'];
        for (const action of ['create', 'replace', 'delete']) {
          const items = keys.map(key => ({ action, key,
            ...(action === 'create' ? {} : { expectedValue: action === 'replace' ? 'create' : 'replace', expectedTtl: { mode: 'persistent' } }),
            ...(action === 'delete' ? {} : { value: action, ttl: { mode: 'clear' } }),
          }));
          const op = await prepare('redis', { items });
          const result = await commit('redis', op);
          assert.equal(result.directAffected, 2, JSON.stringify(result));
          assert.deepEqual(await commit('redis', op), result);
          assert.deepEqual(await redis!.mGet(keys), keys.map(() => action === 'delete' ? null : action));
          if (action === 'create') {
            const remove = { action: 'delete', key: keys[1], expectedValue: 'create', expectedTtl: { mode: 'persistent' } };
            const stale = await prepare('redis', { items: [remove] });
            assert.equal((await commit('redis', await prepare('redis', remove))).effect, 'deleted');
            assert.equal((await commit('redis', await prepare('redis', items[1]))).effect, 'inserted');
            assert.equal((await commit('redis', stale)).code, 'VERSION_CONFLICT');
            assert.equal(await redis!.get(keys[1]), 'create');
          }
        }
      });
      await t.test('MySQL complete primary key, version conflict, no-change, insert/delete and native scope', async () => {
        const input = { table: 'items', action: 'update', key: { tenant: 1, id: 1 }, expectedVersion: 0, values: { name: 'next' } };
        const id = await prepare('mysql', input);
        assert.equal((await commit('redis', id)).error.code, 'OPERATION_NOT_FOUND');
        assert.equal((await commit('mysql', id)).state, 'success');
        assert.equal((await commit('mysql', id)).state, 'success');
        assert.equal((await call('mysql_prepare_write', { sourceId: 'mysql', ...input })).error.code, 'VERSION_CONFLICT');
        const same = await prepare('mysql', { ...input, key: { tenant: 1, id: 2 }, values: { name: 'same' } }); assert.equal((await commit('mysql', same)).effect, 'no_change');
        const race = await prepare('mysql', { ...input, expectedVersion: 1 }); await sql!.query('UPDATE items SET version=version+1 WHERE tenant=1 AND id=1');
        assert.equal((await commit('mysql', race)).code, 'VERSION_CONFLICT');
        const inserted = await prepare('mysql', { table: 'items', action: 'insert', key: { tenant: 1, id: 3 }, values: { name: 'created' } }); assert.equal((await commit('mysql', inserted)).effect, 'inserted');
        const deleted = await prepare('mysql', { table: 'items', action: 'delete', key: { tenant: 1, id: 3 }, expectedVersion: 0 }); assert.equal((await commit('mysql', deleted)).effect, 'deleted');
        await sql!.query('CREATE UNIQUE INDEX unique_name ON items(name)');
        const rejected = await prepare('mysql', { table: 'items', action: 'insert', key: { tenant: 1, id: 4 }, values: { name: 'same' } });
        const rejectedResult = await commit('mysql', rejected); assert.equal(rejectedResult.state, 'failed'); assert.equal(rejectedResult.code, 'WRITE_REJECTED');
        assert.equal(((await sql!.query('SELECT COUNT(*) AS total FROM items WHERE tenant=1 AND id=4'))[0] as mysql.RowDataPacket[])[0].total, 0);
        await sql!.query('DROP INDEX unique_name ON items');
        const locked = await prepare('mysql', { ...input, key: { tenant: 1, id: 2 }, values: { name: 'locked-attempt' } });
        await sql!.beginTransaction(); await sql!.query('SELECT id FROM items WHERE tenant=1 AND id=2 FOR UPDATE');
        try { assert.equal((await commit('mysql', locked)).state, 'not_started'); }
        finally { await sql!.rollback(); }
        assert.equal((await commit('mysql', locked)).state, 'not_started');
        assert.equal(((await sql!.query('SELECT name,version FROM items WHERE tenant=1 AND id=2'))[0] as mysql.RowDataPacket[])[0].name, 'same');
        const writer = await mysql.createConnection({ host: '127.0.0.1', port: s.port, user: 'writer', password: secret, database: 'test' });
        try { await assert.rejects(writer.query('DELETE FROM hidden')); await assert.rejects(writer.query('DROP TABLE items')); } finally { await writer.end(); }
        const missing = await call('mysql_prepare_write', { sourceId: 'mysql', ...input, key: { tenant: 1, id: 999 } });
        assert.equal(missing.error?.code, 'TARGET_NOT_FOUND');
      });
      await t.test('MySQL updates and deletes existing rows using an auto_increment key', async () => {
        await sql!.query('CREATE TABLE auto_key_items (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, version INT NOT NULL, name VARCHAR(32)) ENGINE=InnoDB');
        await sql!.query("GRANT SELECT, INSERT, UPDATE, DELETE ON test.auto_key_items TO 'writer'@'%'");
        await sql!.query("INSERT INTO auto_key_items (version, name) VALUES (0, 'original')");
        const { dispatcher } = await runtime([{ ...sourceConfigs[0], access: { tables: ['auto_key_items'] } }]);
        const target = { table: 'auto_key_items', key: { id: 1 } };
        const next = await prepare('mysql', { ...target, action: 'update', expectedVersion: 0, values: { name: 'changed' } }, dispatcher);
        assert.equal((await commit('mysql', next, dispatcher)).effect, 'updated');
        assert.deepEqual((await sql!.query('SELECT name,version FROM auto_key_items WHERE id=1'))[0], [{ name: 'changed', version: 1 }]);
        const deletion = await prepare('mysql', { ...target, action: 'delete', expectedVersion: 1 }, dispatcher);
        assert.equal((await commit('mysql', deletion, dispatcher)).effect, 'deleted');
        assert.deepEqual((await sql!.query('SELECT id FROM auto_key_items'))[0], []);
        const insertion = await call('mysql_prepare_write', { sourceId: 'mysql', ...target, action: 'insert', values: { name: 'new' } }, dispatcher);
        assert.equal(insertion.error.code, 'SCHEMA_UNSAFE');
      });
      await t.test('MySQL schema drift, triggers and cascades close writes before DML', async () => {
        const input = { table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'changed' } };
        const id = await prepare('mysql', input); await sql!.query('ALTER TABLE items ADD note INT');
        assert.equal((await commit('mysql', id)).code, 'SCHEMA_CHANGED');
        await sql!.query('CREATE TRIGGER items_audit BEFORE UPDATE ON items FOR EACH ROW SET NEW.name = NEW.name');
        assert.equal((await call('mysql_prepare_write', { sourceId: 'mysql', ...input })).error.code, 'SCHEMA_UNSAFE');
        await sql!.query('DROP TRIGGER items_audit');
        await sql!.query('CREATE TABLE child (tenant INT, id INT, FOREIGN KEY(tenant,id) REFERENCES items(tenant,id) ON DELETE CASCADE)');
        const denial = await call('mysql_prepare_write', { sourceId: 'mysql', table: 'items', action: 'delete', key: { tenant: 1, id: 2 }, expectedVersion: 0 }); assert.equal(denial.error.code, 'SCHEMA_UNSAFE');
        await sql!.query('DROP TABLE child');
        await sql!.query('CREATE TABLE child (tenant INT, id INT, FOREIGN KEY(tenant,id) REFERENCES items(tenant,id) ON DELETE SET NULL)');
        assert.equal((await call('mysql_prepare_write', { sourceId: 'mysql', table: 'items', action: 'delete', key: { tenant: 1, id: 2 }, expectedVersion: 0 })).error.code, 'SCHEMA_UNSAFE');
        await sql!.query('DROP TABLE child');
        assert.equal((await call('mysql_prepare_write', { sourceId: 'mysql', ...input, key: { tenant: 1, id: '2' } })).error.code, 'SCHEMA_UNSAFE');
        await sql!.query('ALTER TABLE items DROP PRIMARY KEY, ADD PRIMARY KEY(id)');
        assert.equal((await call('mysql_prepare_write', { sourceId: 'mysql', ...input })).error.code, 'SCHEMA_UNSAFE');
        await sql!.query('ALTER TABLE items DROP PRIMARY KEY, ADD PRIMARY KEY(tenant,id)');
      });
      await t.test('MySQL no-change follows actual stored values rather than collation equality', async () => {
        const update = async (id: number, values: Record<string, unknown>, expectedVersion = 0) => commit('mysql', await prepare('mysql', {
          table: 'storage_checks', action: 'update', key: { tenant: 1, id }, expectedVersion, values,
        }));
        const row = async (id: number) => ((await sql!.query('SELECT * FROM storage_checks WHERE tenant=1 AND id=?', [id]))[0] as mysql.RowDataPacket[])[0];
        for (const [id, value] of [[1, 'OLD'], [2, 'caf\u00e9'], [3, 'tail ']] as const) {
          const result = await update(id, { name: value });
          assert.equal(result.effect, 'updated', JSON.stringify(result)); assert.equal(result.directAffected, 1); assert.equal(result.version, 1);
          const actual = await row(id); assert.equal(actual.name, value); assert.equal(actual.version, 1);
          const same = await update(id, { name: value }, 1);
          assert.equal(same.effect, 'no_change'); assert.equal(same.directAffected, 0); assert.equal(same.version, 1);
          assert.equal((await row(id)).version, 1);
        }
        for (const [id, values] of [[4, { fixed: 'same ' }], [5, { quantity: '01' }], [6, { amount: 1.234 }], [7, { nullable_name: null }]] as const) {
          const result = await update(id, values);
          assert.equal(result.effect, 'no_change', JSON.stringify(result)); assert.equal(result.directAffected, 0); assert.equal(result.version, 0);
          assert.equal((await row(id)).version, 0);
        }
        assert.equal((await row(4)).fixed, 'same'); assert.equal((await row(5)).quantity, 1); assert.equal((await row(6)).amount, '1.23');
        assert.equal((await update(7, { nullable_name: 'set' })).effect, 'updated');
        assert.equal((await update(7, { nullable_name: null }, 1)).effect, 'updated');
        const cleared = await row(7); assert.equal(cleared.nullable_name, null); assert.equal(cleared.version, 2);
        const rejected = await update(8, { quantity: 'not-a-number' });
        assert.equal(rejected.state, 'failed'); assert.equal(rejected.code, 'WRITE_REJECTED');
        const retained = await row(8); assert.equal(retained.quantity, 1); assert.equal(retained.version, 0);
      });
      await t.test('MySQL field assignment and version advance remain one atomic CHECK-valid update', async () => {
        const input = { table: 'storage_checks', action: 'update', key: { tenant: 1, id: 10 }, expectedVersion: 0, values: { quantity: 1 } };
        const changed = await commit('mysql', await prepare('mysql', input));
        assert.equal(changed.effect, 'updated', JSON.stringify(changed)); assert.equal(changed.version, 1);
        const same = await commit('mysql', await prepare('mysql', { ...input, expectedVersion: 1 }));
        assert.equal(same.effect, 'no_change'); assert.equal(same.version, 1);
        const rows = (await sql!.query('SELECT quantity,version FROM storage_checks WHERE tenant=1 AND id=10'))[0] as mysql.RowDataPacket[];
        assert.equal(rows[0].quantity, 1); assert.equal(rows[0].version, 1);
      });
      await t.test('MySQL native version ceiling allows no-change and rolls back rejected changes', async () => {
        const input = { table: 'storage_checks', action: 'update', key: { tenant: 1, id: 9 }, expectedVersion: 32767, values: { quantity: 1 } };
        const same = await commit('mysql', await prepare('mysql', input)); assert.equal(same.effect, 'no_change'); assert.equal(same.version, 32767);
        const changed = await commit('mysql', await prepare('mysql', { ...input, values: { quantity: 2 } }));
        assert.equal(changed.state, 'failed'); assert.equal(changed.code, 'WRITE_REJECTED');
        const rows = (await sql!.query('SELECT quantity,version FROM storage_checks WHERE tenant=1 AND id=9'))[0] as mysql.RowDataPacket[];
        assert.equal(rows[0].quantity, 1); assert.equal(rows[0].version, 32767);
      });
      await t.test('MySQL exact before-value capture fails closed above the source byte budget', async () => {
        const limited = await runtime([sourceConfigs[0]], undefined, { maxItemBytes: 256 });
        const id = await prepare('mysql', { table: 'storage_checks', action: 'update', key: { tenant: 1, id: 11 }, expectedVersion: 0, values: { payload: 'short' } }, limited.dispatcher);
        const result = await commit('mysql', id, limited.dispatcher);
        assert.equal(result.state, 'not_started'); assert.equal(result.code, 'BUDGET_EXCEEDED');
        const rows = (await sql!.query('SELECT OCTET_LENGTH(payload) AS bytes,version FROM storage_checks WHERE tenant=1 AND id=11'))[0] as mysql.RowDataPacket[];
        assert.equal(rows[0].bytes, 1024); assert.equal(rows[0].version, 0);
      });
      await t.test('MySQL stored comparisons preserve FLOAT precision, ENUM/SET identity and TIMESTAMP microseconds', async () => {
        const update = async (id: number, values: Record<string, unknown>, expectedVersion = 0) => commit('mysql', await prepare('mysql', {
          table: 'storage_checks', action: 'update', key: { tenant: 1, id }, expectedVersion, values,
        }));
        const read = async (id: number) => ((await sql!.query("SELECT CAST(fraction AS DOUBLE) AS fraction,choice,selection,DATE_FORMAT(moment,'%Y-%m-%d %H:%i:%s.%f') AS moment,version FROM storage_checks WHERE tenant=1 AND id=?", [id]))[0] as mysql.RowDataPacket[])[0];
        const oldFloat = (await read(12)).fraction;
        const floatResult = await update(12, { fraction: 1.000002 });
        assert.equal(floatResult.effect, 'updated'); assert.equal(floatResult.version, 1); assert.notEqual((await read(12)).fraction, oldFloat);
        assert.equal((await update(12, { fraction: 1.000002 }, 1)).effect, 'no_change'); assert.equal((await read(12)).version, 1);
        assert.equal((await update(13, { choice: 2 })).effect, 'updated'); assert.equal((await read(13)).choice, 'beta');
        assert.equal((await update(13, { choice: 'BETA' }, 1)).effect, 'no_change'); assert.equal((await read(13)).version, 1);
        assert.equal((await update(14, { selection: 3 })).effect, 'updated'); assert.equal((await read(14)).selection, 'alpha,beta');
        assert.equal((await update(14, { selection: 'beta,alpha' }, 1)).effect, 'no_change'); assert.equal((await read(14)).version, 1);
        const timestamp = '2026-01-01 00:00:00.123457';
        const timestampResult = await update(15, { moment: timestamp }); assert.equal(timestampResult.effect, 'updated'); assert.equal(timestampResult.version, 1);
        assert.equal((await read(15)).moment, timestamp);
        assert.equal((await update(15, { moment: timestamp }, 1)).effect, 'no_change'); assert.equal((await read(15)).version, 1);
      });
      await t.test('Redis single and batch deletes cannot overtake an in-flight replacement of the same key', async t => {
        for (const batch of [false, true]) {
          const key = 'tenant:inflight-' + Number(batch);
          await redis!.set(key, 'old');
          const remove = { action: 'delete', key, expectedValue: 'old', expectedTtl: { mode: 'persistent' } };
          const replace = { ...remove, action: 'replace', value: 'next', ttl: { mode: 'keep' } };
          const first = await prepare('redis', batch ? { items: [replace] } : replace);
          const second = await prepare('redis', batch ? remove : { items: [remove] });
          const other = await prepare('redis', { action: 'create', key: key + '-other', value: 'ok', ttl: { mode: 'clear' } });
          const adapter = f.registry.get('redis').connection!.adapter as unknown as { dedicatedClient(): ReturnType<typeof createClient> };
          const connect = adapter.dedicatedClient.bind(adapter);
          let sent!: () => void, resume!: () => void;
          const sending = new Promise<void>(resolve => { sent = resolve; });
          const gate = new Promise<void>(resolve => { resume = resolve; });
          // Delay the first dedicated socket only, after the real admission check.
          const mock = t.mock.method(adapter, 'dedicatedClient', () => {
            const client = connect();
            const send = client.sendCommand.bind(client);
            t.mock.method(client, 'sendCommand', async (args: string[]) => {
              if (args[0] === 'EVAL') { sent(); await gate; }
              return send(args);
            });
            return client;
          }, { times: 1 });
          const pending = commit('redis', first);
          try {
            await Promise.race([sending, pending.then(() => assert.fail('replacement did not wait for its socket'))]);
            assert.equal((await commit('redis', second)).code, 'VERSION_CONFLICT');
            assert.equal((await commit('redis', other)).state, 'success');
            assert.equal(await redis!.get(key), 'old');
          } finally { resume(); mock.mock.restore(); await pending; }
          assert.equal((await pending).state, 'success');
          assert.equal(await redis!.get(key), 'next');
          assert.equal((await commit('redis', await prepare('redis', { ...remove, expectedValue: 'next' }))).state, 'success');
        }
      });
      await t.test('Redis CAS is atomic, keep TTL is explicit, conflicts and key ACL are enforced', async () => {
        const id = await prepare('redis', { key: 'tenant:one', action: 'create', value: 'old', ttl: { mode: 'expire', seconds: 60 } }); assert.equal((await commit('redis', id)).state, 'success');
        const input = { key: 'tenant:one', action: 'replace', value: 'next', expectedValue: 'old', expectedTtl: { mode: 'expiring', minMs: 1000, maxMs: 60000 }, ttl: { mode: 'keep' } };
        const one = await prepare('redis', input), two = await prepare('redis', input);
        const results = await Promise.all([commit('redis', one), commit('redis', two)]); assert.equal(results.filter(v => v.state === 'success').length, 1);
        assert.equal(await redis!.get('tenant:one'), 'next'); assert.ok(await redis!.pTTL('tenant:one') > 1000);
        const deletion = await prepare('redis', { key: 'tenant:one', action: 'delete', expectedValue: 'next', expectedTtl: { mode: 'expiring', minMs: 1000, maxMs: 60000 } }); assert.equal((await commit('redis', deletion)).effect, 'deleted');
        const missing = await call('redis_prepare_write', { sourceId: 'redis', ...input, expectedValue: 'next' }); assert.equal(missing.error?.code, 'TARGET_NOT_FOUND');
        const key = 'tenant:long-lived';
        await redis!.set(key, 'old', { EX: 30 * 86400 });
        const expiresAt = await redis!.sendCommand(['PEXPIRETIME', key]);
        const expectedTtl = { mode: 'expiring', minMs: 29 * 86400000, maxMs: 30 * 86400000 };
        const replacement = await prepare('redis', { ...input, key, expectedTtl });
        assert.equal((await commit('redis', replacement)).effect, 'updated');
        assert.equal(await redis!.get(key), 'next');
        assert.equal(await redis!.sendCommand(['PEXPIRETIME', key]), expiresAt);
        const remove = await prepare('redis', { key, action: 'delete', expectedValue: 'next', expectedTtl });
        assert.equal((await commit('redis', remove)).effect, 'deleted');
        assert.equal(await redis!.get(key), null);
        assert.equal((await call('redis_prepare_write', { sourceId: 'redis', key: 'hidden:one', action: 'create', value: 'x', ttl: { mode: 'clear' } })).error.code, 'SCOPE_DENIED');
        const writer = createClient({ username: 'writer', password: secret, socket: { host: '127.0.0.1', port: r.port, reconnectStrategy: false } }); writer.on('error', () => {}); await writer.connect();
        try { await assert.rejects(writer.set('hidden:one', 'x')); await assert.rejects(writer.sendCommand(['FLUSHALL'])); } finally { await writer.disconnect(); }
      });
      await t.test('MySQL and MongoDB version ceiling allows matching, no-change and delete but rolls back a change', async () => {
        const ceiling = Number.MAX_SAFE_INTEGER;
        await sql!.query('INSERT INTO items (tenant, id, version, name) VALUES (?, ?, ?, ?)', [1, 99, ceiling - 1, 'old']);
        const collection = db.collection<{ _id: string; version: number; name: string }>('items');
        await collection.insertOne({ _id: 'version-ceiling', version: ceiling - 1, name: 'old' });
        for (const [sourceId, target] of [['mysql', { table: 'items', key: { tenant: 1, id: 99 } }],
          ['mongo', { collection: 'items', key: { _id: 'version-ceiling' } }]] as const) {
          const change = async (name: string, expectedVersion: number) => commit(sourceId, await prepare(sourceId, {
            ...target, action: 'update', expectedVersion, values: { name },
          }));
          const reached = await change('at-ceiling', ceiling - 1);
          assert.equal(reached.effect, 'updated'); assert.equal(reached.version, ceiling);
          const noChange = await change('at-ceiling', ceiling);
          assert.equal(noChange.effect, 'no_change'); assert.equal(noChange.version, ceiling);
          const rejected = await change('must-roll-back', ceiling);
          assert.equal(rejected.code, 'VERSION_LIMIT_REACHED');
          assert.ok(rejected.state === 'not_started' || rejected.state === 'failed', JSON.stringify(rejected));
          const row = sourceId === 'mysql' ? ((await sql!.query('SELECT name, CAST(version AS CHAR) AS version FROM items WHERE tenant=1 AND id=99'))[0] as mysql.RowDataPacket[])[0] :
            await collection.findOne({ _id: 'version-ceiling' });
          assert.equal(row?.name, 'at-ceiling'); assert.equal(Number(row?.version), ceiling);
          const deleted = await commit(sourceId, await prepare(sourceId, { ...target, action: 'delete', expectedVersion: ceiling }));
          assert.equal(deleted.effect, 'deleted');
        }
      });
      await t.test('MongoDB transaction write conflict keeps later operations available without replay', async () => {
        const collection = db.collection<{ _id: string; version: number; name: string }>('items');
        const key = { _id: 'transaction-conflict' };
        await collection.insertOne({ ...key, version: 0, name: 'before conflict' });
        const input = { collection: 'items', action: 'update', key, expectedVersion: 0, values: { name: 'after conflict' } };
        const operationId = await prepare('mongo', input);
        const session = mongo!.startSession();
        try {
          session.startTransaction();
          await collection.updateOne(key, { $set: { name: 'held by competing transaction' }, $inc: { version: 1 } }, { session });
          const rejected = await commit('mongo', operationId);
          assert.equal(rejected.state, 'failed');
          assert.equal(rejected.code, 'VERSION_CONFLICT');
          assert.equal(rejected.directAffected, 0);
          // Release the lock and restore the original version. A replay would now succeed.
          await session.abortTransaction();
          assert.deepEqual(await commit('mongo', operationId), rejected);
          assert.deepEqual(await collection.findOne(key), { ...key, version: 0, name: 'before conflict' });
          const fresh = await commit('mongo', await prepare('mongo', input));
          assert.equal(fresh.state, 'success');
          assert.deepEqual(await collection.findOne(key), { ...key, version: 1, name: 'after conflict' });
        } finally { await session.endSession(); }
      });
      await t.test('MongoDB unique index rejection is durable and leaves later writes available', async () => {
        const collection = db.collection<{ _id: string; version: number; name: string }>('items');
        await collection.createIndex({ name: 1, version: 1 }, { unique: true });
        const insert = { collection: 'items', action: 'insert', key: { _id: 'unique-index-check' }, values: { name: 'same' } };
        const operationId = await prepare('mongo', insert);
        const rejected = await commit('mongo', operationId);
        assert.equal(rejected.state, 'failed');
        assert.equal(rejected.code, 'WRITE_REJECTED');
        const status = await call('operation_status', { sourceId: 'mongo', operationId });
        assert.equal(status.state, 'failed');
        assert.equal(status.code, 'WRITE_REJECTED');
        assert.equal(await collection.findOne({ _id: insert.key._id }), null);
        assert.equal((await call('server_runtime_status', {})).writeBlockedSources.includes('mongo'), false);
        const valid = await prepare('mongo', { ...insert, values: { name: 'new unique value' } });
        assert.equal((await commit('mongo', valid)).state, 'success');
      });
      await t.test('MongoDB _id transaction, versions, no-change, insert/delete and collection generation drift', async () => {
        const input = { collection: 'items', action: 'update', key: { _id: 'one' }, expectedVersion: 0, values: { name: 'next' } };
        const id = await prepare('mongo', input); assert.equal((await commit('mongo', id)).state, 'success');
        assert.equal((await call('mongodb_prepare_write', { sourceId: 'mongo', ...input })).error.code, 'VERSION_CONFLICT');
        const same = await prepare('mongo', { ...input, key: { _id: 'two' }, values: { name: 'same' } }); assert.equal((await commit('mongo', same)).effect, 'no_change');
        const insert = await prepare('mongo', { collection: 'items', action: 'insert', key: { _id: 'three' }, values: { name: 'created' } }); assert.equal((await commit('mongo', insert)).effect, 'inserted');
        const deletion = await prepare('mongo', { collection: 'items', action: 'delete', key: { _id: 'three' }, expectedVersion: 0 }); assert.equal((await commit('mongo', deletion)).effect, 'deleted');
        const drift = await prepare('mongo', { ...input, expectedVersion: 1 }); await db.collection('items').createIndex({ name: 1 });
        assert.equal((await commit('mongo', drift)).code, 'SCHEMA_CHANGED');
        const recreated = await prepare('mongo', { ...input, expectedVersion: 1 });
        await db.collection('items').drop(); await db.createCollection('items');
        await db.collection<{ _id: string; version: number; name: string }>('items').insertMany([{ _id: 'one', version: 1, name: 'next' }, { _id: 'two', version: 0, name: 'same' }]);
        assert.equal((await commit('mongo', recreated)).code, 'SCHEMA_CHANGED');
        const writer = new MongoClient(process.env[envNames[2]]!, { directConnection: true }); await writer.connect();
        try { await assert.rejects(writer.db('test').collection('hidden').insertOne({ x: 1 })); await assert.rejects(writer.db('test').collection('items').drop()); } finally { await writer.close(); }
        const missing = await call('mongodb_prepare_write', { sourceId: 'mongo', ...input, key: { _id: 'missing' } }); assert.equal(missing.error?.code, 'TARGET_NOT_FOUND');
      });
      await t.test('controlled writes through SSH preserve previews, commits and duplicate protection for all engines', async () => {
        process.env.DB_MCP_SSH_FIXTURE = 'fixture-ssh-password';
        try {
          for (const source of sourceConfigs) {
            const port = source.engine === 'mysql' ? s.port : source.engine === 'redis' ? r.port : m.port;
            const fixture = await sshFixture({ port });
            let through: Awaited<ReturnType<typeof runtime>> | undefined;
            try {
              through = await runtime([{ ...source, ssh: fixture.config }]);
              const input = source.engine === 'mysql' ? { table: 'items', action: 'insert', key: { tenant: 7, id: 700 }, values: { name: 'through-ssh' } } :
                source.engine === 'redis' ? { key: 'tenant:ssh-fixture', action: 'create', value: 'through-ssh', ttl: { mode: 'clear' } } :
                  { collection: 'items', action: 'insert', key: { _id: 'ssh-fixture' }, values: { name: 'through-ssh' } };
              const id = await prepare(source.id, input, through.dispatcher);
              const result = await commit(source.id, id, through.dispatcher);
              assert.equal(result.state, 'success', JSON.stringify(result));
              assert.equal((await commit(source.id, id, through.dispatcher)).state, 'success');
              if (source.engine === 'mysql') {
                const rows = (await sql!.query('SELECT name FROM items WHERE tenant=7 AND id=700'))[0] as mysql.RowDataPacket[];
                assert.deepEqual(rows.map(row => row.name), ['through-ssh']);
              } else if (source.engine === 'redis') assert.equal(await redis!.get('tenant:ssh-fixture'), 'through-ssh');
              else assert.equal((await mongo!.db('test').collection('items').findOne({ _id: 'ssh-fixture' } as any))?.name, 'through-ssh');
              assert.ok(fixture.targets.length > 0); assert.ok(fixture.targets.every(info => info.destPort === port));
            } finally { await through?.operations.stop(); await fixture.close(); }
          }
        } finally { delete process.env.DB_MCP_SSH_FIXTURE; }
      });
      await t.test('lost replies after actual server execution stay unknown and never replay', async () => {
        for (const [engine, sourceIndex, targetPort] of [['mysql',0,s.port], ['redis',1,r.port], ['mongo',2,m.port]] as const) {
          const proxy = await lostReplyProxy(engine, targetPort); resources.push(proxy);
          const sources = sourceConfigs.map(v => ({ ...v }));
          if (engine === 'mongo') process.env[envNames[2]] = `mongodb://writer:${secret}@127.0.0.1:${proxy.port}/test?authSource=test&replicaSet=rs0`;
          else Object.assign(sources[sourceIndex], { port: proxy.port });
          const pf = await runtime(sources);
          const args = engine === 'mysql' ? { table: 'items', action: 'update', key: { tenant: 1, id: 2 }, expectedVersion: 0, values: { name: 'lost-reply' } } :
            engine === 'redis' ? { key: 'tenant:lost', action: 'create', value: 'lost-reply', ttl: { mode: 'clear' } } :
            { collection: 'items', action: 'update', key: { _id: 'two' }, expectedVersion: 0, values: { name: 'lost-reply' } };
          const id = await prepare(engine, args, pf.dispatcher); const result = await commit(engine, id, pf.dispatcher);
          assert.equal(result.state, 'unknown_outcome', engine + ' ' + JSON.stringify(result));
          const dropped = proxy.count();
          assert.equal(dropped, engine === 'mongo' ? 2 : 1);
          assert.equal((await commit(engine, id, pf.dispatcher)).state, 'unknown_outcome'); assert.equal(proxy.count(), dropped);
          const again = await call(engine === 'mongo' ? 'mongodb_prepare_write' : engine + '_prepare_write', { sourceId: engine, ...args }, pf.dispatcher);
          assert.equal(again.error.code, 'WRITE_OUTCOME_UNKNOWN'); assert.equal(proxy.count(), dropped);
          if (engine === 'mysql') assert.equal(((await sql!.query('SELECT name FROM items WHERE tenant=1 AND id=2'))[0] as mysql.RowDataPacket[])[0].name, 'lost-reply');
          else if (engine === 'redis') assert.equal(await redis!.get('tenant:lost'), 'lost-reply');
          else assert.equal((await db.collection('items').findOne({ _id: 'two' } as BSON.Document))!.name, 'lost-reply');
          await pf.operations.stop();
          const recovered = await OperationJournal.open(pf.config.instance.journal!, pf.config.instance.name);
          assert.equal(recovered.get(id)?.state, 'unknown_outcome'); await recovered.close();
          process.env[envNames[2]] = `mongodb://writer:${secret}@127.0.0.1:${m.port}/test?authSource=test&replicaSet=rs0`;
        }
      });
      await t.test('lost database acknowledgements inside SSH remain unknown and are never replayed', async () => {
        process.env.DB_MCP_SSH_FIXTURE = 'fixture-ssh-password';
        const originalURI = process.env[envNames[2]];
        try {
          await sql!.query("INSERT INTO items(tenant,id,version,name) VALUES (8,800,0,'old')");
          await db.collection<{ _id: string; version: number; name: string }>('items').insertOne({ _id: 'ssh-lost', version: 0, name: 'old' });
          for (const [engine, sourceIndex, targetPort] of [['mysql',0,s.port], ['redis',1,r.port], ['mongo',2,m.port]] as const) {
            const proxy = await lostReplyProxy(engine, targetPort);
            const fixture = await sshFixture({ port: proxy.port });
            let through: Awaited<ReturnType<typeof runtime>> | undefined;
            try {
              const source = { ...sourceConfigs[sourceIndex], ssh: fixture.config };
              if (engine === 'mongo') process.env[envNames[2]] = originalURI!.replace(':' + m.port + '/', ':' + proxy.port + '/');
              else Object.assign(source, { port: proxy.port });
              through = await runtime([source]);
              const input = engine === 'mysql' ? { table: 'items', action: 'update', key: { tenant: 8, id: 800 }, expectedVersion: 0, values: { name: 'ssh-lost-reply' } } :
                engine === 'redis' ? { key: 'tenant:ssh-lost', action: 'create', value: 'ssh-lost-reply', ttl: { mode: 'clear' } } :
                  { collection: 'items', action: 'update', key: { _id: 'ssh-lost' }, expectedVersion: 0, values: { name: 'ssh-lost-reply' } };
              const id = await prepare(engine, input, through.dispatcher);
              assert.equal((await commit(engine, id, through.dispatcher)).state, 'unknown_outcome');
              const dropped = proxy.count(); assert.ok(dropped > 0);
              assert.equal((await commit(engine, id, through.dispatcher)).state, 'unknown_outcome');
              assert.equal(proxy.count(), dropped);
              if (engine === 'mysql') assert.equal(((await sql!.query('SELECT name FROM items WHERE tenant=8 AND id=800'))[0] as mysql.RowDataPacket[])[0].name, 'ssh-lost-reply');
              else if (engine === 'redis') assert.equal(await redis!.get('tenant:ssh-lost'), 'ssh-lost-reply');
              else assert.equal((await db.collection<{ _id: string; name: string }>('items').findOne({ _id: 'ssh-lost' }))?.name, 'ssh-lost-reply');
            } finally { await through?.operations.stop(); await fixture.close(); await proxy.close(); process.env[envNames[2]] = originalURI; }
          }
        } finally { delete process.env.DB_MCP_SSH_FIXTURE; process.env[envNames[2]] = originalURI; }
      });
      await t.test('real credential rotation rejects old new-connections and explicitly closes existing Redis identity', async () => {
        const rotated = 'test_' + randomUUID().replaceAll('-', '');
        const names = ['DB_MCP_ROTATE_MYSQL','DB_MCP_ROTATE_REDIS','DB_MCP_ROTATE_MONGO'];
        const prior = names.map(n => process.env[n]);
        const registries: SourceRegistry[] = [];
        await sql!.query("CREATE USER 'rotator'@'%' IDENTIFIED BY ?", [secret]); await sql!.query("GRANT SELECT ON test.items TO 'rotator'@'%'");
        await redis!.sendCommand(['ACL','SETUSER','rotator','on','>' + secret,'~tenant:*','-@all','+ping','+type','+getrange']);
        await db.command({ createRole: 'mcp_rotate_reader', privileges: [{ resource: { db: 'test', collection: 'items' }, actions: ['find'] }], roles: [] });
        await db.command({ createUser: 'rotator', pwd: secret, roles: ['mcp_rotate_reader'] });
        await redis!.set('tenant:rotate', 'known-value');
        const uri = (password: string) => `mongodb://rotator:${password}@127.0.0.1:${m.port}/test?authSource=test&replicaSet=rs0`;
        names.forEach((name, i) => { process.env[name] = i === 2 ? uri(secret) : secret; });
        const config = parseV2Config({ version: 4, instance: { name: 'rotation', environment: 'test', budgets: { maxConnections: 12 } }, sources: [
          { ...sourceConfigs[0], writes: undefined, username: 'rotator', passwordRef: 'env:' + names[0], tls: { mode: 'disabled' }, access: { tables: ['items'], columns: { items: ['tenant','id','version','name'] } } },
          { ...sourceConfigs[1], writes: undefined, username: 'rotator', passwordRef: 'env:' + names[1], tls: { mode: 'disabled' }, access: { keyPrefixes: ['tenant:'] } },
          { ...sourceConfigs[2], writes: undefined, connectionStringRef: 'env:' + names[2], tls: { mode: 'disabled' }, access: { collections: ['items'], fields: { items: ['_id','version','name'] } } },
        ] });
        const open = async () => {
          const registry = new SourceRegistry(config, createAdapterFactory()); registries.push(registry);
          for (const source of config.sources) (await registry.acquire(source.id, new AbortController().signal)).release();
          return registry;
        };
        try {
          const old = await open(); const dispatcher = new Dispatcher(old);
          await sql!.query("ALTER USER 'rotator'@'%' IDENTIFIED BY ?", [rotated]);
          await redis!.sendCommand(['ACL','SETUSER','rotator','resetpass','>' + rotated]);
          await db.command({ updateUser: 'rotator', pwd: rotated });
          assert.equal((await dispatcher.call('mysql_select', { sourceId: 'mysql', table: 'items', limit: 1 })).isError, true);
          // Changing a password does NOT revoke this already authenticated Redis connection.
          assert.equal((await dispatcher.call('redis_get', { sourceId: 'redis', key: 'tenant:rotate' })).isError, undefined);
          await old.close(); assert.equal((await dispatcher.call('redis_get', { sourceId: 'redis', key: 'tenant:rotate' })).isError, true);
          await assert.rejects(open()); // old secret is not silently replaced or retried
          names.forEach((name, i) => { process.env[name] = i === 2 ? uri(rotated) : rotated; });
          const fresh = new Dispatcher(await open());
          for (const [tool, args] of [['mysql_select',{ sourceId:'mysql',table:'items',limit:1 }], ['redis_get',{sourceId:'redis',key:'tenant:rotate'}], ['mongodb_find',{sourceId:'mongo',collection:'items',limit:1}]] as const) {
            assert.equal((await fresh.call(tool, args)).isError, undefined);
          }
        } finally {
          await Promise.allSettled(registries.map(v => v.close())); names.forEach((n,i) => { if (prior[i] === undefined) delete process.env[n]; else process.env[n] = prior[i]; });
        }
      });
      await t.test('real stdio requires per-operation approval and shows the exact write for each engine', async () => {
        const protocolDir = path.join(dir, 'protocol'); await mkdir(protocolDir, { mode: 0o700 });
        const config = { ...f.config, instance: { ...f.config.instance, journal: { ...f.config.instance.journal, directory: protocolDir } },
          sources: f.config.sources.map(source => ({ ...source, writes: { ...source.writes, approvalMode: undefined } })) };
        const filename = path.join(dir, 'protocol.json'); await writeFile(filename, JSON.stringify(config));
        let stderr = '';
        const transportOptions = { command: process.execPath, args: [path.resolve('dist/index.js'), '--config', filename],
          env: Object.fromEntries(envNames.map(n => [n, process.env[n]!])), stderr: 'pipe' as const };
        const transport = new StdioClientTransport(transportOptions);
        transport.stderr?.on('data', value => { stderr += value; });
        const client = new Client({ name: 'write-test', version: '1' }, { capabilities: { elicitation: { form: {} } } });
        let expected: Record<string, unknown>;
        let selectedSource: string;
        let approved = false;
        let prompts = 0;
        client.setRequestHandler(ElicitRequestSchema, async request => {
          assert.equal(request.params.mode, 'form');
          if (request.params.mode !== 'form') throw new Error('Expected a form');
          if ('sourceId' in request.params.requestedSchema.properties) {
            assert.deepEqual(request.params.requestedSchema.properties.sourceId, {
              type: 'string', title: '数据源', enum: ['mysql', 'redis', 'mongo'],
            });
            return { action: 'accept', content: { sourceId: selectedSource } };
          }
          const message = request.params.message;
          assert.deepEqual(JSON.parse(message.slice(message.indexOf('\n') + 1)), expected);
          assert.ok(!message.includes(secret));
          if (expected.engine === 'redis') assert.equal(await redis!.get('tenant:protocol'), null);
          if (expected.engine === 'mysql') {
            const [rows] = await sql!.execute('SELECT name FROM test.items WHERE tenant = ? AND id = ?', [801, 40101]);
            assert.deepEqual(rows, []);
          }
          if (expected.engine === 'mongodb') {
            const before = await db.collection<{ _id: string }>('items').findOne({ _id: 'protocol' });
            assert.deepEqual(before, expected.action === 'insert' ? null : { _id: 'protocol', name: 'confirmed', version: 0 });
          }
          prompts++;
          return { action: 'accept', content: { approved } };
        });
        try {
          await client.connect(transport);
          const protocolCall = async (name: string, args: Record<string, unknown>) => {
            if (typeof args.sourceId === 'string') selectedSource = args.sourceId;
            const result = await client.callTool({ name, arguments: args });
            assert.ok(!JSON.stringify(result).includes(secret));
            return JSON.parse((result.content as Array<{ text: string }>)[0].text);
          };
          assert.ok((await client.listTools()).tools.some(tool => tool.name === 'commit_write'));
          const sources = await protocolCall('list_sources', {});
          assert.ok(sources.sources.every((source: { approvalMode: string }) => source.approvalMode === 'require_approval'));
          assert.ok(sources.sources.every((source: { status: string }) => source.status === 'disconnected'));
          const startup = await protocolCall('server_runtime_status', {});
          assert.equal(startup.tier, 'read_write');
          assert.equal(startup.connections.reserved, 0);
          const redisWrite = { sourceId: 'redis', key: 'tenant:protocol', action: 'create', value: 'hello', ttl: { mode: 'clear' } };
          for (const accept of [false, true]) {
            approved = accept;
            const { operationId } = await protocolCall('redis_prepare_write', redisWrite);
            assert.ok(operationId);
            const writers = (await protocolCall('list_sources', {})).sources;
            assert.deepEqual(writers.filter((source: { status: string }) => source.status !== 'disconnected')
              .map((source: { id: string }) => source.id), ['redis']);
            expected = { operationId, engine: 'redis', sourceId: 'redis', database: 0, target: redisWrite.key,
              action: redisWrite.action, value: redisWrite.value, ttl: redisWrite.ttl };
            const result = await protocolCall('commit_write', { sourceId: 'redis', operationId });
            assert.equal(result.state, accept ? 'success' : 'not_started');
            if (!accept) assert.equal(result.code, 'APPROVAL_DENIED');
            assert.equal(await redis!.get(redisWrite.key), accept ? 'hello' : null);
          }
          const mysqlWrite = { sourceId: 'mysql', table: 'items', action: 'insert', key: { tenant: 801, id: 40101 }, values: { name: 'confirmed' } };
          const { operationId } = await protocolCall('mysql_prepare_write', mysqlWrite);
          assert.ok(operationId);
          expected = { operationId, sourceId: 'mysql', engine: 'mysql', database: 'test', table: 'items', action: 'insert',
            sql: 'INSERT INTO `items` (`tenant`,`id`,`name`,`version`) VALUES (?,?,?,?)', params: [801, 40101, 'confirmed', 0] };
          const result = await protocolCall('commit_write', { sourceId: 'mysql', operationId });
          assert.equal(result.state, 'success');
          const [rows] = await sql!.execute('SELECT name FROM test.items WHERE tenant = ? AND id = ?', [801, 40101]);
          assert.deepEqual(rows, [{ name: 'confirmed' }]);
          assert.deepEqual(await protocolCall('commit_write', { sourceId: 'mysql', operationId }), result);
          const mongoWrite = { sourceId: 'mongo', collection: 'items', action: 'insert', key: { _id: 'protocol' }, values: { name: 'confirmed' } };
          const mongoPreview = await protocolCall('mongodb_prepare_write', mongoWrite);
          assert.ok(mongoPreview.operationId);
          expected = { operationId: mongoPreview.operationId, sourceId: 'mongo', engine: 'mongodb', database: 'test', target: 'items',
            action: 'insert', key: mongoWrite.key, values: mongoWrite.values, versionColumn: 'version', versionChange: { field: 'version', setTo: 0 } };
          assert.equal((await protocolCall('commit_write', { sourceId: 'mongo', operationId: mongoPreview.operationId })).state, 'success');
          assert.deepEqual(await db.collection<{ _id: string }>('items').findOne({ _id: 'protocol' }),
            { _id: 'protocol', name: 'confirmed', version: 0 });
          for (const [name, effect, version] of [['confirmed', 'no_change', 0], ['changed', 'updated', 1]] as const) {
            const update = { ...mongoWrite, action: 'update', expectedVersion: 0, values: { name } };
            const { operationId } = await protocolCall('mongodb_prepare_write', update);
            assert.ok(operationId);
            expected = { operationId, sourceId: 'mongo', engine: 'mongodb', database: 'test', target: 'items',
              action: 'update', key: update.key, values: update.values, expectedVersion: 0, versionColumn: 'version',
              versionChange: { field: 'version', incrementBy: 1, when: '有字段值变化时' } };
            const result = await protocolCall('commit_write', { sourceId: 'mongo', operationId });
            assert.equal(result.state, 'success');
            assert.equal(result.effect, effect);
            assert.deepEqual(await db.collection<{ _id: string }>('items').findOne({ _id: 'protocol' }),
              { _id: 'protocol', name, version });
          }
          assert.equal(prompts, 6);
          assert.ok(!stderr.includes(secret));
        } finally { await client.close(); await transport.close(); }

        const unsupportedFilename = path.join(dir, 'protocol-no-elicitation.json');
        await writeFile(unsupportedFilename, JSON.stringify({ ...config, sources: config.sources.filter(source => source.engine === 'redis') }));
        const unsupportedTransport = new StdioClientTransport({ ...transportOptions,
          args: [path.resolve('dist/index.js'), '--config', unsupportedFilename] });
        const unsupported = new Client({ name: 'write-test-no-elicitation', version: '1' });
        try {
          await unsupported.connect(unsupportedTransport);
          const key = 'tenant:no-elicitation';
          const preview = await unsupported.callTool({ name: 'redis_prepare_write',
            arguments: { sourceId: 'redis', key, action: 'create', value: 'hello', ttl: { mode: 'clear' } } });
          const operationId = JSON.parse((preview.content as Array<{ text: string }>)[0].text).operationId;
          assert.ok(operationId);
          const result = await unsupported.callTool({ name: 'commit_write', arguments: { sourceId: 'redis', operationId } });
          const data = JSON.parse((result.content as Array<{ text: string }>)[0].text);
          assert.equal(data.state, 'not_started');
          assert.equal(data.code, 'APPROVAL_UNAVAILABLE');
          assert.equal(await redis!.get(key), null);
        } finally { await unsupported.close(); await unsupportedTransport.close(); }
      });
    } finally {
      for (const resource of resources.reverse()) await resource.close().catch(() => {});
      await sql?.end().catch(() => {}); if (redis?.isOpen) await redis.disconnect().catch(() => {}); await mongo?.close().catch(() => {});
      await Promise.allSettled(containers.map(id => docker(['rm', '-f', '-v', id])));
      envNames.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
      await rm(dir, { recursive: true, force: true });
    }
  });
