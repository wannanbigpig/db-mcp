import mysql, { type Connection, type ConnectionOptions, type ExecuteValues, type FieldPacket, type RowDataPacket, type ResultSetHeader } from 'mysql2';
import type { Duplex, Readable } from 'node:stream';
import type { ReadPlan } from '../policy.js';
import { markJsonColumns } from '../masking.js';
import { ListRow, supportsPagination } from '../pagination.js';
import { mysqlIdentifierPattern } from '../tool-catalog.js';
import { databaseDenied, databaseKey, mysqlDatabaseDiscoveryPattern } from '../database-scope.js';
import type { ReadAdapter } from '../sources.js';
import { connectionError, SafeError, type ErrorCode } from '../errors.js';
import type { MysqlStatement, MysqlWritePlan, WriteAdapter, WriteHooks, WriteOutcome, WritePreview } from '../write-policy.js';
import { abortable, check, digest, quote, versionOf, type EngineSource } from './shared.js';

type MysqlSource = EngineSource<'mysql' | 'mariadb'>;

// SHOW GRANTS (without FOR) also includes MySQL's mandatory roles. Accept only
// direct SELECT grants, SELECT-only partial revokes and implicit global USAGE.
const privilegeRecipient = / (TO|FROM) `(?:[^`]|``)*`@`(?:[^`]|``)*`$/u;
// MySQL repeats SELECT when a table-level grant and column grants coexist.
const selectTableGrant = /^GRANT SELECT(?:(?:, SELECT)? \(`(?:[^`]|``)+`(?:, `(?:[^`]|``)+`)*\))? ON `(?:[^`]|``)+`\.`(?:[^`]|``)+`$/u;
const selectDatabaseGrant = /^GRANT SELECT ON `(?:[^`]|``)+`\.\*$/u;
const selectRevoke = /^REVOKE SELECT ON `(?:[^`]|``)+`\.\*$/u;

async function readGrants(connection: Connection, timeout: number, signal: AbortSignal) {
  const options = { sql: 'SHOW GRANTS', rowsAsArray: true, disableEval: true, timeout };
  const [rows] = await abortable(connection.promise().query<RowDataPacket[][]>(options), signal);
  return rows;
}

// MariaDB includes the authentication clause in SHOW GRANTS for the current
// user. Only strip known authentication, TLS and resource restrictions.
// Role grants, grant options and any unrecognized clauses still fail closed.
const mariaResourceLimits = / WITH(?: MAX_(?:QUERIES_PER_HOUR|UPDATES_PER_HOUR|CONNECTIONS_PER_HOUR|USER_CONNECTIONS|STATEMENT_TIME) \d+(?:\.\d+)?)+$/u;
const mariaAuthSuffix = /(?: IDENTIFIED BY PASSWORD '\*[A-F0-9]{40}')?(?: REQUIRE (?:SSL|X509))?$/u;

async function requireNativeReadGrants(connection: Connection, timeout: number, signal: AbortSignal, maria: boolean) {
  const rows = await readGrants(connection, timeout, signal);
  let hasSelect = false;
  const allowed = rows.every(row => {
    const line: unknown = row[0];
    if (typeof line !== 'string') return false;
    const grant = maria ? line.replace(mariaResourceLimits, '').replace(mariaAuthSuffix, '') : line;
    const recipient = privilegeRecipient.exec(grant);
    if (!recipient) return false;
    const privilege = grant.slice(0, recipient.index);
    if (recipient[1] === 'FROM') return selectRevoke.test(privilege);
    if (privilege === 'GRANT USAGE ON *.*') return true;
    if (privilege !== 'GRANT SELECT ON *.*' && !selectDatabaseGrant.test(privilege) && !selectTableGrant.test(privilege)) return false;
    hasSelect = true;
    return true;
  });
  if (!allowed || !hasSelect) throw new SafeError('SCOPE_DENIED', { reason: 'unsafe_mysql_grants' });
}

const mysqlColumnPrivilege = /(?:SELECT|INSERT|UPDATE|REFERENCES) \(`(?:[^`]|``)+`(?:, `(?:[^`]|``)+`)*\)/gu;
const mysqlObjectGrant = /^(GRANT|REVOKE) ([A-Z_ ]+(?:, [A-Z_ ]+)*) ON (`(?:[^`]|``)+`|\*)\.(`(?:[^`]|``)+`|\*) (?:TO|FROM) /u;

function hasCompleteTableSelect(rows: unknown[][], database: string, table: string): boolean {
  let granted = false;
  for (const [line] of rows) {
    if (typeof line !== 'string') return false;
    // SHOW GRANTS can combine SELECT and SELECT (columns) on one line.
    // Keep column grants distinct, including commas inside quoted identifiers.
    const match = mysqlObjectGrant.exec(line.startsWith('GRANT ') ? line.replace(mysqlColumnPrivilege, 'COLUMN_PRIVILEGE') : line);
    // An unrecognized revoke could take precedence over a global SELECT grant.
    if (!match) {
      if (line.startsWith('REVOKE ')) return false;
      continue;
    }
    const [, action, privileges, schema, target] = match;
    if (!privileges.split(', ').some(privilege => privilege === 'SELECT' || privilege === 'ALL PRIVILEGES')) continue;
    if (action === 'REVOKE' && (schema === '*' || schema.toLowerCase() === quote(database).toLowerCase())) return false;
    if (action === 'GRANT' && (schema === '*' && target === '*' || schema === quote(database) &&
        (target === '*' || target === quote(table)))) granted = true;
  }
  return granted;
}

const binary = (name: string) => `CAST(${name} AS BINARY)`;
const exact = (left: string, right: string) => `${binary(left)} = ${binary(right)}`;
const boundNames = (names: readonly string[]) => names.map(() => 'CAST(? AS BINARY)').join(',');
const selectable = (alias: string) => `FIND_IN_SET('select', ${alias}.PRIVILEGES) > 0`;

function sourceTarget(alias: string) {
  return `${exact(`${alias}.TABLE_SCHEMA`, '?')} AND ${exact(`${alias}.TABLE_NAME`, '?')}`;
}

function groupedMysqlMetadata(source: MysqlSource, plan: ReadPlan, database: string, offset: number) {
  const foreignKey = plan.tool === 'list_foreign_keys';
  const catalog = foreignKey ? 'KEY_COLUMN_USAGE' : 'STATISTICS';
  const name = foreignKey ? 'CONSTRAINT_NAME' : 'INDEX_NAME';
  const order = foreignKey ? 'ORDINAL_POSITION' : 'SEQ_IN_INDEX';
  const where = foreignKey ? ' AND REFERENCED_TABLE_NAME IS NOT NULL' : '';
  const params: ExecuteValues[] = [database, plan.target!];
  const denied: string[] = [`NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS AS source_column WHERE ` +
    `${exact('source_column.TABLE_SCHEMA', 'part.TABLE_SCHEMA')} AND ${exact('source_column.TABLE_NAME', 'part.TABLE_NAME')} AND ` +
    `${exact('source_column.COLUMN_NAME', 'part.COLUMN_NAME')} AND ${selectable('source_column')})`];
  if (plan.fields) {
    denied.push(`${binary('part.COLUMN_NAME')} NOT IN (${boundNames(plan.fields)})`);
    params.push(...plan.fields);
  }
  if (foreignKey) {
    // Only expose relationships inside the selected database. Column grants on
    // the referenced table must cover every participating column.
    denied.push(`${binary('part.REFERENCED_TABLE_SCHEMA')} <> ${binary('part.TABLE_SCHEMA')}`,
      `NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS AS referenced_column WHERE ` +
      `${exact('referenced_column.TABLE_SCHEMA', 'part.REFERENCED_TABLE_SCHEMA')} AND ` +
      `${exact('referenced_column.TABLE_NAME', 'part.REFERENCED_TABLE_NAME')} AND ` +
      `${exact('referenced_column.COLUMN_NAME', 'part.REFERENCED_COLUMN_NAME')} AND ${selectable('referenced_column')})`);
    if (source.access.readScope === 'allowlist') {
      denied.push(`${binary('part.REFERENCED_TABLE_NAME')} NOT IN (${boundNames(source.access.tables)})`);
      params.push(...source.access.tables);
      for (const table of source.access.tables) {
        if (!Object.hasOwn(source.access.columns, table)) continue;
        const columns = source.access.columns[table];
        denied.push(`(${exact('part.REFERENCED_TABLE_NAME', '?')} AND ${binary('part.REFERENCED_COLUMN_NAME')} NOT IN (${boundNames(columns)}))`);
        params.push(table, ...columns);
      }
    }
  }
  const parts = `${exact('part.TABLE_SCHEMA', 'candidate.TABLE_SCHEMA')} AND ${exact('part.TABLE_NAME', 'candidate.TABLE_NAME')} ` +
    `AND ${exact(`part.${name}`, `candidate.${name}`)}${foreignKey ? ' AND part.REFERENCED_TABLE_NAME IS NOT NULL' : ''}`;
  // Page complete groups in SQL and only then join their ordered components.
  const selected = `SELECT DISTINCT ${binary(`candidate.${name}`)} AS group_name ` +
    `FROM information_schema.${catalog} AS candidate WHERE ${sourceTarget('candidate')}${where} ` +
    `AND NOT EXISTS (SELECT 1 FROM information_schema.${catalog} AS part WHERE ${parts} AND (${denied.join(' OR ')})) ` +
    `ORDER BY group_name LIMIT ? OFFSET ?`;
  params.push(plan.limit + 1, offset, database, plan.target!);
  const columns = foreignKey ? 'metadata.REFERENCED_TABLE_SCHEMA AS referencedSchema, ' +
    'metadata.REFERENCED_TABLE_NAME AS referencedTable, metadata.REFERENCED_COLUMN_NAME AS referencedColumn' :
    'metadata.NON_UNIQUE = 0 AS isUnique, metadata.INDEX_TYPE AS type';
  const sql = `SELECT /*+ MAX_EXECUTION_TIME(${source.budgets.queryTimeoutMs}) */ ` +
    `metadata.${name} AS name, metadata.COLUMN_NAME AS columnName, ${columns} FROM (${selected}) AS page ` +
    `JOIN information_schema.${catalog} AS metadata ON ${binary(`metadata.${name}`)} = page.group_name ` +
    `WHERE ${sourceTarget('metadata')}${where} ORDER BY page.group_name, metadata.${order}`;
  return { sql, params };
}

type MysqlMetadataGroup = { name: string; columns: string[] } & ({ unique: boolean; type: string } |
  { referencedSchema: string; referencedTable: string; referencedColumns: string[] });

function closeConnection(connection: Connection, reason?: SafeError): Promise<void> | undefined {
  // mysql2 3.24.5 only ends the writable side in destroy(). Its current stream
  // is the plain or TLS transport, including connections opened through SSH.
  const transport = (connection as Connection & { stream?: Duplex }).stream;
  const closed = transport && !transport.closed ? new Promise<void>(resolve => transport.once('close', resolve)) : undefined;
  transport?.destroy(reason);
  connection.destroy();
  return closed;
}

export class MysqlReadAdapter implements ReadAdapter {
  private readonly connections = new Set<Connection>();
  private closed = false;
  private unavailable?: (code: ErrorCode) => void;
  readonly writer?: WriteAdapter;
  constructor(private readonly source: MysqlSource, private readonly options: ConnectionOptions) {
    if (source.writes) this.writer = {
      preview: async (plan, signal) => {
        if (plan.engine !== source.engine) throw new SafeError('SCOPE_DENIED');
        const connection = await this.open(signal, { database: plan.database });
        try {
          return await mysqlPreviewTransaction(connection, source, plan, signal);
        } finally { this.connections.delete(connection); }
      },
      write: async (plan, fingerprint, signal, hooks) => {
        if (plan.engine !== source.engine) throw new SafeError('SCOPE_DENIED');
        const connection = await this.open(signal, { writing: true, database: plan.database });
        try { return await mysqlWriteTransaction(connection, source, plan, signal, fingerprint, hooks); }
        finally { this.connections.delete(connection); }
      },
    };
  }

  onUnavailable(callback: (code: ErrorCode) => void): void { this.unavailable = callback; }

  private reportConnectionFailure(error: unknown, signal?: AbortSignal): void {
    if (this.closed || signal?.aborted) return;
    const { code } = connectionError(error, this.source.engine);
    const socketLost = error instanceof Error &&
      ('fatal' in error && error.fatal === true || 'code' in error && error.code === 'ER_SERVER_SHUTDOWN');
    if (socketLost || code === 'DATABASE_TLS_INVALID' || code === 'DATABASE_AUTH_FAILED') this.unavailable?.(code);
  }

  private async open(signal?: AbortSignal, { writing = false, database = this.source.database } = {}): Promise<Connection> {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    if (signal) check(signal);
    // Commit needs affectedRows to mean changed rows, not CLIENT_FOUND_ROWS matches.
    // Read and preview connections retain their normal capability flags.
    const connection = mysql.createConnection({
      ...this.options, database, ...(writing ? { flags: ['-FOUND_ROWS'] } : {}),
    });
    this.connections.add(connection);
    connection.on('error', () => {}); // never forward raw driver errors to stderr
    const abort = () => { void closeConnection(connection, new SafeError('REQUEST_CANCELLED')); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const connecting = new Promise<void>((resolve, reject) => connection.connect(error => error ? reject(error) : resolve()));
      await (signal ? abortable(connecting, signal) : connecting);
      if (this.source.engine === 'mariadb') {
        // MariaDB uses seconds and does not apply MySQL MAX_EXECUTION_TIME
        // hints. Preserve a shorter server-side limit, including for DML.
        const seconds = this.source.budgets.queryTimeoutMs / 1000;
        const setting = connection.promise().query({
          sql: `SET SESSION max_statement_time = LEAST(IF(@@max_statement_time=0,${seconds},@@max_statement_time),${seconds})`,
          timeout: this.source.budgets.connectTimeoutMs,
        });
        await (signal ? abortable(setting, signal) : setting);
      }
      if (signal) check(signal);
      return connection;
    } catch (error) {
      await closeConnection(connection); this.connections.delete(connection);
      if (database !== this.source.database && error instanceof Error && 'code' in error &&
          (error.code === 'ER_DBACCESS_DENIED_ERROR' || error.code === 'ER_BAD_DB_ERROR')) throw databaseDenied();
      this.reportConnectionFailure(error, signal);
      throw error;
    }
    finally { signal?.removeEventListener('abort', abort); }
  }

  async connect(): Promise<void> {
    const connection = await this.open();
    try { await connection.promise().query({ sql: 'SELECT 1', timeout: this.source.budgets.connectTimeoutMs }); }
    finally { await closeConnection(connection); this.connections.delete(connection); }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.connections].map(connection => closeConnection(connection, new SafeError('SOURCE_UNAVAILABLE'))));
    this.connections.clear();
  }

  async *read(plan: ReadPlan, signal: AbortSignal): AsyncIterable<unknown> {
    const database = typeof plan.database === 'string' ? plan.database : this.source.database;
    const { mysqlSql } = plan;
    const timeout = this.source.budgets.queryTimeoutMs;
    const grouped = plan.tool === 'list_indexes' || plan.tool === 'list_foreign_keys';
    const commonMetadata = grouped || plan.tool === 'list_tables' || plan.tool === 'describe_table';
    const connection = await this.open(signal, { database });
    let stream: Readable | undefined;
    const abort = () => {
      const reason = new SafeError('REQUEST_CANCELLED');
      stream?.destroy(reason);
      void closeConnection(connection, reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      check(signal);
      if (plan.tool === 'ping') {
        await abortable(connection.promise().query({ sql: 'SELECT 1', timeout }), signal);
        yield { ok: true };
        return;
      }
      if (mysqlSql) {
        await requireNativeReadGrants(connection, timeout, signal, this.source.engine === 'mariadb');
        if (this.source.engine === 'mysql') {
          await abortable(connection.promise().query({ sql: 'SET SESSION max_execution_time = ' + timeout, timeout }), signal);
        }
      }
      // A read-only transaction supplements, but never replaces, the provisioned read-only account.
      await abortable(connection.promise().query({ sql: 'SET SESSION TRANSACTION READ ONLY', timeout }), signal);
      await abortable(connection.promise().query({ sql: 'START TRANSACTION READ ONLY', timeout }), signal);
      check(signal);
      const params: ExecuteValues[] = mysqlSql?.params ?? [];
      const paginated = supportsPagination(plan.tool);
      const offset = plan.position ?? 0;
      if (typeof offset !== 'number') throw new SafeError('INVALID_ARGUMENT');
      let sql: string;
      if (mysqlSql) {
        sql = mysqlSql.text;
      } else if (plan.tool === 'list_databases') {
        const excluded = ['__proto__', 'constructor', 'prototype', ...(this.source.excludeDatabases ?? [])].map(databaseKey);
        // Use binary equality after folding ASCII database names for exclusions.
        // The server applies exclusions before LIMIT/OFFSET so pages cannot reveal them.
        sql = 'SELECT SCHEMA_NAME AS `database` FROM information_schema.SCHEMATA ' +
          'WHERE SCHEMA_NAME REGEXP ? AND CAST(LOWER(SCHEMA_NAME) AS BINARY) NOT IN (' +
          excluded.map(() => '?').join(',') + ') ORDER BY CAST(SCHEMA_NAME AS BINARY)';
        params.push(mysqlDatabaseDiscoveryPattern, ...excluded);
      } else if (plan.tool === 'list_tables') {
        sql = `SELECT /*+ MAX_EXECUTION_TIME(${timeout}) */ t.TABLE_NAME AS name, t.TABLE_TYPE AS type, ` +
          "CASE WHEN t.TABLE_TYPE <> 'VIEW' THEN NULLIF(t.TABLE_COMMENT, '') END AS comment " +
          'FROM information_schema.TABLES AS t WHERE ' + exact('t.TABLE_SCHEMA', '?') +
          (this.source.engine === 'mariadb' ? ' AND BINARY t.TABLE_NAME REGEXP ?' : " AND REGEXP_LIKE(t.TABLE_NAME, ?, 'c')") +
          ' AND EXISTS (SELECT 1 FROM information_schema.COLUMNS AS c WHERE ' +
          exact('c.TABLE_SCHEMA', 't.TABLE_SCHEMA') + ' AND ' + exact('c.TABLE_NAME', 't.TABLE_NAME') + ' AND ' + selectable('c') + ')';
        params.push(database, mysqlIdentifierPattern.source);
        if (plan.target !== undefined) {
          sql += ' AND ' + exact('t.TABLE_NAME', '?');
          params.push(plan.target);
        }
        if (this.source.access.readScope === 'allowlist') {
          sql += ` AND ${binary('t.TABLE_NAME')} IN (${boundNames(this.source.access.tables)})`;
          params.push(...this.source.access.tables);
        }
        sql += ' ORDER BY ' + binary('t.TABLE_NAME');
      } else if (plan.tool === 'mysql_list_tables') {
        sql = 'SELECT /*+ MAX_EXECUTION_TIME(' + this.source.budgets.queryTimeoutMs + ') */ TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?';
        params.push(database);
        if (this.source.access.readScope !== 'database') {
          sql += ' AND TABLE_NAME IN (' + this.source.access.tables.map(() => '?').join(',') + ')';
          params.push(...this.source.access.tables);
        }
        // The binary tiebreaker keeps case variants in a repeatable order.
        sql += ' ORDER BY TABLE_NAME, CAST(TABLE_NAME AS BINARY)';
      } else if (plan.tool === 'describe_table' && plan.batch) {
        params.push(database);
        const filters = plan.batch.map(({ table, fields }) => {
          params.push(table, ...(fields ?? []));
          const columns = fields ? ' AND ' + binary('c.COLUMN_NAME') + ' IN (' + boundNames(fields) + ')' : '';
          return '(' + exact('c.TABLE_NAME', '?') + columns + ')';
        });
        sql = `SELECT /*+ MAX_EXECUTION_TIME(${timeout}) */ c.TABLE_NAME AS \`table\`, c.COLUMN_NAME AS name, ` +
          "c.COLUMN_TYPE AS type, c.IS_NULLABLE AS nullable, NULLIF(c.COLUMN_COMMENT, '') AS comment " +
          'FROM information_schema.COLUMNS AS c WHERE ' + exact('c.TABLE_SCHEMA', '?') +
          ' AND ' + selectable('c') + ' AND (' + filters.join(' OR ') + ')' +
          ' ORDER BY ' + binary('c.TABLE_NAME') + ', c.ORDINAL_POSITION';
      } else if (plan.tool === 'describe_table') {
        sql = `SELECT /*+ MAX_EXECUTION_TIME(${timeout}) */ c.COLUMN_NAME AS name, c.COLUMN_TYPE AS type, c.IS_NULLABLE AS nullable, ` +
          `NULLIF(c.COLUMN_COMMENT, '') AS comment FROM information_schema.COLUMNS AS c WHERE ` +
          sourceTarget('c') + ' AND ' + selectable('c');
        params.push(database, plan.target!);
        if (plan.fields) {
          sql += ` AND ${binary('c.COLUMN_NAME')} IN (${boundNames(plan.fields)})`;
          params.push(...plan.fields);
        }
        sql += ' ORDER BY c.ORDINAL_POSITION';
      } else if (plan.tool === 'mysql_describe_table') {
        sql = 'SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?';
        params.push(database, plan.target!);
        if (plan.fields) { sql += ' AND COLUMN_NAME IN (' + plan.fields.map(() => '?').join(',') + ')'; params.push(...plan.fields); }
        sql += ' ORDER BY ORDINAL_POSITION';
      } else if (plan.tool === 'mysql_list_indexes') {
        sql = 'SELECT idx.INDEX_NAME, idx.SEQ_IN_INDEX, idx.COLUMN_NAME, idx.NON_UNIQUE, idx.INDEX_TYPE, ' +
          'idx.COLLATION, idx.CARDINALITY, idx.SUB_PART FROM information_schema.STATISTICS AS idx ' +
          'WHERE idx.TABLE_SCHEMA = ? AND idx.TABLE_NAME = ?';
        params.push(database, plan.target!);
        if (plan.fields) {
          // Omit the whole index when any key part falls outside the column scope,
          // so a partial composite index is never presented as a different index.
          sql += ' AND NOT EXISTS (SELECT 1 FROM information_schema.STATISTICS AS part ' +
            'WHERE part.TABLE_SCHEMA = idx.TABLE_SCHEMA AND part.TABLE_NAME = idx.TABLE_NAME AND part.INDEX_NAME = idx.INDEX_NAME ' +
            'AND (part.COLUMN_NAME IS NULL OR part.COLUMN_NAME NOT IN (' + plan.fields.map(() => '?').join(',') + ')))';
          params.push(...plan.fields);
        }
        sql += ' ORDER BY idx.INDEX_NAME, idx.SEQ_IN_INDEX';
      } else if (grouped) {
        if (plan.tool === 'list_foreign_keys') {
          // KEY_COLUMN_USAGE can omit individual columns under native column
          // grants. Do not report a composite FK from partial catalog rows.
          const grants = await readGrants(connection, timeout, signal);
          if (!hasCompleteTableSelect(grants, database, plan.target!)) return;
        }
        const query = groupedMysqlMetadata(this.source, plan, database, offset);
        sql = query.sql;
        params.push(...query.params);
      } else {
        const projection = plan.fields?.map(quote).join(',') ?? '*';
        const table = quote(plan.target!);
        if (plan.tool === 'mysql_explain') {
          // Hold the target's metadata lock through the type check and EXPLAIN.
          // The zero-row projection also enforces the account's native SELECT grants.
          await abortable(connection.promise().execute('SELECT ' + projection + ' FROM ' + table + ' LIMIT 0'), signal);
          const [tables] = await abortable(connection.promise().execute<RowDataPacket[]>(
            "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE' LIMIT 1",
            [database, plan.target!]), signal);
          if (!tables.length) throw new SafeError('SCOPE_DENIED', { reason: 'explain_base_table_required', path: '$.table' });
        }
        sql = 'SELECT /*+ MAX_EXECUTION_TIME(' + this.source.budgets.queryTimeoutMs + ') */ ' +
          projection + ' FROM ' + table;
        const terms = Object.entries(plan.filter ?? {}).map(([key, value]) => {
          if (value === null) return quote(key) + ' IS NULL';
          params.push(value as ExecuteValues); return quote(key) + ' = ?';
        });
        if (terms.length) sql += ' WHERE ' + terms.join(' AND ');
        if (plan.orderBy?.length) sql += ' ORDER BY ' + plan.orderBy.map(o => quote(o.field) + ' ' + o.direction.toUpperCase()).join(',');
        sql += ' LIMIT ' + plan.limit;
        if (plan.tool === 'mysql_explain') sql = 'EXPLAIN FORMAT=TRADITIONAL ' + sql;
      }
      if (paginated && !grouped) {
        sql += ' LIMIT ? OFFSET ?';
        params.push(plan.limit + 1, offset);
      }
      // Native prepared statement + stream: no string interpolation of values or full-result execute().
      // mysql2's inactivity timer can outlive a destroyed/early-ended stream. The dispatcher owns
      // the total deadline and closes this socket; avoid a second orphan timer on the command.
      // Read arrays with mysql2's static parser so valid column names never
      // pass through its object-field blacklist. Keep the public rows as objects.
      const options = { sql, rowsAsArray: true, disableEval: true };
      const command = connection.execute(options, params);
      let names: string[] = [];
      let jsonColumns: Set<string> | undefined;
      command.on('fields', (fields: FieldPacket[]) => {
        names = fields.map(field => field.name);
        if (this.source.masking) {
          jsonColumns = new Set(fields.filter(field => field.columnType === mysql.Types.JSON ||
            field.extendedFormat?.toLowerCase() === 'json').map(field => field.name));
        }
        if (mysqlSql && new Set(names).size !== names.length) {
          stream?.destroy(new SafeError('INVALID_ARGUMENT', { reason: 'duplicate_result_columns', path: '$.sql' }));
        }
      });
      command.on('error', () => {}); // stream handles live errors; late teardown errors stay contained
      stream = command.stream({ highWaterMark: 1 });
      let next = offset;
      let group: MysqlMetadataGroup | undefined;
      try {
        for await (const row of stream as AsyncIterable<unknown[]>) {
          check(signal);
          const value = Object.fromEntries(names.map((name, index) => [name, row[index]]));
          if (jsonColumns?.size) markJsonColumns(value, jsonColumns);
          if (grouped) {
            if (group && group.name !== value.name) yield new ListRow(group, ++next);
            if (!group || group.name !== value.name) {
              group = plan.tool === 'list_indexes' ?
                { name: value.name as string, columns: [], unique: Number(value.isUnique) === 1, type: value.type as string } :
                { name: value.name as string, columns: [], referencedSchema: value.referencedSchema as string,
                  referencedTable: value.referencedTable as string, referencedColumns: [] };
            }
            group.columns.push(value.columnName as string);
            if ('referencedColumns' in group) group.referencedColumns.push(value.referencedColumn as string);
            continue;
          }
          if (plan.tool === 'describe_table') value.nullable = value.nullable === 'YES';
          if ((plan.tool === 'list_tables' || plan.tool === 'describe_table') && value.comment === null) delete value.comment;
          if (plan.hideIndexDetails) {
            // The optimizer can reference indexes or partitions based on hidden
            // fields even when the query only uses authorized fields.
            for (const field of ['possible_keys', 'key', 'key_len', 'ref', 'partitions', 'Extra']) delete value[field];
          }
          yield paginated ? new ListRow(value, ++next) : value;
        }
        if (group) yield new ListRow(group, ++next);
      }
      finally { stream.destroy(); }
    } catch (error) {
      this.reportConnectionFailure(error, signal);
      if (this.source.engine === 'mariadb' && error instanceof Error && 'errno' in error && error.errno === 1969) {
        throw new SafeError('REQUEST_CANCELLED', { reason: 'query_timeout' });
      }
      if (error instanceof Error && 'code' in error) {
        if (mysqlSql && error.code === 'ER_PARSE_ERROR') throw new SafeError('INVALID_ARGUMENT', { reason: 'unsupported_sql', path: '$.sql' });
        if ((mysqlSql || commonMetadata) && error.code === 'ER_QUERY_TIMEOUT') throw new SafeError('REQUEST_CANCELLED', { reason: 'query_timeout' });
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      // Early termination must discard the connection; never return an unread result to a pool.
      await closeConnection(connection); this.connections.delete(connection);
    }
  }
}

export async function mysqlPreviewTransaction(connection: Connection, source: MysqlSource,
  plan: MysqlWritePlan, signal: AbortSignal): Promise<WritePreview> {
  const result = await mysqlTransaction(connection, source, plan, signal, { mode: 'preview' });
  if ('fingerprint' in result) return result;
  throw new Error('Unexpected write result for a preview transaction');
}

export async function mysqlWriteTransaction(connection: Connection, source: MysqlSource,
  plan: MysqlWritePlan, signal: AbortSignal, fingerprint: string, hooks: WriteHooks): Promise<WriteOutcome> {
  const result = await mysqlTransaction(connection, source, plan, signal, { mode: 'write', fingerprint, hooks });
  if ('state' in result) return result;
  throw new Error('Unexpected preview result for a write transaction');
}

async function mysqlMetadata(connection: Connection, source: MysqlSource, plan: MysqlWritePlan, signal: AbortSignal) {
  const database = plan.database ?? source.database;
  const [result] = await abortable(connection.promise().query('CALL ' + quote(source.writes!.metadataGuard) + '(?, ?)', [database, plan.target]), signal);
  const sets = result as unknown as Array<RowDataPacket[]>;
  if (!Array.isArray(sets) || sets.length !== 6 || sets.slice(0, 5).some(s => !Array.isArray(s) || s.length > 256)) throw new SafeError('SCHEMA_UNSAFE');
  const [tables, columns, indexes, foreignKeys, triggers] = sets;
  const keyColumns = Object.keys(plan.key);
  const versionColumn = plan.versionColumn;
  const fields = Object.keys(plan.values ?? {});
  const modifiedColumns = [...fields, versionColumn];
  const primary = indexes.filter(i => i.INDEX_NAME === 'PRIMARY');
  if (tables.length !== 1 || tables[0].ENGINE !== 'InnoDB' || tables[0].TABLE_TYPE !== 'BASE TABLE' || triggers.length ||
      primary.length !== keyColumns.length || primary.some(i => !keyColumns.includes(i.COLUMN_NAME) ||
        Number(i.NON_UNIQUE) !== 0 || i.SUB_PART != null || i.EXPRESSION != null)) throw new SafeError('SCHEMA_UNSAFE');
  for (const name of [...keyColumns, ...modifiedColumns]) {
    const col = columns.find(c => c.COLUMN_NAME === name);
    const existingAutoKey = plan.action !== 'insert' && keyColumns.includes(name) && col?.EXTRA === 'auto_increment';
    if (!col || (col.EXTRA && col.EXTRA !== 'DEFAULT_GENERATED' && !existingAutoKey) ||
        (keyColumns.includes(name) && col.IS_NULLABLE !== 'NO') ||
        (name === versionColumn && (col.IS_NULLABLE !== 'NO' || !['tinyint','smallint','mediumint','int','bigint'].includes(col.DATA_TYPE)))) throw new SafeError('SCHEMA_UNSAFE');
  }
  for (const name of keyColumns) {
    const col = columns.find(c => c.COLUMN_NAME === name)!;
    const value = plan.key[name];
    if (['tinyint','smallint','mediumint','int','bigint'].includes(col.DATA_TYPE) ? !Number.isSafeInteger(value) :
      ['char','varchar'].includes(col.DATA_TYPE) ? typeof value !== 'string' : true) throw new SafeError('SCHEMA_UNSAFE');
  }
  // Hosts with lower_case_table_names enabled can resolve caller spelling to
  // a differently cased name in the guard's foreign key metadata.
  const matchesTarget = (schemaName: string, tableName: string) =>
    databaseKey(schemaName) === databaseKey(database) && databaseKey(tableName) === databaseKey(plan.target);
  if (columns.some(c => String(c.EXTRA).toLowerCase().includes('on update')) ||
      foreignKeys.some(f => matchesTarget(f.TABLE_SCHEMA, f.TABLE_NAME) && modifiedColumns.includes(f.COLUMN_NAME)) ||
      (plan.action === 'update' && foreignKeys.some(f => matchesTarget(f.REFERENCED_TABLE_SCHEMA, f.REFERENCED_TABLE_NAME) &&
        modifiedColumns.includes(f.REFERENCED_COLUMN_NAME) && ['CASCADE','SET NULL'].includes(f.UPDATE_RULE))) ||
      (plan.action === 'delete' && foreignKeys.some(f => matchesTarget(f.REFERENCED_TABLE_SCHEMA, f.REFERENCED_TABLE_NAME) && ['CASCADE','SET NULL'].includes(f.DELETE_RULE)))) throw new SafeError('SCHEMA_UNSAFE');
  return { fingerprint: digest({ database, target: plan.target, metadata: sets.slice(0, 5) }), columns };
}

function mysqlStoredValue(column: RowDataPacket): string {
  const field = quote(column.COLUMN_NAME);
  // Compare actual stored values, not incoming parameters. Server-side binary
  // snapshots retain decimal precision and ignore character collation rules.
  if (['enum', 'set'].includes(column.DATA_TYPE)) return 'CAST(CAST(' + field + ' AS UNSIGNED) AS BINARY)';
  if (['float', 'double'].includes(column.DATA_TYPE)) return 'CAST(CAST(' + field + ' AS DOUBLE) AS BINARY)';
  // Native TIMESTAMP -> epoch avoids DST wall-clock strings hiding distinct values.
  if (column.DATA_TYPE === 'timestamp') return 'CAST(UNIX_TIMESTAMP(' + field + ') AS BINARY)';
  if (!['tinyint','smallint','mediumint','int','bigint','decimal','bit','date','time','datetime','year',
    'char','varchar','binary','varbinary','tinytext','text','mediumtext','longtext','tinyblob','blob','mediumblob','longblob','json'].includes(column.DATA_TYPE)) throw new SafeError('SCHEMA_UNSAFE');
  return 'CAST(' + field + ' AS BINARY)';
}

function mysqlDml(plan: MysqlWritePlan, where: string, stored: string[], variables: string[]): MysqlStatement {
  const target = quote(plan.target);
  if (plan.action === 'insert') {
    const values = { ...plan.key, ...plan.values, [plan.versionColumn]: 0 };
    return {
      sql: 'INSERT INTO ' + target + ' (' + Object.keys(values).map(quote).join(',') + ') VALUES (' + Object.keys(values).map(() => '?').join(',') + ')',
      params: Object.values(values),
    };
  }
  const version = quote(plan.versionColumn);
  const filter = ' WHERE ' + where + ' AND ' + version + ' = ?';
  const locating = [...Object.values(plan.key), plan.expectedVersion];
  if (plan.action === 'delete') return { sql: 'DELETE FROM ' + target + filter, params: locating };

  // MySQL evaluates single-table UPDATE assignments left to right. The last
  // assignment advances the version only if an actual stored value changed.
  const unchanged = stored.map((expr, i) => '(' + expr + ' <=> ' + variables[i] + ')').join(' AND ');
  const nextVersion = plan.expectedVersion === Number.MAX_SAFE_INTEGER ? version : version + ' + IF((' + unchanged + '),0,1)';
  const fields = Object.entries(plan.values);
  return {
    sql: 'UPDATE ' + target + ' SET ' + fields.map(([field]) => quote(field) + ' = ?').join(',') +
      ', ' + version + ' = ' + nextVersion + filter,
    params: [...fields.map(([, value]) => value), ...locating],
  };
}

// The transaction acquires a target table metadata/row lock before re-checking the trusted
// administrator-owned guard. DML identity never needs broad TRIGGER/DDL grants for inspection.
async function mysqlTransaction(connection: Connection, source: MysqlSource,
  plan: MysqlWritePlan, signal: AbortSignal, execution: { mode: 'preview' } | { mode: 'write'; fingerprint: string; hooks: WriteHooks }): Promise<WritePreview | WriteOutcome> {
  let sent = false, committing = false;
  const abort = () => { void closeConnection(connection, new SafeError('REQUEST_CANCELLED')); };
  signal.addEventListener('abort', abort, { once: true });
  const execute = (sql: string, values: unknown[] = []) => abortable(connection.promise().execute(sql, values as ExecuteValues[]), signal);
  const control = (sql: string) => abortable(connection.promise().query(sql), signal);
  try {
    check(signal);
    await control("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
    await control('SET SESSION innodb_lock_wait_timeout = ' + Math.max(1, Math.ceil(source.budgets.queryTimeoutMs / 1000)));
    await control('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await control('START TRANSACTION READ WRITE');
    const entries = Object.entries(plan.key);
    const where = entries.map(([key]) => quote(key) + ' = ?').join(' AND ');
    // Validate the supplied key before issuing a locking query, then verify under the table lock.
    const preflight = await mysqlMetadata(connection, source, plan, signal);
    const lock = plan.action === 'insert' ? '' : ' FOR UPDATE';
    const [raw] = await execute('SELECT ' + quote(plan.versionColumn) + ' AS current_version FROM ' + quote(plan.target) + ' WHERE ' + where + ' LIMIT 2' + lock, entries.map(([, v]) => v));
    const rows = raw as RowDataPacket[];
    const metadata = await mysqlMetadata(connection, source, plan, signal);
    if (preflight.fingerprint !== metadata.fingerprint) throw new SafeError('SCHEMA_CHANGED');
    if (rows.length > 1) throw new SafeError('SCHEMA_UNSAFE');
    const current = rows[0] ? versionOf(rows[0].current_version) : undefined;
    const matches = plan.action === 'insert' ? !rows.length : current === plan.expectedVersion;
    if (execution.mode === 'write' && execution.fingerprint !== metadata.fingerprint) throw new SafeError('SCHEMA_CHANGED');
    if (!matches) {
      if (execution.mode === 'write') throw new SafeError(!rows.length ? 'TARGET_NOT_FOUND' : 'VERSION_CONFLICT');
      await control('ROLLBACK');
      return { fingerprint: metadata.fingerprint, condition: !rows.length ? 'missing' : 'conflict' };
    }
    const stored = plan.action === 'update' ? Object.keys(plan.values).map(name =>
      mysqlStoredValue(metadata.columns.find(column => column.COLUMN_NAME === name)!)) : [];
    const variables = stored.map((_expr, i) => '@db_mcp_before_' + i);
    const statement = mysqlDml(plan, where, stored, variables);
    if (execution.mode === 'preview') {
      await control('ROLLBACK');
      return { fingerprint: metadata.fingerprint, condition: 'match', mysqlStatement: statement };
    }
    const version = quote(plan.versionColumn);
    const atVersionLimit = current === Number.MAX_SAFE_INTEGER;
    if (plan.action === 'update') {
      const lockedWhere = ' FROM ' + quote(plan.target) + ' WHERE ' + where + ' AND ' + quote(plan.versionColumn) + ' = ?';
      const locating = [...entries.map(([, v]) => v), plan.expectedVersion];
      const [sizes] = await execute('SELECT ' + stored.map(expr => 'COALESCE(OCTET_LENGTH(' + expr + '),0)').join(' + ') + ' AS snapshot_bytes' + lockedWhere, locating);
      const sizeRows = sizes as RowDataPacket[];
      if (sizeRows.length !== 1) throw new SafeError('VERSION_CONFLICT');
      const bytes = Number(sizeRows[0].snapshot_bytes);
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > source.budgets.maxItemBytes) throw new SafeError('BUDGET_EXCEEDED');
      // Fixed session variables never leave the database connection. SELECT INTO
      // returns no old content; the row lock prevents a length/capture race, and
      // destroying this dedicated connection frees the bounded snapshots.
      await execute('SELECT ' + stored.join(',') + lockedWhere + ' INTO ' + variables.join(','), locating);
    }
    await execution.hooks.beforeSend?.();
    check(signal); execution.hooks.sent(); sent = true;
    const [result] = await execute(statement.sql, statement.params) as [ResultSetHeader, unknown];
    if (plan.action === 'update') {
      if (result.affectedRows === 0) {
        await control('ROLLBACK'); return { state: 'success', directAffected: 0, effect: 'no_change', version: current };
      }
      if (result.affectedRows !== 1) throw new SafeError('VERSION_CONFLICT');
      if (atVersionLimit) throw new SafeError('VERSION_LIMIT_REACHED');
      const [after] = await execute('SELECT ' + quote(plan.versionColumn) + ' AS current_version FROM ' + quote(plan.target) + ' WHERE ' + where + ' LIMIT 2', entries.map(([, v]) => v));
      const afterRows = after as RowDataPacket[];
      if (afterRows.length !== 1 || !Number.isSafeInteger(Number(afterRows[0].current_version)) || Number(afterRows[0].current_version) !== plan.expectedVersion + 1) throw new SafeError('SCHEMA_UNSAFE');
    }
    if (result.affectedRows !== 1) throw new SafeError('VERSION_CONFLICT');
    check(signal); committing = true; await control('COMMIT');
    return { state: 'success', directAffected: 1, effect: plan.action === 'insert' ? 'inserted' : plan.action === 'update' ? 'updated' : 'deleted',
      ...(plan.action !== 'delete' ? { version: plan.action === 'insert' ? 0 : plan.expectedVersion + 1 } : {}) };
  } catch (error) {
    let rolledBack = false;
    if (!committing && !signal.aborted) { try { await control('ROLLBACK'); rolledBack = true; } catch { /* no acknowledgement, remain unknown */ } }
    if (execution.mode === 'preview') {
      if (error instanceof SafeError) throw error;
      // mysql2 marks a lost connection fatal, including when an SSH forward
      // closes mid-query. Server SQL errors still fail schema inspection closed.
      const unavailable = error instanceof Error && 'fatal' in error && error.fatal === true;
      throw new SafeError(unavailable ? 'SOURCE_UNAVAILABLE' : 'SCHEMA_UNSAFE');
    }
    // Never treat a lost COMMIT acknowledgement as a rollback: ROLLBACK after it may be a no-op.
    if (committing || (sent && !rolledBack)) return { state: 'unknown_outcome', code: 'WRITE_OUTCOME_UNKNOWN' };
    return { state: sent ? 'failed' : 'not_started', code: error instanceof SafeError ? error.code : sent ? 'WRITE_REJECTED' : 'SOURCE_UNAVAILABLE' };
  } finally { signal.removeEventListener('abort', abort); await closeConnection(connection); }
}
