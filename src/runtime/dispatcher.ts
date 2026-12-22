import { formatRedisReadKey } from './redis-key.js';
import { approvalPreview, readSummary } from './approval-preview.js';
import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { SourceRegistry } from './sources.js';
import { definitions, catalog, sourceToolMetadata } from './tool-catalog.js';
import { authorize, type ReadPlan } from './policy.js';
import { clientErrorDetails, connectionError, readError, SafeError, safeError } from './errors.js';
import { raceWithAbort } from '../utils/async.js';
import type { ConfigReload } from './config-reload.js';
import type { ConversationSelection } from './conversation-selection.js';
import type { Operations, RequestApproval } from './operations.js';
import { ListCursors, ListProgress, ListRow, ReadByteLimit, supportsPagination, type ListPosition } from './pagination.js';
import { previewMysqlSql } from './mysql-select-sql.js';
import { previewPostgresSql } from './relational-select-sql.js';
import { readTableDescription } from './table-description.js';
import { analyzeRelationships, describePlan, readBatchDescription } from './batch-description.js';
import { maskReadRow } from './masking.js';
import { SchemaCache, type ReadPage, type TruncationReason } from './schema-cache.js';

type TextResult = CallToolResult & { content: Array<{ type: 'text'; text: string }> };
const singleResultTools = new Set(['ping', 'es_get_document', 'es_count', 'es_cluster_health', 'mysql_explain', 'mongodb_find_one', 'redis_read_command', 'redis_get', 'redis_get_range', 'redis_type', 'redis_memory_usage']);
const sqlApprovalTimeoutMs = 60_000;

export type AuditEvent = { requestId: string; timestamp?: string; operationId?: string; sourceId?: string;
  tool: string; outcome: string; durationMs: number; rows?: number; directAffected?: number };
export type AuditSink = (event: AuditEvent) => void;
type SourceChoice = ReturnType<SourceRegistry['listSupported']>[number] & { defaultDatabase: string | number };
export type RequestSourceSelection = (choices: readonly SourceChoice[], signal: AbortSignal) => Promise<string>;

export function jsonSafe(value: unknown): string {
  return JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item);
}

export function response(data: unknown, maxBytes = 65536): TextResult {
  const result: TextResult = { content: [{ type: 'text', text: jsonSafe(data) }] };
  if (Buffer.byteLength(JSON.stringify(result)) > maxBytes) throw new SafeError('BUDGET_EXCEEDED', { reason: 'response_too_large' });
  return result;
}

function readResponse(rows: readonly string[], reason?: TruncationReason, nextCursor?: string): TextResult {
  const text = `{"rows":[${rows.join(',')}],"truncated":${reason !== undefined}${reason ? `,"reason":"${reason}"` : ''}${nextCursor ? `,"nextCursor":"${nextCursor}"` : ''}}`;
  return { content: [{ type: 'text', text }] };
}

function readEnvelopeBytes(reason?: TruncationReason, nextCursor?: string): number {
  return Buffer.byteLength(JSON.stringify(readResponse([], reason, nextCursor)));
}

function checkShape(value: unknown, depth = 0): void {
  if (depth > 8) throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_shape', path: '$' });
  if (!value || typeof value !== 'object') return;
  if (Object.keys(value).length > 256) throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_shape', path: '$' });
  for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_shape', path: '$' });
    checkShape(item, depth + 1);
  }
}

export class Dispatcher {
  private readonly cursorSets = new WeakMap<object, ListCursors>();
  private selected?: { id: string; revoked: AbortSignal };
  private restored?: Promise<void>;
  private selectionPaused = false;
  private pendingSelection?: { owner: AbortSignal; result: Promise<string> };
  // One Dispatcher per MCP session. Never share a grant through the source registry.
  private readApproval?: { sourceId: string; database: string | number; revoke: AbortController; lifetime: AbortSignal; result: Promise<boolean> };

  private clearReadApproval(): void {
    this.readApproval?.revoke.abort(new SafeError('REQUEST_CANCELLED'));
    this.readApproval = undefined;
  }

