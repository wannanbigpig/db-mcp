import type { SourceConfig } from '../config/v2.js';
import { authorizeElasticRead, type ElasticReadParams } from './elasticsearch-policy.js';
import { SafeError } from './errors.js';
import { splitExplain } from './explain.js';
import { parseRedisReadKey } from './redis-key.js';
import type { ListPosition } from './pagination.js';
import { mongoCollectionPattern, mongoFieldPattern, mysqlIdentifierPattern, sourceAllows } from './tool-catalog.js';
import { mongoDatabasePattern, mysqlDatabasePattern, oracleServiceNamePattern, postgresIdentifierPattern, postgresSchemaPattern, resolveDatabase, type Database } from './database-scope.js';
import { compileMysqlExplain, parseMysqlSelectSql, type MysqlSqlPlaceholder, type MysqlSqlValue } from './mysql-select-sql.js';
import { compileElasticSelect, compileNativeSelect, type NativeSelect, parsePostgresSelectSql, type PostgresSqlPlaceholder, type PostgresSqlRelation, type PostgresSqlValue } from './relational-select-sql.js';

export type ReadPlan = {
  batch?: Array<{ table: string; fields?: string[] }>;
  tool: string; database?: Database; schema?: string; target?: string; fields?: string[]; filter?: Record<string, unknown>;
  orderBy?: Array<{ field: string; direction: 'asc' | 'desc' }>;
  limit: number; position?: ListPosition; prefix?: string; redisKey?: Buffer; offset?: number; bytes?: number;
  hideIndexDetails?: boolean;
  elastic?: ElasticReadParams;
  nativeQuery?:
    | { engine: 'redis'; command: string; argument?: string }
    | { engine: 'mongodb'; pipeline?: Record<string, unknown>[]; filter?: Record<string, unknown>;
        projection?: Record<string, number>; sort?: Record<string, 1 | -1> }
    | { engine: 'elasticsearch'; query?: Record<string, unknown>; sql?: ReturnType<typeof compileElasticSelect> };
  mysqlSql?: { text: string; placeholderOffsets: MysqlSqlPlaceholder[]; params: MysqlSqlValue[]; databases: string[]; tables: string[]; analyze?: true };
  relationalSql?: NativeSelect;
  postgresSql?: { text: string; placeholderOffsets: PostgresSqlPlaceholder[]; relations: PostgresSqlRelation[]; params: PostgresSqlValue[] };
};

// Keep metadata page sizes and estimated plans independent of the default data read size.
const boundedReads = new Set(['select_rows', 'mysql_select', 'mysql_select_raw_sql', 'redis_keys',
  'mongodb_find', 'mongodb_find_raw', 'mongodb_aggregate', 'es_search', 'es_aggregate', 'es_query_dsl', 'es_select_raw_sql']);

