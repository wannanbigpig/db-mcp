import test from 'node:test';
import assert from 'node:assert/strict';
import { compileMysqlExplain, parseMysqlSelectSql, previewMysqlSql } from '../runtime/mysql-select-sql.js';

test('native reads accept nested SELECTs and functions, but only EXPLAIN accepts locking clauses', () => {
  const sql = "SELECT a.id, (SELECT MAX(id) FROM history.events WHERE state=?) AS last_id " +
    'FROM (SELECT id FROM sales.orders WHERE id IN (SELECT id FROM crm.clients WHERE active=?)) a ' +
    'WHERE EXISTS (SELECT 1 FROM logs.entries m WHERE m.id=a.id ' +
    "AND JSON_UNQUOTE(JSON_EXTRACT(m.doc,'$.version'))=? AND m.ts<=(UTC_TIMESTAMP(3)+INTERVAL ? HOUR)) " +
    'ORDER BY ? FOR UPDATE SKIP LOCKED';
  const query = compileMysqlExplain('  ' + sql + '; \n', 5, 'JSON');
  assert.equal(query.text, 'EXPLAIN FORMAT=JSON ' + sql);
  assert.deepEqual(query.databases, ['history', 'sales', 'crm', 'logs']);
  assert.equal(previewMysqlSql(query.text, query.placeholderOffsets, ['open', true, '2', 8, 3]),
    query.text.replace('state=?', "state='open'").replace('active=?', 'active=TRUE')
      .replace('))=?', "))='2'").replace('INTERVAL ?', 'INTERVAL 8').replace('ORDER BY ?', 'ORDER BY CAST(3 AS SIGNED)'));
  for (const statement of [
    'SELECT id FROM (SELECT id FROM a) t', 'SELECT (SELECT id FROM t)', 'SELECT id FROM a WHERE id IN (SELECT id FROM b)',
    'SELECT id FROM a WHERE EXISTS (SELECT 1 FROM b)', "SELECT JSON_EXTRACT(doc,'$.id') FROM a",
    'SELECT UTC_TIMESTAMP(3)+INTERVAL 8 HOUR', 'SELECT a.id FROM a, b',
    'SELECT id FROM (SELECT id FROM orders) AS inner_orders', 'SELECT id FROM orders UNION SELECT id FROM customers',
  ]) {
    assert.equal(compileMysqlExplain(statement, 0).text, 'EXPLAIN FORMAT=TRADITIONAL ' + statement);
    assert.equal(parseMysqlSelectSql(statement, 0, 20).text, statement + ' LIMIT 20');
  }
  assert.throws(() => parseMysqlSelectSql(sql, 5, 20), { code: 'INVALID_ARGUMENT' });
});

test('pasted plans preserve the original query and nested limits while reads cap the outer result', () => {
  const sql = 'WITH ranked AS (SELECT a.id, ROW_NUMBER() OVER (PARTITION BY a.owner ORDER BY a.ts DESC) AS n ' +
    'FROM sales.orders a FORCE INDEX (by_owner) WHERE a.tag=? LIMIT 500) ' +
    'SELECT CASE WHEN n=1 THEN id ELSE 0 END AS chosen FROM ranked UNION ALL SELECT id FROM crm.events';
  const query = compileMysqlExplain('  eXpLaiN\n FoRmAt = jSoN\t' + sql + ';', 1, 'json');
  assert.equal(query.text, 'EXPLAIN FORMAT=JSON ' + sql);
  assert.deepEqual(query.databases, ['sales', 'crm']);
  assert.equal(previewMysqlSql(query.text, query.placeholderOffsets, ['x']), query.text.replace('?', "'x'"));
  assert.equal(compileMysqlExplain('DESCRIBE SELECT 1', 0).text, 'EXPLAIN FORMAT=TRADITIONAL SELECT 1');
  assert.equal(parseMysqlSelectSql(sql + ' LIMIT 150', 1, 100).text, sql + ' LIMIT 100');
  assert.throws(() => compileMysqlExplain('EXPLAIN FORMAT=TREE SELECT 1', 0, 'JSON'), { code: 'INVALID_ARGUMENT' });
});

test('plans preserve bound LIMIT and OFFSET values and support common reporting expressions', () => {
  const sql = "SELECT CAST(price AS DECIMAL(10,2)), GROUP_CONCAT(DISTINCT sku ORDER BY sku SEPARATOR ',') FROM orders " +
    'WHERE tag=? GROUP BY price LIMIT ? OFFSET ?';
  const result = compileMysqlExplain(sql, 3, 'tree');
  assert.equal(previewMysqlSql(result.text, result.placeholderOffsets, ['blue', 500, 2]),
    "EXPLAIN FORMAT=TREE " + sql.replace('tag=?', "tag='blue'").replace('LIMIT ? OFFSET ?', 'LIMIT 500 OFFSET 2'));
  assert.throws(() => compileMysqlExplain('SELECT CAST(price AS custom_type) FROM orders', 0), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => parseMysqlSelectSql(sql, 3, 100), { code: 'INVALID_ARGUMENT' });
});