  constructor(private readonly registry: SourceRegistry, private readonly audit: AuditSink = () => {}, private readonly fixedOperations?: Operations,
    private readonly configReload?: ConfigReload, private readonly conversation?: ConversationSelection) {}

  private get operations() { return this.configReload ? this.configReload.operations : this.fixedOperations; }
  private get selectedSourceId() { return this.selected?.revoked.aborted ? undefined : this.selected?.id; }

  // A continuation is only valid for the source (or roster) that produced it.
  private cursors(owner: object) {
    let set = this.cursorSets.get(owner);
    if (!set) this.cursorSets.set(owner, set = new ListCursors());
    return set;
  }

  tools() { return catalog(this.registry.listSupported().map(source => this.registry.get(source.id).config)); }

  onToolsChanged(listener: () => void) { return this.configReload?.onToolsChanged(listener); }

  async refreshTools() {
    await this.configReload?.refresh();
    return this.tools();
  }

  private errorMessage(error: SafeError): string {
    if (!error.code.startsWith('SOURCE_SELECTION_') && error.details?.reason !== 'source_selection_cancelled') return error.message;
    // IDs are ASCII. Reserve space for the error envelope even on small response budgets.
    let listed = '';
    for (const { id } of this.registry.listSupported()) {
      const entry = listed ? ', ' + id : id;
      if (listed.length + entry.length > 512) return error.message + '\n可选数据源（部分）：' + listed + '。完整列表请调用 list_sources。';
      listed += entry;
    }
    return listed ? error.message + '\n可选数据源：' + listed : error.message;
  }

  private sourcePage(input: Record<string, unknown>): TextResult {
    const scope = 'list_sources';
    const cursors = this.cursors(this.registry.rosterVersion);
    const start = typeof input.cursor === 'string' ? cursors.decode(scope, input.cursor) as number : 0;
    const sources = this.registry.list();
    const maxBytes = 160 * 1024;
    const configReloadError = this.configReload?.error;
    const page = (items: unknown[], nextCursor?: string) => ({
      sources: items, ...(nextCursor ? { nextCursor } : {}),
      ...(this.selectedSourceId ? { selectedSourceId: this.selectedSourceId } : {}),
      ...(configReloadError ? { configReloadError } : {}),
    });
    const items: unknown[] = [];
    let bytes = Buffer.byteLength(JSON.stringify(response(page([], cursors.encode(scope, sources.length)), maxBytes)));
    const end = Math.min(sources.length, start + ((input.limit as number | undefined) ?? 50));
    for (let index = start; index < end; index++) {
      const source = sources[index];
      const item = source.status === 'unsupported' ? source : { ...source, ...sourceToolMetadata(this.registry.get(source.id).config) };
      // The page's JSON is itself inside a JSON string in the MCP response.
      bytes += Buffer.byteLength(JSON.stringify(jsonSafe(item))) - 2 + (items.length ? 1 : 0);
      if (bytes > maxBytes) break;
      items.push(item);
    }
    if (!items.length && start < sources.length) throw new SafeError('BUDGET_EXCEEDED', { reason: 'response_too_large' });
    const next = start + items.length;
    return response(page(items, next < sources.length ? cursors.encode(scope, next) : undefined), maxBytes);
  }

