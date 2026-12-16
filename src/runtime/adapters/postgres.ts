import { isIP, Socket } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import pg, { type Client, type FieldDef } from 'pg';
import Cursor from 'pg-cursor';
import type { TlsMaterial } from '../database-tls.js';
import { postgresIdentifierPattern, postgresSchemaPattern } from '../database-scope.js';
import { connectionError, SafeError, type ErrorCode } from '../errors.js';
import { markJsonColumns } from '../masking.js';
import { ListRow, supportsPagination } from '../pagination.js';
import type { ReadPlan } from '../policy.js';
import { quotePostgresIdentifier, type PostgresSqlRelation } from '../relational-select-sql.js';
import type { ReadAdapter } from '../sources.js';
import type { TunnelEndpoint } from '../ssh-tunnel.js';
import { versionedWriter, type WriteSession } from './versioned-sql-write.js';
import type { WriteAdapter } from '../write-policy.js';
import { abortable, check, type EngineSource } from './shared.js';

type PostgresSource = EngineSource<'postgres'>;
type Connection = { client: Client; socket: Socket; socketClosed: Promise<void>; closing?: Promise<void> };
type Statement = { text: string; values: unknown[] };

const preserveTextOids = new Set([
  20, 114, 1082, 1083, 1114, 1184, 1186, 1231, 1266, 1700, 199, 3802, 3807,
  1002, 1005, 1006, 1007, 1014, 1015, 1016, 1021, 1022, 1115, 1182, 1183, 1185, 1187, 1270,
]);
const textTypes = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    const parse = pg.types.getTypeParser(oid, format);
    if (format === 'binary') return parse;
    if (preserveTextOids.has(oid)) return (value: string) => value;
    if (oid === pg.types.builtins.FLOAT4 || oid === pg.types.builtins.FLOAT8) {
      return (value: string) => Number.isFinite(Number(value)) ? parse(value) : value;
    }
    return parse;
  },
};

const qualified = (schema: string, table: string) => quotePostgresIdentifier(schema) + '.' + quotePostgresIdentifier(table);

// Do not infer SELECT rights from pg_catalog visibility. Metadata is restricted
// by the same active account that runs the subsequent data query.
const visibleRelation = `has_schema_privilege(n.oid, 'USAGE') AND has_any_column_privilege(c.oid, 'SELECT')`;
const visibleColumn = `a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(c.oid, a.attnum, 'SELECT')`;
const relations = `pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`;

