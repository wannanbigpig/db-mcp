import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseV2Config } from '../../config/v2.js';
import { createReadAdapter } from '../../runtime/adapters.js';
import { Dispatcher } from '../../runtime/dispatcher.js';
import { OperationJournal } from '../../runtime/journal.js';
import { Operations } from '../../runtime/operations.js';
import { SourceRegistry } from '../../runtime/sources.js';

export async function verifyVersionedBatch(
  call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
  tool: string, target: Record<string, unknown>, keys: object[], field: string,
) {
  for (const action of ['insert', 'update', 'delete']) {
    const items = keys.map((key, i) => ({ key, action,
      ...(action !== 'delete' && { values: { [field]: action + '-' + i } }),
      ...(action !== 'insert' && { expectedVersion: action === 'update' ? 0 : 1 }),
    }));
    const preview = await call(tool, { ...target, items });
    assert.equal(preview.directTargets, keys.length, JSON.stringify(preview));
    const args = { sourceId: target.sourceId, operationId: preview.operationId };
    const result = await call('commit_write', args);
    assert.equal(result.state, 'success', JSON.stringify(result));
    assert.equal(result.completed, keys.length);
    assert.equal(result.directAffected, keys.length);
    assert.deepEqual(await call('commit_write', args), result);
    assert.deepEqual(await call('operation_status', args), result);
    if (action === 'insert') {
      const submit = async (change: object) => {
        const prepared = await call(tool, { ...target, ...change });
        return call('commit_write', { sourceId: target.sourceId, operationId: prepared.operationId });
      };
      const remove = { action: 'delete', key: keys[1], expectedVersion: 0 };
      const held = await call(tool, { ...target, items: [
        { ...items[0], action: 'update', expectedVersion: 0 }, remove,
      ] });
      assert.equal((await submit(remove)).effect, 'deleted');
      assert.equal((await submit(items[1])).effect, 'inserted');
      const heldId = { sourceId: target.sourceId, operationId: held.operationId };
      const stopped = await call('commit_write', heldId);
      assert.deepEqual([stopped.state, stopped.completed, stopped.directAffected, stopped.code],
        ['failed', 1, 0, 'VERSION_CONFLICT'], JSON.stringify(stopped));
      assert.deepEqual(await call('operation_status', heldId), stopped);
    }
  }
}