export function authorize(source: SourceConfig, tool: string, args: Record<string, unknown>): ReadPlan {
  if (!sourceAllows(source, tool)) throw new SafeError('SCOPE_DENIED');
  const nativeExplain = tool === 'mysql_explain' && args.sql !== undefined;
  if (nativeExplain && !sourceAllows(source, 'mysql_select_raw_sql')) throw new SafeError('SCOPE_DENIED');
  if (tool === 'mysql_explain' && source.engine === 'clickhouse' && !nativeExplain) {
    throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_type', path: '$.sql' });
  }
  const defaultLimit = boundedReads.has(tool) ? 100 : source.budgets.maxRows;
  const plan: ReadPlan = { tool, limit: Math.min((args.limit as number | undefined) ?? defaultLimit, source.budgets.maxRows) };
  if (tool === 'ping' || tool === 'list_databases') return plan;
  if (source.engine === 'elasticsearch') {
    const authorized = authorizeElasticRead(source, tool, args, plan);
    if (tool === 'es_select_raw_sql') {
      const sql = compileElasticSelect(args.sql as string, authorized.target!, (args.params ?? []) as PostgresSqlValue[], plan.limit);
      return { ...authorized, nativeQuery: { engine: 'elasticsearch', sql } };
    }
    if (tool === 'es_query_dsl') {
      return { ...authorized, nativeQuery: { engine: 'elasticsearch', query: args.query as Record<string, unknown> } };
    }
    return authorized;
  }
  if (tool === 'list_indexes') {
    const mongo = source.engine === 'mongodb';
    const target = mongo ? 'collection' : 'table';
    if (args[mongo ? 'table' : 'collection'] !== undefined) throw new SafeError('INVALID_ARGUMENT', { reason: 'unknown_field', path: '$' });
    if (args[target] === undefined) throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_type', path: '$.' + target });
    if (mongo && typeof args.database === 'string' && !mongoDatabasePattern.test(args.database)) {
      throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_value', path: '$.database' });
    }
  }
  if ('tables' in source.access && typeof args.database === 'string' &&
      !(source.engine === 'oracle' ? oracleServiceNamePattern : mysqlDatabasePattern).test(args.database)) {
    throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_value', path: '$.database' });
  }
  const database = resolveDatabase(source, args.database);
  if (database !== source.database) plan.database = database;
  if ('schemas' in source.access) {
    if (tool === 'list_schemas') return plan;
    const schema = args.schema === undefined ? source.access.schemas[0] : args.schema;
    if (typeof schema !== 'string') throw new SafeError('SCOPE_DENIED');
    // Discovery is a live database permission check. A previous list_schemas
    // page is neither required nor accepted as proof of current privileges.
    const allowed = source.engine === 'postgres' && source.access.discoverSchemas ? postgresSchemaPattern.test(schema) :
      source.engine === 'oracle' && source.access.discoverSchemas ?
        postgresIdentifierPattern.test(schema) && !['SYS', 'SYSTEM', 'PUBLIC'].includes(schema) : source.access.schemas.includes(schema);
    if (!allowed) throw new SafeError('SCOPE_DENIED');
    plan.schema = schema;
    if (tool === 'mysql_select_raw_sql' || nativeExplain) {
      const params = (args.params ?? []) as PostgresSqlValue[];
      const sql = args.sql as string;
      const { body, prefix } = nativeExplain && (source.engine === 'postgres' || source.engine === 'clickhouse')
        ? splitExplain(source.engine, sql, args.format) : { body: sql, prefix: '' };
      if (source.engine === 'postgres') {
        const query = parsePostgresSelectSql(body, params.length, plan.limit, schema, source.access.schemas, prefix);
        return { ...plan, postgresSql: { ...query, params } };
      }
      if (source.engine === 'oracle' || source.engine === 'clickhouse') {
        const query = compileNativeSelect(source.engine, body, params, plan.limit, schema, source.access.schemas, prefix);
        return { ...plan, relationalSql: query };
      }
      throw new SafeError('SCOPE_DENIED');
    }
  } else if (args.schema !== undefined) {
    throw new SafeError('INVALID_ARGUMENT', { reason: 'unknown_field', path: '$' });
  }
  if (tool === 'mysql_select_raw_sql' || nativeExplain) {
    if (source.engine !== 'mysql' && source.engine !== 'mariadb' && source.engine !== 'sqlite') throw new SafeError('SCOPE_DENIED');
    const params = (args.params ?? []) as NonNullable<ReadPlan['mysqlSql']>['params'];
    const statement = nativeExplain
      ? compileMysqlExplain(args.sql as string, params.length, args.format, source.engine)
      : parseMysqlSelectSql(args.sql as string, params.length, plan.limit, source.engine);
    for (const referenced of statement.databases) {
      if (!mysqlDatabasePattern.test(referenced)) throw new SafeError('INVALID_ARGUMENT', { reason: 'unsupported_sql', path: '$.sql' });
      resolveDatabase(source, referenced, '$.sql');
    }
    return { ...plan, mysqlSql: { ...statement, params } };
  }
  if (source.engine !== 'redis') {
    if (tool === 'mongodb_list_collections' || tool === 'mysql_list_tables' || tool === 'list_tables') return plan;
    const target = source.engine === 'mongodb' ? args.collection : args.table;
    const targetIdentifier = source.engine === 'mongodb' ? mongoCollectionPattern :
      'schemas' in source.access ? postgresIdentifierPattern : mysqlIdentifierPattern;
    if (typeof target !== 'string' || !targetIdentifier.test(target)) throw new SafeError('SCOPE_DENIED');
    const scopeKey = plan.schema === undefined ? target : `${plan.schema}.${target}`;
    const targets = source.engine === 'mongodb' ? source.access.collections : source.access.tables;
    if (source.access.readScope === 'allowlist' && !targets.includes(scopeKey)) throw new SafeError('SCOPE_DENIED');
    const configuredFields = source.engine === 'mongodb' ? source.access.fields : source.access.columns;
    const allowedFields = source.access.readScope === 'allowlist' && Object.hasOwn(configuredFields, scopeKey) ? configuredFields[scopeKey] : undefined;
    if (source.engine === 'mongodb' && (tool === 'mongodb_find_raw' || tool === 'mongodb_aggregate')) {
      return { ...plan, target, nativeQuery: { engine: 'mongodb',
        pipeline: args.pipeline as Record<string, unknown>[] | undefined,
        filter: args.filter as Record<string, unknown> | undefined,
        projection: args.projection as Record<string, number> | undefined,
        sort: args.sort as Record<string, 1 | -1> | undefined } };
    }
    const fields = (source.engine === 'mongodb' ? args.fields : args.columns) as string[] | undefined;
    const filter = (source.engine === 'mongodb' ? args.filter : args.where) as Record<string, unknown> | undefined;
    const orderBy = args.orderBy as ReadPlan['orderBy'];
    const used = [...(fields ?? []), ...Object.keys(filter ?? {}), ...(orderBy ?? []).map(item => item.field)];
    const identifier = source.engine === 'mongodb' ? mongoFieldPattern : targetIdentifier;
    const canRead = (field: string) => !allowedFields || allowedFields.includes(field) ||
      (source.engine === 'mongodb' && allowedFields.some(parent => field.startsWith(parent + '.')));
    if (used.length > 256 || used.some(field => !identifier.test(field) || !canRead(field))) {
      throw new SafeError('SCOPE_DENIED');
    }
    return { ...plan, target, fields: fields ?? allowedFields, filter: filter ?? {}, orderBy,
      ...(tool === 'mysql_explain' && allowedFields && { hideIndexDetails: true }),
      limit: tool === 'mongodb_find_one' ? 1 : plan.limit };
  }
  if (tool === 'redis_keys') {
    const prefix = args.prefix === undefined && source.access.readScope === 'database' ? '' : args.prefix;
    if (typeof prefix !== 'string' || (source.access.readScope === 'database' ? prefix !== '' : !source.access.keyPrefixes.includes(prefix))) {
      throw new SafeError('SCOPE_DENIED', { reason: 'scan_prefix_denied', path: '$.prefix' });
    }
    return { ...plan, prefix };
  }
  const key = parseRedisReadKey(args.key);
  if (!key) throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_value', path: '$.key' });
  if (source.access.readScope === 'allowlist' && !source.access.keyPrefixes.some(prefix => {
    const bytes = Buffer.from(prefix);
    return key.subarray(0, bytes.length).equals(bytes);
  })) throw new SafeError('SCOPE_DENIED');
  if (tool === 'redis_read_command') plan.nativeQuery = { engine: 'redis', command: args.command as string, argument: args.argument as string | undefined };
  return { ...plan, redisKey: key, offset: (args.offset as number | undefined) ?? 0,
    bytes: Math.min((args.bytes as number | undefined) ?? Math.floor(source.budgets.maxItemBytes / 8), Math.floor(source.budgets.maxItemBytes / 8)) };
}
