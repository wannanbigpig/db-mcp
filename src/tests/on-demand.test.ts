import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixtureSourceSelection, sourceSelectionCapabilities } from './helpers/source-selection.js';
import { parseV2Config } from '../config/v2.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SafeError } from '../runtime/errors.js';
import { OperationJournal } from '../runtime/journal.js';
import { Operations } from '../runtime/operations.js';
import { SourceRegistry } from '../runtime/sources.js';

const instance = { name: 'on-demand', environment: 'test' };
const cache = (id: string) => ({
  id, engine: 'redis', host: '127.0.0.1', databaseScope: 'default', database: 0,
  passwordRef: 'env:FIXTURE_PASSWORD', tls: { mode: 'disabled' },
});
const parse = (result: Record<string, unknown>) => JSON.parse((result.content as [{ text: string }])[0].text);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('source discovery paginates beyond legacy count limits without opening connections', async () => {
  const config = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxSources: 1 } },
    sources: Array.from({ length: 55 }, (_, i) => ({ ...cache('cache' + i), purpose: '开发缓存 ' + i })) });
  assert.equal(config.instance.budgets.maxConnections, 8);
  const registry = new SourceRegistry(config, async () => assert.fail('discovery must not construct an adapter'));
  const dispatcher = new Dispatcher(registry);
  try {
    const missing = parse(await dispatcher.call('redis_type', { key: 'reports:today' })).error;
    assert.equal(missing.code, 'SOURCE_SELECTION_REQUIRED');
    assert.ok(missing.message.includes('cache0, cache1'));
    const first = parse(await dispatcher.call('list_sources', {}));
    assert.equal(first.sources.length, 50);
    assert.equal(first.sources[0].purpose, '开发缓存 0');
    assert.ok(first.nextCursor);
    assert.deepEqual(parse(await dispatcher.call('list_sources', { cursor: first.nextCursor })).sources
      .map((row: { id: string }) => row.id), ['cache50', 'cache51', 'cache52', 'cache53', 'cache54']);
    const extra = { ...config.sources[0], id: 'z'.repeat(64) };
    registry.addReadOnlySources([extra, { ...extra, id: 'y'.repeat(64) }]);
    const bounded = await dispatcher.call('select_source', {});
    assert.ok(parse(bounded).error.message.includes('完整列表请调用 list_sources'));
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 1024);
    assert.deepEqual(registry.connectionStatus(), { reserved: 0, queued: 0, maxConnections: 8 });
  } finally { await registry.close(); }
});

test('explicit targets skip the picker, remember the source and still enforce database scope', async t => {
  const registry = new SourceRegistry(parseV2Config({ version: 4, instance, sources: ['a', 'b'].map(cache) }),
    async source => ({ async connect() {}, async close() {}, async *read() { yield { source: source.id }; } }));
  t.after(() => registry.close());
  const api = new Dispatcher(registry);
  let prompts = 0;
  const call = async (tool: string, args = {}) => parse(await api.call(tool, args, undefined,
    async () => { prompts++; return 'decline'; }, async () => { prompts++; return 'a'; }));
  const parallel = await Promise.all(['a', 'b'].map(sourceId => call('select_source', { sourceId })));
  assert.deepEqual(parallel, [{ sourceId: 'a' }, { sourceId: 'b' }]);
  assert.equal(registry.connectionStatus().reserved, 0);
  assert.deepEqual((await call('redis_type', { sourceId: 'b', key: 'k' })).rows, [{ source: 'b' }]);
  assert.equal((await call('select_source', { sourceId: 'unknown' })).error.code, 'SCOPE_DENIED');
  assert.equal((await call('redis_type', { sourceId: 'a', database: 1, key: 'k' })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await call('list_sources')).selectedSourceId, 'b');
  assert.deepEqual((await call('redis_type', { sourceId: 'a', database: 0, key: 'k' })).rows, [{ source: 'a' }]);
  assert.equal((await call('list_sources')).selectedSourceId, 'a');
  assert.equal(prompts, 0);
});