test('only MySQL EXPLAIN ANALYZE accepts a single non-locking SELECT and TREE output', () => {
  const sql = 'SELECT id FROM sales.orders WHERE state = ? LIMIT ?';
  const plan = compileMysqlExplain('  explain\n AnAlYzE format = tree ' + sql + ';', 2, 'tree');
  assert.equal(plan.text, 'EXPLAIN ANALYZE FORMAT=TREE ' + sql);
  assert.deepEqual(plan.databases, ['sales']);
  assert.equal(previewMysqlSql(plan.text, plan.placeholderOffsets, ['paid', 500]),
    "EXPLAIN ANALYZE FORMAT=TREE SELECT id FROM sales.orders WHERE state = 'paid' LIMIT 500");
  const simple = 'EXPLAIN ANALYZE SELECT 1';
  assert.equal(compileMysqlExplain(simple, 0).text, simple);
  assert.equal(compileMysqlExplain(simple, 0, 'TREE').text, 'EXPLAIN ANALYZE FORMAT=TREE SELECT 1');
  for (const engine of ['mariadb', 'sqlite'] as const) {
    assert.throws(() => compileMysqlExplain(simple, 0, undefined, engine), { code: 'INVALID_ARGUMENT' });
  }
  assert.throws(() => parseMysqlSelectSql(simple, 0, 10), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => compileMysqlExplain(simple, 0, 'JSON'), { code: 'INVALID_ARGUMENT' });
  for (const body of ['FORMAT=TRADITIONAL SELECT 1', 'FORMAT=JSON SELECT 1', 'UPDATE t SET id=1', 'DELETE FROM t',
    'SELECT 1; SELECT 2', 'SELECT id INTO @id FROM t', 'SELECT * FROM t FOR UPDATE SKIP LOCKED',
    'SELECT * FROM t LOCK IN SHARE MODE', 'SELECT 1 WHERE EXISTS (SELECT id FROM t FOR SHARE)']) {
    assert.throws(() => compileMysqlExplain('EXPLAIN ANALYZE ' + body, 0), { code: 'INVALID_ARGUMENT' }, body);
  }
});

test('native EXPLAIN requires one supported SELECT', () => {
  for (const sql of [
    'EXPLAIN EXPLAIN SELECT 1', 'DESC ANALYZE SELECT 1', 'ANALYZE TABLE t', 'UPDATE t SET id=1', 'SELECT 1; SELECT 2',
    'EXPLAIN FOR CONNECTION 1', 'EXPLAIN FORMAT=JSON INTO @v SELECT 1', 'WITH t AS (DELETE FROM a) SELECT * FROM t',
    'SELECT /* report */ id FROM t', 'SELECT id INTO output FROM t', 'SELECT id FROM t FOR UPDATE SKIP',
    'SELECT id FROM t WHERE EXISTS (DELETE FROM t)', 'SELECT id FROM t WHERE id IN (SELECT custom_fn(id) FROM t)',
    'SELECT * FROM (SELECT id INTO output FROM t) a', 'SELECT (SELECT id FROM t; SELECT 1)',
    'SELECT JSON_UNQUOTE(custom_fn(id)) FROM t', 'SELECT id FROM t FOR UPDATE SKIP LOCKED; DELETE FROM t',
  ]) {
    assert.throws(() => compileMysqlExplain(sql, 0), { code: 'INVALID_ARGUMENT', details: { reason: 'unsupported_sql', path: '$.sql' } }, sql);
  }
  assert.throws(() => compileMysqlExplain('SELECT 1', 0, 'ANALYZE'), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => compileMysqlExplain('SELECT 1 WHERE EXISTS (SELECT ?)', 0), {
    code: 'INVALID_ARGUMENT', details: { reason: 'invalid_sql_params', path: '$.params' },
  });
});

test('native MySQL SELECT accepts a joined grouped query and binds only its placeholders', () => {
  const sql = [
    'SELECT c.`地区`, COUNT(DISTINCT o.id) AS total, SUM(o.amount) revenue',
    'FROM `customers` c LEFT JOIN orders AS o ON o.customer_id = c.id',
    "WHERE c.region IN (?, '华东;?') AND (o.created_at >= ? OR o.created_at IS NULL)",
    'GROUP BY c.`地区` HAVING COUNT(*) > ? ORDER BY revenue DESC;',
  ].join('\n');
  assert.deepEqual(parseMysqlSelectSql(sql, 3, 20), {
    text: sql.slice(0, -1) + ' LIMIT 20', databases: [], tables: ['`customers`', 'orders'],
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
    tables: ['`Warehouse-East`.customers', 'Orders.orders', 'Counted.table_name'],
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
    'SELECT a.id FROM a, b FOR UPDATE',
    'SELECT id FROM (SELECT id FROM orders FOR UPDATE) AS inner_orders',
    'SELECT id FROM orders UNION DELETE FROM customers',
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

test('window, CASE and interval expressions keep existing SQLite identifiers usable', () => {
  const sql = 'SELECT end, over, interval, t.end AS end_time FROM periods t';
  assert.equal(parseMysqlSelectSql(sql, 0, 100).text, sql + ' LIMIT 100');
  assert.equal(compileMysqlExplain(sql, 0, undefined, 'sqlite').text, 'EXPLAIN QUERY PLAN ' + sql);
});

test('native MySQL SELECT rejects missing or extra bound values', () => {
  for (const paramCount of [0, 2]) {
    assert.throws(() => parseMysqlSelectSql('SELECT id FROM orders WHERE id = ?', paramCount, 20), {
      code: 'INVALID_ARGUMENT', details: { reason: 'invalid_sql_params', path: '$.params' },
    });
  }
});
