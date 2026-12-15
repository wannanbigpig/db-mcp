import type { SourceConfig } from '../../config/v2.js';
import { postgresIdentifierPattern } from '../database-scope.js';
import { readError, SafeError, type ErrorCode } from '../errors.js';
import { ListProgress, ListRow } from '../pagination.js';
import type { ReadPlan } from '../policy.js';
import type { ReadAdapter } from '../sources.js';
import { oracleCatalog, oracleForeignKeyColumns, oracleForeignKeyTableGrant, oracleForeignKeyTarget, oracleIdentifierKey, oracleUserSchema } from './oracle-catalog.js';
import { versionedWriter } from './versioned-sql-write.js';
import type { WriteAdapter } from '../write-policy.js';
import { openOracle, openOracleTransaction, oracleFilterValue, type OracleConnection, type OracleOptions } from './oracle-driver.js';
import { readOracleNativeSql } from './oracle-native.js';

type Source = Extract<SourceConfig, { engine: 'oracle' }>;
type Row = Record<string, unknown>;
const id = (name: string) => {
  if (!postgresIdentifierPattern.test(name)) throw new SafeError('SCOPE_DENIED');
  return '"' + name + '"';
};
function unpackNames(value: unknown): string[] | undefined {
  if (typeof value !== 'string') return;
  const columns: string[] = [];
  let start = 0;
  while (start < value.length) {
    const colon = value.indexOf(':', start);
    if (colon < 0) return;
    const size = Number(value.slice(start, colon));
    if (!Number.isInteger(size) || size < 1 || size > 63) return;
    const name = value.slice(colon + 1, colon + 1 + size);
    if (name.length !== size || !postgresIdentifierPattern.test(name)) return;
    columns.push(name);
    start = colon + 1 + size;
  }
  return columns.length ? columns : undefined;
}

async function firstCatalogRow(connection: OracleConnection, sql: string, values: string[], signal: AbortSignal) {
  for await (const row of connection.query(sql, values, signal)) return row;
}

async function userSchema(connection: OracleConnection, schema: string, signal: AbortSignal) {
  return postgresIdentifierPattern.test(schema) &&
    !!await firstCatalogRow(connection, 'SELECT 1 "allowed" FROM SYS.DUAL WHERE ' + oracleUserSchema(':1'), [schema], signal);
}

async function foreignKeyMembers(connection: OracleConnection, owner: string, constraint: string, table: string, signal: AbortSignal) {
  const names = [owner, constraint, table];
  const row = await firstCatalogRow(connection, oracleForeignKeyColumns, [...names, ...names], signal);
  if (!row || Number(row.first) !== 1 || Number(row.last) !== Number(row.count)) return;
  return row.members;
}

