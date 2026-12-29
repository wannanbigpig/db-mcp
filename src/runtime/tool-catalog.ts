import { z } from 'zod';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { SourceConfig } from '../config/v2.js';
import { elasticDefinitions } from './elasticsearch-policy.js';
import { writeInput } from './write-input.js';
import { explainFormats } from './explain.js';
import { maxRedisReadKeyBase64Length, maxRedisReadKeyBytes } from './redis-key.js';
import { maxRedisDatabaseIndex, mongoDatabasePattern, mysqlDatabasePattern, mysqlIdentifierPattern, oracleServiceNamePattern, postgresIdentifierPattern } from './database-scope.js';

const sourceId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  .describe('使用对话明确的 sourceId 和 database，无需再询问。工具不接收 database 时可先用 select_source({sourceId}) 指定来源。目标不明确时优先复用 list_sources.selectedSourceId。');
const name = z.string().regex(/^[A-Za-z0-9_$]+$/).max(128);
export { mysqlIdentifierPattern };
export const mongoCollectionPattern = /^[A-Za-z0-9_.-]{1,128}$/;
// Each dotted component is an identifier. Reserve special JavaScript object keys in any component.
export const mongoFieldPattern = /^(?=.{1,128}$)(?!(?:[A-Za-z_][A-Za-z0-9_]*\.)*(?:__proto__|constructor|prototype)(?:\.|$))[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
// Publish policy restrictions in tools/list while keeping policy rejection on the
// existing SCOPE_DENIED path for callers that submit unsupported identifiers.
const mongoCollection = z.string().max(128).meta({ pattern: mongoCollectionPattern.source })
  .describe('目标数据库内 mongodb_list_collections 返回且符合命名规则的集合。');
const mongoField = z.string().max(128).meta({ pattern: mongoFieldPattern.source });
const scalar = z.union([z.string().max(4096), z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER), z.boolean(), z.null()]);
const mongoValue = z.union([scalar, z.object({ $oid: z.string().regex(/^[0-9a-fA-F]{24}$/) }).strict()]);
const nativeMongoField = z.string().regex(mongoFieldPattern);
const comparison = z.object({
  $eq: mongoValue.optional(), $ne: mongoValue.optional(), $gt: mongoValue.optional(), $gte: mongoValue.optional(),
  $lt: mongoValue.optional(), $lte: mongoValue.optional(), $exists: z.boolean().optional(),
  $in: z.array(mongoValue).min(1).max(64).optional(), $nin: z.array(mongoValue).min(1).max(64).optional(),
  $all: z.array(mongoValue).min(1).max(64).optional(), $size: z.number().int().nonnegative().optional(),
  $type: z.enum(['string', 'object', 'array', 'objectId', 'bool', 'date', 'null', 'number', 'int', 'long', 'double', 'decimal']).optional(),
}).strict().refine(value => Object.keys(value).length > 0);
const fieldFilter = z.record(nativeMongoField, z.union([mongoValue, comparison]));
const logicalFilters = z.array(fieldFilter).min(1).max(32).optional();
const nativeFilter = z.object({ $and: logicalFilters, $or: logicalFilters, $nor: logicalFilters })
  .catchall(z.union([mongoValue, comparison])).refine(value =>
    Object.keys(value).every(key => ['$and', '$or', '$nor'].includes(key) || mongoFieldPattern.test(key)));
const mongoPath = z.string().startsWith('$').refine(value => mongoFieldPattern.test(value.slice(1)));
const accumulator = z.union([
  z.object({ $sum: z.union([z.literal(1), mongoPath]) }).strict(), z.object({ $avg: mongoPath }).strict(),
  z.object({ $min: mongoPath }).strict(), z.object({ $max: mongoPath }).strict(),
  z.object({ $first: mongoPath }).strict(), z.object({ $last: mongoPath }).strict(),
]);
const group = z.object({ _id: mongoPath.nullable() }).catchall(accumulator)
  .refine(value => Object.keys(value).every(key => !key.includes('.') && mongoFieldPattern.test(key)));
