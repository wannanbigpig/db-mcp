import { SafeError } from '../errors.js';
import { supportsPagination } from '../pagination.js';
import type { ReadPlan } from '../policy.js';
import { mysqlIdentifierPattern } from '../database-scope.js';
import { quote, type EngineSource } from './shared.js';
import { bind, columns, rowidKey, storedColumns, type Column, type SqliteDatabase } from './sqlite-driver.js';

type Source = EngineSource<'sqlite'>;

function visible(source: Source, name: string) {
  return mysqlIdentifierPattern.test(name) && !/^sqlite_/i.test(name) &&
    (source.access.readScope === 'database' || source.access.tables.includes(name));
}

function* indexes(db: SqliteDatabase, plan: ReadPlan, fields: Column[]) {
  const allowed = (name: string) => !plan.fields || plan.fields.includes(name);
  const alias = rowidKey(db, plan.target!, fields);
  if (alias && allowed(alias)) yield { name: 'PRIMARY', columns: [alias], type: 'ROWID', unique: true };
  const list = db.prepare("SELECT name, [unique], partial FROM pragma_index_list(?, 'main') ORDER BY name");
  const keys = db.prepare("SELECT name FROM pragma_index_xinfo(?, 'main') WHERE [key] = 1 ORDER BY seqno");
  for (const index of list.iterate(plan.target)) {
    const names = keys.all(index.name).map(row => row.name);
    // Expression keys have no column name. Never expose just the remaining
    // subset of a compound or partially authorized index.
    if (names.length && names.every(name => typeof name === 'string' && allowed(name))) {
      yield { name: index.name, columns: names, type: 'BTREE', unique: Boolean(index.unique),
        ...(index.partial ? { partial: true } : {}) };
    }
  }
}

function* foreignKeys(db: SqliteDatabase, source: Source, plan: ReadPlan, fields: Column[]) {
  const references = db.prepare("SELECT id, [table], [from], [to] FROM pragma_foreign_key_list(?, 'main') ORDER BY id, seq");
  const grouped = new Map<number, { table: string; from: string[]; to: (string | null)[] }>();
  for (const row of references.iterate(plan.target)) {
    const id = Number(row.id);
    if (!grouped.has(id)) grouped.set(id, { table: String(row.table), from: [], to: [] });
    const relation = grouped.get(id)!;
    relation.from.push(String(row.from));
    relation.to.push(row.to === null ? null : String(row.to));
  }
  // Resolve the exact catalog spelling. SQLite itself folds ASCII names,
  // while the MCP table and column grants are case-sensitive.
  const table = db.prepare("SELECT name FROM pragma_table_list(?) WHERE schema = 'main' AND type = 'table'");
  const resolve = (entries: Column[], name: string) => entries.find(entry =>
    entry.name.replace(/[A-Z]/g, c => c.toLowerCase()) === name.replace(/[A-Z]/g, c => c.toLowerCase()))?.name;
  for (const [id, relation] of grouped) {
    const parent = table.get(relation.table)?.name;
    if (typeof parent !== 'string' || !visible(source, parent)) continue;
    const parentFields = columns(db, parent);
    const allowed = Object.hasOwn(source.access.columns, parent) ? source.access.columns[parent] : undefined;
    const sourceNames = relation.from.map(name => resolve(fields, name));
    const primary = parentFields.filter(field => field.pk).sort((a, b) => a.pk - b.pk);
    // REFERENCES parent, without a column list, refers to its entire primary key.
    if (relation.to.includes(null) && primary.length !== relation.to.length) continue;
    const parentNames = relation.to.map((name, i) => name === null ? primary[i].name : resolve(parentFields, name));
    if (sourceNames.some(name => !name || (plan.fields && !plan.fields.includes(name))) ||
        parentNames.some(name => !name || (allowed && !allowed.includes(name)))) continue;
    yield { name: 'fk_' + id, columns: sourceNames, referencedSchema: 'main',
      referencedTable: parent, referencedColumns: parentNames };
  }
}

function scalar(value: unknown): unknown {
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value instanceof Uint8Array) return { base64: Buffer.from(value).toString('base64') };
  return value;
}

function* query(db: SqliteDatabase, sql: string, params: unknown[]) {
  const names = db.prepare(sql).columns().map(column => column.name);
  if (new Set(names).size !== names.length) {
    throw new SafeError('INVALID_ARGUMENT', { reason: 'duplicate_result_columns', path: '$.sql' });
  }
  // The CTE name uses a newline excluded by the SQL grammar. The wrapper
  // references only synthetic ordinal names, never user aliases.
  const decoder = new TextDecoder(String(db.prepare('PRAGMA encoding').get()?.encoding), { fatal: true, ignoreBOM: true });
  const aliases = names.map((_, i) => 'x' + i);
  const statement = db.prepare('WITH "mcp\nrows"(' + aliases.join(',') + ') AS (' + sql + ') SELECT ' +
    storedColumns(aliases) + ' FROM "mcp\nrows"');
  statement.setReadBigInts(true);
  for (const row of statement.iterate(...params.map(bind))) {
    yield Object.fromEntries(names.map((name, i) => {
      const value = row['v' + i];
      return [name, row['t' + i] === 'text' ? decoder.decode(value as Uint8Array) : scalar(value)];
    }));
  }
}

