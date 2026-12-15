import { elasticFieldPattern, elasticIndexPattern, type ElasticWritePlan } from '../elasticsearch-policy.js';
import { connectionError, SafeError, type ErrorCode } from '../errors.js';
import { ListRow } from '../pagination.js';
import type { ReadPlan } from '../policy.js';
import type { ReadAdapter } from '../sources.js';
import type { WriteAdapter, WriteHooks, WriteOutcome, WritePlan, WritePreview } from '../write-policy.js';
import { ElasticHttp, object, records, type ElasticOptions, type Json } from './elasticsearch-http.js';
import { check, digest, type EngineSource } from './shared.js';

type Source = EngineSource<'elasticsearch'>;
const rejected = () => new SafeError('SOURCE_UNAVAILABLE', { reason: 'query_rejected' });

function page(values: Json[], plan: ReadPlan): ListRow[] {
  const offset = Number(plan.position ?? 0);
  return values.slice(offset, offset + plan.limit + 1).map((value, index) => new ListRow(value, offset + index + 1));
}

function mappingRows(target: string, settings: Json, mappings: Json, fields?: string[]): Json[] {
  const rows: Json[] = [{ kind: 'index', name: target, shards: settings.number_of_shards, replicas: settings.number_of_replicas,
    refreshInterval: settings.refresh_interval }];
  function visit(properties: Json, prefix: string) {
    for (const key of Object.keys(properties).sort()) {
      const name = prefix + key;
      if (!elasticFieldPattern.test(name)) continue;
      const spec = object(properties[key]);
      if (!fields || fields.some(field => field === name || name.startsWith(field + '.'))) {
        rows.push({ kind: 'field', name, type: spec.type ?? 'object' });
      }
      if (spec.properties) visit(object(spec.properties), name + '.');
      if (spec.fields) visit(object(spec.fields), name + '.');
    }
  }
  visit(object(mappings.properties ?? {}), '');
  return rows;
}

function searchBody(plan: ReadPlan, timeout: number) {
  const filter: Json[] = [];
  const must_not: Json[] = [];
  for (const [field, value] of Object.entries(plan.filter ?? {})) {
    if (value === null) must_not.push({ exists: { field } });
    else filter.push({ term: { [field]: value } });
  }
  if (plan.elastic?.range) {
    const { field, ...bounds } = plan.elastic.range;
    filter.push({ range: { [field]: bounds } });
  }
  const match = plan.elastic?.match;
  const must = match ? [{ match: { [match.field]: match.text } }] : [];
  const native = plan.nativeQuery?.engine === 'elasticsearch' ? plan.nativeQuery.query : undefined;
  const base = { timeout: timeout + 'ms', query: native ?? { bool: { must, filter, must_not } } };
  if (plan.tool === 'es_count') return { ...base, size: 0, track_total_hits: true };
  if (plan.tool === 'es_aggregate') return { ...base, size: 0, track_total_hits: false,
    aggs: { groups: { terms: { field: plan.elastic?.field, size: plan.limit, show_term_doc_count_error: true } } } };
  return { ...base, size: plan.limit, _source: plan.fields ?? true, seq_no_primary_term: true,
    sort: plan.orderBy?.map(item => ({ [item.field]: item.direction })) };
}

// Apply the exact projection locally as well as in the request. A dotted child
// authorizes neither sibling fields nor an unexpected scalar in its parent path.
function project(value: unknown, fields: string[]): unknown {
  if (Array.isArray(value)) return value.map(item => project(item, fields));
  if (!value || typeof value !== 'object') return {};
  const selected = Object.create(null);
  for (const [name, entry] of Object.entries(value)) {
    if (fields.includes(name)) selected[name] = entry;
    else {
      const children = fields.filter(field => field.startsWith(name + '.')).map(field => field.slice(name.length + 1));
      if (children.length) selected[name] = project(entry, children);
    }
  }
  return selected;
}

function document(hit: Json, plan: ReadPlan) {
  if (hit._index !== plan.target || typeof hit._id !== 'string' ||
      (plan.elastic?.id !== undefined && hit._id !== plan.elastic.id)) throw rejected();
  const source = object(hit._source);
  return { _index: hit._index, _id: hit._id, _seq_no: hit._seq_no, _primary_term: hit._primary_term,
    _source: plan.fields ? project(source, plan.fields) : source };
}

export class ElasticsearchReadAdapter implements ReadAdapter {
  private readonly http: ElasticHttp;
  private unavailable?: (code: ErrorCode) => void;
  readonly writer?: WriteAdapter;

  constructor(private readonly source: Source, options: ElasticOptions) {
    this.http = new ElasticHttp(source, options);
    if (source.writes) this.writer = {
      preview: (plan, signal) => this.preview(plan, signal),
      write: (plan, fingerprint, signal, hooks) => this.write(plan, fingerprint, signal, hooks),
    };
  }

