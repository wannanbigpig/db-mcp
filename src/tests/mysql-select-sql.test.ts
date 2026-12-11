import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMysqlSelectSql, previewMysqlSql } from '../runtime/mysql-select-sql.js';

test('native MySQL SELECT accepts a joined grouped query and binds only its placeholders', () => {
  const sql = [
    'SELECT c.`地区`, COUNT(DISTINCT o.id) AS total, SUM(o.amount) revenue',
    'FROM `customers` c LEFT JOIN orders AS o ON o.customer_id = c.id',
    "WHERE c.region IN (?, '华东;?') AND (o.created_at >= ? OR o.created_at IS NULL)",
    'GROUP BY c.`地区` HAVING COUNT(*) > ? ORDER BY revenue DESC;',
  ].join('\n');
  assert.deepEqual(parseMysqlSelectSql(sql, 3, 20), {
    text: sql.slice(0, -1) + ' LIMIT 20', databases: [],
    placeholderOffsets: [sql.indexOf('?,'), sql.indexOf('? OR'), sql.indexOf('? ORDER')].map(offset => ({ offset })),
  });
  assert.equal(parseMysqlSelectSql("select 'O''Brien', `name``suffix` from users;", 0, 3).text,
    "select 'O''Brien', `name``suffix` from users LIMIT 3");
  assert.equal(parseMysqlSelectSql('SELECT a.* FROM a JOIN b USING (id)', 0, 10).text,
    'SELECT a.* FROM a JOIN b USING (id) LIMIT 10');
  assert.equal(parseMysqlSelectSql("SELECT '-- /* # ?' AS note", 0, 3).text, "SELECT '-- /* # ?' AS note LIMIT 3");
});

test('native MySQL SELECT reports explicit schemas in both relations and column qualifiers', () => {
  const sql = 'SELECT `Warehouse-East`.customers.*, Orders.orders.id, Counted.table_name.id FROM `Warehouse-East`.customers ' +
    'JOIN Orders.orders ON Orders.orders.customer_id = `Warehouse-East`.customers.id JOIN Counted.table_name ON Counted.table_name.id = Orders.orders.id';
  assert.deepEqual(parseMysqlSelectSql(sql, 0, 20), {
    text: sql + ' LIMIT 20', databases: ['Warehouse-East', 'Orders', 'Counted'], placeholderOffsets: [],
  });
  assert.deepEqual(parseMysqlSelectSql('SELECT id FROM `Office``East`.customers', 0, 20).databases, ['Office`East']);
  assert.deepEqual(parseMysqlSelectSql('SELECT Office.customers.id FROM customers', 0, 20).databases, ['Office']);
  assert.deepEqual(parseMysqlSelectSql('SELECT t.id FROM Stock.items t JOIN Shipping.orders USING (id)', 0, 20).databases,
    ['Stock', 'Shipping']);
});

test('native MySQL SELECT caps its literal row count and preserves the original offset', () => {
  assert.equal(parseMysqlSelectSql(' SELECT id FROM orders LIMIT 300 OFFSET 7; ', 0, 20).text,
    'SELECT id FROM orders LIMIT 20 OFFSET 7');
  assert.equal(parseMysqlSelectSql('SELECT id FROM orders LIMIT 7, 300', 0, 20).text,
    'SELECT id FROM orders LIMIT 7, 20');
  assert.equal(parseMysqlSelectSql('SELECT id FROM orders LIMIT 10', 0, 20).text,
    'SELECT id FROM orders LIMIT 10');
  assert.equal(parseMysqlSelectSql('SELECT id FROM orders LIMIT 0', 0, 20).text,
    'SELECT id FROM orders LIMIT 0');
});