const nativeProjection = z.record(nativeMongoField, z.union([z.literal(1), z.literal(0)]));
const nativeSort = z.record(nativeMongoField, z.union([z.literal(1), z.literal(-1)]));
const stage = z.union([
  z.object({ $match: nativeFilter }).strict(), z.object({ $project: nativeProjection }).strict(),
  z.object({ $group: group }).strict(), z.object({ $unwind: mongoPath }).strict(), z.object({ $sortByCount: mongoPath }).strict(),
  z.object({ $sort: nativeSort }).strict(), z.object({ $limit: z.number().int().positive().max(1000) }).strict(),
  z.object({ $skip: z.number().int().nonnegative().max(10000) }).strict(), z.object({ $count: nativeMongoField }).strict(),
]);
const redisReadKey = z.union([z.string().max(maxRedisReadKeyBytes),
  z.object({ base64: z.base64().max(maxRedisReadKeyBase64Length) }).strict()])
  .describe('UTF-8 文本或 {base64: "..."}，解码后最多 4096 字节。可直接传入 redis_keys 返回的 key。');
const limit = z.number().int().min(1).max(1000).optional()
  .describe('查询数据默认 100 行，元数据分页默认使用数据源 maxRows。实际数量均受 maxRows 限制。');
const refresh = z.boolean().optional().describe('启用元数据缓存时传 true 清空该源缓存并重新读取。');
const cursor = z.string().min(1).max(128).optional().describe('首页省略。续页原样传入上一页的 nextCursor，沿用同一源和查询范围。');
const sort = (field: z.ZodString) => z.array(z.object({ field, direction: z.enum(['asc', 'desc']) }).strict()).max(8).optional()
  .describe('按给定顺序使用授权字段排序。');
const mongoFields = z.array(mongoField).min(1).max(128).optional().describe('只返回需要的授权字段，允许点分路径。');
const mongoFilter = z.record(z.string().meta({ pattern: mongoFieldPattern.source }), mongoValue).optional()
  .describe('按授权字段做等值匹配。值为 JSON 标量或 {$oid: "24位十六进制"}。');
const scanPrefix = z.string().max(128).optional()
  .describe('allowlist 源须传入 list_sources.scanPrefixes 中的一个前缀，database 源可省略或传空字符串。');
const action = z.enum(['insert', 'update', 'delete']);
const expectedVersion = z.number().int().min(0).optional();
const rowWrite = { action, key: z.record(z.string(), scalar), expectedVersion, values: z.record(z.string(), scalar).optional() };
const operationId = z.string().uuid();
const databaseDescription = '省略时使用默认库。其他可用库可通过 list_databases 查找。';
const mysqlReadSource = { sourceId, database: z.string().regex(mysqlDatabasePattern).optional().describe(databaseDescription) };
const mysqlTable = { ...mysqlReadSource, table: name.describe('从 mysql_list_tables 选择目标表。') };
const mysqlSelect = z.object({
  ...mysqlReadSource, table: name.describe('从 mysql_list_tables 选择表或视图。'),
  columns: z.array(name).min(1).max(128).optional().describe('只返回需要的授权列，可先调用 mysql_describe_table。'),
  where: z.record(z.string().meta({ pattern: mysqlIdentifierPattern.source }), scalar).optional()
    .describe('按授权列等值筛选，null 表示 SQL IS NULL。'),
  orderBy: sort(z.string().max(128).meta({ pattern: mysqlIdentifierPattern.source })), limit,
}).strict();
const mongoReadSource = { sourceId, database: z.string().regex(mongoDatabasePattern).optional().describe(databaseDescription) };
const redisReadSource = { sourceId, database: z.number().int().min(0).max(maxRedisDatabaseIndex).optional().describe(databaseDescription) };
const schema = z.string().regex(postgresIdentifierPattern).optional()
  .describe('支持 schema 的数据库可使用。省略时选择数据源的 defaultSchema，可通过 list_schemas 查看授权范围。');
const explainTableFields = ['table', 'columns', 'where', 'orderBy', 'limit'] as const;
const explainSqlFields = ['params', 'format'] as const;
const relationalSource = { sourceId, schema, database: z.string().regex(oracleServiceNamePattern).optional()
  .describe('省略时使用默认库。固定数据源须使用配置值。Oracle 支持带域名的 SERVICE_NAME。多库数据源可通过 list_databases 查看授权库。') };
