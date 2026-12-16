import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { ClickHouseError, ClickHouseLogLevel, createClient, type ClickHouseClient } from '@clickhouse/client';
import type { TlsMaterial } from '../database-tls.js';
import { postgresIdentifierPattern } from '../database-scope.js';
import { connectionError, SafeError, type ErrorCode } from '../errors.js';
import { ListRow } from '../pagination.js';
import type { ReadPlan } from '../policy.js';
import type { ReadAdapter } from '../sources.js';
import type { TunnelEndpoint } from '../ssh-tunnel.js';
import type { WriteAdapter, WritePlan, WritePreview } from '../write-policy.js';
import { check, digest, quote, type EngineSource } from './shared.js';

type ClickHouseOptions = TlsMaterial & { password: string; endpoint?: TunnelEndpoint };
type Query = { query: string; query_params: Record<string, unknown> };

const connectionFailures = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'ENETUNREACH', 'EPIPE', 'ETIMEDOUT']);
const authErrors = new Set(['516', '192', '193']);
// ClickHouse RE2 has no negative lookahead. Exclude the reserved names separately.
const identifierPattern = '^[A-Za-z_][A-Za-z0-9_$]{0,62}$';
const rawDatabaseEngines = new Set(['Atomic', 'Ordinary']);
const rawTableEngines = new Set(['MergeTree', 'ReplacingMergeTree', 'SummingMergeTree', 'AggregatingMergeTree',
  'CollapsingMergeTree', 'VersionedCollapsingMergeTree', 'Memory', 'Log', 'TinyLog', 'StripeLog']);