test('queries share a cold connection and evict idle sources only after their adapters close', { timeout: 4000 }, async () => {
  const config = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConnections: 1 } },
    sources: ['a', 'b'].map(id => ({ ...cache(id), budgets: { queueTimeoutMs: 80 } })) });
  const connecting = deferred(), finishConnect = deferred(), reading = deferred(), finishRead = deferred();
  const closing = deferred(), finishClose = deferred();
  const events: string[] = [];
  const registry = new SourceRegistry(config, async ({ id }) => ({
    async connect() {
      events.push('connect:' + id);
      if (id === 'a') { connecting.resolve(); await finishConnect.promise; }
    },
    async *read() {
      if (id === 'a') { reading.resolve(); await finishRead.promise; }
      yield { id };
    },
    async close() {
      events.push('close:' + id);
      if (id === 'a') { closing.resolve(); await finishClose.promise; }
    },
  }));
  const dispatcher = new Dispatcher(registry);
  const read = async (sourceId: string) => parse(await dispatcher.call('redis_type', { sourceId, key: 'fixture' }));
  const requests: Promise<unknown>[] = [];
  try {
    assert.deepEqual(parse(await dispatcher.call('list_sources', {})).sources.map((row: { status: string }) => row.status),
      ['disconnected', 'disconnected']);
    assert.deepEqual(events, []);
    const first = read('a'); requests.push(first);
    await connecting.promise;
    const sameSource = read('a'); requests.push(sameSource);
    finishConnect.resolve(); await reading.promise;
    assert.equal((await read('b')).error.code, 'BUDGET_EXCEEDED');
    assert.deepEqual(events, ['connect:a']);
    finishRead.resolve();
    assert.deepEqual((await first).rows, [{ id: 'a' }]);
    assert.deepEqual((await sameSource).rows, [{ id: 'a' }]);
    const replacement = read('b'); requests.push(replacement);
    await closing.promise;
    assert.deepEqual(events, ['connect:a', 'close:a']);
    finishClose.resolve();
    assert.deepEqual((await replacement).rows, [{ id: 'b' }]);
    assert.deepEqual(events, ['connect:a', 'close:a', 'connect:b']);
  } finally {
    finishConnect.resolve(); finishRead.resolve(); finishClose.resolve();
    await Promise.allSettled(requests);
    await registry.close();
  }
});

test('smaller connections can use spare capacity without indefinitely overtaking a larger waiter', async () => {
  const mysql = (id: string, weight: number) => ({
    id, engine: 'mysql', host: '127.0.0.1', username: 'reader', database: 'fixture',
    passwordRef: 'env:UNUSED', tls: { mode: 'disabled' }, budgets: { maxConnections: weight, maxQueued: 1 },
  });
  const config = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConnections: 3, maxQueued: 1 } },
    sources: [mysql('busy', 2), mysql('large', 2), ...['s1', 's2', 's3', 's4'].map(id => mysql(id, 1))] });
  const registry = new SourceRegistry(config, async () => ({ async connect() {}, async close() {}, async *read() {} }));
  const acquire = (id: string) => registry.acquire(id, new AbortController().signal);
  const busy = await acquire('busy');
  const large = acquire('large');
  void large.catch(() => {});
  try {
    for (const id of ['s1', 's2', 's3']) {
      (await acquire(id)).release();
      // The idle source relinquishes its reservation before the next arrival.
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(registry.connectionStatus().queued, 1);
    await assert.rejects(acquire('s4'), { code: 'BUDGET_EXCEEDED' });
    busy.release();
    (await large).release();
    (await acquire('s4')).release();
  } finally { await registry.close(); }
});

test('adapter preparation times out while its reservation lasts through late cleanup', async () => {
  const config = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConnections: 1 } },
    sources: [{ ...cache('slow'), budgets: { connectTimeoutMs: 15 } }, cache('next')] });
  const preparing = deferred(), finishPreparation = deferred(), closing = deferred(), finishClose = deferred();
  const connected: string[] = [];
  const registry = new SourceRegistry(config, async ({ id }) => {
    if (id === 'slow') { preparing.resolve(); await finishPreparation.promise; }
    return {
      async connect() { connected.push(id); }, async *read() {},
      async close() { if (id === 'slow') { closing.resolve(); await finishClose.promise; } },
    };
  });
  const acquire = (id: string) => registry.acquire(id, new AbortController().signal);
  const slow = acquire('slow').then(() => 'connected', error => error.code);
  let guard: NodeJS.Timeout | undefined;
  try {
    await preparing.promise;
    const timeout = new Promise<string>(resolve => { guard = setTimeout(() => resolve('still_waiting'), 500); });
    assert.equal(await Promise.race([slow, timeout]), 'SOURCE_UNAVAILABLE');
    assert.equal(registry.connectionStatus().reserved, 1);
    const next = acquire('next');
    finishPreparation.resolve(); await closing.promise;
    assert.deepEqual(connected, []);
    assert.deepEqual(registry.connectionStatus(), { reserved: 1, queued: 1, maxConnections: 1 });
    finishClose.resolve(); (await next).release();
    assert.deepEqual(connected, ['next']);
  } finally {
    clearTimeout(guard); finishPreparation.resolve(); finishClose.resolve(); await registry.close();
  }
});