const sqlTable = { ...relationalSource, table: name.describe('从 list_tables 选择表或视图。') };
const schemaEngines = ['postgres', 'oracle', 'clickhouse'] as const;
const mysqlEngines = ['mysql', 'mariadb'] as const;
const writableSqlEngines = [...mysqlEngines, 'sqlite'] as const;
const relationalEngines = [...writableSqlEngines, ...schemaEngines] as const;
const foreignKeyEngines = [...writableSqlEngines, 'postgres', 'oracle'] as const;

export type ToolDefinition = { name: string; description: string; engine?: SourceConfig['engine'] | readonly SourceConfig['engine'][];
  mutation?: 'journal' | 'database'; requiresWrite?: boolean; schema: z.ZodObject };

export const definitions: ToolDefinition[] = [
  { name: 'list_sources', description: '分页查找数据源 ID、用途、默认库、状态、已启用工具、读写权限、行数上限和 Redis 扫描前缀。',
    schema: z.object({ limit: limit.describe('本页最多返回的数据源数，默认 50。'),
      cursor: cursor.describe('首页省略，续页原样传入上一页的 nextCursor。') }).strict() },
  { name: 'select_source', description: '对话已明确数据源时传 sourceId 直接选择或切换，无需再询问。传空对象时 Codex 对话会复用已有选择，目标不明确时打开选源表单。选源不连接数据库。',
    schema: z.object({ sourceId: sourceId.optional().describe('仅传对话已明确的数据源 ID，不猜测。'),
      switchSource: z.boolean().optional().describe('用户要求重新打开表单时传 true，并省略 sourceId。') }).strict() },
  { name: 'list_databases', description: '分页列出多库数据源允许选择的数据库。MySQL、MariaDB 和 MongoDB 返回库名，Redis 返回库编号。',
    schema: z.object({ sourceId, limit, cursor }).strict() },
  { name: 'server_runtime_status', description: '只读服务的实例级资源额度与队列状态。', schema: z.object({}).strict() },
  { name: 'ping', engine: [...relationalEngines, 'redis', 'mongodb', 'elasticsearch'],
    description: '实际连接指定数据源并做只读连通性检查。成功返回一行 {ok:true}，不检查业务表读写权限。',
    schema: z.object({ sourceId }).strict() },
  { name: 'list_schemas', engine: schemaEngines, description: '分页列出数据源内获准访问的 schema。',
    schema: z.object({ sourceId, limit, cursor, refresh }).strict() },
  { name: 'list_tables', engine: relationalEngines, description: '分页列出名称可供结构化工具使用的授权表和视图，以及可用的表注释。',
    schema: z.object({ ...relationalSource, limit, cursor, refresh }).strict() },
  { name: 'describe_table', engine: relationalEngines, description: '分页读取授权列的名称、类型、可空性和注释。table 和 tables 二选一。批量或 include 按 kind 区分各部分，共用分页和响应额度。inferred_relationships 仅为推测，不能视作外键。',
    schema: z.object({ ...relationalSource, table: sqlTable.table.optional(),
      tables: z.array(name).min(1).max(32).optional().describe('同库同 schema 的不同表名。推断关系时至少两张表，续页保留顺序。'),
      limit, cursor, refresh,
      include: z.array(z.enum(['table_comment', 'indexes', 'foreign_keys', 'inferred_relationships'])).min(1).max(4).optional()
        .describe('额外读取的元数据，各项须拥有相应列表工具权限。续页沿用相同选择。'),
    }).strict() },
  { name: 'list_indexes', engine: [...relationalEngines, 'mongodb', 'elasticsearch'], description: '分页读取已授权的索引及有序字段。SQL 源传 table，MongoDB 传 collection，Elasticsearch 仅传 sourceId 和分页参数。判断唯一性时请留意 partial 和 sparse 标记。',
    schema: z.object({ ...relationalSource, database: z.union([relationalSource.database.unwrap(), mongoReadSource.database.unwrap()]).optional()
      .describe(databaseDescription), table: sqlTable.table.optional(), collection: mongoCollection.optional(), limit, cursor, refresh }).strict() },
  { name: 'list_foreign_keys', engine: foreignKeyEngines, description: '分页读取外键关系。只返回源表和引用表两端列均获授权的完整关系。',
    schema: z.object({ ...sqlTable, limit, cursor, refresh }).strict() },
  { name: 'select_rows', engine: relationalEngines, description: '在授权表或视图上按列投影、等值过滤和排序。MySQL 和 Oracle 的 JSON 列以及 PostgreSQL 的 json 和 jsonb 列返回保留数字精度的 JSON 文本。结果受行数、字节数和执行时间限制。',
    schema: mysqlSelect.extend({ ...sqlTable,
      columns: z.array(name).min(1).max(128).optional().describe('只返回需要的授权列，可先调用 describe_table。'),
    }) },
  { name: 'mysql_list_tables', engine: mysqlEngines, description: '分页列出目标数据库内可读取的表/视图，指定白名单时仅返回该范围。',
    schema: z.object({ ...mysqlReadSource, limit, cursor, refresh }).strict() },
  { name: 'mysql_select', engine: mysqlEngines, description: '在目标数据库的授权表/视图上进行参数化等值查询。不得传 SQL；JSON 列返回保留数字精度的原始 JSON 文本字符串。结果可能因预算截断。',
    schema: mysqlSelect },
  { name: 'mysql_select_raw_sql', engine: relationalEngines, description: '在启用原生 SQL 的关系型数据源执行单条只读 SELECT。已授权的只读请求无需确认。同名结果列用 AS 区分，返回行数受预算限制。',
    schema: z.object({ ...relationalSource,
      sql: z.string().min(1).max(8192).describe('单条 SELECT。MySQL、MariaDB 和 SQLite 使用 ?，PostgreSQL 使用 $1，Oracle 使用 :1，ClickHouse 使用 {p1:String} 等类型参数。只允许访问授权对象，禁用注释、执行提示、锁定读和写出。'),
      params: z.array(scalar).max(128).optional().describe('按位置提供占位符绑定的 JSON 标量值。'), limit }).strict() },
  { name: 'mysql_describe_table', engine: mysqlEngines, description: '分页读取授权表/视图的授权列元数据。', schema: z.object({ ...mysqlReadSource, table: name, limit, cursor, refresh }).strict() },
  { name: 'mysql_list_indexes', engine: mysqlEngines, description: '分页读取授权表的索引列、顺序、唯一性和索引类型。设有列名单时，仅返回所有列均获授权的索引。',
    schema: z.object({ ...mysqlTable, limit, cursor, refresh }).strict() },
  { name: 'mysql_explain', engine: [...writableSqlEngines, 'postgres', 'clickhouse'], description: 'table 和 sql 二选一。MySQL、MariaDB、SQLite、PostgreSQL 支持结构化预估计划。上述引擎及 ClickHouse 开放原生 SQL 后可传 SELECT 或 EXPLAIN 查看预估计划。仅 MySQL 支持 EXPLAIN ANALYZE SELECT，会实际执行只读查询，可能消耗较多资源。',
    schema: mysqlSelect.extend({ schema, table: name.optional().describe('结构化查询从 list_tables 选择 BASE TABLE。'),
      columns: z.array(name).min(1).max(128).optional().describe('被分析查询的授权列，可先调用 describe_table。'),
      limit: limit.describe('结构化查询的 LIMIT，受数据源 maxRows 限制。'),
      sql: z.string().min(1).max(8192).optional().describe('单条查询，可带 EXPLAIN 前缀。保留原 LIMIT。MySQL 预估计划支持 FOR UPDATE SKIP LOCKED。EXPLAIN ANALYZE 仅支持非锁定 SELECT 和 TREE 格式。'),
      params: z.array(scalar).max(128).optional().describe('占位符同 mysql_select_raw_sql，按方言使用 ?、$1 或 {p1:String}。'),
      format: z.enum([...explainFormats, ...explainFormats.map(name => name.toLowerCase())]).optional().describe('MySQL 用 TRADITIONAL、JSON、TREE，MariaDB 用 TRADITIONAL、JSON，PostgreSQL 用 TEXT、JSON、XML、YAML，SQLite 用 QUERY PLAN、BYTECODE，ClickHouse 用 PLAN、PIPELINE、AST、SYNTAX、ESTIMATE。'),
    }).superRefine((args, ctx) => {
      if (args.sql === undefined && args.table === undefined) {
        ctx.addIssue({ code: 'invalid_type', expected: 'nonoptional', path: ['table'] });
      }
      const excluded = args.sql === undefined ? explainSqlFields : explainTableFields;
      for (const key of excluded) {
        if (args[key] !== undefined) ctx.addIssue({ code: 'custom', path: [key] });
      }
    }).meta({
      if: { required: ['sql'] },
      then: { properties: Object.fromEntries(explainTableFields.map(key => [key, false])) },
      else: { required: ['table'], properties: Object.fromEntries(explainSqlFields.map(key => [key, false])) },
    }) },
  { name: 'redis_get', engine: 'redis', description: '读取 Redis 字符串值的 Base64 起始片段。hasMore 为 true 时用 nextOffset 调用 redis_get_range。',
    schema: z.object({ ...redisReadSource, key: redisReadKey }).strict() },
  { name: 'redis_get_range', engine: 'redis', description: '按字节读取 Redis 字符串值的 Base64 片段。hasMore 为 false 时读到当前值的末尾。',
    schema: z.object({
      ...redisReadSource, key: redisReadKey,
      offset: z.number().int().min(0).default(0).describe('从零开始的字节偏移。续读时使用上次返回的 nextOffset。'),
      bytes: z.number().int().min(1).max(65536).optional().describe('期望的片段长度，实际长度受数据源预算限制。'),
    }).strict() },
  { name: 'redis_type', engine: 'redis', description: '返回精确授权 key 的类型。', schema: z.object({ ...redisReadSource, key: redisReadKey }).strict() },
  { name: 'redis_memory_usage', engine: 'redis', description: '返回精确授权 key 的内存估算；不遍历其他 key。', schema: z.object({ ...redisReadSource, key: redisReadKey }).strict() },
  { name: 'redis_keys', engine: 'redis', description: '分页扫描明确允许扫描的数据源。白名单模式使用配置的字面量前缀，全库模式使用空 prefix。',
    schema: z.object({ ...redisReadSource, prefix: scanPrefix, limit, cursor }).strict() },
  { name: 'redis_read_command', engine: ['redis'], description: '单 key 只读命令。GET 用有界 GETRANGE 返回 Base64 片段。需要字段或成员时传 argument。',
    schema: z.object({ ...redisReadSource, key: redisReadKey,
      command: z.enum(['GET', 'TYPE', 'TTL', 'PTTL', 'EXISTS', 'STRLEN', 'LLEN', 'HLEN', 'SCARD', 'ZCARD',
        'XLEN', 'EXPIRETIME', 'PEXPIRETIME', 'HEXISTS', 'HSTRLEN', 'SISMEMBER', 'ZRANK', 'ZREVRANK']),
      argument: z.string().max(4096).optional().describe('HEXISTS、HSTRLEN 的字段或 SISMEMBER、ZRANK、ZREVRANK 的成员。'),
    }).strict().refine(args => ['HEXISTS', 'HSTRLEN', 'SISMEMBER', 'ZRANK', 'ZREVRANK'].includes(args.command) === (args.argument !== undefined)) },
  { name: 'mongodb_find_raw', engine: ['mongodb'], description: 'MongoDB find。支持字段比较、$in、$nin、$exists、$all、$size、$type、$and、$or、$nor、投影和排序。',
    schema: z.object({ ...mongoReadSource, collection: mongoCollection, filter: nativeFilter.optional(),
      projection: nativeProjection.optional(), sort: nativeSort.optional(), limit }).strict() },
  { name: 'mongodb_aggregate', engine: ['mongodb'], description: '单集合只读管道。支持 $match、$project、$group、$unwind、$sortByCount、$sort、$skip、$limit 和 $count。',
    schema: z.object({ ...mongoReadSource, collection: mongoCollection, pipeline: z.array(stage).min(1).max(16), limit }).strict() },
  { name: 'mongodb_find', engine: 'mongodb', description: '查询目标数据库的集合；白名单模式限制集合及字段。filter 仅支持等值标量或 {$oid: "24位十六进制"}，不接受操作符/JavaScript。结果为保留 BSON 类型的 canonical Extended JSON。',
    schema: z.object({ ...mongoReadSource, collection: mongoCollection, filter: mongoFilter, fields: mongoFields, orderBy: sort(mongoField), limit }).strict() },
  { name: 'mongodb_find_one', engine: 'mongodb', description: '有界返回授权集合的至多一个文档，字段范围由服务端决定；结果为 canonical Extended JSON。',
    schema: z.object({ ...mongoReadSource, collection: mongoCollection, filter: mongoFilter, fields: mongoFields }).strict() },
  { name: 'mongodb_list_collections', engine: 'mongodb', description: '分页列出目标数据库内可读取的集合；白名单模式只返回已配置的集合。', schema: z.object({ ...mongoReadSource, limit, cursor, refresh }).strict() },
  ...elasticDefinitions,
  { name: 'sql_prepare_write', engine: ['postgres', 'oracle'], requiresWrite: true, mutation: 'journal',
    description: '预览 PostgreSQL 或 Oracle 单行或同表批量写入（items）。每项须有完整主键，更新和删除还须传 expectedVersion。',
    schema: writeInput(sqlTable, rowWrite) },
  { name: 'clickhouse_prepare_write', engine: 'clickhouse', requiresWrite: true, mutation: 'journal',
    description: '预览 ClickHouse 单行或同表批量追加（items）。每项提供全部列，主键不保证唯一，提交结果未知时不得重试。',
    schema: writeInput(sqlTable, { action: z.literal('insert'), values: z.record(z.string(), scalar) }) },
  { name: 'mysql_prepare_write', engine: writableSqlEngines, requiresWrite: true, mutation: 'journal',
    description: '预览 MySQL、MariaDB 或 SQLite 单行或同表批量写入（items）。每项须有完整主键，更新和删除还须传 expectedVersion。',
    schema: writeInput({ ...mysqlReadSource, table: name }, rowWrite) },
  { name: 'mongodb_prepare_write', engine: 'mongodb', requiresWrite: true, mutation: 'journal',
    description: '预览 MongoDB 单文档或同集合批量写入（items）。每项须有 key._id，更新和删除还须传 expectedVersion。不接受 upsert 或操作符。',
    schema: writeInput({ ...mongoReadSource, collection: mongoCollection }, { ...rowWrite, key: z.object({ _id: mongoValue }).strict() }) },
  { name: 'redis_prepare_write', engine: 'redis', requiresWrite: true, mutation: 'journal',
    description: '预览 Redis 单键或同库批量写入（items）。每项须有精确 key，覆盖和删除还须传 expectedValue 和 expectedTtl。不接受脚本。',
    schema: writeInput(redisReadSource, { key: z.string().min(1).max(512), action: z.enum(['create', 'replace', 'delete']),
      value: z.string().max(4096).optional(), expectedValue: z.string().max(4096).optional(),
      ttl: z.discriminatedUnion('mode', [z.object({ mode: z.literal('keep') }).strict(), z.object({ mode: z.literal('clear') }).strict(),
        z.object({ mode: z.literal('expire'), seconds: z.number().int().min(1).max(604800) }).strict()]).optional(),
      expectedTtl: z.discriminatedUnion('mode', [z.object({ mode: z.literal('persistent') }).strict(),
        z.object({ mode: z.literal('expiring'), minMs: z.number().int().min(0), maxMs: z.number().int().min(1) }).strict()]).optional() }) },
  { name: 'commit_write', requiresWrite: true, mutation: 'database', description: '仅提交未过期的 operationId 一次。默认按操作 ID 确认，长请求分页核对目标、条件和值，末页批准后才写入。批量按序执行，completed 为已成功的前缀条数，部分成功不回滚。结果未知时禁止盲目重试。', schema: z.object({ sourceId, operationId }).strict() },
  { name: 'operation_status', requiresWrite: true, description: '查询当前授权 source 的已登记操作；未知不通过读回猜测成功，不重放。', schema: z.object({ sourceId, operationId }).strict() },
];

