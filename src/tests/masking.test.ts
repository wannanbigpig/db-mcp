import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BSON } from 'mongodb';
import { parseV2Config } from '../config/v2.js';
import { ConfigReload } from '../runtime/config-reload.js';
import { Dispatcher } from '../runtime/dispatcher.js';
import { markJsonColumns, maskingSchema, maskReadRow } from '../runtime/masking.js';
import { SourceRegistry } from '../runtime/sources.js';

const redacted = '[REDACTED]';
const mobile = '13812345678';
const maskedMobile = '138****5678';
const email = 'alice@example.test';
const maskedEmail = 'al***@example.test';
const base64 = (value: string) => Buffer.from(value).toString('base64');

test('only literal extra column names or dotted paths can extend the built-in masking rules', () => {
  for (const invalid of [false, { typo: true }, { fields: [''] }, { fields: ['private..note'] },
    { fields: ['a'.repeat(257)] }, { fields: Array(129).fill('note') }]) {
    assert.equal(maskingSchema.safeParse(invalid).success, false);
  }
  assert.deepEqual(maskingSchema.parse({}), {});
  const config = maskingSchema.parse({ fields: ['Staff.Pay', '私有'] });
  for (const tool of ['mysql_select', 'select_rows', 'mysql_select_raw_sql', 'mongodb_find', 'mongodb_find_one']) {
    const input = { STAFF: [{ pay: 500, email }, { pay: '600', email: null }], 私有: 'private', other: { pay: 10 },
      mobileNumber: Number(mobile), secretKey: 'abcdef', PASSWORD_HASH: 'hash', token: { body: 'x' },
      id_card: '440101199001011234', bankCardNumber: '6222333344441234', password: null };
    const output = maskReadRow(config, { tool, limit: 1 }, input);
    assert.deepEqual(output, { STAFF: [{ pay: redacted, email: maskedEmail }, { pay: redacted, email: null }],
      私有: redacted, other: { pay: 10 }, mobileNumber: maskedMobile, secretKey: redacted, PASSWORD_HASH: redacted,
      token: redacted, id_card: '440101********1234', bankCardNumber: '6222 **** **** 1234', password: null });
    assert.equal(input.STAFF[0].pay, 500);
  }
});

test('scan embedded text, numbers, escaped structured strings and preserve exact unmasked numbers', () => {
  const plan = { tool: 'mysql_select_raw_sql', limit: 1 };
  const row = {
    contact: '联系方式 ' + mobile + ' / ' + email + ' / 440101199001011234 / 6222-3333-4444-1234',
    value: Number(mobile), other: 100n, note: 'Authorization: Bearer abc.def.ghi',
    json: '{"items":[{"p\\u0061ssword":"word","x":13812345678,"comment":"secret"}],"n":123.4500000000000000001}',
  };
  const output = maskReadRow({ fields: ['json.items.comment'] }, plan, row) as typeof row;
  assert.equal(output.contact, '联系方式 ' + maskedMobile + ' / ' + maskedEmail + ' / 440101********1234 / 6222 **** **** 1234');
  assert.equal(output.value, maskedMobile);
  assert.equal(output.other, 100n);
  assert.ok(!output.note.includes('abc.def.ghi'));
  assert.equal(output.json, '{"items":[{"password":"[REDACTED]","x":"138****5678","comment":"[REDACTED]"}],"n":123.4500000000000000001}');
});

test('only driver-identified JSON scalars retain JSON quoting and exact numeric text under masking', () => {
  for (const tool of ['select_rows', 'mysql_select', 'mysql_select_raw_sql']) {
    const row = { plain: mobile, doc: mobile, quoted: '"alice@example.test"', amount: '1.23000000000000000001',
      sealed: '[1,2]', nested: '{"amount":1.20000000000000000001,"private":"yes"}', json_null: 'null', sql_null: null };
    const initial = JSON.stringify(row);
    markJsonColumns(row, new Set(Object.keys(row).filter(k => k !== 'plain')));
    assert.equal(JSON.stringify(row), initial);
    const result = maskReadRow({ fields: ['sealed', 'nested.private'] }, { tool, limit: 1 }, row) as typeof row;
    assert.equal(result.plain, maskedMobile);
    assert.equal(JSON.parse(result.doc), maskedMobile);
    assert.equal(JSON.parse(result.quoted), maskedEmail);
    assert.equal(result.amount, row.amount);
    assert.equal(JSON.parse(result.sealed), redacted);
    assert.equal(result.nested, '{"amount":1.20000000000000000001,"private":"[REDACTED]"}');
    assert.equal(result.json_null, 'null');
    assert.equal(result.sql_null, null);
  }
});

