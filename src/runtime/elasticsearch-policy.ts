import { z } from 'zod';
import type { SourceConfig } from '../config/v2.js';
import { SafeError } from './errors.js';
import type { ReadPlan } from './policy.js';
import type { ToolDefinition } from './tool-catalog.js';
import { writeInput } from './write-input.js';

type ElasticSource = Extract<SourceConfig, { engine: 'elasticsearch' }>;

// Concrete index names only. No wildcard, alias expressions, remote clusters or system indices.
export const elasticIndexPattern = /^(?!(?:constructor|prototype)$)[a-z0-9][a-z0-9._-]{0,254}$/;
export const elasticFieldPattern = /^(?=.{1,128}$)(?!(?:[a-zA-Z@][a-zA-Z0-9_@-]*\.)*(?:constructor|prototype)(?:\.|$))[a-zA-Z@][a-zA-Z0-9_@-]*(?:\.[a-zA-Z@][a-zA-Z0-9_@-]*)*$/;
const sourceId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const index = z.string().regex(elasticIndexPattern).describe('从 list_indexes 选择具体索引，不接受通配符、别名或数据流。');
const id = z.string().min(1).max(512).refine(value => value !== '.' && value !== '..' &&
  Buffer.byteLength(value) <= 512 && Buffer.from(value).toString('utf8') === value && !/[\x00-\x1f\x7f]/.test(value));
const field = z.string().regex(elasticFieldPattern);
const fields = z.array(field).min(1).max(128).optional().describe('从 _source 返回的授权字段，可使用点路径。');
const scalar = z.union([z.string().max(4096), z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER), z.boolean(), z.null()]);
const limit = z.number().int().min(1).max(1000).optional()
  .describe('查询数据默认 100 条，元数据分页默认使用数据源 maxRows。实际数量均受 maxRows 限制。');
const boundary = z.union([z.string().min(1).max(128), z.number().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)]).optional();
const range = z.object({ field, gt: boundary, gte: boundary, lt: boundary, lte: boundary }).strict().refine(value =>
  [value.gt, value.gte, value.lt, value.lte].some(item => item !== undefined) &&
  (value.gt === undefined || value.gte === undefined) && (value.lt === undefined || value.lte === undefined));
const query = {
  sourceId, index,
  filter: z.record(field, scalar).optional().describe('按字段做 term 等值匹配，null 表示没有已索引的值。多个条件同时满足。'),
  match: z.object({ field, text: z.string().min(1).max(4096) }).strict().optional().describe('单字段全文匹配。'),
  range: range.optional().describe('数值或时间范围，至少提供一个边界。上、下界分别选用严格或包含式比较。'),
};
const singleField = <T extends z.ZodType>(schema: T) =>
  z.record(field, schema).refine(value => Object.keys(value).length === 1);
const leaf = z.union([
  z.object({ match_all: z.object({}).strict() }).strict(),
  z.object({ term: singleField(scalar) }).strict(),
  z.object({ terms: singleField(z.array(scalar).min(1).max(128)) }).strict(),
  z.object({ ids: z.object({ values: z.array(id).min(1).max(128) }).strict() }).strict(),
  z.object({ prefix: singleField(z.string().min(1).max(256)) }).strict(),
  z.object({ match_phrase: singleField(z.string().min(1).max(4096)) }).strict(),
  z.object({ match: singleField(z.string().max(4096)) }).strict(),
  z.object({ exists: z.object({ field }).strict() }).strict(),
  z.object({ range: singleField(z.object({ gt: boundary, gte: boundary, lt: boundary, lte: boundary }).strict()) }).strict(),
]);
const clauses = z.union([leaf, z.array(leaf).min(1).max(32)]).optional();
const dsl = z.union([leaf, z.object({ bool: z.object({ must: clauses, filter: clauses, must_not: clauses, should: clauses,
  minimum_should_match: z.number().int().min(0).max(32).optional() }).strict() }).strict()]);
const elasticTool = (name: string, description: string, schema: z.ZodObject): ToolDefinition =>
  ({ name, description, engine: ['elasticsearch'], schema });