test('a cancelled cold request releases its reservation only after connection cleanup', { timeout: 4000 }, async () => {
  const config = parseV2Config({ version: 4, instance: { ...instance, budgets: { maxConnections: 1 } },
    sources: ['a', 'b'].map(cache) });
  const connecting = deferred(), finishConnect = deferred(), closing = deferred(), finishClose = deferred();
  const controller = new AbortController();
  const events: string[] = [];
  const registry = new SourceRegistry(config, async ({ id }) => ({
    async connect() {
      events.push('connect:' + id);
      if (id === 'a') { connecting.resolve(); await finishConnect.promise; }
    },
    async close() {
      events.push('close:' + id);
      if (id === 'a') { closing.resolve(); await finishClose.promise; }
    },
    async *read() {},
  }));
  const dispatcher = new Dispatcher(registry);
  const call = (id: string, signal?: AbortSignal) => dispatcher.call('redis_type', { sourceId: id, key: 'fixture' }, signal);
  const first = call('a', controller.signal);
  let second: ReturnType<typeof call> | undefined;
  try {
    await connecting.promise;
    controller.abort();
    assert.equal(parse(await first).error.code, 'REQUEST_CANCELLED');
    await closing.promise;
    second = call('b');
    finishClose.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['connect:a', 'close:a']);
    assert.equal(registry.connectionStatus().reserved, 1);
    finishConnect.resolve();
    assert.equal((await second).isError, undefined);
    assert.deepEqual(events, ['connect:a', 'close:a', 'connect:b']);
    assert.equal(registry.get('a').status, 'disconnected');
  } finally {
    finishConnect.resolve(); finishClose.resolve();
    await Promise.allSettled([first, second]);
    await registry.close();
  }
});