  private async selectSource(signal: AbortSignal, requestSelection?: RequestSourceSelection): Promise<string> {
    signal.throwIfAborted();
    while (this.pendingSelection) {
      const { owner, result } = this.pendingSelection;
      try { return await raceWithAbort(result, signal); }
      catch (error) {
        signal.throwIfAborted();
        // The owner's error cleanup also aborts its signal. Only its original
        // abort reason means the request was cancelled while the form was open.
        if (!owner.aborted || error !== owner.reason) throw error;
      }
    }
    const choices = this.registry.listSupported().map(source => ({
      ...source, defaultDatabase: this.registry.get(source.id).config.database,
    }));
    const versions = new Map(choices.map(({ id }) => [id, this.registry.get(id).revoked]));
    const choose = (id: string) => {
      const revoked = versions.get(id);
      if (!revoked || revoked.aborted) throw new SafeError('SOURCE_SELECTION_REQUIRED');
      if (this.readApproval?.sourceId !== id) this.clearReadApproval();
      this.selectionPaused = false;
      this.selected = { id, revoked };
      return id;
    };
    if (choices.length === 1) return choose(choices[0].id);
    if (!choices.length) throw this.registry.unsupportedSourceError() ?? new SafeError('SOURCE_SELECTION_REQUIRED');
    if (!requestSelection) throw new SafeError('SOURCE_SELECTION_UNAVAILABLE');
    const form = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      const id = await requestSelection(choices, signal);
      if (!versions.has(id)) throw new SafeError('SOURCE_SELECTION_REQUIRED');
      return id;
    });
    const result = raceWithAbort(form, signal).catch(error => {
      // A serial batch must not reopen a dismissed or timed-out form for each row.
      // Cancellation of the owner is handled separately by the waiting callers.
      if (!signal.aborted && error instanceof SafeError &&
          (error.code.startsWith('SOURCE_SELECTION_') || error.details?.reason === 'source_selection_cancelled')) {
        this.selectionPaused = true;
      }
      throw error;
    }).then(async selected => {
      await this.configReload?.recheck();
      signal.throwIfAborted();
      const id = choose(selected);
      if (this.conversation) {
        await this.conversation.save(this.registry.get(id).config);
        signal.throwIfAborted();
        if (versions.get(id)?.aborted) throw new SafeError('SOURCE_SELECTION_REQUIRED');
      }
      return id;
    }).finally(() => { this.pendingSelection = undefined; });
    this.pendingSelection = { owner: signal, result };
    return result;
  }

  private async requireSelectedSource(sourceId: string, signal: AbortSignal, requestSelection?: RequestSourceSelection): Promise<void> {
    // Both MCP transports supply a callback, including on clients without form support.
    if (!requestSelection || this.registry.sourceCount === 1 || (!this.pendingSelection && sourceId === this.selectedSourceId)) return;
    if (this.selectionPaused && !this.pendingSelection) throw new SafeError('SOURCE_SELECTION_REQUIRED', { reason: 'source_selection_paused' });
    if (await this.selectSource(signal, requestSelection) !== sourceId) throw new SafeError('SOURCE_SELECTION_MISMATCH');
  }

  private async approveQuery(sourceId: string, database: string | number, plan: ReadPlan,
    callerSignal: AbortSignal, requestApproval?: RequestApproval): Promise<AbortSignal | undefined> {
    callerSignal.throwIfAborted();
    if (!requestApproval) throw new SafeError('APPROVAL_UNAVAILABLE', { reason: plan.nativeQuery ? 'query_approval_unavailable' : 'sql_approval_unavailable' });
    const crossDatabase = plan.mysqlSql?.databases.some(name => name !== database);
    if (this.configReload?.error) this.clearReadApproval();
    // ANALYZE executes the query. Never consume, share or create a session grant for it.
    if (plan.mysqlSql?.analyze || crossDatabase || this.configReload?.error) {
      await this.promptQuery(sourceId, database, plan, callerSignal, requestApproval, false);
      return;
    }
    const previous = this.readApproval;
    if (previous && !previous.lifetime.aborted && previous.sourceId === sourceId && previous.database === database) {
      if (await raceWithAbort(previous.result, callerSignal)) {
        previous.lifetime.throwIfAborted();
        return previous.lifetime;
      }
    }
    // Concurrent calls can both finish source selection before either requests approval.
    this.clearReadApproval();
    const revoke = new AbortController();
    const lifetime = AbortSignal.any([revoke.signal, this.registry.configSignal]);
    const result = this.promptQuery(sourceId, database, plan, callerSignal, requestApproval, true);
    const grant = { sourceId, database, revoke, lifetime, result };
    this.readApproval = grant;
    let accepted = false;
    try {
      accepted = await result;
      if (accepted) {
        lifetime.throwIfAborted();
        return lifetime;
      }
    } finally {
      if (!accepted && this.readApproval === grant) this.readApproval = undefined;
    }
  }

  private async promptQuery(sourceId: string, database: string | number, plan: ReadPlan,
    callerSignal: AbortSignal, requestApproval: RequestApproval, sessionRead: boolean): Promise<boolean> {
    const query = plan.nativeQuery;
    const analyze = plan.mysqlSql?.analyze;
    const deadline = AbortSignal.timeout(sqlApprovalTimeoutMs);
    const signal = AbortSignal.any([callerSignal, deadline]);
    const engine = this.registry.get(sourceId).config.engine;
    const postgres = plan.postgresSql;
    const native = plan.relationalSql;
    const bound = engine === 'sqlite' ? plan.mysqlSql : native;
    const sql = query ? undefined : bound ? bound.text : postgres ? previewPostgresSql(postgres.text, postgres.placeholderOffsets, postgres.params) :
      previewMysqlSql(plan.mysqlSql!.text, plan.mysqlSql!.placeholderOffsets, plan.mysqlSql!.params);
    const details = approvalPreview(query ? {
      sourceId, database, tool: plan.tool, target: plan.target, fields: plan.fields, orderBy: plan.orderBy, limit: plan.limit, ...query,
      ...(query.engine === 'redis' && { key: formatRedisReadKey(plan.redisKey!), ...(query.command === 'GET' && { bytes: plan.bytes }) }),
    } : { sourceId, database, ...(postgres || native ? { schema: plan.schema } : {}), sql, ...(bound && { params: bound.params }) },
    analyze ? undefined : () => ({ sourceId, database, ...readSummary(plan) }));
    const dialect = query ? query.engine : engine === 'sqlite' ? 'SQLite' : engine === 'mariadb' ? 'MariaDB' : 'MySQL';
    const scope = analyze ? 'EXPLAIN ANALYZE 将实际执行下方只读查询，可能消耗较多资源。仅允许本次执行？' :
      sessionRead ? '允许本次及本会话在此数据源、此库的后续原生只读查询和预估计划？' : '仅允许本次只读请求？';
    const message = (native?.engine ?? (postgres ? 'PostgreSQL' : dialect)) + ' · ' + scope + '\n' + details;
    let decision;
    try {
      const kind = analyze ? 'mysql_analyze' : query ? 'native_read' : 'mysql_sql';
      decision = await raceWithAbort(requestApproval(message, signal, sqlApprovalTimeoutMs, kind, sessionRead), signal);
      signal.throwIfAborted();
    } catch {
      callerSignal.throwIfAborted();
      if (deadline.aborted) throw new SafeError('REQUEST_CANCELLED', { reason: query ? 'query_approval_timeout' : 'sql_approval_timeout' });
      throw new SafeError('APPROVAL_UNAVAILABLE', { reason: query ? 'query_approval_unavailable' : 'sql_approval_unavailable' });
    }
    if (decision === 'cancel') throw new SafeError('REQUEST_CANCELLED');
    const grantSession = sessionRead && decision === 'accept_session';
    if (!grantSession && decision !== 'accept') throw new SafeError('APPROVAL_DENIED', { reason: query ? 'query_approval_denied' : 'sql_approval_denied' });
    await this.configReload?.recheck();
    callerSignal.throwIfAborted();
    if (grantSession && this.configReload?.error) throw new SafeError('REQUEST_CANCELLED');
    return grantSession;
  }

  async call(name: string, args: unknown, callerSignal?: AbortSignal, requestApproval?: RequestApproval,
    requestSelection?: RequestSourceSelection): Promise<TextResult> {
    const requestId = randomUUID();
    const started = Date.now();
    let sourceId: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    let releaseConnection: (() => void) | undefined;
    const controller = new AbortController();
    const cancel = () => controller.abort(new SafeError('REQUEST_CANCELLED', { reason: 'caller_cancelled' }));
    const timeoutError = () => new SafeError('REQUEST_CANCELLED', { reason: 'query_timeout' });
    const expire = () => controller.abort(timeoutError());
    const tool = definitions.find(t => t.name === name);
    callerSignal?.addEventListener('abort', cancel, { once: true });
    if (callerSignal?.aborted) cancel();
    try {
      if (!tool) throw new SafeError('SCOPE_DENIED');
      if (this.configReload) await this.configReload.refresh();
      if (this.conversation) {
        this.restored ??= this.conversation.restore(this.registry).then(choice => { this.selected = choice; });
        await this.restored;
      }
      controller.signal.throwIfAborted();
      const operations = this.operations;
      const deniedWrite = tool.requiresWrite && !operations;
      const sourceScoped = Object.hasOwn(tool.schema.shape, 'sourceId');
      const rawSourceId = sourceScoped && args && typeof args === 'object' && Object.hasOwn(args, 'sourceId') ?
        (args as { sourceId: unknown }).sourceId : undefined;
      if (!deniedWrite) {
        checkShape(args);
        if (Buffer.byteLength(jsonSafe(args ?? {})) > this.registry.config.instance.budgets.maxRequestBytes) {
          throw new SafeError('BUDGET_EXCEEDED', { reason: 'request_too_large' });
        }
      }
      if (typeof rawSourceId === 'string') {
        const unsupported = this.registry.unsupportedSourceError(rawSourceId);
        if (unsupported) { sourceId = rawSourceId; throw unsupported; }
      }
      if (deniedWrite) throw new SafeError('SCOPE_DENIED');
      if (sourceScoped &&
          (args == null || (typeof args === 'object' && !Array.isArray(args) && !Object.hasOwn(args, 'sourceId')))) {
        throw new SafeError('SOURCE_SELECTION_REQUIRED');
      }
      const parsed = tool.schema.safeParse(args ?? {});
      if (!parsed.success) {
        const section = parsed.error.issues.find(issue =>
          (issue.code === 'too_big' && issue.origin === 'number' && issue.maximum === Number.MAX_SAFE_INTEGER) ||
          (issue.code === 'too_small' && issue.origin === 'number' && issue.minimum === Number.MIN_SAFE_INTEGER))?.path[0];
        if (section === 'where' || section === 'filter' || section === 'key' || section === 'values' || section === 'params') {
          // Only built-in argument names are safe to echo before authorization.
          throw new SafeError('INVALID_ARGUMENT', { path: `$.${section}.*`, reason: 'UNSAFE_INTEGER' });
        }
        const issue = parsed.error.issues[0];
        const [field, index, member] = issue.path;
        // Never echo map keys or values. The bounded orderBy array and its two
        // fixed members are the only nested paths we report.
        let path = typeof field === 'string' && Object.hasOwn(tool.schema.shape, field) ? `$.${field}` : '$';
        if (path === '$.orderBy' && issue.path.length === 3 && typeof index === 'number' && Number.isInteger(index) &&
            index >= 0 && index < 8 && (member === 'field' || member === 'direction')) {
          path += `[${index}].${member}`;
          if (member === 'direction' && issue.code === 'invalid_value') {
            throw new SafeError('INVALID_ARGUMENT', { path, reason: 'invalid_sort_direction' });
          }
        }
        const reason = path === '$.cursor' ? 'invalid_cursor' : issue.code === 'invalid_type' ? 'invalid_type' :
          issue.code === 'unrecognized_keys' ? 'unknown_field' : issue.code === 'too_big' || issue.code === 'too_small' ? 'out_of_range' : 'invalid_value';
        throw new SafeError('INVALID_ARGUMENT', { path, reason });
      }
      const input = parsed.data as Record<string, unknown>;
      if (name === 'select_source') {
        // Legacy clients use an empty call to explicitly reopen the form.
        const current = this.conversation && !this.pendingSelection && !input.switchSource && this.selectedSourceId;
        sourceId = current || await this.selectSource(controller.signal, requestSelection);
        this.emit({ requestId, sourceId, tool: name, outcome: 'success', durationMs: Date.now() - started });
        return response({ sourceId });
      }
      if (name === 'list_sources' || name === 'server_runtime_status') {
        const result = name === 'list_sources' ? this.sourcePage(input) :
          response({ tier: operations ? 'read_write' : 'read_only', concurrency: this.registry.globalLimiter.snapshot(),
            connections: this.registry.connectionStatus(),
            ...(this.configReload?.error ? { configReloadError: this.configReload.error } : {}),
            ...(operations ? { journalHealthy: operations.journal.healthy(), writeBlockedSources: operations.blockedSources() } : {}) });
        this.emit({ requestId, tool: name, outcome: 'success', durationMs: Date.now() - started });
        return result;
      }
      const source = this.registry.get(input.sourceId as string);
      sourceId = source.config.id;
      const authorized = AbortSignal.any([controller.signal, source.revoked]);
      const requireSelection = async () => {
        await this.requireSelectedSource(source.config.id, authorized, requestSelection);
        authorized.throwIfAborted();
        const databaseScoped = name !== 'ping' && name !== 'list_databases';
        if (this.readApproval && (this.readApproval.sourceId !== source.config.id ||
            (databaseScoped && this.readApproval.database !== (input.database ?? source.config.database)))) this.clearReadApproval();
      };
      if (tool.requiresWrite) {
        if (Buffer.byteLength(jsonSafe(input)) > source.config.budgets.maxRequestBytes) {
          throw new SafeError('BUDGET_EXCEEDED', { reason: 'request_too_large' });
        }
        const data = name === 'operation_status' ? operations!.status(sourceId, input.operationId as string) :
          name === 'commit_write' ? await operations!.commit(sourceId, input.operationId as string, controller.signal, requestApproval, requireSelection) :
          await operations!.prepare(name, input, controller.signal, requireSelection);
        if (name !== 'commit_write') source.revoked.throwIfAborted();
        const result = response(data, source.config.budgets.maxResponseBytes);
        this.emit({ requestId, sourceId, tool: name, outcome: typeof data === 'object' && data && 'state' in data ? String(data.state) : 'success',
          ...(typeof data === 'object' && data && 'operationId' in data && typeof data.operationId === 'string' ? { operationId: data.operationId } : {}),
          ...(typeof data === 'object' && data && 'directAffected' in data && typeof data.directAffected === 'number' ? { directAffected: data.directAffected } : {}), durationMs: Date.now() - started });
        return result;
      }
      const description = name === 'describe_table' ? describePlan(source.config, input) : undefined;
      const plan = description?.plan ?? authorize(source.config, name, input);
      const budgets = source.config.budgets;
      if (Buffer.byteLength(jsonSafe(input)) > budgets.maxRequestBytes) throw new SafeError('BUDGET_EXCEEDED', { reason: 'request_too_large' });
      const sections = input.include ? description?.sections : undefined;
      const listScope = supportsPagination(name) ? JSON.stringify([name, sourceId, plan.database ?? source.config.database,
        plan.target, plan.prefix, ...(plan.schema === undefined ? [] : [plan.schema]),
        ...(sections ? [sections.map(section => section.kind)] : []),
        ...(plan.batch ? [input.tables, input.include] : [])]) : undefined;
      if (listScope && typeof input.cursor === 'string') plan.position = this.cursors(source).decode(listScope, input.cursor);
      await requireSelection();
      let admission = authorized;
      if (plan.mysqlSql || plan.postgresSql || plan.relationalSql || plan.nativeQuery) {
        const grant = await this.approveQuery(sourceId, plan.database ?? source.config.database, plan, authorized, requestApproval);
        if (grant) admission = AbortSignal.any([authorized, grant]);
      }
      const lease = await this.registry.acquire(sourceId, admission, source, name === 'ping');
      const probed = name === 'ping' && lease.freshlyConnected;
      releaseConnection = lease.release;
      const { connection } = lease;
      const sourceUnavailable = () => new SafeError('SOURCE_UNAVAILABLE', {
        reason: source.status === 'reconnecting' ? 'source_reconnecting' :
          source.status === 'ready' ? 'source_connection_lost' : 'source_unavailable',
      });
      const signal = AbortSignal.any([authorized, connection.signal]);
      const checkConnection = () => {
        source.revoked.throwIfAborted();
        if (connection.signal.aborted) {
          const failure = connection.signal.reason;
          if (name === 'ping' && failure instanceof SafeError && failure.code !== 'SOURCE_UNAVAILABLE') throw failure;
          throw sourceUnavailable();
        }
      };
      const deadline = Date.now() + lease.queryTimeoutMs;
      timer = setTimeout(expire, lease.queryTimeoutMs);
      const check = () => {
        checkConnection();
        if (Date.now() >= deadline) expire();
        controller.signal.throwIfAborted();
      };
      const encode = (value: unknown) => {
        const json = jsonSafe(value);
        if (Buffer.byteLength(json) > budgets.maxItemBytes) return;
        if (!source.config.masking) return json;
        const masked = jsonSafe(maskReadRow(source.config.masking, plan, value));
        if (Buffer.byteLength(masked) <= budgets.maxItemBytes) return masked;
      };
      const load = async (analysis?: string[]): Promise<ReadPage> => {
        const rows: Array<{ json: string; wireBytes: number; next?: ListPosition }> = [];
        const envelopeBytes = readEnvelopeBytes();
        let rowBytes = 0;
        let reason: TruncationReason | undefined;
        let progress: ListPosition | undefined;
        // connect() already performed the driver's live probe on this acquisition.
        // A ready adapter alone proves nothing, so reusing it always probes again.
        const offset = typeof plan.position === 'number' ? plan.position : 0;
        const stream = analysis ? analysis.slice(offset, offset + plan.limit + 1).map((json, i) => new ListRow(json, offset + i + 1)) :
          probed ? [{ ok: true }] :
          description && plan.batch ? readBatchDescription(connection.adapter, source.config, description, signal) :
          sections ? readTableDescription(connection.adapter, plan, sections, source.config.engine, signal) :
          connection.adapter.read(plan, signal);
        for await (const item of stream) {
          check();
          if (item instanceof ListProgress) { progress = item.next; reason = item.reason; break; }
          if (rows.length >= plan.limit) { reason = 'row_limit'; break; }
          if (item instanceof ReadByteLimit) { reason = item.reason; break; }
          const row = item instanceof ListRow ? item : undefined;
          const value = row ? row.value : item;
          const json = analysis ? value as string : encode(value);
          if (json === undefined) { reason = 'item_bytes'; break; }
          // The row JSON is embedded in the result's text string. Count escaping
          // without re-serializing the rows already collected (minus two quotes).
          const wireBytes = Buffer.byteLength(JSON.stringify(json)) - 2 + (rows.length ? 1 : 0);
          if (envelopeBytes + rowBytes + wireBytes > budgets.maxResponseBytes) { reason = 'response_bytes'; break; }
          rows.push({ json, wireBytes, next: row?.next }); rowBytes += wireBytes;
          // Native EXPLAIN may return multiple plan rows even for a SELECT with LIMIT 1.
          // Read one more row at the budget boundary to distinguish a complete plan.
          if (!listScope && rows.length >= plan.limit && !(name === 'mysql_explain' && input.sql !== undefined)) {
            if (!singleResultTools.has(name)) reason = 'row_limit';
            break;
          }
        }
        const continuation = () => {
          const position = progress ?? rows.at(-1)?.next;
          return reason && listScope && position !== undefined ? this.cursors(source).encode(listScope, position) : undefined;
        };
        let nextCursor = continuation();
        while (reason && readEnvelopeBytes(reason, nextCursor) + rowBytes > budgets.maxResponseBytes) {
          // A cursor must point immediately after the last row actually sent.
          const removed = rows.pop();
          if (!removed) throw new SafeError('BUDGET_EXCEEDED', { reason: 'response_too_large' });
          rowBytes -= removed.wireBytes;
          reason = 'response_bytes';
          progress = undefined;
          nextCursor = continuation();
        }
        if (reason && listScope && !nextCursor) throw new SafeError('BUDGET_EXCEEDED', {
          reason: reason === 'item_bytes' ? 'item_too_large' : 'response_too_large',
        });
        return { rows: rows.map(row => row.json), reason, next: nextCursor ? progress ?? rows.at(-1)?.next : undefined };
      };
      // Reload scans are shared and perform no driver I/O. Stop waiting for
      // this read without cancelling the scan or extending its connection lease.
      const recheckGrant = async (reload: ConfigReload) => {
        try { await raceWithAbort(reload.recheck(), signal); }
        catch (error) {
          checkConnection();
          throw error;
        }
      };
      let grantRechecked = false;
      const execute = async () => {
        if (!probed && this.configReload) await recheckGrant(this.configReload);
        check();
        admission.throwIfAborted();
        let prepared: ReadPage | undefined;
        const read = (readPage: () => Promise<ReadPage>) => {
          // Only the caller filling a cache entry needs a worker. All sections
          // share that caller's signal and are consumed sequentially.
          const fetch = async () => {
            const close = description && description.sections.length > 1 && connection.adapter.beginBatch?.(signal);
            if (!close) return readPage();
            try { return await readPage(); } finally { await close(); }
          };
          const options = source.config.schemaCache;
          // Discovery must check live grants even when a cache is configured.
          if (!options || !listScope || !Object.hasOwn(tool.schema.shape, 'refresh') ||
              ('discoverSchemas' in source.config.access && source.config.access.discoverSchemas)) return fetch();
          const cache = SchemaCache.forConnection(connection, input.refresh === true);
          const key = description?.infer ? listScope : JSON.stringify([listScope, plan.position, plan.limit]);
          return cache.read(connection, options, key, signal, fetch, check, async page => {
            // Validate the filling caller's own wire budget before publishing.
            // Other sessions project their own page and recheck their grants.
            if (description?.infer) prepared = await load(page.rows);
            check();
            if (this.configReload) {
              await recheckGrant(this.configReload);
              grantRechecked = true;
            }
          });
        };
        if (description?.infer) {
          // The bounded analysis already requires every table. Cache it once
          // after masking, then apply each caller's page size and signed cursor.
          const analysis = await read(async () => {
            const all = await analyzeRelationships(connection.adapter, source.config, description, signal);
            const rows = all.map(row => {
              const json = encode(row);
              if (json === undefined) throw new SafeError('BUDGET_EXCEEDED', { reason: 'item_too_large' });
              return json;
            });
            return { rows };
          });
          return prepared ?? load(analysis.rows);
        }
        return read(load);
      };
      // Keep the lease through the final permission check. Normal idle eviction
      // must not invalidate a completed query while another source waits.
      // A source switch cancels admission, not a query already running on the adapter.
      const operation = lease.run(execute, admission === authorized ? signal : AbortSignal.any([signal, admission]));
      let page: ReadPage;
      try { page = await raceWithAbort(operation, signal); }
      catch (error) {
        // Cancellation can return before the adapter has finished cleanup.
        releaseConnection = undefined;
        void operation.then(lease.release, lease.release);
        checkConnection();
        throw name === 'ping' ? connectionError(error, source.config.engine) : readError(error, source.config.engine);
      }
      if (this.configReload && !grantRechecked) await recheckGrant(this.configReload);
      check();
      const { rows, reason, next } = page;
      const nextCursor = listScope && next !== undefined ? this.cursors(source).encode(listScope, next) : undefined;
      const result = readResponse(rows, reason, nextCursor);
      this.emit({ requestId, sourceId, tool: name, outcome: 'success', rows: rows.length, durationMs: Date.now() - started });
      return result;
    } catch (error) {
      controller.abort();
      const sanitized = safeError(error);
      const details = clientErrorDetails(sanitized, !!tool && !tool.mutation);
      this.emit({ requestId, ...(sourceId ? { sourceId } : {}), tool: tool?.name ?? 'unknown',
        outcome: sanitized.code, durationMs: Date.now() - started });
      return { ...response({ error: { code: sanitized.code, message: this.errorMessage(sanitized), requestId,
        ...(details ? { details } : {}) } }, 1024), isError: true };
    } finally {
      releaseConnection?.();
      if (timer) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', cancel);
    }
  }

  private emit(event: AuditEvent): void { try { this.audit({ ...event, timestamp: new Date().toISOString() }); } catch { /* durable write journal is independent of best-effort audit */ } }
}