export const elasticDefinitions: ToolDefinition[] = [
  elasticTool('es_query_dsl', '具体索引上的 Query DSL。同一会话内复用同源同库的只读授权。支持单层 bool、match_all、term、terms、ids、prefix、match、match_phrase、exists、range 和排序。',
    z.object({ sourceId, index, query: dsl, fields, limit,
      orderBy: z.array(z.object({ field, direction: z.enum(['asc', 'desc']) }).strict()).max(8).optional() }).strict()),
  elasticTool('es_select_raw_sql', '单索引 Elasticsearch SQL SELECT。同一会话内复用同源同库的只读授权。index 必须与 FROM 一致，使用 ? 占位符。',
    z.object({ sourceId, index, sql: z.string().min(1).max(8192), params: z.array(scalar).max(128).optional(), limit }).strict()),
  elasticTool('es_describe_index', '分页列出 Elasticsearch 索引中获授权的映射字段、类型和多字段。',
    z.object({ sourceId, index, limit, refresh: z.boolean().optional(), cursor: z.string().min(1).max(128).optional() }).strict()),
  elasticTool('es_search', '查询具体索引，返回文档 ID、_seq_no、_primary_term 和授权的 _source。支持排序与全文匹配。',
    z.object({ ...query, fields, limit, orderBy: z.array(z.object({ field, direction: z.enum(['asc', 'desc']) }).strict()).max(8).optional() }).strict()),
  elasticTool('es_get_document', '按精确文档 ID 读取当前文档和并发控制值。文档不存在时返回空行。',
    z.object({ sourceId, index, id, fields }).strict()),
  elasticTool('es_count', '统计具体索引内匹配条件的文档数。', z.object(query).strict()),
  elasticTool('es_aggregate', '按一个可聚合字段执行 terms 分桶。按文档数返回前 limit 项，多分片时计数可能有误差。',
    z.object({ ...query, field, limit }).strict()),
  elasticTool('es_cluster_health', '查看集群健康摘要。仅 database 范围且账号具备集群监控权限时可用。',
    z.object({ sourceId }).strict()),
  { name: 'es_prepare_write', engine: 'elasticsearch', requiresWrite: true, mutation: 'journal',
    description: '预览单文档或同索引批量写入（items）。每项须有 id，新增或更新传已映射的顶层字段 values，更新和删除须传 ifSeqNo 和 ifPrimaryTerm。',
    schema: writeInput({ sourceId, index }, { id, action: z.enum(['insert', 'update', 'delete']),
      values: z.record(field, scalar).optional(), ifSeqNo: z.number().int().min(0).optional(),
      ifPrimaryTerm: z.number().int().min(1).optional() }) },
];

export type ElasticReadParams = { id?: string; field?: string; match?: { field: string; text: string }; range?: z.infer<typeof range> };
type Values = Record<string, z.infer<typeof scalar>>;
export type ElasticWritePlan = {
  engine: 'elasticsearch'; sourceId: string; tool: string; database?: string; target: string; id: string;
} & (
  | { action: 'insert'; values: Values }
  | { action: 'update'; values: Values; ifSeqNo: number; ifPrimaryTerm: number }
  | { action: 'delete'; ifSeqNo: number; ifPrimaryTerm: number }
);

function scope(source: ElasticSource, target: string): string[] | undefined {
  if (!elasticIndexPattern.test(target)) throw new SafeError('SCOPE_DENIED');
  const access = source.access;
  if (access.readScope === 'database') return;
  if (!access.indices.includes(target)) throw new SafeError('SCOPE_DENIED');
  if (Object.hasOwn(access.fields, target)) return access.fields[target];
}

export function authorizeElasticRead(source: ElasticSource, tool: string, args: Record<string, unknown>, plan: ReadPlan): ReadPlan {
  if (tool === 'list_indexes') {
    if (['database', 'schema', 'table', 'collection'].some(key => args[key] !== undefined)) {
      throw new SafeError('INVALID_ARGUMENT', { reason: 'unknown_field', path: '$' });
    }
    return plan;
  }
  if (tool === 'es_cluster_health') {
    if (source.access.readScope !== 'database') throw new SafeError('SCOPE_DENIED');
    return plan;
  }
  const target = args.index as string;
  const allowed = scope(source, target);
  const fields = args.fields as string[] | undefined;
  const orderBy = args.orderBy as ReadPlan['orderBy'];
  const filter = (args.filter ?? {}) as Values;
  const { id, field, match, range } = args as ElasticReadParams;
  const used = [...(fields ?? []), ...Object.keys(filter), ...(orderBy ?? []).map(item => item.field),
    ...(field ? [field] : []), ...(match ? [match.field] : []), ...(range ? [range.field] : [])];
  if (Object.keys(filter).length > 64 || used.some(name => !elasticFieldPattern.test(name) ||
      (allowed && !allowed.some(parent => name === parent || name.startsWith(parent + '.'))))) {
    throw new SafeError('SCOPE_DENIED');
  }
  return { ...plan, target, fields: fields ?? allowed, orderBy, filter, elastic: { id, field, match, range } };
}

export function authorizeElasticWrite(source: ElasticSource, tool: string, input: Record<string, unknown>): ElasticWritePlan {
  const target = input.index as string;
  const allowed = scope(source, target);
  if (!source.writes || source.writes.excludeIndices?.includes(target)) throw new SafeError('SCOPE_DENIED');
  const { action, ifSeqNo, ifPrimaryTerm } = input;
  const identity = { engine: 'elasticsearch' as const, tool, sourceId: source.id, target, id: input.id as string };
  if (action === 'delete' && allowed) throw new SafeError('SCOPE_DENIED');
  const values = input.values as Values | undefined;
  const keys = Object.keys(values ?? {});
  if ((action === 'delete' ? values !== undefined : keys.length < 1 || keys.length > 32) ||
      (action === 'insert' && (ifSeqNo !== undefined || ifPrimaryTerm !== undefined))) throw new SafeError('INVALID_ARGUMENT');
  if (keys.some(name => !elasticFieldPattern.test(name) || name.includes('.') || (allowed && !allowed.includes(name)))) {
    throw new SafeError('SCOPE_DENIED');
  }
  if (action === 'insert' && values) return { ...identity, action, values };
  if (typeof ifSeqNo !== 'number' || typeof ifPrimaryTerm !== 'number') throw new SafeError('INVALID_ARGUMENT');
  if (action === 'update' && values) return { ...identity, action, ifSeqNo, ifPrimaryTerm, values };
  if (action === 'delete') return { ...identity, action, ifSeqNo, ifPrimaryTerm };
  throw new SafeError('INVALID_ARGUMENT');
}