function listStatement(source: PostgresSource, plan: ReadPlan): Statement {
  const schema = plan.schema ?? source.access.schemas[0];
  const target = plan.target;
  const values: unknown[] = [schema];
  const types = `('r', 'p', 'v', 'm', 'f')`;
  let text: string;
  switch (plan.tool) {
    case 'list_schemas': {
      const discover = source.access.discoverSchemas;
      values[0] = discover ? postgresSchemaPattern.source : source.access.schemas;
      if (discover) values.push(postgresIdentifierPattern.source);
      const scope = discover ? `n.nspname::text COLLATE "C" ~ $1 AND EXISTS (
          SELECT 1 FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ${types}
            AND c.relname::text COLLATE "C" ~ $2 AND has_any_column_privilege(c.oid, 'SELECT')
        )` : 'n.nspname = ANY($1::text[])';
      text = `SELECT n.nspname AS schema, obj_description(n.oid, 'pg_namespace') AS comment
        FROM pg_namespace n WHERE ${scope} AND has_schema_privilege(n.oid, 'USAGE')
        ORDER BY n.nspname COLLATE "C"`;
      break;
    }
    case 'list_tables': {
      const allowed = source.access.tables.filter(table => table.startsWith(schema + '.')).map(table => table.slice(schema.length + 1));
      values.push(postgresIdentifierPattern.source, source.access.readScope === 'allowlist' ? allowed : null);
      const targetFilter = target === undefined ? '' : ' AND c.relname = $' + values.push(target);
      text = `SELECT c.relname AS name, CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW'
          WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'BASE TABLE' END AS type, obj_description(c.oid, 'pg_class') AS comment
        FROM ${relations} WHERE n.nspname = $1 AND c.relkind IN ${types} AND ${visibleRelation}
          AND c.relname::text ~ $2 AND ($3::text[] IS NULL OR c.relname = ANY($3))${targetFilter}
        ORDER BY c.relname COLLATE "C"`;
      break;
    }
    case 'describe_table': {
      const requested = plan.batch ?? [{ table: target, fields: plan.fields }];
      const filters = requested.map(({ table, fields }) => {
        const relation = 'c.relname = $' + values.push(table);
        const columns = fields ? ' AND a.attname = ANY($' + values.push(fields) + '::text[])' : '';
        return '(' + relation + columns + ')';
      });
      text = `SELECT ${plan.batch ? 'c.relname AS "table", ' : ''}a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
          NOT (a.attnotnull OR (t.typtype = 'd' AND t.typnotnull)) AS nullable,
          col_description(c.oid, a.attnum) AS comment
        FROM ${relations} JOIN pg_attribute a ON a.attrelid = c.oid JOIN pg_type t ON t.oid = a.atttypid
        WHERE n.nspname = $1 AND (${filters.join(' OR ')}) AND c.relkind IN ${types} AND ${visibleRelation}
          AND ${visibleColumn} ORDER BY ${plan.batch ? 'c.relname COLLATE "C", ' : ''}a.attnum`;
      break;
    }
    case 'list_indexes':
      values.push(target, plan.fields ?? null);
      text = `SELECT ix.relname AS name, cols.columns, cols.included_columns AS "includedColumns",
          i.indisunique AS unique, am.amname AS type, i.indpred IS NOT NULL AS partial
        FROM ${relations} JOIN pg_index i ON i.indrelid = c.oid JOIN pg_class ix ON ix.oid = i.indexrelid
        JOIN pg_am am ON am.oid = ix.relam
        CROSS JOIN LATERAL (
          SELECT array_agg(a.attname::text ORDER BY key.ord) FILTER (WHERE key.ord <= i.indnkeyatts) AS columns,
            array_agg(a.attname::text ORDER BY key.ord) FILTER (WHERE key.ord > i.indnkeyatts) AS included_columns,
            bool_and(COALESCE(${visibleColumn} AND ($3::text[] IS NULL OR a.attname = ANY($3)), false)) AS allowed
          FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, ord)
          LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = key.attnum
        ) cols
        WHERE n.nspname = $1 AND c.relname = $2 AND ${visibleRelation} AND i.indisvalid AND cols.allowed
        ORDER BY ix.relname COLLATE "C"`;
      break;
    case 'list_foreign_keys':
      return foreignKeyStatement(source, schema, target!, plan.fields);
    default:
      throw new SafeError('SCOPE_DENIED');
  }
  return { text, values };
}

function foreignKeyStatement(source: PostgresSource, schema: string, table: string, fields?: string[]): Statement {
  const discover = source.access.discoverSchemas;
  return {
    text: `SELECT f.conname AS name, keys.columns, rn.nspname AS "referencedSchema", r.relname AS "referencedTable",
        keys.referenced_columns AS "referencedColumns"
      FROM ${relations} JOIN pg_constraint f ON f.conrelid = c.oid AND f.contype = 'f'
      JOIN pg_class r ON r.oid = f.confrelid JOIN pg_namespace rn ON rn.oid = r.relnamespace
      CROSS JOIN LATERAL (
        SELECT array_agg(a.attname::text ORDER BY key.ord) AS columns,
          array_agg(ra.attname::text ORDER BY key.ord) AS referenced_columns,
          bool_and(${visibleColumn} AND ($3::text[] IS NULL OR a.attname = ANY($3))
            AND ra.attnum > 0 AND NOT ra.attisdropped AND has_column_privilege(r.oid, ra.attnum, 'SELECT')
            AND (NOT ($6::jsonb ? (rn.nspname || '.' || r.relname)) OR ($6::jsonb -> (rn.nspname || '.' || r.relname)) ? ra.attname::text)) AS allowed
        FROM unnest(f.conkey, f.confkey) WITH ORDINALITY AS key(attnum, referenced_attnum, ord)
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = key.attnum
        JOIN pg_attribute ra ON ra.attrelid = r.oid AND ra.attnum = key.referenced_attnum
      ) keys
      WHERE n.nspname = $1 AND c.relname = $2 AND ${visibleRelation} AND keys.allowed
        -- Skip copies for partitions of the target. A partition of the source
        -- inherits its constraint from a different conrelid and keeps it.
        AND NOT EXISTS (SELECT 1 FROM pg_constraint parent
          WHERE parent.oid = f.conparentid AND parent.conrelid = f.conrelid)
        AND ${discover ? 'rn.nspname::text COLLATE "C" ~ $4' : 'rn.nspname = ANY($4::text[])'} AND has_schema_privilege(rn.oid, 'USAGE')
        AND r.relname::text ~ $7 AND ($5::text[] IS NULL OR (rn.nspname || '.' || r.relname) = ANY($5))
      ORDER BY f.conname COLLATE "C"`,
    values: [schema, table, fields ?? null, discover ? postgresSchemaPattern.source : source.access.schemas,
      source.access.readScope === 'allowlist' ? source.access.tables : null, JSON.stringify(source.access.columns), postgresIdentifierPattern.source],
  };
}

