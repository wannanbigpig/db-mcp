import { SafeError } from '../errors.js';
import type { MysqlStatement, SqliteWritePlan } from '../write-policy.js';
import { digest, quote, versionOf, type EngineSource } from './shared.js';
import type { SqliteRequest, SqliteResponse } from './sqlite.js';
import { bind, columns, rowidKey, storedColumns, type SqliteDatabase } from './sqlite-driver.js';

const integerType = /^(?:TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|INT2|INT8)$/i;
const textType = /^(?:CHAR|VARCHAR|NCHAR|NVARCHAR|TEXT)(?:\s*\(\d+\))?$/i;
const unsafe = () => new SafeError('SCHEMA_UNSAFE');

function validate(db: SqliteDatabase, plan: SqliteWritePlan) {
  const { target, key, versionColumn } = plan;
  if (/^sqlite_/i.test(target) ||
      !db.prepare("SELECT 1 FROM pragma_table_list(?) WHERE schema = 'main' AND type = 'table' AND name = ? COLLATE BINARY").get(target, target) ||
      db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE").get(target)) throw unsafe();
  const fields = columns(db, target);
  const version = fields.find(c => c.name === versionColumn);
  if (!version?.notnull || version.pk || version.hidden || !integerType.test(version.type)) throw unsafe();
  const primary = fields.filter(c => c.pk);
  const alias = rowidKey(db, target, fields);
  if (!primary.length || primary.length !== Object.keys(key).length) throw unsafe();
  for (const column of primary) {
    if ((!column.notnull && column.name !== alias) || !Object.hasOwn(key, column.name) ||
        !(integerType.test(column.type) ? Number.isSafeInteger(key[column.name]) :
          textType.test(column.type) && typeof key[column.name] === 'string')) throw unsafe();
  }
  const changes = Object.keys(plan.values ?? {});
  if (changes.some(name => !fields.some(c => c.name === name && !c.pk && !c.hidden && c.name !== versionColumn))) throw unsafe();
  const modified = [...changes, versionColumn].map(name => name.toLowerCase());
  for (const relation of db.prepare("SELECT [from] FROM pragma_foreign_key_list(?, 'main')").iterate(target)) {
    if (modified.includes(String(relation.from).toLowerCase())) throw unsafe();
  }
  if (plan.action !== 'insert') {
    // Include inbound constraints from tables outside the read allowlist.
    // No cascading action may mutate additional rows on the user's behalf.
    const rule = plan.action === 'delete' ? 'on_delete' : 'on_update';
    const inbound = db.prepare("SELECT 1 FROM pragma_table_list() t, pragma_foreign_key_list(t.name,'main') r " +
      "WHERE t.schema = 'main' AND t.type = 'table' AND r.[table] = ? COLLATE NOCASE " +
      "AND r." + rule + " NOT IN ('NO ACTION','RESTRICT') LIMIT 1");
    if (inbound.get(target)) throw unsafe();
  }
}

function dml(plan: SqliteWritePlan, where: string): MysqlStatement {
  const target = 'main.' + quote(plan.target);
  // Override schema-level ON CONFLICT REPLACE or IGNORE policies explicitly.
  if (plan.action === 'insert') {
    const values = { ...plan.key, ...plan.values, [plan.versionColumn]: 0 };
    const names = Object.keys(values);
    return { sql: 'INSERT OR ABORT INTO ' + target + ' (' + names.map(quote).join(',') + ') VALUES (' +
      names.map(() => '?').join(',') + ')', params: Object.values(values) };
  }
  const version = quote(plan.versionColumn);
  const filter = ' WHERE ' + where + ' AND ' + version + ' = ?';
  const locating = [...Object.values(plan.key), plan.expectedVersion];
  if (plan.action === 'delete') return { sql: 'DELETE FROM ' + target + filter, params: locating };
  const next = plan.expectedVersion === Number.MAX_SAFE_INTEGER ? version : version + ' + 1';
  return { sql: 'UPDATE OR ABORT ' + target + ' SET ' + Object.keys(plan.values).map(name => quote(name) + ' = ?').join(',') +
    ', ' + version + ' = ' + next + filter, params: [...Object.values(plan.values), ...locating] };
}

// Compare actual stored types and bytes after SQLite affinity conversion.
// Captures live only in the short-lived child and never enter IPC or the journal.
function snapshot(db: SqliteDatabase, from: string, params: unknown[], fields: string[], budget: number) {
  const names = fields.map(quote);
  const sizes = names.map(name => 'COALESCE(length(CAST(' + name + ' AS BLOB)),0)').join(' + ');
  const length = db.prepare('SELECT ' + sizes + ' AS bytes' + from).get(...params)?.bytes;
  if (typeof length !== 'number' || length > budget) throw new SafeError('BUDGET_EXCEEDED');
  const statement = db.prepare('SELECT ' + storedColumns(names) + from);
  statement.setReadBigInts(true);
  const row = statement.get(...params);
  if (!row) throw unsafe();
  return Object.values(row);
}

export async function sqliteTransaction(db: SqliteDatabase, source: EngineSource<'sqlite'>,
  task: Extract<SqliteRequest['task'], { kind: 'preview' | 'write' }>, admit: () => Promise<void>): Promise<SqliteResponse> {
  const { plan } = task;
  let sent = false;
  try {
    db.exec(task.kind === 'preview' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    const fingerprint = digest({ schema: db.prepare('PRAGMA main.schema_version').get(),
      table: db.prepare("SELECT sql FROM main.sqlite_schema WHERE name = ? AND type = 'table'").get(plan.target) });
    if (task.kind === 'write' && task.fingerprint !== fingerprint) throw new SafeError('SCHEMA_CHANGED');
    validate(db, plan);
    const where = Object.keys(plan.key).map(name => quote(name) + ' COLLATE BINARY = ?').join(' AND ');
    const from = ' FROM main.' + quote(plan.target) + ' WHERE ' + where;
    const key = Object.values(plan.key).map(bind);
    const select = db.prepare('SELECT ' + quote(plan.versionColumn) + ' AS currentVersion' + from + ' LIMIT 2');
    select.setReadBigInts(true);
    const rows = select.all(...key);
    if (rows.length > 1 || (rows.length && typeof rows[0].currentVersion !== 'bigint')) throw unsafe();
    const current = rows.length ? versionOf(rows[0].currentVersion) : undefined;
    const matches = plan.action === 'insert' ? !rows.length : current === plan.expectedVersion;
    if (!matches) {
      if (task.kind === 'write') throw new SafeError(!rows.length ? 'TARGET_NOT_FOUND' : 'VERSION_CONFLICT');
      return { kind: 'preview', preview: { fingerprint, condition: !rows.length ? 'missing' : 'conflict' } };
    }
    const statement = dml(plan, where);
    const command = db.prepare(statement.sql);
    const params = statement.params.map(bind);
    if (task.kind === 'preview') return { kind: 'preview', preview: { fingerprint, condition: 'match', mysqlStatement: statement } };
    const capture = () => snapshot(db, from, key, Object.keys(plan.values!), source.budgets.maxItemBytes);
    const previous = plan.action === 'update' ? capture() : undefined;
    await admit();
    sent = true;
    const { changes } = command.run(...params);
    if (changes !== 1 || db.prepare('SELECT total_changes() AS n').get()?.n !== 1) throw unsafe();
    if (previous) {
      const updated = capture();
      if (previous.every((value, i) => value instanceof Uint8Array && updated[i] instanceof Uint8Array ?
        Buffer.compare(value, updated[i]) === 0 : Object.is(value, updated[i]))) {
        db.exec('ROLLBACK');
        return { kind: 'outcome', outcome: { state: 'success', effect: 'no_change', directAffected: 0, version: current } };
      }
      if (current === Number.MAX_SAFE_INTEGER) throw new SafeError('VERSION_LIMIT_REACHED');
    }
    const version = plan.action === 'insert' ? 0 : plan.action === 'update' ? plan.expectedVersion + 1 : undefined;
    if (version !== undefined && select.get(...key)?.currentVersion !== BigInt(version)) throw unsafe();
    db.exec('COMMIT');
    return { kind: 'outcome', outcome: { state: 'success', directAffected: 1, version,
      effect: plan.action === 'insert' ? 'inserted' : plan.action === 'update' ? 'updated' : 'deleted' } };
  } catch (error) {
    if (!sent) throw error instanceof SafeError ? error : new SafeError('SOURCE_UNAVAILABLE');
    try { db.exec('ROLLBACK'); }
    catch { return { kind: 'outcome', outcome: { state: 'unknown_outcome', code: 'WRITE_OUTCOME_UNKNOWN' } }; }
    return { kind: 'outcome', outcome: { state: 'failed', code: error instanceof SafeError ? error.code : 'WRITE_REJECTED' } };
  }
}