test('capacity pressure preserves an issued write preview until it is committed', { timeout: 4000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-preview-capacity-'));
  const config = parseV2Config({ version: 4,
    instance: { ...instance, journal: { directory }, budgets: { maxConnections: 2 } },
    sources: [
      { ...cache('writer'), username: 'writer', writes: { approvalMode: 'full_access', actions: ['insert'] }, access: { keyPrefixes: ['fixture:'] }, budgets: { maxConnections: 1 } },
      { ...cache('reader'), budgets: { queueTimeoutMs: 50 } },
    ],
  });
  const registry = new SourceRegistry(config, async ({ id }) => ({
    async connect() {}, async close() {}, async *read() {},
    ...(id === 'writer' ? { writer: {
      async preview() { return { condition: 'match', fingerprint: 'fixture' }; },
      async write(_plan, _fingerprint, _signal, hooks) { hooks.sent(); return { state: 'success' }; },
    } } : {}),
  }));
  const operations = new Operations(registry, await OperationJournal.open(config.instance.journal!, config.instance.name));
  const dispatcher = new Dispatcher(registry, () => {}, operations);
  const call = async (name: string, args: Record<string, unknown>) => parse(await dispatcher.call(name, args));
  try {
    const preview = await call('redis_prepare_write', { sourceId: 'writer', key: 'fixture:one',
      action: 'create', value: 'example', ttl: { mode: 'clear' } });
    assert.equal(preview.state, 'prepared');
    const read = () => call('redis_type', { sourceId: 'reader', key: 'fixture' });
    assert.equal((await read()).error.code, 'BUDGET_EXCEEDED');
    assert.equal((await call('commit_write', { sourceId: 'writer', operationId: preview.operationId })).state, 'success');
    assert.deepEqual((await read()).rows, []);
    assert.equal(registry.get('writer').status, 'disconnected');
  } finally {
    await operations.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('commit confirms the preview source after the session switches sources', { timeout: 5000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'db-mcp-commit-source-'));
  const config = parseV2Config({ version: 4, instance: { ...instance, journal: { directory } },
    sources: [
      { ...cache('writer'), username: 'writer', writes: { approvalMode: 'full_access', actions: ['insert'] } },
      cache('reader'),
    ],
  });
  let writes = 0;
  const registry = new SourceRegistry(config, async () => ({
    async connect() {}, async close() {}, async *read() {},
    writer: {
      async preview() { return { condition: 'match', fingerprint: 'fixture' }; },
      async write(_plan, _fingerprint, _signal, hooks) { hooks.sent(); writes++; return { state: 'success' }; },
    },
  }));
  const operations = new Operations(registry, await OperationJournal.open(config.instance.journal!, config.instance.name));
  const dispatcher = new Dispatcher(registry, () => {}, operations);
  let selectedByUser = 'writer';
  let selections = 0;
  const chooseSource = async () => { selections++; return selectedByUser; };
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    parse(await dispatcher.call(name, args, undefined, undefined, chooseSource));
  try {
    const preview = await call('redis_prepare_write', { sourceId: 'writer', key: 'fixture:one',
      action: 'create', value: 'example', ttl: { mode: 'clear' } });
    assert.equal(preview.state, 'prepared');
    const args = { sourceId: 'writer', operationId: preview.operationId };

    selectedByUser = 'reader';
    assert.equal((await call('select_source')).sourceId, 'reader');
    assert.equal((await call('commit_write', args)).error?.code, 'SOURCE_SELECTION_MISMATCH');
    assert.equal(writes, 0);
    assert.equal((await call('operation_status', args)).state, 'prepared');

    selectedByUser = 'writer';
    const [first, duplicate] = await Promise.all([call('commit_write', args), call('commit_write', args)]);
    assert.equal(first.state, 'success');
    assert.deepEqual(duplicate, first);
    assert.equal(writes, 1);

    selectedByUser = 'reader';
    assert.equal((await call('select_source')).sourceId, 'reader');
    const selectionsBeforeReplay = selections;
    assert.deepEqual(await call('commit_write', args), first);
    assert.equal(selections, selectionsBeforeReplay);
    assert.equal(writes, 1);
  } finally {
    await operations.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('cancelling the request that opened a source form lets remaining requests choose again', async () => {
  const config = parseV2Config({ version: 4, instance, sources: ['a', 'b'].map(cache) });
  const registry = new SourceRegistry(config, async () => assert.fail('selection must not connect'));
  const dispatcher = new Dispatcher(registry);
  const owner = new AbortController();
  const firstForm = deferred(), lateAnswer = deferred();
  const first = dispatcher.call('select_source', {}, owner.signal, undefined, async () => {
    firstForm.resolve();
    await lateAnswer.promise;
    return 'a';
  });
  try {
    await firstForm.promise;
    let replacementForms = 0;
    const chooseAgain = async () => { replacementForms++; return 'b'; };
    const waiting = [1, 2].map(() => dispatcher.call('select_source', {}, undefined, undefined, chooseAgain));
    owner.abort();
    lateAnswer.resolve();
    assert.equal(parse(await first).error.code, 'REQUEST_CANCELLED');
    for (const result of await Promise.all(waiting)) assert.equal(parse(result).sourceId, 'b');
    assert.equal(replacementForms, 1);
    assert.equal(parse(await dispatcher.call('list_sources', {})).selectedSourceId, 'b');
  } finally {
    lateAnswer.resolve();
    await registry.close();
  }
});

for (const code of ['SOURCE_SELECTION_DECLINED', 'REQUEST_CANCELLED'] as const) {
  test(`a shared source form returning ${code} ends all waiting requests`, async () => {
    const config = parseV2Config({ version: 4, instance, sources: ['a', 'b'].map(cache) });
    const registry = new SourceRegistry(config, async () => assert.fail('selection must not connect'));
    const dispatcher = new Dispatcher(registry);
    const opened = deferred(), decide = deferred();
    let forms = 0;
    const select = () => dispatcher.call('select_source', {}, undefined, undefined, async () => {
      forms++;
      opened.resolve();
      await decide.promise;
      throw new SafeError(code);
    });
    try {
      const first = select();
      await opened.promise;
      const waiting = [first, select(), select()];
      decide.resolve();
      for (const result of await Promise.all(waiting)) assert.equal(parse(result).error.code, code);
      assert.equal(forms, 1);
      assert.equal(parse(await dispatcher.call('list_sources', {})).selectedSourceId, undefined);
    } finally {
      decide.resolve();
      await registry.close();
    }
  });
}

for (const failure of [new SafeError('SOURCE_SELECTION_UNAVAILABLE'), new SafeError('SOURCE_SELECTION_DECLINED'),
  new SafeError('REQUEST_CANCELLED', { reason: 'source_selection_cancelled' }), new SafeError('SOURCE_SELECTION_REQUIRED')]) {
  test(`automatic source forms pause after ${failure.code} until an explicit choice`, async t => {
    const registry = new SourceRegistry(parseV2Config({ version: 4, instance, sources: ['a', 'b'].map(cache) }),
      async () => ({ async connect() {}, async close() {}, async *read() { yield { ok: true }; } }));
    t.after(() => registry.close());
    const api = new Dispatcher(registry);
    let forms = 0;
    const ping = async (sourceId: string) => parse(await api.call('ping', { sourceId }, undefined, undefined,
      async () => { forms++; throw failure; }));
    assert.equal((await ping('a')).error.code, failure.code);
    assert.ok((await ping('a')).error);
    assert.equal(forms, 1);
    assert.equal(registry.connectionStatus().reserved, 0);
    const choose = async (id: string) => parse(await api.call('select_source', { switchSource: true }, undefined, undefined, async () => id));
    assert.equal((await choose('a')).sourceId, 'a');
    assert.equal((await ping('b')).error.code, failure.code);
    assert.ok((await ping('b')).error);
    assert.deepEqual((await ping('a')).rows, [{ ok: true }]);
    assert.equal(forms, 2);
    assert.equal((await choose('b')).sourceId, 'b');
    assert.deepEqual((await ping('b')).rows, [{ ok: true }]);
  });
}

test('Codex stdio remembers only this thread’s confirmed source across restarts', { skip: !process.getuid }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-thread-'));
  const filename = path.join(dir, 'config.json');
  const save = (port = 1) => writeFile(filename, JSON.stringify({ version: 4, instance,
    sources: [cache('a'), { ...cache('b'), port, access: { rawQuery: true }, budgets: { connectTimeoutMs: 100 } }] }));
  await save();
  const first = '01000000-0000-7000-8000-000000000001', other = '01000000-0000-7000-8000-000000000002';
  let client: Client | undefined, forms = 0, choice = 'a';
  t.after(async () => { await client?.close(); await rm(dir, { recursive: true, force: true }); });
  const start = async (password = 'initial') => {
    await client?.close();
    client = new Client({ name: 'codex-mcp-client', version: '1' }, { capabilities: sourceSelectionCapabilities });
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      if (params.mode === 'form' && params.requestedSchema.properties.approved) return { action: 'decline' };
      forms++;
      return { action: 'accept', content: { sourceId: choice } };
    });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('dist/index.js'), '--config', filename],
      env: { HOME: dir, FIXTURE_PASSWORD: password }, stderr: 'ignore' }));
  };
  const call = async (threadId: string, name = 'list_sources', args = {}) =>
    parse(await client!.callTool({ name, arguments: args, _meta: { threadId } }));
  const readB = () => call(first, 'redis_read_command', { sourceId: 'b', database: 0, command: 'TYPE', key: 'fixture' });
  await start();
  assert.equal((await call(first, 'select_source')).sourceId, 'a');
  assert.equal((await call(first, 'select_source')).sourceId, 'a');
  assert.equal(forms, 1);
  assert.equal((await call(other)).selectedSourceId, undefined);
  assert.equal((await call(other, 'select_source')).sourceId, 'a');
  assert.equal(forms, 2);
  choice = 'b';
  assert.equal((await readB()).error.code, 'SOURCE_UNAVAILABLE');
  assert.equal(forms, 2);
  await start();
  assert.equal((await call(first)).selectedSourceId, 'b');
  assert.equal((await readB()).error.code, 'SOURCE_UNAVAILABLE');
  assert.equal((await call(first, 'select_source')).sourceId, 'b');
  assert.equal((await call(other)).selectedSourceId, 'a');
  assert.equal(forms, 2);
  assert.equal((await call(other, 'select_source', { switchSource: true })).sourceId, 'b');
  assert.equal(forms, 3);
  choice = 'a';
  assert.equal((await call(other, 'select_source', { switchSource: true })).sourceId, 'a');
  assert.equal(forms, 4);
  await save(2);
  await start();
  assert.equal((await call(first)).selectedSourceId, undefined);
  assert.equal((await call(other)).selectedSourceId, 'a');
  await start('rotated');
  assert.equal((await call(other)).selectedSourceId, undefined);
  await chmod(path.join(dir, '.db-mcp-selections'), 0o755);
  await start();
  assert.equal((await call(other)).selectedSourceId, undefined);
  assert.equal((await call(other, 'select_source')).sourceId, 'a');
  assert.equal((await call(other, 'select_source')).sourceId, 'a');
  assert.equal(forms, 5);
});

