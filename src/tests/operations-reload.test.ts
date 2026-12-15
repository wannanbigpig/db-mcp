import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn, setTimeout as wait } from 'node:timers/promises';
import { parseV2Config } from '../config/v2.js';
import { OperationJournal, type OperationRecord } from '../runtime/journal.js';
import { Operations } from '../runtime/operations.js';
import { SourceRegistry } from '../runtime/sources.js';
import type { WriteAdapter, WriteOutcome } from '../runtime/write-policy.js';

const signal = new AbortController().signal;
const tool = 'redis_prepare_write';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function until(ready: () => boolean) {
  const deadline = Date.now() + 2500;
  while (!ready() && Date.now() < deadline) await wait(5);
  assert.ok(ready());
}

async function fixture(t: TestContext, approval = false, journalOptions: object = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-ops-reload-'));
  const instance = { name: 'reload', environment: 'test', journal: { directory, maxPrepared: 2, ...journalOptions } };
  const source = (id: string) => ({
    engine: 'redis', id, username: 'writer', host: '127.0.0.1', passwordRef: 'env:FIXTURE_SECRET',
    tls: { mode: 'disabled' }, access: { keyPrefixes: ['fixture:'] },
    writes: { actions: ['insert'], approvalMode: approval ? 'require_approval' : 'full_access' },
  });
  const config = (changes: object | null) => parseV2Config({ version: 4, instance,
    sources: changes === null ? [source('b')] : [{ ...source('a'), ...changes }, source('b')] });
  const opened: string[] = [], sent: string[] = [];
  const writer: WriteAdapter = {
    async preview() { return { condition: 'match', fingerprint: 'test' }; },
    async write(plan, _fingerprint, _signal, hooks) {
      await hooks.beforeSend?.();
      hooks.sent();
      sent.push(plan.sourceId);
      return { state: 'success', directAffected: 1 };
    },
  };
  const registry = new SourceRegistry(config({}), async ({ id }) => ({
    writer, async connect() { opened.push(id); }, async close() {}, async *read() {},
  }));
  const replace = (changes: object | null = { passwordRef: 'env:NEW_FIXTURE_SECRET' }) =>
    registry.replaceSources(config(changes), new Set(['a']));
  const journal = await OperationJournal.open(registry.config.instance.journal!, instance.name);
  let scheduled: (() => void) | undefined;
  const schedule = (task: () => void = () => replace({ access: { keyPrefixes: ['other:'] } })) => { scheduled = task; };
  const operations = new Operations(registry, journal, async () => {
    const task = scheduled;
    scheduled = undefined;
    task?.();
  });
  t.after(async () => {
    try { await operations.stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const prepare = async (sourceId = 'a', choose?: () => Promise<void>) => {
    const record = await operations.prepare(tool,
      { sourceId, action: 'create', key: 'fixture:key', value: 'test', ttl: { mode: 'clear' } }, signal, choose) as OperationRecord;
    return record.operationId;
  };
  return { directory, operations, journal, registry, writer, opened, sent, prepare, replace, schedule };
}

const batch = { sourceId: 'a', items: ['a', 'b', 'c'].map(name =>
  ({ action: 'create', key: 'fixture:' + name, value: 'private', ttl: { mode: 'clear' } })) };

for (const multiple of [false, true]) test('a delayed timer cannot admit an overdue write: batch=' + multiple, async t => {
  const f = await fixture(t);
  const id = multiple ? (await f.operations.prepare(tool, batch, signal) as OperationRecord).operationId : await f.prepare();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const write = f.writer.write;
  f.writer.write = async (plan, fp, active, hooks) => write(plan, fp, active, {
    ...hooks,
    beforeSend: async () => {
      await hooks.beforeSend?.();
      if (!multiple || f.sent.length) now += f.registry.get('a').config.budgets.queryTimeoutMs;
      assert.equal(active.aborted, false);
    },
  });
  const result = await f.operations.commit('a', id, signal);
  assert.deepEqual(f.sent, multiple ? ['a'] : []);
  assert.equal(result.state, multiple ? 'failed' : 'not_started');
  assert.equal(result.code, 'REQUEST_CANCELLED');
  assert.equal(result.completed, multiple ? 1 : undefined);
  assert.deepEqual(f.operations.blockedSources(), []);
  assert.deepEqual(await f.operations.commit('a', id, signal), result);
});

test('revocation after the first batch item prevents any later sends', async t => {
  const f = await fixture(t);
  const write = f.writer.write;
  f.writer.write = async (...args) => {
    const result = await write(...args);
    f.schedule();
    return result;
  };
  const { operationId } = await f.operations.prepare(tool, batch, signal) as OperationRecord;
  const result = await f.operations.commit('a', operationId, signal);
  assert.deepEqual([result.state, result.code, result.completed, result.directAffected], ['failed', 'SCOPE_DENIED', 1, 1]);
  assert.deepEqual(f.sent, ['a']);
  assert.deepEqual(await f.operations.commit('a', operationId, signal), result);
  assert.equal((await f.operations.commit('b', await f.prepare('b'), signal)).state, 'success');
});

test('an interrupted second item blocks the source and a late acknowledgement never resumes the batch', async t => {
  const f = await fixture(t);
  const reply = deferred<WriteOutcome>();
  const cancel = new AbortController();
  const { operationId } = await f.operations.prepare(tool, batch, signal) as OperationRecord;
  f.writer.write = async (plan, _fp, _signal, hooks) => {
    hooks.sent();
    f.sent.push(plan.target);
    if (f.sent.length === 2) return reply.promise;
    return { state: 'success', directAffected: 1 };
  };
  const commit = f.operations.commit('a', operationId, cancel.signal);
  await until(() => f.sent.length === 2);
  const summary = JSON.parse(await readFile(join(f.directory, 'operations.json'), 'utf8')).records[0];
  assert.equal(summary.state, 'pending');
  assert.equal(summary.batchSize, undefined);
  const durable = JSON.parse(await readFile(join(f.directory, 'write-v2-' + operationId + '.json'), 'utf8')).record;
  assert.deepEqual([durable.state, durable.completed, durable.directAffected], ['pending', 1, 1]);
  cancel.abort();
  const early = await commit;
  assert.deepEqual([early.state, early.completed, early.directAffected], ['unknown_outcome', 1, 1]);
  await assert.rejects(f.prepare(), { code: 'WRITE_OUTCOME_UNKNOWN' });
  reply.resolve({ state: 'success', directAffected: 1 });
  await until(() => f.operations.status('a', operationId).state === 'failed');
  const final = await f.operations.commit('a', operationId, signal);
  assert.deepEqual([final.completed, final.directAffected, final.code], [2, 2, 'REQUEST_CANCELLED']);
  assert.deepEqual(f.sent, ['fixture:a', 'fixture:b']);
  assert.deepEqual(f.operations.blockedSources(), []);
});

test('rotating credentials expires only the old source previews and returns their capacity', async t => {
  const f = await fixture(t);
  const a = await f.prepare(), b = await f.prepare('b');
  f.replace();
  assert.equal(f.operations.status('a', a).code, 'PREVIEW_EXPIRED');
  assert.equal(f.operations.status('b', b).state, 'prepared');
  await until(() => f.journal.get(a)?.state === 'not_started');
  const disk = JSON.parse(await readFile(join(f.directory, 'operations.json'), 'utf8'));
  assert.equal(disk.records.find((record: OperationRecord) => record.operationId === a).code, 'PREVIEW_EXPIRED');
  assert.equal((await f.operations.commit('a', a, signal)).state, 'not_started');
  assert.deepEqual(f.opened, ['a', 'b']);
  const current = await f.prepare();
  assert.equal((await f.operations.commit('b', b, signal)).state, 'success');
  assert.equal((await f.operations.commit('a', current, signal)).state, 'success');
  assert.deepEqual(f.sent, ['b', 'a']);
});

test('a selection for a revoked source never connects to the replacement', async t => {
  const f = await fixture(t);
  await assert.rejects(f.prepare('a', async () => f.schedule()), { code: 'SCOPE_DENIED' });
  assert.deepEqual(f.opened, []);
});

test('reloading after a write approval prevents the accepted plan from reaching the driver', async t => {
  const f = await fixture(t, true);
  const id = await f.prepare();
  const result = await f.operations.commit('a', id, signal, async () => {
    f.schedule();
    return 'accept';
  });
  assert.equal(result.state, 'not_started');
  assert.equal(result.code, 'SCOPE_DENIED');
  assert.deepEqual(f.sent, []);
  await assert.rejects(f.prepare(), { code: 'SCOPE_DENIED' });
});

test('an approval crossing the preview deadline during idle reload expires without disconnecting mid-commit', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  t.mock.method(performance, 'now', () => Date.now());
  const f = await fixture(t, true, { previewTtlMs: 1000 });
  const id = await f.prepare();
  const original = f.registry.get('a').connection!;
  const result = await f.operations.commit('a', id, signal, async () => {
    t.mock.timers.tick(900);
    f.schedule(() => {
      const config = f.registry.config;
      f.registry.replaceSources({ ...config, instance: { ...config.instance,
        budgets: { ...config.instance.budgets, idleTimeoutMs: 15 } } }, new Set());
      t.mock.timers.tick(100);
      t.mock.timers.tick(20);
    });
    return 'accept';
  });
  assert.equal(result.state, 'not_started');
  assert.equal(result.code, 'PREVIEW_EXPIRED');
  assert.equal(f.journal.get(id)?.code, 'PREVIEW_EXPIRED');
  assert.equal(f.registry.get('a').connection, original);
  t.mock.timers.tick(15);
  assert.equal(f.registry.get('a').status, 'disconnected');
  assert.equal((await f.operations.commit('a', id, signal)).code, 'PREVIEW_EXPIRED');
  assert.deepEqual(f.sent, []);
});

test('a preview expiring before issuance is discarded and frees the last journal slot', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = await fixture(t, false, { previewTtlMs: 1000, maxOperations: 1, maxPrepared: 1 });
  const preview = f.writer.preview;
  f.writer.preview = async (...args) => {
    f.schedule(() => t.mock.timers.tick(1000));
    return preview(...args);
  };
  await assert.rejects(f.prepare(), { code: 'PREVIEW_EXPIRED' });
  const disk = JSON.parse(await readFile(join(f.directory, 'operations.json'), 'utf8'));
  assert.deepEqual(disk.records, []);
  f.writer.preview = preview;
  const id = await f.prepare();
  assert.equal(f.operations.status('a', id).state, 'prepared');
  assert.deepEqual(f.sent, []);
});

test('timer reloads do not probe a preview, an approval or a timed-out write awaiting its result',
  { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    t.mock.method(performance, 'now', () => Date.now());
    const f = await fixture(t, true, { previewTtlMs: 1000 });
    const id = await f.prepare();
    const connection = f.registry.get('a').connection!;
    let probes = 0, approvals = 0;
    connection.adapter.read = async function* () { probes++; yield { ok: true }; };
    const retime = (healthCheckIntervalMs: number, idleTimeoutMs: number) => {
      const config = f.registry.config;
      f.registry.replaceSources({ ...config, sources: config.sources.map(s => s.id !== 'a' ? s :
        { ...s, healthCheckIntervalMs, budgets: { ...s.budgets, idleTimeoutMs } }) }, new Set());
    };
    const tick = async (ms: number) => { t.mock.timers.tick(ms); await nextTurn(); };
    retime(10, 100);
    await tick(200);
    assert.equal(f.operations.status('a', id).state, 'prepared');
    const sent = deferred<void>(), ack = deferred<WriteOutcome>();
    f.writer.write = async (plan, _fingerprint, _signal, hooks) => {
      hooks.sent();
      f.sent.push(plan.sourceId);
      sent.resolve();
      return ack.promise;
    };
    const commit = () => f.operations.commit('a', id, signal, async () => {
      approvals++;
      retime(20, 80);
      await tick(200);
      return 'accept';
    });
    try {
      const pending = Promise.all([commit(), commit()]);
      await Promise.race([sent.promise, pending.then(() => assert.fail('write was never sent'))]);
      retime(10, 40);
      await tick(f.registry.get('a').config.budgets.queryTimeoutMs);
      assert.deepEqual((await pending).map(result => result.state), ['unknown_outcome', 'unknown_outcome']);
      await tick(200);
      assert.ok(!connection.signal.aborted);
      assert.deepEqual([probes, approvals, f.sent], [0, 1, ['a']]);
    } finally { ack.resolve({ state: 'success', directAffected: 1 }); }
    while (f.operations.status('a', id).state !== 'success') {
      t.signal.throwIfAborted();
      await nextTurn();
    }
    await nextTurn();
    await tick(10);
    assert.equal(probes, 1);
    await tick(30);
    assert.equal(f.registry.get('a').status, 'disconnected');
    assert.equal((await commit()).state, 'success');
    assert.deepEqual(f.sent, ['a']);
  });

test('shutdown drains an unissued preview before closing its journal and releasing the lock', { timeout: 5000 }, async t => {
  const f = await fixture(t, false, { maxOperations: 1, maxPrepared: 1 });
  const saving = deferred<void>(), resume = deferred<void>();
  const storage = f.journal as unknown as { persist(...args: unknown[]): Promise<void> };
  const persist = storage.persist.bind(storage);
  t.mock.method(storage, 'persist', async (...args: unknown[]) => {
    saving.resolve();
    await resume.promise;
    await persist(...args);
  });
  const preview = f.prepare().catch(error => error.code);
  await saving.promise;
  const stopped = f.operations.stop();
  try {
    await f.registry.close();
    await assert.rejects(OperationJournal.open(f.journal.options, 'reload'), { code: 'JOURNAL_UNAVAILABLE' });
  } finally { resume.resolve(); }
  await stopped;
  assert.equal(await preview, 'SERVER_CLOSED');
  assert.deepEqual(f.sent, []);
  const disk = JSON.parse(await readFile(join(f.directory, 'operations.json'), 'utf8'));
  assert.deepEqual(disk.records, []);
  const reopened = await OperationJournal.open(f.journal.options, 'reload');
  try { assert.equal((await reopened.prepare('a', tool)).state, 'prepared'); }
  finally { await reopened.close(); }
});

test('shutdown does not wait for a source selection that has no journal reservation', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const selection = deferred<void>();
  const preview = assert.rejects(f.prepare('a', () => selection.promise), { code: 'SERVER_CLOSED' });
  try {
    await f.operations.stop();
    await preview;
    assert.deepEqual(f.opened, []);
  } finally { selection.resolve(); }
});