test('opaque binary data, prototype-looking keys, deep documents and EJSON are handled without mutating input', () => {
  const input = JSON.parse('{"__proto__":{"password":"word"},"prototype":{"constructor":{"token":"abcd"}}}');
  const masked = maskReadRow({}, { tool: 'mongodb_find_one', limit: 1 }, {
    input, bson: { $binary: { base64: base64(email), subType: '00' } }, blob: { base64: base64(email) },
    b: Buffer.from(email), meta: { $numberLong: '42' }, mobile: { $numberLong: mobile }, id: { $oid: '507f1f77bcf86cd799439011' },
    created: { $date: { $numberLong: '1673242888377' } },
    deep: '['.repeat(10000) + '"text"' + ']'.repeat(10000),
  }) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(masked.input), Object.prototype);
  assert.deepEqual(masked.input, JSON.parse('{"__proto__":{"password":"[REDACTED]"},"prototype":{"constructor":{"token":"[REDACTED]"}}}'));
  assert.equal(input.__proto__.password, 'word');
  assert.deepEqual(masked.meta, { $numberLong: '42' });
  assert.deepEqual(masked.id, { $oid: '507f1f77bcf86cd799439011' });
  assert.deepEqual(masked.created, { $date: { $numberLong: '1673242888377' } });
  const encoded = JSON.stringify(masked);
  assert.ok(!encoded.includes(base64(email)) && !encoded.includes(mobile) && !encoded.includes('text'));
});

test('MongoDB masking keeps unmodified EJSON wrappers lossless and redacts whole affected values', () => {
  const unchanged = { n: BSON.Long.fromString('42'), exact: BSON.Decimal128.fromString('1.23000'),
    created: new Date(1715000000000), id: new BSON.ObjectId(), re: /sample/i, min: new BSON.MinKey(),
    timestamp: new BSON.Timestamp({ t: 1715000000, i: 1 }) };
  const encoded = BSON.EJSON.serialize({ unchanged, list: [
    BSON.Long.fromString('1715000000000'), BSON.Decimal128.fromString('1234123412341234'),
    new BSON.Binary(Buffer.from([1, 2, 3])), new BSON.Code('example', { password: 'private' }),
  ], nested: { id: new BSON.ObjectId(), when: new Date() } }, { relaxed: false });
  for (const tool of ['mongodb_find', 'mongodb_find_one']) {
    const masked = maskReadRow({ fields: ['nested.id.$oid', 'nested.when.$date.$numberLong'] }, { tool, limit: 1 }, encoded);
    const result = BSON.EJSON.deserialize(JSON.parse(JSON.stringify(masked)), { relaxed: false });
    assert.deepEqual(BSON.EJSON.serialize(result.unchanged, { relaxed: false }), encoded.unchanged);
    assert.deepEqual(result.list, [redacted, redacted, redacted, redacted]);
    assert.deepEqual(result.nested, { id: redacted, when: redacted });
  }
});

test('Elasticsearch terms use the actual aggregate field, including multifields, and paths are relative to _source', () => {
  const config = { fields: ['user.summary'] };
  for (const tool of ['es_search', 'es_get_document']) {
    assert.deepEqual(maskReadRow(config, { tool, limit: 1 }, { _id: 'abc', _source: { user: { summary: 'abc', name: 'name' } } }),
      { _id: 'abc', _source: { user: { summary: redacted, name: 'name' } } });
  }
  for (const field of ['api_key', 'credentials.password.keyword', 'user.summary.keyword']) {
    assert.deepEqual(maskReadRow(config, { tool: 'es_aggregate', limit: 1, elastic: { field } }, { key: 'abc', doc_count: 2 }),
      { key: redacted, doc_count: 2 });
  }
  assert.deepEqual(maskReadRow({ fields: ['ok'] }, { tool: 'ping', limit: 1 }, { ok: true }), { ok: true });
  assert.deepEqual(maskReadRow({ fields: ['name'] }, { tool: 'list_tables', limit: 1 }, { name: 'records', comment: email }),
    { name: 'records', comment: maskedEmail });
});

