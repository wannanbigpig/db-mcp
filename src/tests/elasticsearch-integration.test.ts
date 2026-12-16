import assert from 'node:assert/strict';
import { verifyIdlePing } from './helpers/idle-ping.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { parseV2Config } from '../config/v2.js';
import { createReadAdapter } from '../runtime/adapters.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { OperationJournal } from '../runtime/journal.js';
import { Operations, type RequestApproval } from '../runtime/operations.js';
import { SourceRegistry } from '../runtime/sources.js';
import { sourceSelectionCapabilities } from './helpers/source-selection.js';
import { createMutualTlsFixture, createTlsFixture } from './helpers/tls.js';
import { sshFixture } from './helpers/ssh.js';

const exec = promisify(execFile);
const image = process.env.DB_MCP_ELASTICSEARCH_TEST_IMAGE ?? 'docker.elastic.co/elasticsearch/elasticsearch:8.17.4';

for (const mutual of [false, true]) test('isolated Elasticsearch: ' + (mutual ? 'mTLS' : 'TLS') +
  '/SSH, scoped search, metadata and native single-document conditional writes',
  { skip: process.env.DB_MCP_DOCKER_TESTS !== '1', timeout: 240_000 }, async () => {
    const name = 'db-mcp-test-elasticsearch-' + randomUUID().slice(0, 8);
    const password = 'fixture_' + randomUUID();
    const directory = await mkdtemp(join(tmpdir(), 'db-mcp-test-elasticsearch-'));
    const docker = async (...args: string[]) => {
      try { return (await exec('docker', args, { timeout: 120_000 })).stdout.trim(); }
      catch (error) {
        throw new Error('Elasticsearch ' + args[0] + ' ' + String((error as { stderr?: string }).stderr).replaceAll(password, '[hidden]'));
      }
    };
    const client = new Client({ name, version: '1' }, { capabilities: sourceSelectionCapabilities });
    let ssh: Awaited<ReturnType<typeof sshFixture>> | undefined;
    let operations: Operations | undefined;
    let container: string | undefined;
    let proxy: ReturnType<typeof createServer> | undefined;
    try {
      const certs = join(directory, 'tls');
      const pki = join(directory, 'identity');
      const separate = mutual ? await createMutualTlsFixture(pki) : undefined;
      const { caFile, certFile, keyFile, serverCertFile, serverKeyFile } = separate ?? await createTlsFixture(pki);
      await mkdir(certs);
      await chmod(certs, 0o755);
      // Elasticsearch gets only the two public roots, never the client intermediate.
      for (const [from, to] of [[serverCertFile, 'fixture.pem'], [serverKeyFile, 'fixture.key'], [separate?.trustFile ?? caFile, 'ca.pem']]) {
        const target = join(certs, to);
        await copyFile(from, target);
        await chmod(target, 0o644);
      }
      const ca = await readFile(caFile);
      const identity = mutual ? { cert: await readFile(certFile), key: await readFile(keyFile) } : {};
      const refs = mutual ? { certFile, keyRef: 'file:' + keyFile } : {};
      container = await docker('run', '--rm', '-d', '--name', name, '--label', 'db-mcp.isolated-test=true', '-p', '127.0.0.1::9200',
        '-v', certs + ':/usr/share/elasticsearch/config/tls:ro',
        '-e', 'discovery.type=single-node', '-e', 'xpack.security.enabled=true', '-e', 'xpack.security.http.ssl.enabled=true',
        '-e', 'xpack.security.http.ssl.key=tls/fixture.key', '-e', 'xpack.security.http.ssl.certificate=tls/fixture.pem',
        ...(mutual ? ['-e', 'xpack.security.http.ssl.client_authentication=required',
          '-e', 'xpack.security.http.ssl.certificate_authorities=tls/ca.pem'] : []),
        '-e', 'xpack.ml.enabled=false', '-e', 'ingest.geoip.downloader.enabled=false',
        '-e', 'ES_JAVA_OPTS=-Xms384m -Xmx384m -XX:ActiveProcessorCount=2', '-e', 'ELASTIC_PASSWORD=' + password, image);
      const port = Number((await docker('port', name, '9200')).split(':').at(-1));
      assert.ok(Number.isSafeInteger(port) && port > 0);
      const fixture = async (method: string, path: string, body?: object | string) => {
        await new Promise<void>((resolve, reject) => {
          const req = request({ host: '127.0.0.1', port, method, path, ca, ...identity, signal: AbortSignal.timeout(10_000),
            headers: { Authorization: 'Basic ' + Buffer.from('elastic:' + password).toString('base64'), 'Content-Type': 'application/json' },
          }, response => {
            response.once('error', reject);
            response.once('end', () => response.statusCode! >= 200 && response.statusCode! < 300
              ? resolve() : reject(new Error(path + ' failed: HTTP ' + response.statusCode)));
            response.resume();
          });
          req.once('error', reject);
          req.end(typeof body === 'string' ? body : JSON.stringify(body));
        });
      };
      const deadline = Date.now() + 100_000;
      for (;;) {
        try { await fixture('GET', '/_security/_authenticate'); break; }
        catch (error) {
          if (Date.now() >= deadline || await docker('inspect', '-f', '{{.State.Running}}', name) !== 'true') throw error;
          await sleep(500);
        }
      }
      const keyword = { type: 'keyword' };
      const mappings = { properties: {
        title: { type: 'text', fields: { exact: keyword } }, tag: keyword, amount: { type: 'long' }, secret: keyword,
        profile: { properties: { name: keyword, secret: keyword } },
      } };
      const settings = { number_of_shards: 1, number_of_replicas: 0 };
      await fixture('PUT', '/reports', { settings, mappings, aliases: { alias: {} } });
      await fixture('PUT', '/logs', { settings, mappings });
      await fixture('PUT', '/private', { settings, mappings });
      await fixture('PUT', '/reports/_doc/one?refresh=true',
        '{"title":"blue sky","tag":"first","amount":9007199254740993,"secret":"private","profile":{"name":"demo","secret":"hidden"}}');
      await fixture('PUT', '/reports/_doc/two?refresh=true', { title: 'blue lake', tag: 'second', amount: 2 });
      await fixture('PUT', '/logs/_doc/large?refresh=true', { title: 'x'.repeat(300) });
      for (const [user, privileges] of [
        ['fixture_reader', ['read', 'view_index_metadata']],
        ['fixture_writer', ['read', 'view_index_metadata', 'index', 'delete']],
      ] as const) {
        await fixture('PUT', '/_security/role/' + user, {
          cluster: user === 'fixture_writer' ? ['monitor'] : [], indices: [{ names: ['reports', 'logs', 'alias'], privileges }],
        });
        await fixture('PUT', '/_security/user/' + user, { password, roles: [user] });
      }

      const source = { engine: 'elasticsearch', host: '127.0.0.1', port, username: 'fixture_reader', password,
        tls: { mode: 'verify_identity', caFile, ...refs }, budgets: { maxConnections: 1, maxRows: 8, queryTimeoutMs: 8000 } };
      const chain = separate && { mode: 'verify_identity', caFile, certFile: separate.chainFile, keyRef: 'file:' + separate.chainKeyFile };
      await verifyIdlePing(source);
      const access = { indices: ['reports'], fields: { reports: ['title', 'amount', 'tag', 'profile.name'] } };
      const writes = { actions: ['insert', 'update', 'delete'], excludeIndices: ['logs'] };
      // Simulate a lost acknowledgement only after the actual ES response has arrived.
      let dropped = 0;
      const bridge = createServer((input, output) => {
        const upstream = request({ host: '127.0.0.1', port, ca, ...identity, path: input.url, method: input.method, headers: input.headers }, response => {
          if (input.method === 'PUT' && response.statusCode === 201) {
            dropped++;
            response.resume();
            output.destroy();
            return;
          }
          output.writeHead(response.statusCode!, response.headers);
          response.pipe(output);
        });
        upstream.once('error', () => output.destroy());
        input.pipe(upstream);
      });
      proxy = bridge;
      await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve));
      const address = bridge.address();
      assert.ok(address && typeof address === 'object');
      const config = parseV2Config({ version: 4, instance: { name, environment: 'test', journal: { directory } }, sources: [
        { ...source, id: 'scoped', access },
        { ...source, id: 'native', access: { rawQuery: true }, masking: { fields: ['profile.name'] } },
        { ...source, id: 'masked', masking: { fields: ['profile.name'] }, schemaCache: { ttlMs: 60000 },
          healthCheckIntervalMs: 2000, access: { indices: ['reports'], fields: { reports: ['tag', 'secret', 'profile.name', 'profile.secret'] } } },
        ...(chain ? [{ ...source, id: 'separate', access, tls: chain }] : []),
        ...(separate ? [{ ...source, id: 'other_client', access, tls: { ...source.tls, certFile: separate.alternateCertFile } }] : []),
        { ...source, id: 'reader', writes },
        { ...source, id: 'writer', username: 'fixture_writer', writes },
        { ...source, id: 'invalid', password: 'not-valid-' + randomUUID() },
        { ...source, id: 'untrusted', tls: { mode: 'verify_identity', ...refs } },
        { ...source, id: 'no_cert', tls: { mode: 'verify_identity', caFile } },
        { ...source, id: 'small', budgets: { ...source.budgets, maxItemBytes: 256 } },
        { ...source, id: 'lost', username: 'fixture_writer', writes, port: address.port, tls: { mode: 'disabled' } },
      ] });
      const registry = new SourceRegistry(config, createReadAdapter);
      operations = new Operations(registry, await OperationJournal.open(config.instance.journal!, name));
      const dispatcher = new Dispatcher(registry, undefined, operations);
      const call = async (tool: string, args: object, sourceId = 'scoped', approval?: RequestApproval) =>
        JSON.parse((await dispatcher.call(tool, { sourceId, ...args }, undefined, approval)).content[0].text);
      assert.equal(registry.connectionStatus().reserved, 0);
      assert.equal((await call('es_search', { index: 'logs' })).error.code, 'SCOPE_DENIED');
      assert.equal((await call('es_cluster_health', {})).error.code, 'SCOPE_DENIED');
      assert.equal(registry.connectionStatus().reserved, 0);
      assert.deepEqual((await call('ping', {})).rows, [{ ok: true }]);
      assert.deepEqual((await call('list_indexes', {})).rows, [{ name: 'reports' }]);
      assert.deepEqual((await call('ping', {})).rows, [{ ok: true }]);
      const approved: RequestApproval = async () => 'accept';
      const sql = await call('es_select_raw_sql', { index: 'reports',
        sql: 'SELECT tag, amount FROM reports WHERE tag = ? LIMIT 10', params: ['second'] }, 'native', approved);
      assert.deepEqual(sql.rows, [{ tag: 'second', amount: 2 }], JSON.stringify(sql.error));
      const dsl = await call('es_query_dsl', { index: 'reports', fields: ['profile.name'],
        query: { bool: { filter: [{ term: { tag: 'first' } }] } } }, 'native', approved);
      assert.deepEqual(dsl.rows?.[0]._source, { profile: { name: '[REDACTED]' } }, JSON.stringify(dsl.error));
      const terms = await call('es_query_dsl', { index: 'reports', fields: ['tag'], query: { terms: { tag: ['first', 'second'] } },
        orderBy: [{ field: 'amount', direction: 'asc' }] }, 'native', approved);
      assert.deepEqual(terms.rows?.map((row: { _source: { tag: string } }) => row._source.tag), ['second', 'first'], JSON.stringify(terms.error));
      assert.equal((await call('es_query_dsl', { index: 'alias', query: { match_all: {} } }, 'native', approved)).error.code, 'SCOPE_DENIED');
      const first = await call('list_indexes', { limit: 1 }, 'reader');
      assert.deepEqual(first.rows, [{ name: 'logs' }]);
      assert.ok(first.nextCursor);
      assert.deepEqual((await call('list_indexes', { cursor: first.nextCursor }, 'reader')).rows, [{ name: 'reports' }]);
      assert.equal((await call('es_search', { index: 'alias' }, 'reader')).error.code, 'SCOPE_DENIED');
      const hiddenIndex = await call('es_search', { index: 'private' }, 'reader');
      assert.equal(hiddenIndex.error.details?.reason, 'query_rejected', JSON.stringify(hiddenIndex.error));
      const healthDenied = await call('es_cluster_health', {}, 'reader');
      assert.equal(healthDenied.error.details?.reason, 'query_rejected', JSON.stringify(healthDenied.error));
      assert.ok((await call('es_cluster_health', {}, 'writer')).rows[0].number_of_nodes);
      if (separate) {
        // A valid key pair for a different environment loads offline, but its issuer is not trusted by this server.
        const otherClient = config.sources.find(item => item.id === 'other_client');
        assert.ok(otherClient);
        const offline = await createReadAdapter(otherClient, config);
        await offline.close();
        for (const id of ['no_cert', 'other_client']) {
          const result = await call('list_indexes', {}, id);
          assert.equal(result.error?.code, 'DATABASE_TLS_INVALID', id);
        }
        assert.deepEqual((await call('list_indexes', {})).rows, [{ name: 'reports' }]);
      }
      assert.equal((await call('list_indexes', {}, 'invalid')).error.code, 'DATABASE_AUTH_FAILED');
      assert.equal((await call('list_indexes', {}, 'untrusted')).error.code, 'DATABASE_TLS_INVALID');
      assert.equal((await call('es_get_document', { index: 'logs', id: 'large' }, 'small')).reason, 'item_bytes');
      const index = 'reports';
      const meta = await call('es_describe_index', { index, limit: 1 });
      assert.equal(meta.rows[0].kind, 'index');
      assert.ok(meta.nextCursor);
      const rest = await call('es_describe_index', { index, cursor: meta.nextCursor });
      assert.deepEqual(rest.rows.map((row: { name: string }) => row.name), ['amount', 'profile.name', 'tag', 'title', 'title.exact']);
      const condition = { index, match: { field: 'title', text: 'blue' } };
      const search = await call('es_search', { ...condition, orderBy: [{ field: 'amount', direction: 'desc' }] });
      assert.equal(search.rows.length, 2);
      const one = search.rows[0];
      assert.equal(one._id, 'one');
      assert.deepEqual(one._source, { title: 'blue sky', tag: 'first', amount: '9007199254740993', profile: { name: 'demo' } });
      assert.deepEqual((await call('es_get_document', { index, id: 'one' })).rows, [one]);
      if (chain) assert.deepEqual((await call('es_get_document', { index, id: 'one' }, 'separate')).rows, [one]);
      assert.deepEqual((await call('es_get_document', { index, id: 'missing' })).rows, []);
      assert.deepEqual((await call('es_count', { ...condition, filter: { tag: 'first' } })).rows, [{ count: 1 }]);
      assert.deepEqual((await call('es_count', { ...condition, range: { field: 'amount', gte: 2, lt: 4 } })).rows, [{ count: 1 }]);
      assert.deepEqual((await call('es_count', { index, filter: { 'profile.name': null } })).rows, [{ count: 1 }]);
      assert.deepEqual((await call('es_aggregate', { ...condition, field: 'tag' })).rows.map((row: { key: string }) => row.key), ['first', 'second']);

      const metadata = () => call('es_describe_index', { index }, 'masked');
      const [page, concurrent] = await Promise.all([metadata(), metadata()]);
      assert.equal(page.rows[0].kind, 'index');
      assert.deepEqual(concurrent, page);
      assert.deepEqual(await metadata(), page);
      const maskedSource = { tag: 'first', secret: '[REDACTED]', profile: { name: '[REDACTED]', secret: '[REDACTED]' } };
      assert.deepEqual((await call('es_get_document', { index, id: 'one' }, 'masked')).rows[0]._source, maskedSource);
      assert.deepEqual((await call('es_search', { index, filter: { tag: 'first' } }, 'masked')).rows[0]._source, maskedSource);
      assert.equal((await call('es_aggregate', { index, field: 'secret' }, 'masked')).rows[0].key, '[REDACTED]');
      assert.equal((await call('es_search', { index, fields: ['title'] }, 'masked')).error.code, 'SCOPE_DENIED');
      assert.deepEqual((await call('ping', {}, 'masked')).rows, [{ ok: true }]);

      const prepare = (args: object, sourceId = 'writer') => call('es_prepare_write', { index, ...args }, sourceId);
      const commit = (operationId: string, approval: RequestApproval = async () => 'accept', sourceId = 'writer') =>
        call('commit_write', { operationId }, sourceId, approval);
      const get = async (id: string) => (await call('es_get_document', { index, id }, 'writer')).rows[0];
      const cas = (row: typeof one) => ({ ifSeqNo: row._seq_no, ifPrimaryTerm: row._primary_term });
      const batchIds = ['batch-a', 'batch-b'];
      for (const action of ['insert', 'update', 'delete']) {
        const items = await Promise.all(batchIds.map(async id => ({
          action, id, ...(action === 'insert' ? {} : cas(await get(id))),
          ...(action === 'delete' ? {} : { values: { title: action } }),
        })));
        const batch = await prepare({ items });
        assert.equal(batch.directTargets, 2, JSON.stringify(batch));
        const result = await commit(batch.operationId);
        assert.equal(result.directAffected, 2, JSON.stringify(result));
        assert.deepEqual(await commit(batch.operationId), result);
        for (const id of batchIds) assert.equal((await get(id))?._source.title, action === 'delete' ? undefined : action);
        if (action === 'insert') {
          const deletes = await Promise.all(batchIds.map(async id => ({ id, action: 'delete', ...cas(await get(id)) })));
          const stale = await prepare({ items: deletes });
          assert.equal((await commit((await prepare(deletes[1])).operationId)).effect, 'deleted');
          assert.equal((await commit((await prepare(items[1])).operationId)).effect, 'inserted');
          const partial = await commit(stale.operationId);
          assert.deepEqual([partial.state, partial.code, partial.completed, partial.directAffected], ['failed', 'VERSION_CONFLICT', 1, 1]);
          assert.deepEqual(await commit(stale.operationId), partial);
          assert.equal((await commit((await prepare(items[0])).operationId)).effect, 'inserted');
        }
      }
      const id = 'unique-样例';
      const insert = { action: 'insert', id, values: { title: 'next', amount: 3 } };
      assert.equal((await prepare({ ...insert, index: 'logs' })).error.code, 'SCOPE_DENIED');
      assert.equal((await prepare({ ...insert, values: { unregistered: 1 } })).error.code, 'SCHEMA_UNSAFE');
      const denied = await prepare(insert, 'reader');
      assert.equal((await commit(denied.operationId, async () => 'accept', 'reader')).code, 'WRITE_REJECTED');
      const declined = await prepare(insert);
      assert.equal((await commit(declined.operationId, async () => 'decline')).code, 'APPROVAL_DENIED');
      assert.equal(await get(id), undefined);
      const pending = await prepare(insert);
      const created = await commit(pending.operationId, async message => {
        assert.ok(message.includes('elasticsearch') && message.includes(index) && message.includes(id) && message.includes('next'));
        return 'accept';
      });
      assert.equal(created.effect, 'inserted');
      assert.deepEqual(await commit(pending.operationId), created);
      assert.deepEqual(await call('operation_status', { operationId: pending.operationId }, 'writer'), created);
      assert.equal((await prepare(insert)).error.code, 'VERSION_CONFLICT');
      const before = await get(id);
      assert.deepEqual(before._source, insert.values);
      const update = { action: 'update', id, ...cas(before), values: { amount: 4 } };
      const stale = await prepare(update);
      assert.equal((await commit((await prepare(update)).operationId)).effect, 'updated');
      assert.equal((await commit(stale.operationId)).code, 'VERSION_CONFLICT');
      const after = await get(id);
      assert.deepEqual(after._source, { title: 'next', amount: 4 });
      assert.equal((await commit((await prepare({ ...update, ...cas(after) })).operationId)).effect, 'no_change');
      const remove = { action: 'delete', id, ...cas(after) };
      const drift = await prepare(remove);
      await fixture('PUT', '/reports/_mapping', { properties: { added: keyword } });
      assert.equal((await commit(drift.operationId)).code, 'SCHEMA_CHANGED');
      assert.ok(await get(id));
      assert.equal((await commit((await prepare(remove)).operationId)).effect, 'deleted');
      assert.equal(await get(id), undefined);
      assert.equal((await prepare(remove)).error.code, 'TARGET_NOT_FOUND');
      const loss = await prepare({ ...insert, id: 'lost' }, 'lost');
      assert.equal((await commit(loss.operationId, async () => 'accept', 'lost')).state, 'unknown_outcome');
      assert.equal((await commit(loss.operationId, async () => 'accept', 'lost')).state, 'unknown_outcome');
      assert.equal(dropped, 1);
      assert.deepEqual((await get('lost'))._source, insert.values);
      assert.equal((await prepare(insert, 'lost')).error.code, 'WRITE_OUTCOME_UNKNOWN');

      ssh = await sshFixture({ port });
      const filename = join(directory, 'stdio.json');
      const journal = join(directory, 'stdio-journal');
      await mkdir(journal, { mode: 0o700 });
      const tunnel = { ...source, host: 'localhost', username: 'fixture_writer', password: undefined,
        passwordRef: 'env:DB_MCP_ES_PASSWORD', ssh: ssh.config, access };
      await writeFile(filename, JSON.stringify({ version: 4, instance: { name, environment: 'test', journal: { directory: journal } },
        sources: [
          { ...tunnel, id: 'via_ssh', writes },
          ...(chain ? [{ ...tunnel, id: 'via_chain', writes, tls: chain }] : []),
          { ...tunnel, id: 'wrong_host', host: 'wrong.example.invalid', tls: chain ?? source.tls },
        ],
      }), { mode: 0o600 });
      let confirmations = 0, selected = 'via_ssh';
      client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
        assert.equal(params.mode, 'form');
        if (params.mode === 'form' && Object.hasOwn(params.requestedSchema.properties, 'sourceId')) {
          return { action: 'accept', content: { sourceId: selected } };
        }
        assert.ok(params.message.includes(selected) && params.message.includes('next'));
        confirmations++;
        return { action: 'accept', content: { approved: true } };
      });
      const entry = fileURLToPath(new URL('../index.js', import.meta.url));
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--config', filename],
        env: { DB_MCP_ES_PASSWORD: password, DB_MCP_SSH_FIXTURE: 'fixture-ssh-password' }, stderr: 'pipe' }));
      const invoke = async (tool: string, args: Record<string, unknown>) => {
        if (typeof args.sourceId === 'string') selected = args.sourceId;
        const reply = await client.callTool({ name: tool, arguments: args });
        const text = (reply.content as Array<{ text: string }>)[0].text;
        assert.ok(!text.includes(password));
        return JSON.parse(text);
      };
      const via = { sourceId: 'via_ssh', index };
      assert.equal((await invoke('list_sources', {})).sources[0].status, 'disconnected');
      assert.equal((await invoke('es_search', { ...via, fields: ['secret'] })).error.code, 'SCOPE_DENIED');
      assert.equal(ssh.authAttempts(), 0);
      for (const sourceId of chain ? ['via_ssh', 'via_chain'] : ['via_ssh']) {
        const document = { ...insert, id: sourceId === 'via_ssh' ? id : 'chain' };
        const through = await invoke('es_prepare_write', { sourceId, index, ...document });
        assert.equal(through.state, 'prepared');
        assert.ok(ssh.authAttempts());
        const submitted = await invoke('commit_write', { sourceId, operationId: through.operationId });
        assert.equal(submitted.effect, 'inserted');
        assert.deepEqual((await invoke('es_get_document', { sourceId, index, id: document.id })).rows[0]._source, insert.values);
      }
      assert.equal(confirmations, chain ? 2 : 1);
      assert.ok(ssh.targets.some(target => target.destIP === 'localhost' && target.destPort === port));
      assert.equal((await invoke('list_indexes', { sourceId: 'wrong_host' })).error.code, 'DATABASE_TLS_INVALID');
      assert.equal(ssh.targets.at(-1)?.destIP, 'wrong.example.invalid');
    } finally {
      try { await Promise.all([operations?.stop(), client.close()]); }
      finally {
        proxy?.close();
        try { await ssh?.close(); }
        finally {
          try { if (container) await docker('rm', '-f', container); }
          finally { await rm(directory, { recursive: true, force: true }); }
        }
      }
    }
  });