export class OracleReadAdapter implements ReadAdapter {
  private readonly lifetime = new AbortController();
  private readonly pending = new Set<Promise<void>>();
  private unavailable?: (code: ErrorCode) => void;
  readonly writer?: WriteAdapter;
  constructor(private readonly source: Source, private readonly options: OracleOptions) {
    if (source.writes) this.writer = versionedWriter('oracle', async (caller, writing) => {
      const signal = AbortSignal.any([caller, this.lifetime.signal]);
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      this.pending.add(pending);
      const done = () => { finish(); this.pending.delete(pending); };
      try {
        const session = await openOracleTransaction(source, options, signal, writing);
        return { ...session, close: () => session.close().finally(done) };
      } catch (error) { done(); throw error; }
    });
  }
  onUnavailable(callback: (code: ErrorCode) => void) { this.unavailable = callback; }
  async connect() {
    // Opening the driver authenticates the connection and selects the configured target.
    const probe = openOracle(this.source, this.options, this.lifetime.signal).then(connection => connection.close());
    this.pending.add(probe);
    try { await probe; } finally { this.pending.delete(probe); }
  }
  async close() {
    this.lifetime.abort();
    await Promise.allSettled(this.pending);
  }
  async *read(plan: ReadPlan, caller: AbortSignal): AsyncIterable<unknown> {
    const signal = AbortSignal.any([caller, this.lifetime.signal]);
    signal.throwIfAborted();
    let finish!: () => void;
    const closed = new Promise<void>(resolve => { finish = resolve; });
    this.pending.add(closed);
    let connection: OracleConnection | undefined;
    try {
      connection = await openOracle(this.source, this.options, signal);
      if (plan.tool === 'ping') {
        // openOracle authenticates a fresh session and executes SET TRANSACTION READ ONLY.
        signal.throwIfAborted();
        yield { ok: true };
        return;
      }
      yield* this.execute(connection, plan, signal);
    } catch (error) {
      const safe = readError(error, this.source.engine);
      if (!signal.aborted && safe.details?.reason === 'source_connection_lost') this.unavailable?.('SOURCE_UNAVAILABLE');
      throw error;
    } finally {
      try { await connection?.close(); } finally { finish(); this.pending.delete(closed); }
    }
  }
  private async *execute(connection: OracleConnection, plan: ReadPlan, signal: AbortSignal) {
    const { source } = this;
    if (plan.relationalSql) {
      if (plan.relationalSql.engine !== 'oracle') throw new SafeError('SCOPE_DENIED');
      yield* readOracleNativeSql(connection, plan.relationalSql, signal);
      return;
    }
    const values: unknown[] = [];
    const bind = (value: unknown) => {
      values.push(value);
      return ':' + values.length;
    };
    const equalName = (field: string, value: string) => oracleIdentifierKey(field) + ' = ' + oracleIdentifierKey(bind(value));
    const oneOfNames = (field: string, items: readonly string[]) => items.length ?
      oracleIdentifierKey(field) + ' IN (' + items.map(item => oracleIdentifierKey(bind(item))).join(', ') + ')' : '1=0';
    const schema = plan.schema ?? source.access.schemas[0];
    if (source.access.discoverSchemas && plan.tool !== 'list_schemas' && !await userSchema(connection, schema, signal)) {
      throw new SafeError('SCOPE_DENIED');
    }
    if (plan.tool === 'select_rows') {
      // Resolve a real table or view in this database before querying its name.
      // Oracle also supports synonyms, including remote targets.
      const table = plan.target!;
      const lookup = 'SELECT "owner", "name" FROM (' + oracleCatalog.list_tables + ') meta WHERE ' +
        equalName('"owner"', schema) + ' AND ' + equalName('"name"', table);
      let visible = false;
      for await (const row of connection.query(lookup, values, signal)) {
        if (row.owner === schema && row.name === table) visible = true;
      }
      if (!visible) throw new SafeError('SCOPE_DENIED');
      const referenced = new Set([...(plan.fields ?? []), ...Object.keys(plan.filter ?? {}), ...(plan.orderBy ?? []).map(item => item.field)]);
      const types = new Map<string, string>();
      if (referenced.size) {
        values.length = 0;
        const columnsLookup = 'SELECT "owner", "tableName", "name", "type" FROM (' + oracleCatalog.describe_table + ') meta WHERE ' +
          equalName('"owner"', schema) + ' AND ' + equalName('"tableName"', table) + ' AND ' + oneOfNames('"name"', [...referenced]);
        for await (const row of connection.query(columnsLookup, values, signal)) {
          if (row.owner === schema && row.tableName === table && typeof row.name === 'string' && typeof row.type === 'string') {
            types.set(row.name, row.type);
          }
        }
        if ([...referenced].some(field => !types.has(field))) throw new SafeError('SCOPE_DENIED');
      }
      values.length = 0;
      const columns = plan.fields?.map(id).join(', ') ?? '*';
      const filters = Object.entries(plan.filter ?? {}).map(([key, value]) =>
        id(key) + (value === null ? ' IS NULL' : ' = ' + oracleFilterValue(types.get(key)!, value, bind)));
      const order = plan.orderBy?.map(({ field, direction }) => id(field) + (direction === 'asc' ? ' ASC' : ' DESC'));
      const sql = `SELECT ${columns} FROM ${id(schema)}.${id(table)}` +
        (filters.length ? ' WHERE ' + filters.join(' AND ') : '') + (order?.length ? ' ORDER BY ' + order.join(', ') : '') +
        ' FETCH FIRST ' + plan.limit + ' ROWS ONLY';
      try { yield* connection.query(sql, values, signal, 'structured'); }
      catch (error) {
        if (filters.length && error instanceof Error && 'code' in error && /^ORA-018\d{2}$/.test(String(error.code))) {
          throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_value', path: '$.where' });
        }
        throw error;
      }
      return;
    }
    if (!Object.hasOwn(oracleCatalog, plan.tool)) throw new SafeError('SCOPE_DENIED');
    const key = plan.tool as keyof typeof oracleCatalog;
    const offset = typeof plan.position === 'number' ? plan.position : 0;
    const page = ' OFFSET ' + offset + ' ROWS FETCH NEXT ' + (plan.limit + 1) + ' ROWS ONLY';
    if (key === 'list_foreign_keys') {
      const table = plan.target!;
      if (!await firstCatalogRow(connection, oracleForeignKeyTableGrant, [schema, table], signal)) return;
      const sql = oracleCatalog.list_foreign_keys + ' ORDER BY ' + oracleIdentifierKey('f.CONSTRAINT_NAME') + page;
      const constraints: Row[] = [];
      for await (const row of connection.query(sql, [schema, table, schema, table], signal)) constraints.push(row);
      for (const [index, constraint] of constraints.entries()) {
        if (index === plan.limit) { yield new ListProgress(offset + index, 'row_limit'); return; }
        if (constraint.owner !== schema || constraint.tableName !== table) continue;
        const result = await this.foreignKey(connection, schema, table, constraint, plan.fields, signal);
        if (result) yield new ListRow(result, offset + index + 1);
      }
      return;
    }
    const access = source.access;
    const configured = access.readScope === 'allowlist';
    const schemas = configured ? access.schemas.filter(s => access.tables.some(t => t.startsWith(s + '.'))) : access.schemas;
    const allowedTables = access.tables.filter(t => t.startsWith(schema + '.')).map(t => t.slice(schema.length + 1));
    const filters = [key === 'list_schemas' ?
      (access.discoverSchemas ? oracleUserSchema('meta."schema"') : oneOfNames('"schema"', schemas)) : equalName('"owner"', schema)];
    if (key === 'list_tables' && configured) filters.push(oneOfNames('"name"', allowedTables));
    const targetField = key === 'list_tables' ? 'name' : 'tableName';
    const batch = key === 'describe_table' ? plan.batch : undefined;
    if (batch) {
      const targets = batch.map(({ table, fields }) => '(' + equalName('"tableName"', table) +
        (fields ? ' AND ' + oneOfNames('"name"', fields) : '') + ')');
      filters.push('(' + targets.join(' OR ') + ')');
    } else {
      if (plan.target) filters.push(equalName('"' + targetField + '"', plan.target));
      if (key === 'describe_table' && plan.fields) filters.push(oneOfNames('"name"', plan.fields));
    }
    const sort = key === 'describe_table' ? (batch ? oracleIdentifierKey('"tableName"') + ', ' : '') + '"position"' :
      oracleIdentifierKey(key === 'list_schemas' ? '"schema"' : '"name"');
    const sql = 'SELECT * FROM (' + oracleCatalog[key] + ') meta WHERE ' + filters.join(' AND ') + ' ORDER BY ' + sort + page;
    let index = offset;
    for await (const row of connection.query(sql, values, signal)) {
      if (index === offset + plan.limit) { yield new ListProgress(index, 'row_limit'); return; }
      index++;
      if (key === 'list_schemas') {
        if (typeof row.schema !== 'string' || (access.discoverSchemas ? !postgresIdentifierPattern.test(row.schema) : !schemas.includes(row.schema))) continue;
      } else {
        if (row.owner !== schema || typeof row.name !== 'string') continue;
        const scope = batch?.find(item => item.table === row.tableName);
        if (batch ? !scope : plan.target && row[targetField] !== plan.target) continue;
        if (key === 'list_tables' && (!postgresIdentifierPattern.test(row.name) || (configured && !allowedTables.includes(row.name)))) continue;
        const fields = batch ? scope?.fields : plan.fields;
        if (key === 'describe_table' && fields && !fields.includes(row.name)) continue;
      }
      const result = this.metadata(key, row, plan.fields);
      if (result) yield new ListRow(batch ? { table: row.tableName, ...result } : result, index);
    }
  }
  private async foreignKey(connection: OracleConnection, schema: string, table: string, row: Row, fields: string[] | undefined, signal: AbortSignal) {
    const { name, refSchema, refConstraint } = row;
    if (typeof name !== 'string' || typeof refSchema !== 'string' || typeof refConstraint !== 'string') return;
    const { access } = this.source;
    if (access.discoverSchemas) {
      if (refSchema !== schema && !await userSchema(connection, refSchema, signal)) return;
    } else if (!access.schemas.includes(refSchema)) return;

    const members = await foreignKeyMembers(connection, schema, name, table, signal);
    const columns = unpackNames(members);
    if (!columns || (fields && columns.some(column => !fields.includes(column)))) return;

    const target = await firstCatalogRow(connection, oracleForeignKeyTarget, [refSchema, refConstraint, refSchema, refConstraint], signal);
    if (target?.owner !== refSchema || target.constraintName !== refConstraint || typeof target.tableName !== 'string') return;
    const refTable = target.tableName;
    if (!await firstCatalogRow(connection, oracleForeignKeyTableGrant, [refSchema, refTable], signal)) return;
    const refMembers = await foreignKeyMembers(connection, refSchema, refConstraint, refTable, signal);
    return this.metadata('list_foreign_keys', { ...row, members, refMembers, refTable }, fields);
  }