export function toolSupportsEngine(tool: ToolDefinition, engine: SourceConfig['engine']): boolean {
  return typeof tool.engine === 'string' ? tool.engine === engine : tool.engine?.includes(engine) ?? false;
}

export function sourceAllows(source: SourceConfig, toolName: string): boolean {
  if (source.access.allowedTools && !source.access.allowedTools.includes(toolName)) return false;
  if (toolName === 'list_databases') return source.databaseScope === 'visible';
  const tool = definitions.find(t => t.name === toolName);
  if (!tool || !toolSupportsEngine(tool, source.engine)) return false;
  if (tool.requiresWrite && !source.writes) return false;
  if (toolName === 'es_cluster_health') return source.access.readScope === 'database';
  if (['redis_read_command', 'mongodb_find_raw', 'mongodb_aggregate', 'es_select_raw_sql', 'es_query_dsl'].includes(toolName)) {
    return 'rawQuery' in source.access && source.access.rawQuery === true;
  }
  if (toolName === 'mysql_select_raw_sql') return 'rawSql' in source.access && source.access.rawSql;
  if (toolName === 'mysql_explain' && source.engine === 'clickhouse') return sourceAllows(source, 'mysql_select_raw_sql');
  return toolName !== 'redis_keys' || (source.engine === 'redis' && source.access.allowKeyspaceScan);
}