test('removing a writer cancels an outstanding approval and removes access to its records', async t => {
  const f = await fixture(t, true);
  const id = await f.prepare();
  const finish = t.mock.method(f.journal, 'finish');
  const prompt = deferred<AbortSignal>(), choice = deferred<'accept'>();
  const result = f.operations.commit('a', id, signal, async (_message, approvalSignal) => {
    prompt.resolve(approvalSignal);
    return choice.promise;
  });
  const approval = await prompt.promise;
  f.replace(null);
  assert.ok(approval.aborted);
  choice.resolve('accept');
  assert.equal((await result).state, 'not_started');
  assert.equal(finish.mock.callCount(), 1);
  assert.throws(() => f.operations.status('a', id), { code: 'SCOPE_DENIED' });
  f.replace({});
  assert.ok(await f.prepare(), 'an immediately re-added writer can prepare a fresh operation');
  assert.equal((await f.operations.commit('a', id, signal)).state, 'not_started');
  assert.deepEqual(f.sent, []);
});

test('a queued commit rechecks permissions when it receives capacity', async t => {
  const f = await fixture(t);
  const id = await f.prepare(), limiter = f.registry.get('a').limiter;
  const gate = deferred<void>();
  const held = Array.from({ length: limiter.snapshot().maxConcurrent }, () => limiter.run(() => gate.promise));
  const result = f.operations.commit('a', id, signal);
  try {
    await until(() => limiter.snapshot().queued === 1);
    assert.equal(f.journal.get(id)?.state, 'pending');
    f.schedule();
  } finally { gate.resolve(); await Promise.all(held); }
  assert.equal((await result).state, 'not_started');
  assert.deepEqual(f.sent, []);
});