function selectStatement(source: PostgresSource, plan: ReadPlan): Statement {
  if (!plan.target || (plan.tool !== 'select_rows' && plan.tool !== 'mysql_explain')) throw new SafeError('SCOPE_DENIED');
  const table = qualified(plan.schema ?? source.access.schemas[0], plan.target);
  const projection = plan.fields?.map(quotePostgresIdentifier).join(', ') ?? '*';
  const values: unknown[] = [];
  const conditions = Object.entries(plan.filter ?? {}).map(([field, value]) => {
    const column = quotePostgresIdentifier(field);
    if (value === null) return column + ' IS NULL';
    values.push(value);
    return column + ' = $' + values.length;
  });
  const order = plan.orderBy?.map(item => quotePostgresIdentifier(item.field) + ' ' + item.direction.toUpperCase());
  let text = 'SELECT ' + projection + ' FROM ' + table;
  if (conditions.length) text += ' WHERE ' + conditions.join(' AND ');
  if (order?.length) text += ' ORDER BY ' + order.join(', ');
  values.push(plan.limit);
  return { text: text + ' LIMIT $' + values.length, values };
}

type ExplainNode = { 'Node Type': string; 'Plan Rows': number; Plans?: ExplainNode[] };

async function explainSelect(client: Client, source: PostgresSource, plan: ReadPlan, signal: AbortSignal) {
  const statement = selectStatement(source, plan);
  const schema = plan.schema ?? source.access.schemas[0];
  // Parsing holds the relation lock until the read transaction ends, including for
  // readers with only column grants. The prepared SELECT is never executed.
  await abortable(client.query('PREPARE db_mcp_explain_target AS SELECT 1 FROM ONLY ' + qualified(schema, plan.target!)), signal);
  const target = await abortable(client.query(`SELECT 1 FROM ${relations}
    WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') AND ${visibleRelation}`, [schema, plan.target]), signal);
  if (!target.rowCount) throw new SafeError('SCOPE_DENIED', { reason: 'explain_base_table_required', path: '$.table' });
  const explained = await abortable(client.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode }> }>(
    'EXPLAIN (FORMAT JSON) ' + statement.text, statement.values), signal);
  let node = explained.rows[0]['QUERY PLAN'][0].Plan;
  // Skip wrappers introduced by the structured LIMIT and ORDER BY. Expressions,
  // index names, child relations and RLS predicates may reference hidden data.
  while (node.Plans?.length === 1 && ['Limit', 'Sort', 'Incremental Sort', 'Gather', 'Gather Merge'].includes(node['Node Type'])) {
    node = node.Plans[0];
  }
  return { type: node['Node Type'], rows: node['Plan Rows'] };
}

const readAccount = `
  SELECT NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
    AND NOT has_database_privilege(current_database(), 'CREATE')
    AND NOT EXISTS (SELECT 1 FROM pg_database d WHERE d.datname = current_database() AND d.datdba = r.oid)
    AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid)
    AND NOT EXISTS (
      SELECT 1 FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        AND (n.nspowner = r.oid OR has_schema_privilege(n.oid, 'CREATE')))
    AND NOT EXISTS (
      SELECT 1 FROM ${relations} WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        AND CASE WHEN c.relowner = r.oid THEN true
                 WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'UPDATE,USAGE')
                 WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
                   has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,SELECT WITH GRANT OPTION')
                   OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
                 ELSE false END) AS allowed
  FROM pg_roles r WHERE r.rolname = current_user`;

// Exclude RLS policies, views, foreign tables, custom table access methods,
// extension data types, domains and inheritance children in native SQL.
const ordinaryRelation = `SELECT c.relkind = 'r' AND NOT c.relrowsecurity AND c.relpersistence <> 't'
    AND am.amname = 'heap' AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')
    AND NOT EXISTS (
      SELECT 1 FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid JOIN pg_namespace tn ON tn.oid = t.typnamespace
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND (tn.nspname <> 'pg_catalog' OR t.typname NOT IN ('bool', 'bytea', 'int2', 'int4', 'int8', 'float4', 'float8',
          'numeric', 'text', 'varchar', 'bpchar', 'date', 'time', 'timetz', 'timestamp', 'timestamptz', 'interval', 'uuid', 'json', 'jsonb'))
    ) AS allowed,
    EXISTS (SELECT 1 FROM pg_inherits WHERE inhparent = c.oid) AS "hasChildren"
  FROM ${relations} JOIN pg_am am ON am.oid = c.relam WHERE n.nspname = $1 AND c.relname = $2`;