function canPrepareWrite(source: SourceConfig): boolean {
  return !!source.writes && definitions.some(tool => tool.mutation === 'journal' && sourceAllows(source, tool.name));
}

function sourceSupportsTool(source: SourceConfig, tool: (typeof definitions)[number]): boolean {
  return tool.engine || tool.name === 'list_databases' ? sourceAllows(source, tool.name) :
    tool.requiresWrite === true && canPrepareWrite(source);
}

export function sourceToolMetadata(source: SourceConfig) {
  const enabledTools = definitions.filter(tool => sourceSupportsTool(source, tool)).map(tool => tool.name);
  return {
    enabledTools, readScope: source.access.readScope, maxRows: source.budgets.maxRows,
    ...(source.databaseScope === 'visible' ? { databaseScope: source.databaseScope } : {}),
    defaultDatabase: source.database,
    ...('schemas' in source.access ? { defaultSchema: source.access.schemas[0] } : {}),
    ...(source.writes && canPrepareWrite(source) && {
      writeActions: source.writes.actions, approvalMode: source.writes.approvalMode,
    }),
    ...(source.engine === 'redis' && enabledTools.includes('redis_keys') ?
      { scanPrefixes: source.access.readScope === 'database' ? [''] : source.access.keyPrefixes } : {}),
  };
}