test('native MySQL approval renders only actual placeholders and keeps the enforced LIMIT', () => {
  const params = ["O'Neil?", -7, true, false, null, '\\n\x00\u202e'];
  const query = parseMysqlSelectSql(" \nSELECT '?' AS `?`, ?label, 10-? AS delta, ?, ?, ?, ? LIMIT 99 OFFSET 4; \n", params.length, 2);
  assert.equal(previewMysqlSql(query.text, query.placeholderOffsets, params),
    "SELECT '?' AS `?`, 'O''Neil?' label, 10- -7 AS delta, TRUE, FALSE, NULL, _utf8mb4 X'5c6e00e280ae' LIMIT 2 OFFSET 4");
  assert.equal(query.text, "SELECT '?' AS `?`, ?label, 10-? AS delta, ?, ?, ?, ? LIMIT 2 OFFSET 4");
  const queryWithoutParams = parseMysqlSelectSql("SELECT COUNT(*) AS total FROM reports WHERE name = '?'", 0, 2);
  assert.equal(previewMysqlSql(queryWithoutParams.text, queryWithoutParams.placeholderOffsets, []), queryWithoutParams.text);
});

test('native MySQL approval keeps GROUP BY and ORDER BY parameters from appearing as column ordinals', () => {
  const sql = 'SELECT label, COUNT(*) AS total FROM reports WHERE id = ? ' +
    'GROUP BY ?, label, ((-?)) ORDER BY ? DESC, +((?)), total + ?, ?';
  const params = [42, 1, 2, 1, -3, 4, 1.5];
  const query = parseMysqlSelectSql(sql, params.length, 20);
  assert.equal(previewMysqlSql(query.text, query.placeholderOffsets, params),
    'SELECT label, COUNT(*) AS total FROM reports WHERE id = 42 ' +
    'GROUP BY CAST(1 AS SIGNED), label, ((-CAST(2 AS SIGNED))) ' +
    'ORDER BY CAST(1 AS SIGNED) DESC, +((CAST(-3 AS SIGNED))), total + 4, 1.5 LIMIT 20');
  assert.equal(query.text, sql + ' LIMIT 20');
});

test('native MySQL SELECT fails closed on unsupported SQL and source qualifiers', () => {
  const invalid = [
    'UPDATE orders SET total = 10',
    'INSERT INTO orders (id) VALUES (1)',
    'DELETE FROM orders WHERE id = 1',
    'SELECT id FROM orders; SELECT id FROM orders',
    'SELECT id FROM orders; UPDATE orders SET total = 10',
    'SELECT id FROM orders; INSERT INTO orders (id) VALUES (1)',
    'SELECT id FROM orders; DELETE FROM orders WHERE id = 1',
    'SELECT id FROM orders UPDATE',
    'SELECT /* report */ id FROM orders',
    'SELECT id FROM orders FOR UPDATE',
    'SELECT id INTO destination FROM orders',
    'SELECT id INTO @result FROM orders',
    'SELECT custom_total(amount) FROM orders',
    'SELECT COUNT (*) FROM orders',
    'SELECT `COUNT`(*) FROM orders',
    'SELECT id FROM another.extra.orders',
    'SELECT a.id FROM a JOIN `other`.`extra`.`b` ON a.id = b.id',
    'SELECT other.COUNT(id) FROM orders',
    'SELECT other.extra.orders.id FROM orders',
    'SELECT a.id FROM a, b',
    'SELECT id FROM (SELECT id FROM orders) AS inner_orders',
    'SELECT id FROM orders UNION SELECT id FROM customers',
    'SELECT id FROM orders LIMIT ?',
    'SELECT id FROM orders LIMIT -1',
    'SELECT id FROM orders LIMIT 18446744073709551616',
    'SELECT "id" FROM orders',
    "SELECT '\\x' FROM orders",
    'SELECT ' + '('.repeat(33) + '1' + ')'.repeat(33),
    'SELECT 1' + ', 1'.repeat(512),
    "SELECT '" + '华'.repeat(3000) + "'",
  ];
  for (const sql of invalid) {
    assert.throws(() => parseMysqlSelectSql(sql, 0, 20), {
      code: 'INVALID_ARGUMENT', details: { reason: 'unsupported_sql', path: '$.sql' },
    });
  }
});

test('native MySQL SELECT rejects missing or extra bound values', () => {
  for (const paramCount of [0, 2]) {
    assert.throws(() => parseMysqlSelectSql('SELECT id FROM orders WHERE id = ?', paramCount, 20), {
      code: 'INVALID_ARGUMENT', details: { reason: 'invalid_sql_params', path: '$.params' },
    });
  }
});
