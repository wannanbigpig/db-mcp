import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigValidationError, loadV2Config, parseV2Config } from '../config/v2.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { SourceRegistry } from '../runtime/sources.js';

const config = (...sources: unknown[]) => ({ version: 4, instance: { name: 'example', environment: 'test' }, sources });
const unsupported = { id: 'future', engine: 'imaginary_extension', passwordRef: 'env:UNRESOLVED_DRIVER_SECRET' };
const redis = { id: 'cache', engine: 'redis', host: 'localhost', tls: { mode: 'disabled' }, passwordRef: 'env:TEST_PASSWORD' };

test('a dormant journal enables no writes after removing the last development or test writer', () => {
  const withJournal = (...sources: unknown[]) => ({ ...config(...sources),
    instance: { ...config().instance, journal: { directory: join(tmpdir(), 'unused-journal') } } });
  for (const sources of [[], [redis], [redis, unsupported], [unsupported]]) {
    const input = withJournal(...sources);
    assert.equal(parseV2Config(input, true).instance.journal, undefined);
    assert.throws(() => parseV2Config({ ...input, instance: { ...input.instance, environment: 'production' } }, true), (error: unknown) =>
      error instanceof ConfigValidationError && error.diagnostics[0].reason === 'READ_ONLY_JOURNAL');
  }
  const unknownWriter = { ...unsupported, writes: { actions: ['insert'] } };
  assert.equal(parseV2Config(withJournal(unknownWriter), true).instance.journal, undefined);
  if (process.getuid) {
    const writer = { ...redis, username: 'writer', writes: { actions: ['insert'] } };
    assert.ok(parseV2Config(withJournal(writer, unknownWriter), true).instance.journal);
  }
});

test('a service with only unsupported sources can report their status without selecting or connecting', async () => {
  const registry = new SourceRegistry(parseV2Config(config(unsupported), true), async () => { throw new Error('unexpected driver'); });
  const dispatcher = new Dispatcher(registry);
  try {
    const listing = JSON.parse((await dispatcher.call('list_sources', {})).content[0].text);
    assert.deepEqual(listing.sources, [{ id: 'future', engine: 'unsupported', purpose: '', status: 'unsupported',
      errorCode: 'UNSUPPORTED_DRIVER', enabledTools: [] }]);
    for (const [name, args] of [
      ['select_rows', { sourceId: 'future' }],
      ['commit_write', { sourceId: 'future' }],
    ] as const) {
      const result = await dispatcher.call(name, args);
      const { error } = JSON.parse(result.content[0].text);
      assert.equal(error.code, 'UNSUPPORTED_DRIVER');
      assert.equal(error.details.path, '$.sources[0].engine');
    }
    const form = await dispatcher.call('select_source', {}, undefined, undefined, async () => { throw new Error('unexpected form'); });
    const { error } = JSON.parse(form.content[0].text);
    assert.equal(error.code, 'UNSUPPORTED_DRIVER');
    assert.equal(error.details.path, '$.sources[0].engine');
    assert.equal(registry.connectionStatus().reserved, 0);
  } finally { await registry.close(); }
});

test('unsupported sources keep private-file policy for inline password and connection string settings', {
  skip: !process.getuid,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-unsupported-source-'));
  const filename = join(directory, 'config.json');
  const link = join(directory, 'link.json');
  try {
    await symlink(filename, link);
    for (const key of ['password', 'connectionString']) {
      await writeFile(filename, JSON.stringify(config({ ...unsupported, [key]: 'PRIVATE_INLINE_SECRET' })), { mode: 0o600 });
      assert.deepEqual((await loadV2Config(filename, true)).unsupportedSources, [{ id: 'future', index: 0 }]);
      const unsafe = (error: unknown) => error instanceof ConfigValidationError &&
        error.diagnostics[0].reason === 'CONFIG_SECRET_FILE_UNSAFE' && !error.message.includes('PRIVATE_INLINE_SECRET');
      await assert.rejects(loadV2Config(link, true), unsafe);
      await chmod(filename, 0o644);
      await assert.rejects(loadV2Config(filename, true), unsafe);
      await chmod(filename, 0o600);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('hot reload isolates an appended unsupported source and can activate it after correction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'db-mcp-unsupported-reload-'));
  const filename = join(directory, 'config.json');
  const registry = new SourceRegistry(parseV2Config(config(redis), true), async () => { throw new Error('unexpected driver'); });
  const reload = new ConfigReload(filename, registry);
  try {
    await writeFile(filename, JSON.stringify(config(redis, unsupported)), { mode: 0o600 });
    await reload.refresh();
    assert.equal(reload.error, undefined);
    assert.equal(registry.sourceCount, 1);
    assert.equal(registry.unsupportedSourceError('future')?.details?.path, '$.sources[1].engine');
    await writeFile(filename, JSON.stringify(config(redis, { ...redis, id: 'future' })));
    await reload.refresh();
    assert.equal(reload.error, undefined);
    assert.equal(registry.sourceCount, 2);
    assert.equal(registry.get('future').config.engine, 'redis');
    assert.equal(registry.unsupportedSourceError('future'), undefined);
    assert.equal(registry.connectionStatus().reserved, 0);
  } finally {
    await registry.close();
    await rm(directory, { recursive: true, force: true });
  }
});
