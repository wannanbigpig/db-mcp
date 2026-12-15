import type { SourceConfig } from '../../config/v2.js';
import type { TlsMaterial } from '../database-tls.js';
import { SafeError } from '../errors.js';
import { markJsonColumns } from '../masking.js';
import type { TunnelEndpoint } from '../ssh-tunnel.js';

export type OracleOptions = TlsMaterial & { password: string; endpoint?: TunnelEndpoint };
export interface OracleConnection {
  query(sql: string, values: readonly unknown[], signal: AbortSignal, result?: 'structured' | 'native'): AsyncIterable<Record<string, unknown>>;
  oracleMajorVersion: number;
  executeControl(sql: string, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

type Source = Extract<SourceConfig, { engine: 'oracle' }>;
type Row = Record<string, unknown>;
type OracleMetadata = NonNullable<import('oracledb').StatementInfo['metaData']>;

const date = 'SYYYY-MM-DD"T"HH24:MI:SS';
const time = date + '.FF9';
const zonedTime = time + 'TZH:TZM';

// Parse the same Gregorian values returned by this adapter, including the UTC
// representation of LOCAL timestamps. Other inputs keep their native binding.
export function oracleFilterValue(type: string, value: unknown, bind: (value: unknown) => string): string {
  if (typeof value === 'string' && /^-?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) {
    if (type === 'DATE') return `TO_DATE(${bind(value)}, '${date}', 'NLS_CALENDAR=Gregorian')`;
    if (type.startsWith('TIMESTAMP')) {
      if (type.endsWith('TIME ZONE')) {
        return `TO_TIMESTAMP_TZ(${bind(value.replace(/Z$/, '+00:00'))}, '${zonedTime}', 'NLS_CALENDAR=Gregorian')`;
      }
      return `TO_TIMESTAMP(${bind(value)}, '${time}', 'NLS_CALENDAR=Gregorian')`;
    }
  }
  return bind(value);
}

// Thin mode converts timestamps to JS Date even when fetchTypeHandler requests strings.
// Native JSON objects would also pass their numbers through JS Number.
// Format only the final result, leaving filtering, aggregation, ordering and bounds intact.
function formatResult(sql: string, metadata: OracleMetadata, oracle: typeof import('oracledb')) {
  const names = metadata.map((_, index) => 'C' + index);
  const format = (value: string, mask: string) => `LTRIM(TO_CHAR(${value}, '${mask}', 'NLS_CALENDAR=Gregorian'))`;
  const fields = metadata.map(({ dbType }, index) => {
    const name = names[index];
    switch (dbType) {
      case oracle.DB_TYPE_DATE: return format(name, date);
      case oracle.DB_TYPE_TIMESTAMP: return format(name, time);
      case oracle.DB_TYPE_TIMESTAMP_TZ: return format(name, zonedTime);
      case oracle.DB_TYPE_TIMESTAMP_LTZ: return format(`SYS_EXTRACT_UTC(${name})`, time + '"Z"');
      case oracle.DB_TYPE_JSON: return `JSON_SERIALIZE(${name} RETURNING CLOB ERROR ON ERROR)`;
      default: return name;
    }
  });
  if (fields.every((field, index) => field === names[index])) return sql;
  // Use positional aliases so no database-provided identifiers are interpolated.
  return `WITH mcp_rows (${names.join(', ')}) AS (${sql}) SELECT ${fields.join(', ')} FROM mcp_rows`;
}

async function* cursorRows(cursor: { getRow(): Promise<Row | unknown[] | undefined>; close(): Promise<void> }, signal: AbortSignal,
  byteLimit: number, columns?: readonly string[], jsonColumns?: ReadonlySet<string>) {
  try {
    while (true) {
      signal.throwIfAborted();
      const value = await cursor.getRow();
      if (!value) return;
      const row = columns && Array.isArray(value) ? Object.fromEntries(columns.map((name, index) => [name, value[index]])) : value as Row;
      for (const [name, value] of Object.entries(row)) {
        if (typeof value === 'number' && !Number.isFinite(value)) row[name] = String(value);
        if (value && typeof value === 'object' && 'getData' in value && typeof value.getData === 'function') {
          const length = 'getLength' in value && typeof value.getLength === 'function' ? await value.getLength() :
            'length' in value ? value.length : undefined;
          if (typeof length !== 'number' || length > byteLimit) throw new SafeError('BUDGET_EXCEEDED', { reason: 'item_too_large' });
          row[name] = await value.getData();
        }
      }
      if (jsonColumns?.size) markJsonColumns(row, jsonColumns);
      yield row;
    }
  } finally { await cursor.close(); }
}

async function connectOracle(source: Source, options: OracleOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  const host = options.endpoint?.host ?? source.host;
  const port = options.endpoint?.port ?? source.port;
  const { connectTimeoutMs, queryTimeoutMs } = source.budgets;
  const { default: oracle } = await import('oracledb');
  const protocol = source.tls.mode === 'verify_identity' ? 'TCPS' : 'TCP';
  // Thin uses one PEM wallet for the certificate chain, key and trust anchors.
  // Leave it unset for server-only TCPS so Node's process trust store still applies.
  const { cert, key, ca } = options;
  let walletContent: string | undefined;
  if (cert || key || ca) {
    if (protocol !== 'TCPS' || !cert || !key || !ca) throw new SafeError('INVALID_CONFIG');
    walletContent = [cert, key, ca].join('\n');
  }
  const descriptor = '(DESCRIPTION=(ADDRESS=(PROTOCOL=' + protocol + ')(HOST=' + host + ')(PORT=' + port +
    '))(CONNECT_DATA=(SERVICE_NAME=' + source.database + '))(SECURITY=(SSL_SERVER_DN_MATCH=YES)(USE_EZ_TLS=NO)))';
  const conn = await oracle.getConnection({ connectString: descriptor, user: source.username, password: options.password, walletContent,
    sslServerCertDN: source.sslServerCertDN, sslServerDNMatch: true, sslAllowWeakDNMatch: false, connectTimeout: Math.ceil(connectTimeoutMs / 1000),
    transportConnectTimeout: Math.ceil(connectTimeoutMs / 1000) });
  conn.callTimeout = queryTimeoutMs;
  return { conn, oracle };
}

export async function openOracleTransaction(source: Source, options: OracleOptions, signal: AbortSignal, writing: boolean) {
  const { conn, oracle } = await connectOracle(source, options, signal);
  const abort = () => { void conn.break().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  const close = () => {
    signal.removeEventListener('abort', abort);
    return conn.close();
  };
  try {
    signal.throwIfAborted();
    await conn.execute(writing ? 'SET TRANSACTION READ WRITE' : 'SET TRANSACTION READ ONLY');
    return {
      async rows(sql: string, params: unknown[]) {
        signal.throwIfAborted();
        const result = await conn.execute<Row>(sql, params as import('oracledb').BindParameters, {
          outFormat: oracle.OUT_FORMAT_OBJECT, maxRows: 257,
          fetchTypeHandler: meta => meta.dbType === oracle.DB_TYPE_NUMBER ? { type: oracle.STRING } : undefined,
        });
        return result.rows ?? [];
      },
      async execute(sql: string, params: unknown[]) {
        signal.throwIfAborted();
        const result = await conn.execute(sql, params as import('oracledb').BindParameters, { autoCommit: false });
        return result.rowsAffected ?? 0;
      },
      commit: () => conn.commit(), rollback: () => conn.rollback(), close,
    };
  } catch (error) { await close(); throw error; }
}

export async function openOracle(source: Source, options: OracleOptions, signal: AbortSignal): Promise<OracleConnection> {
  const { maxItemBytes } = source.budgets;
  const { conn, oracle } = await connectOracle(source, options, signal);
  try { signal.throwIfAborted(); await conn.execute('SET TRANSACTION READ ONLY'); }
  catch (error) { await conn.close(); throw error; }
  return {
    oracleMajorVersion: Number.parseInt(conn.oracleServerVersionString, 10),
    async executeControl(sql, request) {
      request.throwIfAborted();
      const abort = () => { void conn.break().catch(() => {}); };
      request.addEventListener('abort', abort, { once: true });
      try {
        await conn.execute(sql);
        request.throwIfAborted();
      } finally { request.removeEventListener('abort', abort); }
    },
    async *query(sql, values, request, resultKind) {
      request.throwIfAborted();
      const abort = () => { void conn.break().catch(() => {}); };
      request.addEventListener('abort', abort, { once: true });
      try {
        const binds = values.map(value => typeof value === 'boolean' ? Number(value) : value) as import('oracledb').BindParameters;
        let columns: string[] | undefined;
        let jsonColumns: Set<string> | undefined;
        if (resultKind) {
          const { metaData } = await conn.getStatementInfo(sql);
          request.throwIfAborted();
          if (!metaData?.length) throw new SafeError('SOURCE_UNAVAILABLE', { reason: 'query_rejected' });
          columns = metaData.map(column => resultKind === 'native' ? column.dbColumnName ?? column.name : column.name);
          if (new Set(columns).size !== columns.length) {
            throw new SafeError('INVALID_ARGUMENT', { path: '$.sql', reason: 'duplicate_result_columns' });
          }
          // Keep the type before JSON_SERIALIZE converts the output into a CLOB.
          if (source.masking) jsonColumns = new Set(columns.filter((_, index) => metaData[index].dbType === oracle.DB_TYPE_JSON));
          sql = formatResult(sql, metaData, oracle);
        }
        const result = await conn.execute<Row | unknown[]>(sql, binds, { resultSet: true,
          outFormat: columns ? oracle.OUT_FORMAT_ARRAY : oracle.OUT_FORMAT_OBJECT,
          fetchArraySize: 1, prefetchRows: 1,
          fetchTypeHandler: meta => meta.dbType === oracle.DB_TYPE_NUMBER ? { type: oracle.STRING } : undefined });
        if (!result.resultSet) throw new SafeError('SOURCE_UNAVAILABLE', { reason: 'query_rejected' });
        yield* cursorRows(result.resultSet, request, maxItemBytes, columns, jsonColumns);
      } finally { request.removeEventListener('abort', abort); }
    },
    close: () => conn.close(),
  };
}