test('driver setup cannot carry an old permission across the first mutating command', async t => {
  const f = await fixture(t);
  const id = await f.prepare();
  const send = f.writer.write;
  f.writer.write = async (...args) => { f.schedule(); return send(...args); };
  assert.equal((await f.operations.commit('a', id, signal)).state, 'not_started');
  assert.equal(f.journal.hasUnknown('a'), false);
  assert.deepEqual(f.sent, []);
});

test('delete and re-add preserve an uncertain send until late confirmation, without replay', async t => {
  const f = await fixture(t);
  const id = await f.prepare();
  const started = deferred<void>(), acknowledgement = deferred<WriteOutcome>();
  f.writer.write = async (plan, _fingerprint, _signal, hooks) => {
    hooks.sent();
    f.sent.push(plan.sourceId);
    started.resolve();
    return acknowledgement.promise;
  };
  try {
    const result = f.operations.commit('a', id, signal);
    await started.promise;
    f.replace(null);
    f.replace({});
    assert.equal((await result).state, 'unknown_outcome');
    assert.equal((await f.operations.commit('a', id, signal)).code, 'WRITE_OUTCOME_UNKNOWN');
    assert.deepEqual(f.operations.blockedSources(), ['a']);
    await assert.rejects(f.prepare(), { code: 'WRITE_OUTCOME_UNKNOWN' });
  } finally { acknowledgement.resolve({ state: 'success', directAffected: 1 }); }
  await until(() => f.operations.status('a', id).state === 'success');
  assert.equal((await f.operations.commit('a', id, signal)).state, 'success');
  assert.deepEqual(f.sent, ['a']);
  assert.deepEqual(f.operations.blockedSources(), []);
});