// SHOW GRANTS serializes assigned roles and grant options separately from
// directly granted privileges. Only accept the SELECT form and safe scopes.
const grantName = /(?:[A-Za-z_][A-Za-z0-9_$]*|`(?:[^`\\\r\n]|\\[^\r\n])+`)/u.source;
const grantObject = `(?:${grantName}|\\*)`;
const directSelectGrant = new RegExp(`^GRANT SELECT(?:\\(${grantName}(?:, ${grantName})*\\))? ON ` +
  `${grantObject}\\.${grantObject} TO ${grantName}$`, 'u');

function catalogQuery(plan: ReadPlan, source: EngineSource<'clickhouse'>, offset: number): Query {
  const query_params: Record<string, unknown> = { schema: source.database, limit: plan.limit + 1, offset };
  const page = ' LIMIT {limit:UInt32} OFFSET {offset:UInt64}';
  const entries = 'database = {schema:String} AND table = {table:String}';
  const columnScope = plan.fields ? ' AND name IN {fields:Array(String)}' : '';
  if (plan.target !== undefined) query_params.table = plan.target;
  if (plan.fields) query_params.fields = plan.fields;

  switch (plan.tool) {
    case 'list_schemas':
      return { query: `SELECT name AS schema, nullIf(comment, '') AS comment FROM system.databases ` +
        `WHERE name = {schema:String} ORDER BY name${page}`, query_params };
    case 'list_tables': {
      query_params.identifierPattern = identifierPattern;
      if (source.access.readScope === 'allowlist') query_params.tables = source.access.tables.map(target => target.slice(source.database.length + 1));
      const tableScope = query_params.tables ? ' AND name IN {tables:Array(String)}' : '';
      const targetFilter = plan.target === undefined ? '' : ' AND name = {table:String}';
      return { query: `SELECT name, engine AS type, nullIf(comment, '') AS comment FROM system.tables ` +
        `WHERE database = {schema:String} AND is_temporary = 0 AND match(name, {identifierPattern:String}) ` +
        `AND name NOT IN ('__proto__', 'constructor', 'prototype')${tableScope}${targetFilter} ORDER BY name${page}`, query_params };
    }
    case 'describe_table': {
      const filters = plan.batch?.map(({ table, fields }, i) => {
        query_params['table' + i] = table;
        if (fields) query_params['fields' + i] = fields;
        return `(table = {table${i}:String}` + (fields ? ` AND name IN {fields${i}:Array(String)}` : '') + ')';
      });
      const where = filters ? 'database = {schema:String} AND (' + filters.join(' OR ') + ')' : entries + columnScope;
      const table = filters ? 'table, ' : '';
      return { query: `SELECT ${table}name, type, toBool(position(type, 'Nullable(') = 1 OR position(type, 'LowCardinality(Nullable(') = 1) AS nullable, ` +
        `nullIf(comment, '') AS comment FROM system.columns WHERE ${where} ORDER BY ${table}position${page}`, query_params };
    }
    case 'list_indexes':
      // System tables expose free-form expressions. Only publish indexes whose
      // complete expression is an ordered list of visible, authorized columns.
      query_params.identifierPattern = identifierPattern;
      return { query: `WITH (SELECT groupArray(name) FROM system.columns WHERE ${entries}${columnScope}) AS visibleColumns ` +
        `SELECT name, arrayMap(c -> trimBoth(c), splitByChar(',', rawExpression)) AS columns, false AS unique, type FROM (` +
        `SELECT name, expr AS rawExpression, type FROM system.data_skipping_indices WHERE ${entries} UNION ALL ` +
        `SELECT 'PRIMARY' AS name, t.primary_key AS rawExpression, 'primary' AS type FROM system.tables AS t ` +
        `WHERE t.database = {schema:String} AND t.name = {table:String} AND t.primary_key != '') ` +
        `WHERE arrayAll(c -> match(c, {identifierPattern:String}) AND has(visibleColumns, c), columns) ORDER BY name, type${page}`, query_params };
    default:
      throw new SafeError('SCOPE_DENIED');
  }
}

// Count significant fractional places without converting high-precision strings to Number.
function decimalScale(input: string): number {
  const parts = /^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(input);
  if (!parts) return 0;
  const last = (parts[1] + (parts[2] ?? '')).search(/[1-9]0*$/);
  if (last < 0) return 0;
  // Decimal256 allows at most 76 places. Larger scales can never match a Decimal.
  return Math.min(77, Math.max(0, last + 1 - parts[1].length - Number(parts[3] ?? 0)));
}

function selectRows(plan: ReadPlan, schema: string): Query {
  const query_params: Record<string, unknown> = { schema, table: plan.target, limit: plan.limit };
  let counter = 0;
  const column = (name: string) => {
    const key = 'col' + counter++;
    query_params[key] = name;
    return `{${key}:Identifier}`;
  };
  const projection = plan.fields?.map(column).join(', ') ?? '*';
  const terms = Object.entries(plan.filter ?? {}).map(([field, value]) => {
    const identifier = column(field);
    if (value === null) return `${identifier} IS NULL`;
    const key = 'value' + counter++;
    const input = typeof value === 'boolean' ? Number(value).toString() : String(value);
    query_params[key] = input;
    const type = `toTypeName(${identifier})`;
    const equals = `${identifier} = accurateCast({${key}:String}, ${type})`;
    // accurateCast truncates excess Decimal places. Compare scales before allowing a
    // match, leaving non-Decimal columns (including numeric-looking strings) alone.
    const scale = decimalScale(input);
    if (!scale) return equals;
    query_params[key + 'Scale'] = scale;
    const places = `extract(${type}, '^(?:Nullable[(]|LowCardinality[(])*Decimal[(][0-9]+, *([0-9]+)[)]')`;
    return `${equals} AND ifNull(toUInt16OrNull(${places}) >= {${key}Scale:UInt8}, 1)`;
  });
  const order = plan.orderBy?.map(item => `${column(item.field)} ${item.direction === 'desc' ? 'DESC' : 'ASC'}`);
  const query = `SELECT ${projection} FROM {schema:Identifier}.{table:Identifier}` +
    (terms.length ? ' WHERE ' + terms.join(' AND ') : '') + (order?.length ? ' ORDER BY ' + order.join(', ') : '') + ' LIMIT {limit:UInt32}';
  return { query, query_params };
}

export class ClickHouseReadAdapter implements ReadAdapter {
  private readonly client: ClickHouseClient;
  readonly writer?: WriteAdapter;
  private closed = false;
  private unavailable?: (code: ErrorCode) => void;

  constructor(private readonly source: EngineSource<'clickhouse'>, options: ClickHouseOptions) {
    const secure = source.tls.mode === 'verify_identity';
    const { host, port } = options.endpoint ?? source;
    const hostname = isIP(host) === 6 ? `[${host}]` : host;
    const agentOptions = { keepAlive: false, maxSockets: source.budgets.maxConnections };
    const agent = secure ? new HttpsAgent({ ...agentOptions, ca: options.ca, cert: options.cert, key: options.key,
      minVersion: 'TLSv1.2', rejectUnauthorized: true,
      ...(isIP(source.host) ? {} : { servername: source.host }),
      checkServerIdentity: (_hostname, certificate) => checkServerIdentity(source.host, certificate),
    }) : new HttpAgent(agentOptions);
    this.client = createClient({
      url: `${secure ? 'https' : 'http'}://${hostname}:${port}`, database: source.database,
      username: source.username, password: options.password, http_agent: agent,
      request_timeout: Math.max(source.budgets.connectTimeoutMs, source.budgets.queryTimeoutMs),
      log: { level: ClickHouseLogLevel.OFF },
      clickhouse_settings: {
        // Mode 2 disallows data changes and accepts the server-owned query limits.
        readonly: '2',
        max_execution_time: source.budgets.queryTimeoutMs / 1000,
        max_result_bytes: String(Math.max(1024 * 1024, source.budgets.maxResponseBytes + source.budgets.maxItemBytes)),
        cancel_http_readonly_queries_on_client_close: 1,
        // Preserve column-only grants for IS NULL and the precision of returned numbers.
        optimize_functions_to_subcolumns: 0,
        output_format_json_quote_decimals: 1,
        output_format_json_quote_64bit_integers: 1,
        output_format_json_quote_denormals: 1,
      },
    });
    if (source.writes) this.writer = {
      preview: (plan, signal) => this.insertPreview(plan, signal),
      write: async (plan, fingerprint, signal, hooks) => {
        const preview = await this.insertPreview(plan, signal);
        if (preview.fingerprint !== fingerprint) throw new SafeError('SCHEMA_CHANGED');
        const { sql, params } = preview.mysqlStatement!;
        await hooks.beforeSend?.();
        check(signal);
        hooks.sent();
        // No transaction or automatic retry. Any unconfirmed response is uncertain.
        await this.client.command({ query: sql, query_params: Object.fromEntries(params.map((value, i) => ['p' + i, value])),
          abort_signal: signal, clickhouse_settings: { readonly: '0', async_insert: 0, wait_end_of_query: 1 } });
        return { state: 'success', effect: 'inserted', directAffected: 1 };
      },
    };
  }

  private async insertPreview(plan: WritePlan, signal: AbortSignal): Promise<WritePreview> {
    if (plan.engine !== 'clickhouse' || plan.schema !== this.source.database) throw new SafeError('SCOPE_DENIED');
    const table = quote(plan.schema) + '.' + quote(plan.target);
    // A partial grant may hide columns from system.columns. Require the full
    // table before using its metadata to validate a complete row.
    const [read] = await this.nativeMetadata('CHECK GRANT SELECT ON ' + table, signal);
    if (read?.result !== 1) throw new SafeError('SCOPE_DENIED');
    // CHECK GRANT includes the session's readonly setting. Only the fixed
    // privilege probe and the approved INSERT use the writer's normal mode.
    const probe = await this.client.query({ query: 'CHECK GRANT INSERT ON ' + table,
      abort_signal: signal, format: 'JSONEachRow', clickhouse_settings: { readonly: '0' } });
    try {
      const [grant] = await probe.json<{ result: number }>();
      if (grant?.result !== 1) throw new SafeError('SCOPE_DENIED');
    } finally { probe.close(); }
    const columns = await this.nativeMetadata(`SELECT t.uuid AS uuid, t.create_table_query AS ddl, c.name AS field,
        c.type AS kind, c.default_kind AS expression
      FROM system.tables t JOIN system.columns c ON t.database=c.database AND t.name=c.table
      JOIN system.databases d ON d.name=t.database
      WHERE t.database={db:String} AND t.name={tbl:String} AND t.engine='MergeTree' AND d.engine='Atomic'
        AND t.is_temporary=0 AND empty(t.dependencies_table) ORDER BY c.position LIMIT 33`, signal,
      { db: plan.schema, tbl: plan.target });
    if (!columns.length || columns.length !== Object.keys(plan.values).length) throw new SafeError('SCHEMA_UNSAFE');
    const params: unknown[] = [];
    const bindings = columns.map(({ field, kind, expression }, i) => {
      if (typeof field !== 'string' || !Object.hasOwn(plan.values, field) || expression !== '' || typeof kind !== 'string') {
        throw new SafeError('SCHEMA_UNSAFE');
      }
      const value = plan.values[field];
      const integer = /^(U?)Int(8|16|32|64)$/.exec(kind);
      if (integer) {
        const bound = 2 ** (Number(integer[2]) - (integer[1] ? 0 : 1));
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (integer[1] ? 0 : -bound) || value >= bound) {
          throw new SafeError('INVALID_ARGUMENT');
        }
      } else if (kind === 'String') {
        if (typeof value !== 'string' || Buffer.from(value).toString() !== value) throw new SafeError('INVALID_ARGUMENT');
      } else if (kind !== 'Bool' || typeof value !== 'boolean') throw new SafeError('SCHEMA_UNSAFE');
      params.push(value);
      return '{p' + i + ':' + kind + '}';
    });
    const sql = 'INSERT INTO ' + table + ' (' + columns.map(c => quote(String(c.field))).join(', ') + ') SELECT ' + bindings.join(', ');
    return { condition: 'match', fingerprint: digest(columns), mysqlStatement: { sql, params } };
  }

  onUnavailable(callback: (code: ErrorCode) => void): void { this.unavailable = callback; }

  async connect(): Promise<void> {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    try {
      await this.probe(AbortSignal.timeout(this.source.budgets.connectTimeoutMs));
    } catch (error) {
      if (error instanceof ClickHouseError && authErrors.has(error.code)) throw new SafeError('DATABASE_AUTH_FAILED');
      throw connectionError(error, 'clickhouse');
    }
  }

  private async probe(signal: AbortSignal) {
    const [row] = await this.nativeMetadata('SELECT 1 AS ok', signal);
    if (row?.ok !== 1) throw new SafeError('SOURCE_UNAVAILABLE');
  }

  private async nativeMetadata(query: string, signal: AbortSignal, query_params?: Record<string, unknown>) {
    const result = await this.client.query({ query, query_params, abort_signal: signal, format: 'JSONEachRow' });
    try { return await result.json<Record<string, unknown>>(); }
    finally { result.close(); }
  }

  private async authorizeNative(plan: NonNullable<ReadPlan['relationalSql']>, signal: AbortSignal): Promise<void> {
    if (!this.source.access.rawSql || this.source.access.readScope !== 'database') throw new SafeError('SCOPE_DENIED');
    const grants = await this.nativeMetadata('SHOW GRANTS', signal);
    if (!grants.length || !grants.every(({ GRANTS }) => typeof GRANTS === 'string' && directSelectGrant.test(GRANTS))) {
      throw new SafeError('SCOPE_DENIED', { reason: 'unsafe_clickhouse_grants' });
    }

    const denied = () => new SafeError('SCOPE_DENIED', { reason: 'unsupported_clickhouse_relation', path: '$.sql' });
    for (const { schema, table } of plan.relations) {
      if (schema !== this.source.database || !postgresIdentifierPattern.test(schema) || !postgresIdentifierPattern.test(table)) throw denied();
      // A table-level grant establishes that system.columns can show all of
      // its components. CHECK GRANT does not accept Identifier placeholders.
      const [grant] = await this.nativeMetadata('CHECK GRANT SELECT ON `' + schema + '`.`' + table + '`', signal);
      if (grant?.result !== 1) throw denied();
      const params = { schema, table };
      const [object] = await this.nativeMetadata(`SELECT t.engine AS tableEngine, d.engine AS databaseEngine, ` +
        `(SELECT countIf(default_kind != '') FROM system.columns WHERE database={schema:String} AND table={table:String}) AS expressions, ` +
        `(SELECT count() FROM system.row_policies WHERE database={schema:String} AND (table={table:String} OR table='')) AS policies ` +
        `FROM system.tables AS t JOIN system.databases AS d ON d.name=t.database ` +
        `WHERE t.database={schema:String} AND t.name={table:String} AND t.is_temporary=0`, signal, params);
      if (!object || !rawTableEngines.has(String(object.tableEngine)) || !rawDatabaseEngines.has(String(object.databaseEngine)) ||
          String(object.expressions) !== '0' || String(object.policies) !== '0') throw denied();
    }
  }

  private async *readRows(query: Query, signal: AbortSignal, native: boolean): AsyncIterable<Record<string, unknown>> {
    const result = await this.client.query({ ...query,
      abort_signal: signal, format: 'JSONCompactEachRowWithNamesAndTypes',
      clickhouse_settings: native ? { allow_ddl: 0, allow_introspection_functions: 0, optimize_use_projections: 0 } : undefined,
    });
    let names: string[] | undefined;
    let floats: number[] | undefined;
    try {
      for await (const chunk of result.stream<unknown[]>()) {
        for (const item of chunk) {
          check(signal);
          const values = item.json();
          if (!names) {
            if (!values.every((name): name is string => typeof name === 'string')) throw new SafeError('SOURCE_UNAVAILABLE');
            if (native && new Set(values).size !== values.length) {
              throw new SafeError('INVALID_ARGUMENT', { reason: 'duplicate_result_columns', path: '$.sql' });
            }
            names = values;
          } else if (!floats) {
            // Use result types so a String containing "nan" or "inf" stays unchanged.
            floats = values.flatMap((type, index) =>
              typeof type === 'string' && /^(?:(?:Nullable|LowCardinality)\()*(?:Float32|Float64|BFloat16)\)*$/.test(type) ? [index] : []);
          } else {
            for (const index of floats) {
              if (values[index] === 'nan' || values[index] === '-nan') values[index] = 'NaN';
              else if (values[index] === 'inf') values[index] = 'Infinity';
              else if (values[index] === '-inf') values[index] = '-Infinity';
            }
            yield Object.fromEntries(names.map((name, index) => [name, values[index]]));
          }
        }
      }
    } finally { result.close(); }
  }

  async *read(plan: ReadPlan, signal: AbortSignal): AsyncIterable<unknown> {
    if (this.closed) throw new SafeError('SOURCE_UNAVAILABLE');
    if (plan.database !== undefined && plan.database !== this.source.database ||
        plan.schema !== undefined && plan.schema !== this.source.database) throw new SafeError('SCOPE_DENIED');
    const offset = plan.position ?? 0;
    if (typeof offset !== 'number') throw new SafeError('INVALID_ARGUMENT');
    let next = offset;
    check(signal);
    try {
      if (plan.tool === 'ping') {
        await this.probe(signal);
        yield { ok: true };
        return;
      }
      if (plan.relationalSql) {
        if (plan.tool !== 'mysql_select_raw_sql' && plan.tool !== 'mysql_explain') throw new SafeError('SCOPE_DENIED');
        await this.authorizeNative(plan.relationalSql, signal);
        yield* this.readRows({ query: plan.relationalSql.text,
          query_params: Object.fromEntries(plan.relationalSql.params.map((value, index) => ['p' + (index + 1), value])),
        }, signal, true);
        return;
      }
      if (plan.tool === 'select_rows') {
        yield* this.readRows(selectRows(plan, this.source.database), signal, false);
        return;
      }
      const query = catalogQuery(plan, this.source, offset);
      const result = await this.client.query({ ...query, abort_signal: signal, format: 'JSONEachRow' });
      try {
        for await (const chunk of result.stream<Record<string, unknown>>()) {
          for (const item of chunk) {
            check(signal);
            const row = item.json();
            if (row.comment === null) delete row.comment;
            yield new ListRow(row, ++next);
          }
        }
      } finally { result.close(); }
    } catch (error) {
      check(signal);
      if (error instanceof ClickHouseError) {
        if (error.type === 'TIMEOUT_EXCEEDED') throw new SafeError('REQUEST_CANCELLED', { reason: 'query_timeout' });
        if (error.type === 'TOO_MANY_ROWS_OR_BYTES') throw new SafeError('BUDGET_EXCEEDED', { reason: 'response_too_large' });
        if (authErrors.has(error.code)) {
          this.unavailable?.('DATABASE_AUTH_FAILED');
          throw new SafeError('DATABASE_AUTH_FAILED');
        }
        throw new SafeError('SOURCE_UNAVAILABLE', { reason: 'query_rejected' });
      }
      const failure = connectionError(error, 'clickhouse');
      const transportLost = error instanceof Error && 'code' in error && connectionFailures.has(String(error.code));
      if (transportLost || failure.code === 'DATABASE_TLS_INVALID') this.unavailable?.(failure.code);
      throw failure;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.client.close();
  }
}