function sharedToolVisible(tool: ToolDefinition, sources: readonly SourceConfig[]): boolean {
  return !Array.isArray(tool.engine) || sources.some(source => sourceAllows(source, tool.name));
}

function writerIds(tool: ToolDefinition, sources: readonly SourceConfig[]) {
  return tool.requiresWrite ? sources.filter(source => sourceSupportsTool(source, tool)).map(source => source.id) : undefined;
}

// Read schemas are stable. Both shared tool visibility and writer enums can change.
export function catalogChanged(previous: readonly SourceConfig[], next: readonly SourceConfig[]): boolean {
  return definitions.some(tool => sharedToolVisible(tool, previous) !== sharedToolVisible(tool, next) ||
    (tool.requiresWrite && writerIds(tool, previous)?.join(',') !== writerIds(tool, next)?.join(',')));
}

export function catalog(sources: readonly SourceConfig[]): Tool[] {
  return definitions.flatMap(tool => {
    const sourceIds = writerIds(tool, sources);
    if (sourceIds?.length === 0) return [];
    if (!sharedToolVisible(tool, sources)) return [];
    const inputSchema = z.toJSONSchema(tool.schema, { target: 'draft-07', io: 'input' }) as Tool['inputSchema'];
    const properties = inputSchema.properties;
    if (sourceIds && properties?.sourceId && typeof properties.sourceId === 'object') {
      properties.sourceId = { ...properties.sourceId, enum: sourceIds };
    }
    return [{
      name: tool.name, description: tool.description, inputSchema,
      annotations: { readOnlyHint: !tool.mutation, destructiveHint: tool.mutation === 'database',
        idempotentHint: !tool.mutation, openWorldHint: false },
    }];
  });
}