export async function verifySchemaWrites(source: { engine: string; [key: string]: unknown }, schema: string, changeFixture: () => Promise<void>) {
  const oracle = source.engine === 'oracle', append = source.engine === 'clickhouse';
  const table = oracle ? 'EDITABLE' : 'editable';
  const id = oracle ? 'ID' : 'id', label = oracle ? 'LABEL' : 'label';
  const actions = append ? ['insert'] : ['insert', 'update', 'delete'];
  const tables = [schema + '.' + table];
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-schema-writes-'));
  const config = parseV2Config({ version: 4, instance: { name: 'w', environment: 'test', journal: { directory } },
    sources: [{ ...source, id: 'edit', access: { schemas: [schema], tables }, writes: { tables, actions } }] });
  const registry = new SourceRegistry(config, createReadAdapter);
  const operations = new Operations(registry, await OperationJournal.open(config.instance.journal!, 'w'));
  const dispatcher = new Dispatcher(registry, undefined, operations);
  const previews: string[] = [];
  async function call(name: string, args: object, error?: string, approved = true) {
    const result = await dispatcher.call(name, { sourceId: 'edit', ...args }, undefined, async message => {
      if (!approved) return 'decline';
      previews.push(message);
      return 'accept';
    });
    const data = JSON.parse(result.content[0].text);
    assert.equal(data.error?.code, error, name + ' ' + result.content[0].text);
    return data;
  }
  const tool = append ? 'clickhouse_prepare_write' : 'sql_prepare_write';
  const target = { table, schema };
  const key = { [id]: 12 };
  const insert = { ...target, action: 'insert', ...(!append && { key }), values: { ...(append && key), [label]: "O'Neil" } };
  const commit = (operationId: string) => call('commit_write', { operationId });
  const read = async () => (await call('select_rows', target)).rows;
  try {
    await call(tool, { ...insert, table: 'other' }, 'SCOPE_DENIED');
    const denied = await call(tool, insert);
    assert.equal((await call('commit_write', { operationId: denied.operationId }, undefined, false)).state, 'not_started');
    const preview = await call(tool, insert);
    assert.deepEqual(await read(), []);
    const first = await commit(preview.operationId);
    assert.equal(first.state, 'success', JSON.stringify(first));
    assert.equal(first.effect, 'inserted');
    assert.match(previews[0], /INSERT INTO/);
    assert.match(previews[0], /O'Neil/);
    assert.equal((await commit(preview.operationId)).effect, 'inserted');
    assert.equal(previews.length, 1);
    const rows = await read();
    assert.equal(rows.length, 1);
    assert.equal(rows[0][label], "O'Neil");
    if (append) {
      await call(tool, { ...insert, action: 'delete' }, 'INVALID_ARGUMENT');
      const batch = await call(tool, { ...target, items: [13, 14].map(n => ({ action: 'insert', values: { id: n, label: 'batch' } })) });
      const result = await commit(batch.operationId);
      assert.equal(result.directAffected, 2, JSON.stringify(result));
      assert.deepEqual(await commit(batch.operationId), result);
      assert.equal((await read()).length, 3);
      const held = await call(tool, insert);
      const interrupted = await call(tool, { ...target, items: [15, 16].map(n =>
        ({ action: 'insert', values: { id: n, label: 'interrupted' } })) });
      const progress = operations.journal.progress.bind(operations.journal);
      operations.journal.progress = async (...args) => {
        await progress(...args);
        await changeFixture();
      };
      const partial = await commit(interrupted.operationId);
      assert.deepEqual([partial.state, partial.completed, partial.directAffected, partial.code], ['failed', 1, 1, 'SCOPE_DENIED']);
      assert.deepEqual(await commit(interrupted.operationId), partial);
      assert.equal((await commit(held.operationId)).code, 'SCOPE_DENIED');
      await call(tool, insert, 'SCOPE_DENIED');
      return;
    }
    await verifyVersionedBatch(call, tool, { sourceId: 'edit', ...target }, [13, 14].map(n => ({ [id]: n })), label);
    assert.deepEqual(await read(), rows);
    await call(tool, insert, 'VERSION_CONFLICT');
    const update = { ...target, action: 'update', key, expectedVersion: 0, values: { [label]: 'edited' } };
    const rejected = await call(tool, { ...update, values: { [label]: 'forbidden' } });
    assert.equal((await commit(rejected.operationId)).state, 'failed');
    assert.equal((await read())[0][label], "O'Neil");
    const stale = await call(tool, update);
    assert.equal((await commit((await call(tool, update)).operationId)).version, 1);
    assert.equal((await commit(stale.operationId)).code, 'VERSION_CONFLICT');
    assert.equal((await read())[0][label], 'edited');
    assert.equal((await commit((await call(tool, { ...update, expectedVersion: 1 })).operationId)).effect, 'no_change');
    await changeFixture();
    const expectedVersion = oracle ? Number.MAX_SAFE_INTEGER : 2147483647;
    const same = await call(tool, { ...update, expectedVersion });
    assert.equal((await commit(same.operationId)).effect, 'no_change');
    const full = await call(tool, { ...update, expectedVersion, values: { [label]: 'different' } });
    assert.equal((await commit(full.operationId)).code, 'VERSION_LIMIT_REACHED');
    const del = await call(tool, { ...target, key, action: 'delete', expectedVersion });
    assert.equal((await commit(del.operationId)).effect, 'deleted');
    assert.deepEqual(await read(), []);
  } finally {
    await operations.stop();
    await rm(directory, { recursive: true, force: true });
  }
}