  onUnavailable(callback: (code: ErrorCode) => void): void { this.unavailable = callback; }
  private async authenticate(signal: AbortSignal) {
    const data = await this.http.query('/_security/_authenticate?filter_path=username', signal);
    if (data.username !== this.source.username) throw new SafeError('DATABASE_AUTH_FAILED');
  }

  async connect(): Promise<void> {
    try {
      await this.authenticate(AbortSignal.timeout(this.source.budgets.connectTimeoutMs));
    } catch (error) {
      throw connectionError(error, 'elasticsearch');
    }
  }
  async close(): Promise<void> { this.http.close(); }

  private async indices(signal: AbortSignal, target?: string): Promise<string[]> {
    const path = '/_resolve/index/' + (target ?? '*') + '?expand_wildcards=open&filter_path=indices.name,indices.attributes,indices.data_stream';
    const { indices } = await this.http.query(path, signal);
    const names: string[] = [];
    for (const { name, attributes, data_stream } of records(indices ?? [])) {
      if (typeof name === 'string' && elasticIndexPattern.test(name) && !data_stream &&
          Array.isArray(attributes) && attributes.includes('open') && !attributes.includes('hidden') && !attributes.includes('system') &&
          (this.source.access.readScope === 'database' || this.source.access.indices.includes(name))) names.push(name);
    }
    if (target && (names.length !== 1 || names[0] !== target)) throw new SafeError('SCOPE_DENIED');
    return names.sort();
  }

  private async metadata(target: string, signal: AbortSignal) {
    const data = await this.http.query('/' + target + '?filter_path=*.mappings,*.settings.index', signal);
    if (Object.keys(data).length !== 1 || !Object.hasOwn(data, target)) throw new SafeError('SCOPE_DENIED');
    const index = object(data[target]);
    return { settings: object(object(index.settings).index), mappings: object(index.mappings ?? {}) };
  }

  async *read(plan: ReadPlan, signal: AbortSignal): AsyncIterable<unknown> {
    try {
      if (plan.tool === 'ping') {
        await this.authenticate(signal);
        yield { ok: true };
        return;
      }
      const time = this.source.budgets.queryTimeoutMs;
      if (plan.tool === 'list_indexes') {
        yield* page((await this.indices(signal)).map(name => ({ name })), plan);
        return;
      }
      if (plan.tool === 'es_cluster_health') {
        const { status, number_of_nodes, active_shards, unassigned_shards } = await this.http.query(
          '/_cluster/health?level=cluster&timeout=' + time + 'ms&master_timeout=' + time + 'ms', signal);
        yield { status, number_of_nodes, active_shards, unassigned_shards };
        return;
      }
      const target = plan.target!;
      await this.indices(signal, target);
      if (plan.nativeQuery?.engine === 'elasticsearch' && plan.nativeQuery.sql) {
        const { text, params } = plan.nativeQuery.sql;
        const result = await this.http.query('/_sql?format=json', signal, {
          query: text, params, fetch_size: plan.limit + 1, request_timeout: time + 'ms', page_timeout: time + 'ms',
        });
        // SQL is already bounded by LIMIT. Never retain or expose server cursors.
        if (result.cursor) await this.http.query('/_sql/close', signal, { cursor: result.cursor });
        const names = records(result.columns).map(col => col.name);
        if (!names.length || names.some(name => typeof name !== 'string') || !Array.isArray(result.rows)) throw rejected();
        if (new Set(names).size !== names.length) throw new SafeError('INVALID_ARGUMENT', { reason: 'duplicate_result_columns', path: '$.sql' });
        for (const values of result.rows) {
          if (!Array.isArray(values) || values.length !== names.length) throw rejected();
          yield Object.fromEntries(names.map((name, i) => [String(name), values[i]]));
        }
        return;
      }
      if (plan.tool === 'es_describe_index') {
        const { settings, mappings } = await this.metadata(target, signal);
        yield* page(mappingRows(target, settings, mappings, plan.fields), plan);
        return;
      }
      if (plan.tool === 'es_get_document') {
        const projection = plan.fields ? '?_source_includes=' + plan.fields.join(',') : '';
        const hit = await this.http.query('/' + target + '/_doc/' + encodeURIComponent(plan.elastic!.id!) + projection, signal, undefined, true);
        if (hit.found !== false) yield document(hit, plan);
        return;
      }
      const data = await this.http.query('/' + target + '/_search?allow_partial_search_results=false',
        signal, searchBody(plan, time));
      if (data.terminated_early || object(data._shards).failed !== 0) throw rejected();
      if (plan.tool === 'es_count') {
        const total = object(object(data.hits).total);
        if (total.relation !== 'eq') throw rejected();
        yield { count: total.value };
      } else if (plan.tool === 'es_aggregate') {
        const groups = object(object(data.aggregations).groups);
        for (const { key, doc_count, doc_count_error_upper_bound } of records(groups.buckets)) {
          yield { key, doc_count, doc_count_error_upper_bound };
        }
      } else {
        for (const hit of records(object(data.hits).hits)) yield document(hit, plan);
      }
    } catch (error) {
      check(signal);
      if (error instanceof SafeError) throw error;
      const failure = connectionError(error, 'elasticsearch');
      this.unavailable?.(failure.code);
      throw failure;
    }
  }

