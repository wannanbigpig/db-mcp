import assert from 'node:assert/strict';
import { verifyIdlePing } from './helpers/idle-ping.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import mysql from 'mysql2/promise';
import { createClient } from 'redis';
import { parseV2Config } from '../config/v2.js';
import { createAdapterFactory, createReadAdapter } from '../runtime/adapters.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { OperationJournal } from '../runtime/journal.js';
import { Operations } from '../runtime/operations.js';
import { SourceRegistry } from '../runtime/sources.js';
import { sshFixture } from './helpers/ssh.js';
import { createMutualTlsFixture } from './helpers/tls.js';

const exec = promisify(execFile);
const engines = ['mysql', 'mariadb', 'redis', 'mongodb'] as const;
type Engine = typeof engines[number];

async function ready<T>(work: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 120; i++) {
    try { return await work(); }
    catch { await pause(500); }
  }
  throw new Error('Isolated mTLS database startup timed out');
}

test('mutual TLS on existing SQL, key-value and document drivers',
  { skip: process.env.DB_MCP_DOCKER_TESTS !== '1', timeout: 360000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'db-mcp-mutual-tls-'));
    const password = 'test_' + randomUUID().replaceAll('-', '');
    const docker = async (...args: string[]) => {
      try { return (await exec('docker', args, { timeout: 120000 })).stdout.trim(); }
      catch (error) {
        throw new Error('Test container ' + args[0] + ': ' +
          String((error as { stderr?: string }).stderr ?? '').replaceAll(password, '[REDACTED]'));
      }
    };
    try {
      const files = await createMutualTlsFixture(join(dir, 'pki'));
      const { caFile, keyFile, certFile } = files;
      const ssl = { ca: await readFile(caFile), cert: await readFile(certFile), key: await readFile(keyFile) };
      const server = join(dir, 'server');
      await mkdir(server);
      await chmod(server, 0o755);
      // Only the disposable server's files are mounted. Different container
      // UIDs need to read them, but the parent directory remains private.
      const serverPem = await readFile(files.serverCertFile);
      const serverKey = await readFile(files.serverKeyFile);
      // The server trusts both issuing roots, but never receives the intermediate
      // on disk. For the second identity it must come from the client handshake.
      for (const [name, data] of Object.entries({ 'ca.pem': await readFile(files.trustFile), 'server.pem': serverPem,
        'server.key': serverKey, 'combined.pem': Buffer.concat([serverPem, serverKey]) })) {
        await writeFile(join(server, name), data);
        await chmod(join(server, name), 0o644);
      }
      const sshSecret = join(dir, 'ssh-password');
      await writeFile(sshSecret, 'fixture-ssh-password', { mode: 0o600 });
      await writeFile(join(dir, 'rs.key'), Buffer.from(randomUUID()).toString('base64'), { mode: 0o400 });

      const launch = async (engine: Engine) => {
        const port = engine === 'redis' ? 6379 : engine === 'mongodb' ? 27017 : 3306;
        const args = engine === 'mongodb' ? [
          '--user', '0:0', '--entrypoint', 'mongod', '-v', join(dir, 'rs.key') + ':/rs.key:ro', 'mongo:7.0.31',
          '--bind_ip_all', '--replSet', 'rs0', '--keyFile', '/rs.key', '--tlsMode=requireTLS',
          '--tlsCertificateKeyFile=/tls/combined.pem', '--tlsCAFile=/tls/ca.pem',
        ] : engine === 'redis' ? [
          'redis:7.4.7', 'redis-server', '--port', '0', '--tls-port', '6379', '--tls-auth-clients', 'yes',
          '--tls-cert-file', '/tls/server.pem', '--tls-key-file', '/tls/server.key', '--tls-ca-cert-file', '/tls/ca.pem',
          '--requirepass', password, '--save', '', '--appendonly', 'no',
        ] : [
          '-e', (engine === 'mysql' ? 'MYSQL' : 'MARIADB') + '_ROOT_PASSWORD=' + password,
          engine === 'mysql' ? 'mysql:8.4.8' : process.env.DB_MCP_MARIADB_TEST_IMAGE ?? 'mariadb:11.4.14',
          '--ssl-ca=/tls/ca.pem', '--ssl-cert=/tls/server.pem', '--ssl-key=/tls/server.key',
        ];
        const id = await docker('run', '-d', '--name', 'db-mcp-mtls-' + engine + '-' + randomUUID().slice(0, 8),
          '--label', 'db-mcp.isolated-test=true', '-p', '127.0.0.1::' + port, '-v', server + ':/tls:ro', ...args);
        return { id, port };
      };

      const seed = async (engine: Engine, container: string, port: number) => {
        const host = 'localhost', username = 'writer';
        if (engine === 'mongodb') {
          const shell = (code: string) => docker('exec', container, 'mongosh', '--quiet', '--tls',
            '--tlsCertificateKeyFile', '/tls/combined.pem', '--tlsCAFile', '/tls/ca.pem', '--eval', code);
          await ready(() => shell('db.adminCommand({ping:1})'));
          await shell('rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})');
          await ready(async () => assert.equal(await shell('db.hello().isWritablePrimary'), 'true'));
          const pwd = JSON.stringify(password);
          await shell('db.getSiblingDB("admin").createUser({user:"test_admin",pwd:' + pwd + ',roles:["root"]})');
          await shell('db.getSiblingDB("admin").auth("test_admin",' + pwd + '); ' +
            'db.getSiblingDB("test").createCollection("items"); ' +
            'db.getSiblingDB("test").createUser({user:"writer",pwd:' + pwd + ',roles:["readWrite"]})');
          return { database: 'test', connectionString: 'mongodb://writer:' + password + '@localhost:' + port +
            '/test?authSource=test&replicaSet=rs0' };
        }
        if (engine === 'redis') {
          const client = createClient({ password, socket: { host, port, ...ssl, tls: true, reconnectStrategy: false, connectTimeout: 1000 } });
          client.on('error', () => {});
          try {
            await ready(() => client.connect());
            await client.sendCommand(['ACL', 'SETUSER', username, 'on', '>' + password, '~test:*', '-@all', '+ping',
              '+info|server', '+type', '+strlen', '+getrange', '+get', '+pttl', '+eval', '+set']);
          } finally { if (client.isOpen) await client.disconnect(); }
          return { host, port, username, password };
        }
        const admin = await ready(() => mysql.createConnection({ host, port, user: 'root', password,
          ssl: { ...ssl, verifyIdentity: true, rejectUnauthorized: true }, connectTimeout: 1000 }));
        try {
          await admin.query('CREATE DATABASE test');
          await admin.query('USE test');
          await admin.query('CREATE TABLE items (id INT PRIMARY KEY, version INT NOT NULL, name VARCHAR(32)) ENGINE=InnoDB');
          await admin.query("CREATE USER 'writer'@'%' IDENTIFIED BY ? REQUIRE X509", [password]);
          await admin.query("GRANT SELECT, INSERT ON test.items TO 'writer'@'%'");
          const guard = (await readFile('docs/mysql-write-guard.sql', 'utf8')).replace(/^DELIMITER.*$/gm, '').replace('END//', 'END');
          await admin.query(guard);
          await admin.query("GRANT EXECUTE ON PROCEDURE test.mcp_write_metadata TO 'writer'@'%'");
        } finally { await admin.end(); }
        return { host, port, username, password, database: 'test' };
      };

      for (const engine of engines) await t.test(engine + ' verifies shared and independent CAs on direct reads and SSH commits', async t => {
        const container = await launch(engine);
        let ssh: Awaited<ReturnType<typeof sshFixture>> | undefined;
        let operations: Operations | undefined;
        try {
          const port = Number((await docker('port', container.id, String(container.port))).split(':').at(-1));
          assert.ok(Number.isInteger(port) && port > 0);
          const endpoint = await seed(engine, container.id, port);
          ssh = await sshFixture({ port });
          const tls = { mode: 'verify_identity', caFile, certFile, keyRef: 'file:' + keyFile };
          const independent = { ...tls, certFile: files.chainFile, keyRef: 'file:' + files.chainKeyFile };
          const tunnel = { ssh: { ...ssh.config, auth: { method: 'password', passwordRef: 'file:' + sshSecret } },
            writes: { actions: ['insert'] } };
          // The test SSH server always forwards to the same loopback database.
          // Its certificate covers localhost and 127.0.0.1, but not this target.
          const wrongHost = endpoint.connectionString ?
            { connectionString: endpoint.connectionString.replace('@localhost:', '@wrong.invalid:') } : { host: 'wrong.invalid' };
          const base = { engine, ...endpoint, tls, budgets: { maxConnections: 1, connectTimeoutMs: 5000 } };
          const directory = join(dir, engine);
          await mkdir(directory, { mode: 0o700 });
          const config = parseV2Config({ version: 4, instance: { name: engine, environment: 'test', journal: { directory } }, sources: [
            { ...base, id: 'direct' },
            { ...base, id: 'missing', tls: { mode: 'verify_identity', caFile } },
            { ...base, id: 'tunnel', ...tunnel },
            { ...base, id: 'chain_direct', tls: independent },
            { ...base, id: 'chain_tunnel', tls: independent, ...tunnel },
            { ...base, id: 'wrong_ca', tls: { ...independent, caFile: files.clientCaFile } },
            { ...base, id: 'wrong_host', tls: independent, ...wrongHost, ssh: tunnel.ssh },
            { ...base, id: 'untrusted_client', tls: { ...tls, certFile: files.alternateCertFile } },
          ] });
          await t.test('concurrent ping, idle reload and reconnect', () => verifyIdlePing(base));
          const registry = new SourceRegistry(config, createAdapterFactory());
          operations = new Operations(registry, await OperationJournal.open(config.instance.journal!, engine));
          const dispatcher = new Dispatcher(registry, undefined, operations);
          const call = async (tool: string, input: object) => {
            const result = await dispatcher.call(tool, input, undefined, async () => 'accept');
            const text = result.content[0].text;
            assert.ok(!text.includes(password) && !text.includes(dir) && !text.includes('PRIVATE KEY'));
            return JSON.parse(text);
          };
          const sources = (await call('list_sources', {})).sources;
          assert.equal(sources.length, config.sources.length);
          assert.ok(sources.every((item: { status: string }) => item.status === 'disconnected'));
          assert.equal(ssh.authAttempts(), 0);
          if (engine === 'redis') {
            const fixture = ssh;
            await t.test('idle Redis closes the SSH session and the next ping reconnects over mutual TLS', async () => {
              const single = parseV2Config({ version: 4, instance: { name: 'idle', environment: 'test' }, sources: [
                { ...base, id: 'idle', ssh: tunnel.ssh, access: { allowedTools: ['ping'] },
                  budgets: { ...base.budgets, idleTimeoutMs: 250 } },
              ] });
              const target = new SourceRegistry(single, createAdapterFactory());
              const app = new Dispatcher(target);
              const probe = async () => {
                const result = await app.call('ping', { sourceId: 'idle' });
                assert.deepEqual(JSON.parse(result.content[0].text).rows, [{ ok: true }]);
                assert.equal(fixture.activeConnections(), 1);
              };
              try {
                const denied = await app.call('redis_type', { sourceId: 'idle', key: 'test:mutual:1' });
                assert.equal(JSON.parse(denied.content[0].text).error.code, 'SCOPE_DENIED');
                assert.equal(fixture.authAttempts(), 0);
                await probe();
                const previous = target.get('idle').connection!;
                const attempts = fixture.authAttempts();
                const deadline = Date.now() + 5000;
                while ((fixture.activeConnections() || target.connectionStatus().reserved) && Date.now() < deadline) await pause(25);
                assert.equal(fixture.activeConnections(), 0);
                assert.equal(target.connectionStatus().reserved, 0);
                assert.equal(previous.signal.aborted, true);
                assert.equal(target.get('idle').status, 'disconnected');
                assert.equal(fixture.authAttempts(), attempts);
                await probe();
                assert.ok(fixture.authAttempts() > attempts);
                assert.notEqual(target.get('idle').connection, previous);
              } finally { await target.close(); }
            });
          }
          const read = (sourceId: string, id = 1) => engine === 'redis' ? call('redis_get', { sourceId, key: 'test:mutual:' + id }) :
            engine === 'mongodb' ? call('mongodb_find_one', { sourceId, collection: 'items', filter: { _id: String(id) }, fields: ['name'] }) :
              call('select_rows', { sourceId, table: 'items', where: { id }, columns: ['name'] });
          assert.deepEqual((await call('ping', { sourceId: 'direct' })).rows, [{ ok: true }]);
          const first = await read('direct');
          assert.ok(first.rows, JSON.stringify(first.error));
          assert.deepEqual((await call('ping', { sourceId: 'direct' })).rows, [{ ok: true }]);
          // Same key and server CA. The other environment's client certificate
          // must pass offline validation so this exercises the server's policy.
          const alternate = config.sources.find(source => source.id === 'untrusted_client')!;
          await (await createReadAdapter(alternate, config)).close();
          const untrusted = await read('untrusted_client');
          if (engine === 'mongodb' && untrusted.error?.code === 'SOURCE_UNAVAILABLE') {
            const log = await docker('logs', '--tail', '128', container.id);
            assert.ok(/SSL peer certificate validation failed: unable to verify the first certificate/i.test(log),
              'Expected mongod to reject the client certificate signed by an untrusted CA');
          } else {
            assert.equal(untrusted.error?.code, 'DATABASE_TLS_INVALID');
          }
          assert.equal((await read('wrong_ca')).error?.code, 'DATABASE_TLS_INVALID');
          assert.equal((await read('wrong_host')).error?.code, 'DATABASE_TLS_INVALID');
          assert.ok(ssh.targets.some(target => target.destIP === 'wrong.invalid' && target.destPort === port));
          assert.deepEqual((await read('chain_direct')).rows, first.rows);
          const denied = await read('missing');
          if (engine === 'mongodb' && denied.error?.code === 'SOURCE_UNAVAILABLE') {
            // MongoDB can close the socket without sending a TLS alert. Only
            // count this as a rejection if mongod records the missing certificate.
            const log = await docker('logs', '--tail', '128', container.id);
            assert.ok(/no SSL certificate provided by peer/i.test(log), 'Expected mongod to reject a missing certificate');
          } else {
            assert.equal(denied.error?.code, engine === 'mysql' || engine === 'mariadb' ?
              'DATABASE_AUTH_FAILED' : 'DATABASE_TLS_INVALID');
          }
          for (const [id, sourceId, direct] of [[1, 'tunnel', 'direct'], [2, 'chain_tunnel', 'chain_direct']] as const) {
            const values = { name: 'success-' + id };
            const before = ssh.targets.length;
            const preview = engine === 'redis' ?
              await call('redis_prepare_write', { sourceId, action: 'create', key: 'test:mutual:' + id, value: values.name, ttl: { mode: 'clear' } }) :
              engine === 'mongodb' ?
                await call('mongodb_prepare_write', { sourceId, action: 'insert', collection: 'items', key: { _id: String(id) }, values }) :
                await call('mysql_prepare_write', { sourceId, action: 'insert', table: 'items', key: { id }, values });
            assert.ok(preview.operationId, JSON.stringify(preview.error));
            const committed = await call('commit_write', { sourceId, operationId: preview.operationId });
            assert.equal(committed.state, 'success', JSON.stringify(committed));
            assert.equal(committed.directAffected, 1);
            assert.ok(ssh.targets.slice(before).some(target => target.destPort === port));
            for (const source of [direct, sourceId]) {
              const result = await read(source, id);
              if (engine === 'redis') assert.equal(result.rows[0].value, Buffer.from(values.name).toString('base64'));
              else assert.deepEqual(result.rows, [values]);
            }
          }
        } finally {
          try { await operations?.stop(); }
          finally {
            try { await ssh?.close(); }
            finally { await docker('rm', '-fv', container.id); }
          }
        }
      });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
