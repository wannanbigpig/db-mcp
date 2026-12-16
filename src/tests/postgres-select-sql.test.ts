import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePostgresSelectSql, previewPostgresSql } from '../runtime/relational-select-sql.js';

const parse = (sql: string, count = 0, limit = 30) =>
  parsePostgresSelectSql(sql, count, limit, 'sales', ['sales', 'reports']);

test('PostgreSQL native SELECT respects case-sensitive schema reservations after identifier folding', () => {
  for (const schema of ['PG_SALES', 'Pg_Sales', 'INFORMATION_SCHEMA']) {
    const parseName = (sql: string) => parsePostgresSelectSql(sql, 0, 1, schema, [schema]);
    for (const name of ['orders', '"' + schema + '".orders']) {
      assert.deepEqual(parseName('SELECT id FROM ' + name).relations, [{ schema, table: 'orders' }]);
    }
    assert.throws(() => parseName('SELECT id FROM ' + schema + '.orders'), { code: 'INVALID_ARGUMENT' });
  }
});

test('PostgreSQL native SELECT binds relations and aggregates and preserves PostgreSQL parameters', () => {
  const result = parse(`SELECT o.id, count(*) AS n FROM orders AS o JOIN reports.items AS i ON i.order_id = o.id
    WHERE i.label = $2 AND o.id >= $1 AND i.note = '$2' GROUP BY o.id LIMIT 999 OFFSET 2;`, 2);
  assert.deepEqual(result.relations, [{ schema: 'sales', table: 'orders' }, { schema: 'reports', table: 'items' }]);
  assert.match(result.text, /FROM ONLY "sales"\."orders" AS o JOIN ONLY "reports"\."items" AS i/);
  assert.match(result.text, /pg_catalog\.count\(\*\)/);
  assert.match(result.text, /LIMIT 30 OFFSET 2$/);
  const preview = previewPostgresSql(result.text, result.placeholderOffsets, [7, "O'Reilly"]);
  assert.match(preview, /label = E'O''Reilly' AND o\.id >= 7 AND i\.note = '\$2'/);
});

test('PostgreSQL native SELECT requires a supported query and exactly the numbered parameters used', () => {
  for (const sql of [
    'SELECT * FROM internal.orders', 'SELECT * FROM pg_catalog.pg_class', 'SELECT * FROM pg_temp.orders',
    'SELECT * FROM "sales".orders FOR UPDATE', 'SELECT * INTO backup FROM orders',
    'SELECT pg_catalog.set_config(\'x\', \'y\', true) FROM orders', 'SELECT unsafe() FROM orders',
    'SELECT id::custom_type FROM orders', 'SELECT * FROM orders; SELECT * FROM orders',
    'SELECT id FROM orders WHERE id IN (SELECT id FROM private.items)', 'SELECT * FROM orders /* text */',
    'SELECT * FROM ONLY orders', 'SELECT * FROM orders *', 'SELECT * FROM orders LIMIT ALL',
    'SELECT id FROM orders WHERE id = $01', 'SELECT id FROM orders WHERE id = $$a$$',
  ]) assert.throws(() => parse(sql), { code: 'INVALID_ARGUMENT' }, sql);
  for (const [sql, count] of [['SELECT id FROM orders WHERE id = $2', 2], ['SELECT id FROM orders WHERE id = $1', 0],
    ['SELECT id FROM orders', 1]] as const) assert.throws(() => parse(sql, count), { code: 'INVALID_ARGUMENT' });
  const repeated = parse('SELECT id FROM orders WHERE id = $1 OR owner = $1', 1);
  assert.equal(repeated.placeholderOffsets.length, 2);
  assert.match(repeated.text, /LIMIT 30$/);
});

test('PostgreSQL approval renders parameter expressions without changing them to an ordinal or comment', () => {
  const result = parse('SELECT id-$1 AS adjusted FROM orders WHERE id > $2 GROUP BY id, ($2) ORDER BY $2', 2);
  const preview = previewPostgresSql(result.text, result.placeholderOffsets, [-6, 2]);
  assert.match(preview, /id-\(-6\) AS adjusted/);
  assert.match(preview, /WHERE id > 2 GROUP BY id, \(CAST\(2 AS pg_catalog.int8\)\) ORDER BY CAST\(2 AS pg_catalog.int8\)/);
});
