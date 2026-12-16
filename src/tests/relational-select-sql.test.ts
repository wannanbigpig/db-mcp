import assert from 'node:assert/strict';
import test from 'node:test';
import { compileNativeSelect, parsePostgresSelectSql } from '../runtime/relational-select-sql.js';

test('PostgreSQL schema reservations only apply to PostgreSQL', () => {
  for (const name of ['pg_sales', 'information_schema']) {
    assert.throws(() => parsePostgresSelectSql('SELECT id FROM items', 0, 1, name, [name]), { code: 'INVALID_ARGUMENT' });
    for (const engine of ['oracle', 'clickhouse'] as const) {
      const schema = engine === 'oracle' ? name.toUpperCase() : name;
      const sql = 'SELECT id FROM ' + schema + '.items';
      const result = compileNativeSelect(engine, sql, [], 1, schema, [schema]);
      assert.deepEqual(result.relations, [{ schema, table: engine === 'oracle' ? 'ITEMS' : 'items' }]);
      assert.throws(() => compileNativeSelect(engine, sql, [], 1, 'other', ['other']), { code: 'INVALID_ARGUMENT' });
    }
  }
});

test('native SELECT preserves quoted names, parameter identity, and the accepted row cap', () => {
  const oracle = compileNativeSelect('oracle',
    'SELECT x."partId", count(*) AS total FROM sales.ledger x JOIN sales.lines l ON x.id=l.id ' +
    'WHERE l.label=:2 OR l.label=:1 OR l.label=:2 GROUP BY x."partId" OFFSET 3 ROWS FETCH NEXT 100 ROWS ONLY',
    ['first', 'second'], 10, 'SALES', ['SALES']);
  assert.deepEqual(oracle.params, ['second', 'first', 'second']);
  assert.deepEqual(compileNativeSelect('oracle', 'SELECT id FROM ledger WHERE paid=:1', [true], 10, 'SALES', ['SALES']).params, [1]);
  assert.deepEqual(oracle.relations, [{ schema: 'SALES', table: 'LEDGER' }, { schema: 'SALES', table: 'LINES' }]);
  assert.match(oracle.text, /"partId".*COUNT.*:1.*:2.*:3.*OFFSET 3 ROWS FETCH FIRST 10 ROWS ONLY/);

  const clickhouse = compileNativeSelect('clickhouse',
    'SELECT count() AS n FROM events WHERE tag={p1:String} AND id>{p2:UInt64} LIMIT 200 OFFSET 2',
    ['text', '9007199254740993'], 10, 'reports', ['reports']);
  assert.deepEqual(clickhouse.relations, [{ schema: 'reports', table: 'events' }]);
  assert.deepEqual(clickhouse.params, ['text', '9007199254740993']);
  assert.match(clickhouse.text, /count \( \* \).*\{p1:String\}.*\{p2:UInt64\} LIMIT 10 OFFSET 2$/);
});

test('ClickHouse applies the tool limit to the union and preserves the last branch and plan', () => {
  const sql = 'SELECT id FROM a WHERE id={p1:UInt32} UNION ALL SELECT id FROM b LIMIT 3 OFFSET 2';
  const query = compileNativeSelect('clickhouse', sql, [1], 100, 'reports', ['reports']);
  assert.match(query.text, /^SELECT \* FROM \( SELECT .* UNION ALL SELECT .* LIMIT 3 OFFSET 2 \) LIMIT 100$/);
  assert.deepEqual(query.relations, [{ schema: 'reports', table: 'a' }, { schema: 'reports', table: 'b' }]);
  assert.equal(compileNativeSelect('clickhouse', sql, [1], 100, 'reports', ['reports'], 'EXPLAIN PLAN ').text,
    'EXPLAIN PLAN ' + query.text.slice('SELECT * FROM ( '.length, -' ) LIMIT 100'.length));
});

test('native SELECT rejects out-of-scope tables, unknown qualifiers, unsupported SQL and mismatched parameters', () => {
  for (const engine of ['oracle', 'clickhouse'] as const) {
    const schema = engine === 'oracle' ? 'PUBLIC_REPORTS' : 'public_reports';
    for (const sql of ['SELECT id FROM external.items', 'SELECT unbound.id FROM items', 'SELECT unknown_function(id) FROM items',
      'UPDATE items SET id=1', 'SELECT id FROM items; SELECT id FROM items', 'SELECT id FROM items FOR UPDATE']) {
      assert.throws(() => compileNativeSelect(engine, sql, [], 8, schema, [schema]), { code: 'INVALID_ARGUMENT' });
    }
    assert.throws(() => compileNativeSelect(engine, 'SELECT id FROM items', ['unused'], 8, schema, [schema]),
      { code: 'INVALID_ARGUMENT' });
  }
});