  private async fingerprint(plan: ElasticWritePlan, signal: AbortSignal): Promise<string> {
    await this.indices(signal, plan.target);
    const { settings, mappings } = await this.metadata(plan.target, signal);
    const source = object(mappings._source ?? {});
    if (!settings.uuid || object(mappings._routing ?? {}).required || source.enabled === false || source.includes || source.excludes ||
        [settings.default_pipeline, settings.final_pipeline].some(value => value && value !== '_none')) throw new SafeError('SCHEMA_UNSAFE');
    if (plan.action !== 'delete') {
      const properties = object(mappings.properties ?? {});
      for (const name of Object.keys(plan.values)) {
        const spec = Object.hasOwn(properties, name) && object(properties[name]);
        if (!spec || !spec.type || ['object', 'nested', 'alias', 'flattened', 'join'].includes(String(spec.type)) ||
            spec.copy_to || spec.script) throw new SafeError('SCHEMA_UNSAFE');
      }
    }
    return digest({ uuid: settings.uuid, mappings });
  }

  private async preview(plan: WritePlan, signal: AbortSignal): Promise<WritePreview> {
    if (plan.engine !== 'elasticsearch') throw new SafeError('SCOPE_DENIED');
    const fingerprint = await this.fingerprint(plan, signal);
    const current = await this.http.query('/' + plan.target + '/_doc/' + encodeURIComponent(plan.id) + '?_source=false', signal, undefined, true);
    if (current._index !== plan.target || current._id !== plan.id) throw new SafeError('SCOPE_DENIED');
    if (plan.action === 'insert') return { fingerprint, condition: current.found === false ? 'match' : 'conflict' };
    return { fingerprint, condition: current.found === false ? 'missing' :
      current._seq_no === plan.ifSeqNo && current._primary_term === plan.ifPrimaryTerm ? 'match' : 'conflict' };
  }

  private async write(plan: WritePlan, fingerprint: string, signal: AbortSignal, hooks: WriteHooks): Promise<WriteOutcome> {
    if (plan.engine !== 'elasticsearch') throw new SafeError('SCOPE_DENIED');
    if (fingerprint !== await this.fingerprint(plan, signal)) throw new SafeError('SCHEMA_CHANGED');
    const method = plan.action === 'insert' ? 'PUT' : plan.action === 'update' ? 'POST' : 'DELETE';
    const api = plan.action === 'insert' ? '/_create/' : plan.action === 'update' ? '/_update/' : '/_doc/';
    const condition = plan.action === 'insert' ? '' : '&if_seq_no=' + plan.ifSeqNo + '&if_primary_term=' + plan.ifPrimaryTerm;
    const path = '/' + plan.target + api + encodeURIComponent(plan.id) + '?timeout=' + this.source.budgets.queryTimeoutMs + 'ms' + condition;
    const body = plan.action === 'insert' ? plan.values : plan.action === 'update' ? { doc: plan.values } : undefined;
    await hooks.beforeSend?.();
    check(signal);
    hooks.sent();
    // One conditional request only. A timeout, lost acknowledgement or unrecognized
    // response must reach Operations as unknown, never as a confirmed rejection.
    const { status, data } = await this.http.send(method, path, signal, body);
    if (status === data.status && data.error && typeof object(data.error).type === 'string') {
      if (status === 409) return { state: 'failed', code: 'VERSION_CONFLICT' };
      if (status === 404) return { state: 'failed', code: 'TARGET_NOT_FOUND' };
      if ([400, 401, 403].includes(status)) return { state: 'failed', code: 'WRITE_REJECTED' };
    }
    if (status === 404 && data.result === 'not_found' && data._index === plan.target && data._id === plan.id) {
      return { state: 'failed', code: 'TARGET_NOT_FOUND' };
    }
    if ((status === 200 || status === 201) && data._index === plan.target && data._id === plan.id) {
      if (plan.action === 'update' && data.result === 'noop') return { state: 'success', directAffected: 0, effect: 'no_change' };
      const effect = plan.action === 'insert' ? 'inserted' : plan.action === 'update' ? 'updated' : 'deleted';
      if (data.result === (plan.action === 'insert' ? 'created' : effect)) return { state: 'success', directAffected: 1, effect };
    }
    return { state: 'unknown_outcome', code: 'WRITE_OUTCOME_UNKNOWN' };
  }
}