async function checkNativeSql(client: Client, tables: readonly PostgresSqlRelation[], signal: AbortSignal): Promise<void> {
  const grants = await abortable(client.query<{ allowed: boolean }>(readAccount), signal);
  if (!grants.rows[0]?.allowed) throw new SafeError('SCOPE_DENIED', { reason: 'unsafe_postgres_grants' });
  // Check the relation under the same lock held by SELECT through result
  // consumption. Nobody can replace it between the metadata check and SELECT.
  for (const { schema, table } of tables) {
    check(signal);
    await abortable(client.query('LOCK TABLE ONLY ' + qualified(schema, table) + ' IN ACCESS SHARE MODE'), signal);
    const result = await abortable(client.query<{ allowed: boolean; hasChildren: boolean }>(ordinaryRelation, [schema, table]), signal);
    if (!result.rows[0]?.allowed) throw new SafeError('SCOPE_DENIED', { reason: 'unsupported_postgres_relation', path: '$.sql' });
    // ONLY would silently change the result of a query against an inheritance parent.
    if (result.rows[0].hasChildren) throw new SafeError('SCOPE_DENIED', { reason: 'postgres_inheritance_parent', path: '$.sql' });
  }
}

export class PostgresReadAdapter implements ReadAdapter {
  readonly writer?: WriteAdapter;
  private readonly connections = new Set<Connection>();
  private closed = false;
  private detectsClientLoss = false;
  private unavailable?: (code: ErrorCode) => void;

  constructor(private readonly source: PostgresSource,
    private readonly options: TlsMaterial & { password: string; endpoint?: TunnelEndpoint }) {
    if (source.writes) this.writer = versionedWriter('postgres', (signal, writing) => this.transaction(signal, writing));
  }

  private async transaction(signal: AbortSignal, writing: boolean): Promise<WriteSession> {
    const state = await this.open(signal);
    const { client } = state;
    const abort = () => { void this.disconnect(state); };
    signal.addEventListener('abort', abort, { once: true });
    const close = () => {
      signal.removeEventListener('abort', abort);
      return this.disconnect(state);
    };
    try {
      check(signal);
      await client.query(writing ? 'BEGIN' : 'BEGIN READ ONLY');
      return {
        rows: async (sql, params) => (await client.query(sql, params)).rows,
        execute: async (sql, params) => (await client.query(sql, params)).rowCount ?? 0,
        commit: async () => { await client.query('COMMIT'); },
        rollback: async () => { await client.query('ROLLBACK'); },
        close,
      };
    } catch (error) { await close(); throw error; }
  }

  onUnavailable(callback: (code: ErrorCode) => void): void { this.unavailable = callback; }

  private reportLost(connection: Connection, error: unknown): void {
    if (!this.closed && !connection.closing) this.unavailable?.(connectionError(error, 'postgres').code);
  }

  private disconnect(connection: Connection): Promise<void> {
    if (!connection.closing) connection.closing = (async () => {
      const ending = connection.client.end();
      connection.socket.destroy();
      await Promise.allSettled([ending, connection.socketClosed]);
      this.connections.delete(connection);
    })();
    return connection.closing;
  }

  private async open(signal: AbortSignal): Promise<Connection> {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    check(signal);
    const { source } = this;
    const { password, ca, cert, key, endpoint } = this.options;
    const socket = new Socket();
    const client = new pg.Client({
      user: source.username, database: source.database, password, host: endpoint?.host ?? source.host, port: endpoint?.port ?? source.port,
      stream: () => socket, keepAlive: true, connectionTimeoutMillis: source.budgets.connectTimeoutMs,
      statement_timeout: source.budgets.queryTimeoutMs, lock_timeout: source.budgets.queryTimeoutMs,
      idle_in_transaction_session_timeout: source.budgets.queryTimeoutMs, client_encoding: 'UTF8',
      options: '-c search_path=pg_catalog -c standard_conforming_strings=on' +
        (this.detectsClientLoss ? ' -c client_connection_check_interval=100' : ''), sslnegotiation: 'postgres',
      ssl: source.tls.mode === 'disabled' ? false : {
        ca, cert, key, minVersion: 'TLSv1.2', rejectUnauthorized: true,
        ...(isIP(source.host) ? {} : { servername: source.host }),
        checkServerIdentity: (_host, certificate) => checkServerIdentity(source.host, certificate),
      },
    });
    const socketClosed = new Promise<void>(resolve => socket.once('close', resolve));
    const connection = { client, socket, socketClosed };
    this.connections.add(connection);
    client.on('error', error => this.reportLost(connection, error));
    try {
      await abortable(client.connect(), signal);
      check(signal);
      return connection;
    } catch (error) {
      if (!signal.aborted) this.reportLost(connection, error);
      await this.disconnect(connection);
      throw error;
    }
  }