function* read(db: SqliteDatabase, source: Source, plan: ReadPlan): Generator<Record<string, unknown>> {
  if (plan.batch) {
    // Share one worker and read transaction, retaining the single-table checks.
    for (const { table, fields } of plan.batch) {
      for (const row of read(db, source, { ...plan, target: table, fields, batch: undefined })) {
        yield { ...row, table };
      }
    }
    return;
  }
  if (plan.mysqlSql) {
    if (plan.tool === 'mysql_explain') {
      // EXPLAIN is a top-level statement, so it cannot use query()'s CTE wrapper.
      for (const row of db.prepare(plan.mysqlSql.text).iterate(...plan.mysqlSql.params.map(bind))) {
        yield Object.fromEntries(Object.entries(row).map(([name, value]) => [name, scalar(value)]));
      }
      return;
    }
    yield* query(db, plan.mysqlSql.text, plan.mysqlSql.params);
    return;
  }
  const target = plan.target!;
  if (plan.tool === 'list_tables') {
    const list = db.prepare("SELECT name, type FROM pragma_table_list() WHERE schema = 'main' AND type IN ('table','view') ORDER BY name");
    for (const { name, type } of list.iterate()) {
      if (typeof name === 'string' && (!target || name === target) && visible(source, name)) {
        yield { name, type: type === 'table' ? 'BASE TABLE' : 'VIEW' };
      }
    }
    return;
  }
  const type = db.prepare("SELECT type FROM pragma_table_list(?) WHERE schema = 'main' AND name = ? COLLATE BINARY").get(target, target)?.type;
  if (type !== 'table' && type !== 'view' || !visible(source, target)) throw new SafeError('SCOPE_DENIED');
  const fields = columns(db, target);
  if (plan.tool === 'describe_table') {
    const alias = rowidKey(db, target, fields);
    for (const column of fields) {
      if (!plan.fields || plan.fields.includes(column.name)) {
        yield { name: column.name, type: column.type, nullable: !column.notnull && column.name !== alias };
      }
    }
    return;
  }
  if (plan.tool === 'list_indexes') return yield* indexes(db, plan, fields);
  if (plan.tool === 'list_foreign_keys') return yield* foreignKeys(db, source, plan, fields);
  const requested = [...(plan.fields ?? []), ...Object.keys(plan.filter ?? {}), ...(plan.orderBy ?? []).map(o => o.field)];
  if (requested.some(name => !fields.some(column => column.name === name))) throw new SafeError('SCOPE_DENIED');
  const params: unknown[] = [];
  const conditions = Object.entries(plan.filter ?? {}).map(([key, value]) => {
    if (value === null) return quote(key) + ' IS NULL';
    params.push(value);
    return quote(key) + ' = ?';
  });
  let sql = 'SELECT ' + (plan.fields?.map(quote).join(',') ?? '*') + ' FROM main.' + quote(target);
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  if (plan.orderBy?.length) sql += ' ORDER BY ' + plan.orderBy.map(o => quote(o.field) + ' ' + o.direction).join(',');
  sql += ' LIMIT ' + plan.limit;
  if (plan.tool === 'mysql_explain') {
    if (type !== 'table') throw new SafeError('SCOPE_DENIED', { reason: 'explain_base_table_required', path: '$.table' });
    const details = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params.map(bind)).map(row => String(row.detail));
    yield { type: details.some(item => item.startsWith('SEARCH ')) ? 'SEARCH' : 'SCAN',
      ...(!plan.hideIndexDetails && { details }) };
    return;
  }
  if (plan.tool !== 'select_rows') throw new SafeError('SCOPE_DENIED');
  yield* query(db, sql, params);
}

export function sqliteRead(db: SqliteDatabase, source: Source, plan: ReadPlan) {
  const rows = [];
  const offset = typeof plan.position === 'number' ? plan.position : 0;
  const limit = plan.limit + (supportsPagination(plan.tool) || (plan.tool === 'mysql_explain' && plan.mysqlSql) ? 1 : 0);
  let skipped = 0, bytes = 0;
  for (const row of read(db, source, plan)) {
    if (skipped++ < offset) continue;
    const size = Buffer.byteLength(JSON.stringify(row));
    if (size > source.budgets.maxItemBytes) return { rows, stopped: 'item_bytes' as const };
    rows.push(row);
    bytes += size;
    // Keep the first overflow row for the dispatcher's escaped-wire accounting.
    if (rows.length >= limit) break;
    if (bytes > source.budgets.maxResponseBytes) return { rows, stopped: 'response_bytes' as const };
  }
  return { rows };
}