for (const conflict of [false, true]) test('a grant removed during batch preview stops further reads and hides conflicts: ' + conflict, async t => {
  const f = await fixture(t);
  let previews = 0;
  f.writer.preview = async () => {
    previews++; f.schedule();
    return { fingerprint: 'fixture', condition: conflict ? 'conflict' : 'match' };
  };
  await assert.rejects(f.operations.prepare(tool, batch, signal), { code: 'SCOPE_DENIED' });
  assert.equal(previews, 1);
  assert.deepEqual(f.sent, []);
});

test('expired idle previews drop sensitive plans without another prepare', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = await fixture(t, false, { previewTtlMs: 1000 });
  const { operationId } = await f.operations.prepare(tool, batch, signal) as OperationRecord;
  const plans = Reflect.get(f.operations, 'prepared') as Map<string, unknown>;
  assert.ok(plans.has(operationId));
  t.mock.timers.tick(1001);
  assert.ok(!plans.has(operationId));
  assert.equal(f.operations.status('a', operationId).code, 'PREVIEW_EXPIRED');
});

for (const multiple of [false, true]) test('cancellation while persisting a terminal result shares one save: ' + multiple, async t => {
  const f = await fixture(t);
  const id = multiple ? (await f.operations.prepare(tool, batch, signal) as OperationRecord).operationId : await f.prepare();
  const controller = new AbortController();
  const storage = f.journal as unknown as { persist(records: Map<string, OperationRecord>): Promise<void> };
  const persist = storage.persist.bind(storage);
  let terminal = 0;
  t.mock.method(storage, 'persist', async (records: Map<string, OperationRecord>) => {
    if (records.get(id)?.state === 'success') {
      controller.abort();
      if (++terminal > 1) throw new Error('duplicate terminal save');
    }
    await persist(records);
  });
  const result = await f.operations.commit('a', id, controller.signal);
  assert.equal(result.state, 'success');
  assert.equal(terminal, 1);
  assert.equal(result.journalDegraded, undefined);
  assert.ok(f.journal.healthy());
  assert.equal(f.sent.length, multiple ? 3 : 1);
});

test('one slow batch checkpoint cannot stall another source or lose concurrent progress', async t => {
  const f = await fixture(t);
  const id = (await f.operations.prepare(tool, batch, signal) as OperationRecord).operationId;
  const other = await f.prepare('b');
  const paused = deferred<void>(), resume = deferred<void>();
  const storage = f.journal as unknown as { persistProgress(record: OperationRecord): Promise<void> };
  const persist = storage.persistProgress.bind(storage);
  t.mock.method(storage, 'persistProgress', async (record: OperationRecord) => {
    if (record.completed === 1) { paused.resolve(); await resume.promise; }
    await persist(record);
  });
  const current = f.operations.commit('a', id, signal);
  try {
    await paused.promise;
    const result = await f.operations.commit('b', other, AbortSignal.timeout(1000));
    assert.equal(result.state, 'success');
    assert.equal(f.journal.get(id)?.completed, 0);
  } finally { resume.resolve(); }
  assert.equal((await current).completed, 3);
  assert.equal(f.journal.get(other)?.state, 'success');
});