test('enabling masking during a read revokes the unmasked response and preserves input and output limits', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'db-mcp-masking-'));
  const file = join(folder, 'config.json');
  const source = { engine: 'sqlite', id: 'local', filename: join(folder, 'data.db'), budgets: { maxItemBytes: 256 },
    access: { tables: ['reports'], columns: { reports: ['name', 'password'] } } };
  const original = { version: 4, instance: { name: 'masking', environment: 'test' }, sources: [source] };
  const args = { sourceId: 'local', table: 'reports' };
  let row = { name: 'demo', password: 'original' };
  let enable = false;
  const registry = new SourceRegistry(parseV2Config(original), async () => ({
    async connect() {}, async close() {},
    async *read() {
      if (enable) {
        enable = false;
        const updated = { ...original, sources: [{ ...source, masking: {} }] };
        await writeFile(file + '.next', JSON.stringify(updated), { mode: 0o600 });
        await rename(file + '.next', file);
      }
      yield row;
    },
  }));
  const reload = new ConfigReload(file, registry);
  t.after(async () => {
    try { await reload.close(); } finally { await rm(folder, { recursive: true, force: true }); }
  });
  await writeFile(file, JSON.stringify(original), { mode: 0o600 });
  await reload.start();
  const dispatcher = new Dispatcher(registry, undefined, undefined, reload);
  const read = async (input: object = args) => JSON.parse((await dispatcher.call('select_rows', input)).content[0].text);
  assert.deepEqual((await read()).rows, [row]);
  enable = true;
  const revoked = await read();
  assert.equal(revoked.error.code, 'SCOPE_DENIED');
  assert.equal(JSON.stringify(revoked).includes('original'), false);
  assert.deepEqual((await read()).rows, [{ name: 'demo', password: redacted }]);
  assert.equal((await read({ ...args, columns: ['extra'] })).error.code, 'SCOPE_DENIED');
  row = { name: '', password: 'x'.repeat(300) };
  assert.equal((await read()).reason, 'item_bytes');
  row = { name: 'n'.repeat(226), password: 'x' };
  assert.ok(Buffer.byteLength(JSON.stringify(row)) <= 256);
  assert.equal((await read()).reason, 'item_bytes');
});

test('Redis cannot reconstruct sensitive values via offset fragments, binary values or encoded keys', () => {
  const row = { key: 'demo', offset: 0, value: base64(email), encoding: 'base64', bytes: email.length,
    complete: true, hasMore: false };
  const plan = { tool: 'redis_get', limit: 1 };
  const complete = maskReadRow({}, plan, row) as typeof row;
  assert.equal(complete.value, base64(maskedEmail));
  assert.equal(complete.bytes, Buffer.byteLength(maskedEmail));
  for (const part of [
    { ...row, value: base64('alic'), complete: false, hasMore: true, nextOffset: 4 },
    { ...row, value: base64('example.test'), offset: 6, complete: false },
    { ...row, value: '/w==' }, { ...row, value: base64('a\0b') }, { ...row, key: 'user:password:1', value: base64('example') },
    { ...row, key: { base64: '/w==' }, value: base64('example') },
  ]) {
    const result = maskReadRow({}, { tool: 'redis_get_range', limit: 1 }, part) as Record<string, unknown>;
    assert.equal(result.value, base64(redacted));
    assert.equal(result.masked, true);
  }
  assert.deepEqual(maskReadRow({}, { tool: 'redis_keys', limit: 1 }, { key: 'user:' + mobile }), { key: 'user:' + maskedMobile });
  for (const suffix of [mobile, email, '6222333344441234']) {
    const key = 'user:' + suffix;
    const masked = maskReadRow({}, plan, { ...row, key, value: base64('sample') }) as Record<string, unknown>;
    assert.notEqual(masked.key, key);
    assert.equal(masked.value, base64(redacted));
    assert.equal(masked.masked, true);
    assert.equal(masked.bytes, Buffer.byteLength(redacted));
  }
  assert.deepEqual(maskReadRow({}, { tool: 'redis_type', limit: 1 }, { key: { base64: '/w==' }, type: 'string' }),
    { key: redacted, type: 'string' });
});