test('stdio startup, tool refresh and source selection open no database or SSH sockets', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-lazy-stdio-'));
  const filename = path.join(dir, 'config.json');
  let connections = 0;
  const endpoint = createServer(socket => { connections++; socket.destroy(); });
  const client = new Client({ name: 'lazy-stdio', version: '1' }, { capabilities: sourceSelectionCapabilities });
  const choose = fixtureSourceSelection(client);
  const changed = deferred();
  let changes = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changes++; changed.resolve(); });
  try {
    endpoint.listen(0, '127.0.0.1'); await once(endpoint, 'listening');
    const port = (endpoint.address() as { port: number }).port;
    const common = { required: true, host: '127.0.0.1', port, username: 'reader', database: 'sales',
      passwordRef: 'env:FIXTURE_PASSWORD', tls: { mode: 'disabled' } };
    const sources = [
      ...['mysql', 'mariadb', 'postgres', 'oracle', 'clickhouse'].map(engine => ({ ...common, id: engine, engine })),
      { ...common, id: 'es', engine: 'elasticsearch', database: 'default' },
      { id: 'filedb', engine: 'sqlite', filename: path.join(dir, 'not-created.db'), required: true },
      { ...cache('redis'), port, required: true },
      { id: 'mongo', engine: 'mongodb', required: true, database: 'sales',
        connectionStringRef: 'env:FIXTURE_MONGO', tls: common.tls },
      { ...common, id: 'mtls', engine: 'postgres', tls: { mode: 'verify_identity',
        certFile: path.join(dir, 'missing-client.pem'), keyRef: 'env:MISSING_FIXTURE_KEY' } },
      { ...common, id: 'tunnel', engine: 'mysql', ssh: { host: common.host, port, username: 'tunnel',
        hostKeySha256: 'SHA256:' + 'A'.repeat(43), auth: { method: 'password', passwordRef: common.passwordRef } } },
    ];
    const save = (entries: unknown[]) => writeFile(filename, JSON.stringify({ version: 4, instance, sources: entries }));
    await save(sources);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [path.resolve('dist/index.js'), '--config', filename], stderr: 'ignore', env: { FIXTURE_PASSWORD: 'fixture-only',
        FIXTURE_MONGO: 'mongodb://reader:fixture@127.0.0.1:' + port + '/sales' } }));
    assert.equal(client.getServerCapabilities()?.tools?.listChanged, true);
    assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'mysql_select_raw_sql'));
    const call = async (name: string) => parse(await client.callTool({ name }));
    const listed = (await call('list_sources')).sources;
    assert.equal(listed.length, sources.length);
    assert.ok(!JSON.stringify(listed).includes('not-created.db'));
    assert.ok(listed.every((source: { status: string }) => source.status === 'disconnected'));
    for (const { id } of sources) {
      choose(id);
      assert.equal((await call('select_source')).sourceId, id);
    }
    assert.equal(changes, 0);
    await save([...sources, { ...common, engine: 'postgres', id: 'sql', access: { rawSql: true } }]);
    assert.equal((await call('list_sources')).sources.at(-1).status, 'disconnected');
    await changed.promise;
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'mysql_select_raw_sql'));
    assert.equal(changes, 1);
    choose('mtls');
    assert.equal((await call('select_source')).sourceId, 'mtls');
    const firstQuery = parse(await client.callTool({ name: 'list_tables', arguments: { sourceId: 'mtls' } }));
    assert.equal(firstQuery.error.code, 'INVALID_CONFIG');
    assert.doesNotMatch(JSON.stringify(firstQuery), /missing-client|MISSING_FIXTURE_KEY/);
    assert.equal((await call('server_runtime_status')).connections.reserved, 0);
    assert.equal(connections, 0);
  } finally {
    await client.close();
    await new Promise<void>(resolve => endpoint.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('stdio confirms the source before connecting, including sources added after startup', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-mcp-hot-add-'));
  const filename = path.join(dir, 'config.json');
  const original = { id: 'offline', engine: 'mysql', host: '127.0.0.1', port: 1, database: 'test', purpose: '示例 MySQL',
    username: 'reader', passwordRef: 'env:FIXTURE_PASSWORD', tls: { mode: 'disabled' } };
  const save = async (config: unknown) => {
    await writeFile(filename + '.tmp', JSON.stringify(config));
    await rename(filename + '.tmp', filename);
  };
  let connections = 0;
  const sockets = new Set<import('node:net').Socket>();
  const redis = createServer(socket => {
    sockets.add(socket); connections++;
    socket.on('close', () => sockets.delete(socket));
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffered += chunk;
      const command = /^\*(\d+)\r\n/;
      while (command.test(buffered)) {
        const count = Number(command.exec(buffered)![1]);
        const end = buffered.split('\r\n').slice(0, count * 2 + 1).join('\r\n').length + 2;
        if (end > buffered.length) return;
        const parts = buffered.slice(0, end).split('\r\n');
        if (parts.length < count * 2 + 2) return;
        buffered = buffered.slice(end);
        socket.write(parts[2] === 'PING' ? '+PONG\r\n' : parts[2] === 'TYPE' ? '+string\r\n' : '+OK\r\n');
      }
    });
  });
  const transportOptions = { command: process.execPath,
    args: [path.resolve('dist/index.js'), '--config', filename], env: { FIXTURE_PASSWORD: 'fixture-only' }, stderr: 'ignore' as const };
  const transport = new StdioClientTransport(transportOptions);
  const client = new Client({ name: 'db-mcp-hot-add-test', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
  const firstPrompt = deferred(), releaseFirstPrompt = deferred();
  let selected: string | undefined = 'offline';
  let actionWithoutId: 'accept' | 'cancel' | 'decline' = 'decline';
  let expectedChoices = ['offline', 'first'];
  let prompts = 0;
  client.setRequestHandler(ElicitRequestSchema, async request => {
    assert.equal(request.params.mode, 'form');
    if (request.params.mode !== 'form') throw new Error('Expected source selection form');
    assert.deepEqual(request.params.requestedSchema.properties.sourceId, {
      type: 'string', title: '数据源', enum: expectedChoices,
    });
    assert.ok(request.params.message.includes('示例 MySQL'));
    assert.ok(request.params.message.includes('示例缓存'));
    assert.ok(request.params.message.includes('\n- offline'));
    assert.ok(request.params.message.includes('\n- first'));
    if (++prompts === 1) { firstPrompt.resolve(); await releaseFirstPrompt.promise; }
    return selected ? { action: 'accept', content: { sourceId: selected } } : { action: actionWithoutId };
  });
  try {
    redis.listen(0, '127.0.0.1'); await once(redis, 'listening');
    const port = (redis.address() as { port: number }).port;
    const sources = [original, { ...cache('first'), port, purpose: '示例缓存' }];
    await save({ version: 4, instance, sources: [original] });
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    const type = tools.find(item => item.name === 'redis_type');
    assert.ok(type);
    assert.equal((type.inputSchema.properties?.sourceId as { enum?: unknown }).enum, undefined);
    const list = async () => parse(await client.callTool({ name: 'list_sources' }));
    assert.deepEqual((await list()).sources.map((row: { id: string }) => row.id), ['offline']);
    await save({ version: 4, instance, sources });
    assert.equal((await list()).sources[1].status, 'disconnected');
    assert.equal(connections, 0);
    const unsupported = new Client({ name: 'db-mcp-no-source-form', version: '1' });
    try {
      await unsupported.connect(new StdioClientTransport(transportOptions));
      const result = await unsupported.callTool({ name: 'redis_type', arguments: { sourceId: 'first', key: 'fixture' } });
      assert.equal(parse(result).error.code, 'SOURCE_SELECTION_UNAVAILABLE');
      assert.ok(parse(result).error.message.includes('offline, first'));
      assert.equal(connections, 0);
    } finally { await unsupported.close(); }
    const guessed = client.callTool({ name: 'redis_type', arguments: { sourceId: 'first', key: 'fixture' } });
    await Promise.race([firstPrompt.promise, guessed.then(result => assert.fail(JSON.stringify(result)))]);
    assert.equal(connections, 0);
    releaseFirstPrompt.resolve();
    assert.equal(parse(await guessed).error.code, 'SOURCE_SELECTION_MISMATCH');
    assert.equal(connections, 0);
    assert.equal((await list()).selectedSourceId, 'offline');
    selected = 'first';
    assert.equal(parse(await client.callTool({ name: 'select_source' })).sourceId, 'first');
    assert.equal(connections, 0);
    const read = await client.callTool({ name: 'redis_type', arguments: { sourceId: 'first', key: 'fixture' } });
    assert.equal(read.isError, undefined, JSON.stringify(read));
    assert.equal(connections, 1);
    assert.equal((await list()).sources[1].status, 'ready');
    await writeFile(filename, '{');
    const invalid = await list();
    assert.equal(invalid.sources[1].status, 'ready');
    assert.equal(invalid.configReloadError, 'INVALID_CONFIG');
    await save({ version: 4, instance: { ...instance, budgets: { maxConnections: 4 } }, sources });
    assert.equal((await list()).configReloadError, 'RESTART_REQUIRED');
    assert.equal((await client.callTool({ name: 'redis_type', arguments: { sourceId: 'first', key: 'fixture' } })).isError, undefined);
    await save({ version: 4, instance, sources: [...sources, { ...cache('second'), port }] });
    const reloaded = await list();
    assert.equal(reloaded.sources[2].status, 'disconnected');
    assert.equal(reloaded.configReloadError, undefined);
    assert.equal(connections, 1);
    expectedChoices = ['offline', 'first', 'second'];
    selected = undefined;
    const declined = await client.callTool({ name: 'redis_type', arguments: { sourceId: 'second', key: 'fixture' } });
    assert.equal(parse(declined).error.code, 'SOURCE_SELECTION_DECLINED');
    assert.ok(parse(declined).error.message.includes('offline, first, second'));
    actionWithoutId = 'accept';
    const incomplete = parse(await client.callTool({ name: 'select_source' }));
    assert.equal(incomplete.error.code, 'SOURCE_SELECTION_REQUIRED');
    assert.ok(incomplete.error.message.includes('offline, first, second'));
    actionWithoutId = 'cancel';
    const cancelled = parse(await client.callTool({ name: 'select_source' }));
    assert.equal(cancelled.error.code, 'REQUEST_CANCELLED');
    assert.ok(cancelled.error.message.includes('offline, first, second'));
    assert.equal((await list()).selectedSourceId, 'first');
    assert.equal(connections, 1);
    assert.equal(prompts, 5);
    assert.deepEqual((await client.listTools()).tools, tools);
    await save({ version: 4, instance, sources: [original, { ...sources[1], port: 1 }] });
    const replaced = await list();
    assert.equal(replaced.configReloadError, undefined);
    assert.equal(replaced.selectedSourceId, undefined);
    assert.deepEqual(replaced.sources.map((item: { status: string }) => item.status), ['disconnected', 'disconnected']);
    await save({ version: 4, instance, sources: [] });
    assert.deepEqual((await list()).sources, []);
    await save({ version: 4, instance, sources });
    assert.equal((await list()).sources[1].status, 'disconnected');
    assert.equal(connections, 1);
  } finally {
    releaseFirstPrompt.resolve();
    await client.close(); await transport.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => redis.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
