import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createClient } from 'redis';
import { parseV2Config } from '../config/v2.js';
import { createAdapterFactory } from '../runtime/adapters.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SourceRegistry } from '../runtime/sources.js';
import { sourceSelectionCapabilities } from './helpers/source-selection.js';
import { createMutualTlsFixture } from './helpers/tls.js';

const exec = promisify(execFile);

async function replace(file: string, value: string | Buffer) {
  await writeFile(file + '.tmp', value, { mode: 0o600 });
  await rename(file + '.tmp', file);
}

test('stdio reloads Redis grants, writers and mTLS files without replacing an unrelated live connection',
  { skip: process.env.DB_MCP_DOCKER_TESTS !== '1', timeout: 120_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'db-mcp-reload-'));
    const filename = join(dir, 'config.json'), directory = join(dir, 'journal');
    const password = randomUUID(), rotated = randomUUID();
    const docker = async (...args: string[]) => {
      try { return (await exec('docker', args, { timeout: 60_000 })).stdout.trim(); }
      catch (error) {
        throw new Error('Redis reload fixture ' + args[0] + ' failed: ' +
          String((error as { stderr?: string }).stderr).replaceAll(password, '[hidden]'));
      }
    };
    const client = new Client({ name: 'reload', version: '1' }, { capabilities: sourceSelectionCapabilities });
    let container: string | undefined;
    let admin: ReturnType<typeof createClient> | undefined;
    try {
      const pki = await createMutualTlsFixture(join(dir, 'pki'));
      const server = join(dir, 'server');
      await mkdir(directory, { mode: 0o700 });
      await mkdir(server);
      await chmod(server, 0o755);
      for (const [file, name] of [[pki.trustFile, 'ca.pem'], [pki.serverCertFile, 'server.pem'], [pki.serverKeyFile, 'server.key']]) {
        await writeFile(join(server, name), await readFile(file));
        await chmod(join(server, name), 0o644);
      }
      container = await docker('run', '--rm', '-d', '--label', 'db-mcp.isolated-test=true', '-p', '127.0.0.1::6379',
        '-v', server + ':/tls:ro', 'redis:7.4.7', 'redis-server', '--port', '0', '--tls-port', '6379', '--tls-auth-clients', 'yes',
        '--tls-cert-file', '/tls/server.pem', '--tls-key-file', '/tls/server.key', '--tls-ca-cert-file', '/tls/ca.pem',
        '--requirepass', password, '--save', '', '--appendonly', 'no');
      const host = '127.0.0.1', port = Number((await docker('port', container, '6379')).split(':').at(-1));
      assert.ok(Number.isInteger(port) && port > 0);
      admin = createClient({ password, socket: { host, port, tls: true, reconnectStrategy: false, connectTimeout: 1000,
        ca: await readFile(pki.caFile), cert: await readFile(pki.certFile), key: await readFile(pki.keyFile) } });
      admin.on('error', () => {});
      for (let i = 0; i < 60 && !admin.isReady; i++) {
        try { await admin.connect(); } catch { await pause(300); }
      }
      assert.ok(admin.isReady);
      await admin.sendCommand(['ACL', 'SETUSER', 'reader', 'on', '>' + password, '~tenant:*', '-@all', '+ping', '+type']);
      await admin.sendCommand(['ACL', 'SETUSER', 'writer', 'on', '>' + password, '~tenant:*', '-@all', '+ping',
        '+info|server', '+type', '+strlen', '+getrange', '+get', '+pttl', '+eval', '+set']);
      const seed = 'tenant:public:seed', key = 'tenant:private:new';
      await admin.set(seed, 'ready');
      const clientIds = async (user: string) => {
        const clients = await admin!.sendCommand(['CLIENT', 'LIST']) as string;
        return clients.split('\n').filter(line => line.includes(' user=' + user + ' ')).map(line => /^id=(\d+) /.exec(line)?.[1]);
      };
      const readerId = async () => {
        const ids = await clientIds('reader');
        assert.equal(ids.length, 1);
        assert.ok(ids[0]);
        return ids[0];
      };
      const connections = async () => /total_connections_received:(\d+)/.exec(await admin!.info('stats'))![1];
      const passFile = join(dir, 'password'), caFile = join(dir, 'ca.pem');
      const certFile = join(dir, 'client.pem'), keyFile = join(dir, 'client.key');
      await replace(passFile, password);
      await replace(caFile, await readFile(pki.caFile));
      await replace(certFile, await readFile(pki.certFile));
      await replace(keyFile, await readFile(pki.keyFile));
      const base = { engine: 'redis', host, port, databaseScope: 'default' };
      const tls = { mode: 'verify_identity', caFile: pki.caFile };
      const reader = { ...base, id: 'stable', username: 'reader', passwordRef: 'env:READER_PASSWORD',
        tls: { ...tls, certFile: pki.certFile, keyRef: 'file:' + pki.keyFile } };
      const source = { ...base, id: 'edit', username: 'writer', passwordRef: 'file:' + passFile,
        tls: { ...tls, caFile, certFile, keyRef: 'file:' + keyFile } };
      const writer = { ...source, access: { keyPrefixes: ['tenant:'] }, writes: { actions: ['insert'] } };
      const limited = { ...source, access: { keyPrefixes: ['tenant:public:'], allowedTools: ['redis_type'] } };

      await t.test('concurrent cold pings wait for execution capacity before opening mTLS connections, including after idle release', async t => {
        const ids = ['left', 'right'];
        const config = (idleTimeoutMs: number) => parseV2Config({
          version: 4, instance: { name: 'probes', environment: 'test', budgets: { maxConcurrent: 1, idleTimeoutMs } },
          sources: ids.map(id => ({ ...reader, id, passwordRef: 'file:' + passFile, budgets: { maxConcurrent: 1 } })),
        });
        const registry = new SourceRegistry(config(0), createAdapterFactory());
        t.after(() => registry.close());
        const app = new Dispatcher(registry);
        const batch = async () => {
          const before = Number(await connections());
          const { pending } = await registry.globalLimiter.run(async () => {
            const pending = Promise.all(ids.map(sourceId => app.call('ping', { sourceId })));
            for (let i = 0; i < 100 && registry.globalLimiter.snapshot().queued < 2; i++) await pause(10);
            assert.equal(registry.globalLimiter.snapshot().queued, 2);
            assert.equal(Number(await connections()), before);
            return { pending };
          });
          for (const reply of await pending) assert.deepEqual(JSON.parse(reply.content[0].text).rows, [{ ok: true }]);
          assert.equal(Number(await connections()), before + 2);
        };
        await batch();
        registry.replaceSources(config(10), new Set());
        for (let i = 0; i < 100 && registry.connectionStatus().reserved; i++) await pause(10);
        assert.equal(registry.connectionStatus().reserved, 0);
        await batch();
      });

      const save = (edit?: typeof writer | typeof limited,
        options: { extra?: typeof reader; keepJournal?: boolean; idleTimeoutMs?: number; readerIdleMs?: number;
          healthCheckIntervalMs?: number } = {}) => {
        const journal = options.keepJournal || (edit && 'writes' in edit) ? { directory } : undefined;
        return replace(filename, JSON.stringify({
          version: 4, instance: { name: 'reload', environment: 'test', journal, budgets: { idleTimeoutMs: options.idleTimeoutMs } },
          sources: [{ ...reader, healthCheckIntervalMs: options.healthCheckIntervalMs, budgets: { idleTimeoutMs: options.readerIdleMs } },
            ...(edit ? [{ ...edit, healthCheckIntervalMs: options.healthCheckIntervalMs }] : []), ...(options.extra ? [options.extra] : [])],
        }));
      };

      let selected = '', approvals = 0;
      let onApproval: (() => Promise<void>) | undefined;
      client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
        if (params.mode !== 'form') throw new Error('Expected a form');
        const choices = params.requestedSchema.properties.sourceId;
        if (choices) {
          assert.ok('enum' in choices && choices.enum.includes(selected));
          return { action: 'accept', content: { sourceId: selected } };
        }
        assert.ok(params.message.includes(key));
        approvals++;
        await onApproval?.();
        return { action: 'accept', content: { approved: true } };
      });
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        if (typeof args.sourceId === 'string') selected = args.sourceId;
        const reply = await client.callTool({ name, arguments: args });
        const text = (reply.content as Array<{ text: string }>)[0].text;
        assert.ok(!text.includes(password) && !text.includes(rotated) && !text.includes(dir));
        return JSON.parse(text);
      };
      const states = async () => {
        const list = await call('list_sources');
        assert.equal(list.configReloadError, undefined);
        return Object.fromEntries(list.sources.map((s: { id: string; status: string }) => [s.id, s.status]));
      };
      const hasCommit = async () => (await client.listTools()).tools.some(tool => tool.name === 'commit_write');
      const read = (sourceId: string) => call('redis_type', { sourceId, key: seed });
      const preview = async () => {
        const result = await call('redis_prepare_write', { sourceId: 'edit', key, action: 'create', value: 'written', ttl: { mode: 'clear' } });
        assert.equal(result.state, 'prepared', result.error?.code);
        return result.operationId as string;
      };
      const commit = (operationId: string) => call('commit_write', { sourceId: 'edit', operationId });

      await save();
      const initial = await connections();
      await client.connect(new StdioClientTransport({ command: process.execPath,
        args: [fileURLToPath(new URL('../index.js', import.meta.url)), '--config', filename],
        env: { READER_PASSWORD: password }, stderr: 'pipe' }));
      assert.equal(await hasCommit(), false);
      assert.deepEqual(await states(), { stable: 'disconnected' });
      assert.equal(await connections(), initial);
      assert.equal((await read('stable')).rows[0].type, 'string');
      const id = await readerId(), beforeAdd = await connections();
      // A ready source must still issue PING. Change only the live Redis grant.
      await admin.sendCommand(['ACL', 'SETUSER', 'reader', '-ping']);
      assert.equal((await call('ping', { sourceId: 'stable' })).error.code, 'DATABASE_AUTH_FAILED');
      await admin.sendCommand(['ACL', 'SETUSER', 'reader', '+ping']);
      assert.deepEqual((await call('ping', { sourceId: 'stable' })).rows, [{ ok: true }]);
      assert.equal(await readerId(), id);

      await save(writer);
      assert.equal(await hasCommit(), true);
      assert.equal((await call('server_runtime_status')).tier, 'read_write');
      const cold = { stable: 'ready', edit: 'disconnected' };
      assert.deepEqual(await states(), cold);
      assert.equal(await connections(), beforeAdd);
      assert.equal((await read('edit')).rows[0].type, 'string');

      // Only a referenced file changes. Existing authenticated Redis sessions can outlive a password change.
      await admin.sendCommand(['ACL', 'SETUSER', 'writer', 'resetpass', '>' + rotated]);
      await replace(passFile, rotated);
      assert.deepEqual(await states(), cold);
      assert.equal((await read('edit')).rows[0].type, 'string');
      await replace(caFile, await readFile(pki.trustFile));
      assert.deepEqual(await states(), cold);
      assert.equal((await read('edit')).rows[0].type, 'string');
      await replace(certFile, await readFile(pki.chainFile));
      assert.deepEqual(await states(), cold);
      assert.equal((await read('edit')).error.code, 'DATABASE_TLS_INVALID');
      await replace(keyFile, await readFile(pki.chainKeyFile));
      assert.deepEqual(await states(), cold);
      assert.equal((await read('edit')).rows[0].type, 'string');

      const revoked = await preview();
      await save(limited);
      assert.equal((await commit(revoked)).error.code, 'SCOPE_DENIED');
      assert.equal((await call('operation_status', { sourceId: 'edit', operationId: revoked })).error.code, 'SCOPE_DENIED');
      assert.equal(await hasCommit(), false);
      assert.equal((await call('server_runtime_status')).tier, 'read_only');
      assert.equal((await call('redis_get', { sourceId: 'edit', key: seed })).error.code, 'SCOPE_DENIED');
      assert.equal((await call('redis_type', { sourceId: 'edit', key })).error.code, 'SCOPE_DENIED');
      assert.deepEqual(await states(), cold);
      assert.equal((await read('edit')).rows[0].type, 'string');
      await save(writer);
      const expired = await commit(revoked);
      assert.equal(expired.state, 'not_started');
      assert.equal(expired.code, 'PREVIEW_EXPIRED');

      const removed = await preview();
      await save();
      assert.deepEqual(await states(), { stable: 'ready' });
      assert.equal((await commit(removed)).error.code, 'SCOPE_DENIED');
      assert.equal((await call('operation_status', { sourceId: 'edit', operationId: removed })).error.code, 'SCOPE_DENIED');
      await save(writer);
      assert.equal((await commit(removed)).code, 'PREVIEW_EXPIRED');
      assert.equal(approvals, 0);
      assert.equal(await admin.get(key), null);

      // Revoke the grant inside the form. No intervening tools/list or other request triggers a reload.
      const waiting = await preview();
      onApproval = () => save(limited, { keepJournal: true });
      const stopped = await commit(waiting);
      onApproval = undefined;
      assert.equal(approvals, 1);
      assert.equal(stopped.state, 'not_started');
      assert.equal(stopped.code, 'SCOPE_DENIED');
      assert.equal(await admin.get(key), null);
      assert.equal((await call('server_runtime_status')).tier, 'read_only');
      await save(writer);
      const next = await preview();
      // Editing a different source must leave this preview and its pinned connection intact.
      const extra = { ...reader, id: 'other', passwordRef: 'file:' + join(dir, 'not-deployed') };
      await save(writer, { extra });
      assert.deepEqual(await states(), { stable: 'ready', edit: 'ready', other: 'disconnected' });
      // Hot changes to the instance idle deadline and an override must preserve the
      // prepared plan, including when the operator spends longer approving it.
      const idleTimeoutMs = 100;
      const timers = { extra, idleTimeoutMs, readerIdleMs: 0, healthCheckIntervalMs: 25 };
      // Replace the previous PING with concurrent TYPE reads. Redis must then
      // observe a background PING on this same mTLS connection, without MCP I/O.
      for (const result of await Promise.all([read('stable'), read('stable')])) assert.equal(result.rows[0].type, 'string');
      await save(writer, timers);
      assert.deepEqual(await states(), { stable: 'ready', edit: 'ready', other: 'disconnected' });
      const probed = async () => (await admin!.sendCommand(['CLIENT', 'LIST']) as string)
        .split('\n').some(line => line.startsWith('id=' + id + ' ') && line.includes(' cmd=ping '));
      for (let attempt = 0; attempt < 100 && !await probed(); attempt++) await pause(30);
      assert.ok(await probed(), 'idle reader should receive a health check');
      await pause(idleTimeoutMs * 2);
      assert.deepEqual(await states(), { stable: 'ready', edit: 'ready', other: 'disconnected' });
      onApproval = async () => {
        await save(writer, { ...timers, healthCheckIntervalMs: 40 });
        await pause(idleTimeoutMs * 2);
      };
      const [first, duplicate] = await Promise.all([commit(next), commit(next)]);
      assert.equal(first.effect, 'inserted');
      assert.equal(duplicate.state, 'success');
      assert.equal((await commit(next)).state, 'success');
      assert.equal(approvals, 2);
      assert.equal(await admin.get(key), 'written');
      assert.equal(await readerId(), id);
      // Wait on the database side without issuing MCP calls. The MCP process
      // must release the idle connection even while its client is silent.
      const waitForClose = async (user: string) => {
        for (let attempt = 0; attempt < 100 && (await clientIds(user)).length; attempt++) await pause(30);
        assert.deepEqual(await clientIds(user), []);
      };
      await waitForClose('writer');
      assert.deepEqual(await states(), { stable: 'ready', edit: 'disconnected', other: 'disconnected' });
      assert.equal(await readerId(), id);
      await save(writer, { extra, idleTimeoutMs, healthCheckIntervalMs: 25 });
      await states();
      await waitForClose('reader');
      assert.equal((await call('server_runtime_status')).connections.reserved, 0);
      await save(writer);
      assert.deepEqual((await call('ping', { sourceId: 'stable' })).rows, [{ ok: true }]);
      assert.notEqual(await readerId(), id);
    } finally {
      try { await client.close(); }
      finally {
        try { if (admin?.isOpen) await admin.disconnect(); }
        finally {
          try { if (container) await docker('rm', '-f', container); }
          finally { await rm(dir, { recursive: true, force: true }); }
        }
      }
    }
  });