  private metadata(tool: keyof typeof oracleCatalog, row: Row, fields?: string[]) {
    if (tool === 'list_schemas') return { schema: row.schema };
    const { name, type, comment } = row;
    if (tool === 'list_tables') return { name, type, ...(typeof comment === 'string' && comment.length > 0 ? { comment } : {}) };
    if (tool === 'describe_table') return { name, type, nullable: Boolean(Number(row.nullable)), ...(typeof comment === 'string' && comment.length > 0 ? { comment } : {}) };
    const columns = unpackNames(row.members);
    if (!columns || (fields && columns.some(col => !fields.includes(col)))) return;
    if (tool === 'list_indexes') return { name, columns, type, unique: Boolean(Number(row.isUnique)) };
    const refSchema = String(row.refSchema), refTable = String(row.refTable);
    const refColumns = unpackNames(row.refMembers);
    const { access } = this.source;
    if (!refColumns || refColumns.length !== columns.length) return;
    if (access.readScope === 'allowlist') {
      const key = refSchema + '.' + refTable;
      if (!access.tables.includes(key)) return;
      const allowed = access.columns[key];
      if (allowed && refColumns.some(col => !allowed.includes(col))) return;
    }
    return { name, columns, referencedSchema: refSchema, referencedTable: refTable, referencedColumns: refColumns };
  }
}