  async connect(): Promise<void> {
    const signal = AbortSignal.timeout(this.source.budgets.connectTimeoutMs);
    const connection = await this.open(signal);
    try {
      // PG14+ can interrupt an active query when it notices the socket close.
      // Probe the setting on the actual server because some operating systems
      // and managed servers disallow it. Timeouts still bound server work there.
      const result = await abortable(connection.client.query(`SELECT set_config('client_connection_check_interval','100',false)
        WHERE current_setting('client_connection_check_interval',true) IS NOT NULL`), signal);
      this.detectsClientLoss = result.rows.length === 1;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && ['0A000', '22023', '42501'].includes(String(error.code)))) throw error;
    }
    finally { await this.disconnect(connection); }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.connections].map(connection => this.disconnect(connection)));
  }

  async *read(plan: ReadPlan, signal: AbortSignal): AsyncIterable<unknown> {
    const state = await this.open(signal);
    const { client } = state;
    const abort = () => { void this.disconnect(state); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      check(signal);
      if (plan.tool === 'ping') {
        await abortable(client.query('SELECT 1'), signal);
        yield { ok: true };
        return;
      }
      await abortable(client.query('BEGIN READ ONLY'), signal);
      if (plan.tool === 'mysql_explain' && !plan.postgresSql) {
        yield await explainSelect(client, this.source, plan, signal);
        return;
      }
      const pgSql = plan.postgresSql;
      const paginated = supportsPagination(plan.tool);
      let position = plan.position ?? 0;
      if (typeof position !== 'number') throw new SafeError('INVALID_ARGUMENT');
      if (pgSql) await checkNativeSql(client, pgSql.relations, signal);
      const statement = pgSql ? { text: pgSql.text, values: [...pgSql.params] } : paginated ? listStatement(this.source, plan) : selectStatement(this.source, plan);
      if (paginated) {
        statement.text += ' LIMIT $' + (statement.values.push(plan.limit + 1)) + ' OFFSET $' + (statement.values.push(position));
      }
      check(signal);
      const cursor = client.query(new Cursor<unknown[]>(statement.text, statement.values, { rowMode: 'array', types: textTypes }));
      // A dedicated connection is discarded even after early iteration, so no
      // cursor or transaction state can leak into another MCP request.
      let names: string[] | undefined;
      let jsonColumns: Set<string> | undefined;
      for (;;) {
        check(signal);
        const { row, fields } = await abortable(new Promise<{ row?: unknown[]; fields: FieldDef[] }>((resolve, reject) => {
          cursor.read(1, (error, rows, result) => {
            if (error) reject(error);
            else resolve({ row: rows[0], fields: result.fields });
          });
        }), signal);
        if (!names) {
          names = fields.map(field => field.name);
          if (pgSql && new Set(names).size !== names.length) {
            throw new SafeError('INVALID_ARGUMENT', { reason: 'duplicate_result_columns', path: '$.sql' });
          }
          // The text parsers preserve JSON precision. Keep the result type so
          // masking a scalar still produces valid JSON, including for aliases.
          if (this.source.masking && !paginated) {
            jsonColumns = new Set(fields.filter(({ dataTypeID }) =>
              dataTypeID === pg.types.builtins.JSON || dataTypeID === pg.types.builtins.JSONB).map(field => field.name));
          }
        }
        if (!row) break;
        const item = Object.fromEntries(names.map((name, index) => [name, row[index]]));
        if (jsonColumns?.size) markJsonColumns(item, jsonColumns);
        if (paginated && item.comment === null) delete item.comment;
        if (plan.tool === 'list_indexes') {
          if (item.includedColumns === null) delete item.includedColumns;
          if (item.partial === false) delete item.partial;
        }
        yield paginated ? new ListRow(item, ++position) : item;
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^(?:08|57P0[123]|ECONNRESET|EPIPE)/.test(error.code)) {
        this.reportLost(state, error);
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      await this.disconnect(state);
    }
  }
}
