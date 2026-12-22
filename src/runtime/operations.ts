import { raceWithAbort } from '../utils/async.js';
import { writeApprovalPages } from './approval-preview.js';
import { SourceRegistry, type RegisteredSource, type SourceConnection } from './sources.js';
import { OperationJournal, type JournalOutcome, type OperationRecord } from './journal.js';
import { authorizeWrite, mongoInitialVersion, mongoVersionIncrement, type MysqlStatement, type WritePlan } from './write-policy.js';
import { sourceAllows } from './tool-catalog.js';
import { SafeError, safeError } from './errors.js';
import { WriteIdentities } from './write-identities.js';

export type RequestApproval = (message: string, signal: AbortSignal, timeoutMs: number,
  kind?: 'mysql_sql' | 'mysql_analyze' | 'native_read' | 'write_review', sessionRead?: boolean) => Promise<'accept' | 'accept_session' | 'decline' | 'cancel'>;

function usesSqlStatement(engine: WritePlan['engine']): boolean {
  return engine === 'mysql' || engine === 'mariadb' || engine === 'sqlite' ||
    engine === 'postgres' || engine === 'oracle' || engine === 'clickhouse';
}

type PreparedItem = { input: Record<string, unknown>; fingerprint: string; mysqlStatement?: MysqlStatement;
  identity: ReturnType<WriteIdentities['track']> };

function approvalDetail(plan: WritePlan, statement?: MysqlStatement) {
  const { tool: _tool, ...change } = plan;
  if (usesSqlStatement(change.engine)) {
    if (!statement) throw new SafeError('APPROVAL_UNAVAILABLE');
    return { sourceId: change.sourceId, engine: change.engine, database: change.database,
      ...('schema' in change && { schema: change.schema }), table: change.target, action: change.action, ...statement };
  }
  const versionChange = change.engine === 'mongodb' && (change.action === 'insert' ?
    { field: change.versionColumn, setTo: mongoInitialVersion } : change.action === 'update' ?
      { field: change.versionColumn, incrementBy: mongoVersionIncrement, when: '有字段值变化时' } : undefined);
  return { ...change, ...(versionChange ? { versionChange } : {}) };
}

export class Operations {
  private readonly identities = new WriteIdentities();
  private readonly prepared = new Map<string, {
    sourceId: string; items: PreparedItem[]; lifetime: AbortSignal; release: () => void;
  }>();
  private readonly commits = new Map<string, Promise<OperationRecord & { journalDegraded?: boolean }>>();
  private readonly issuingPreviews = new Set<Promise<unknown>>();
  private readonly degradedResults = new Map<string, OperationRecord>();
  private readonly controllers = new Set<AbortController>();
  private readonly active = new Map<Promise<unknown>, { sourceId: string; connection: SourceConnection }>();
  private readonly watched = new WeakSet<AbortSignal>();
  private closed = false;
  constructor(private readonly registry: SourceRegistry, readonly journal: OperationJournal,
    private readonly refresh?: () => Promise<void>) {}
  blockedSources(): string[] { return this.registry.config.sources.filter(s => this.journal.hasUnknown(s.id)).map(s => s.id); }

  private allowed(sourceId: string, operationId?: string) {
    const source = this.registry.get(sourceId);
    if (!source.config.writes) throw new SafeError('SCOPE_DENIED');
    const record = operationId ? this.journal.get(operationId) : undefined;
    if (operationId && (!record || record.sourceId !== sourceId || !sourceAllows(source.config, record.tool))) throw new SafeError('OPERATION_NOT_FOUND');
    return { source, record };
  }

  status(sourceId: string, operationId: string): OperationRecord & { journalDegraded?: boolean } {
    const { record } = this.allowed(sourceId, operationId);
    const result = this.degradedResults.get(operationId) ?? record!;
    const preview = this.prepared.get(operationId);
    const expired = result.state === 'prepared' && !this.commits.has(operationId) &&
      (result.expiresAt <= Date.now() || !preview || preview.lifetime.aborted);
    return { ...result, ...(expired ? { state: 'not_started' as const, code: 'PREVIEW_EXPIRED' } : {}),
      ...(!this.journal.healthy() ? { journalDegraded: true } : {}) };
  }

  private watchPreviews(source: RegisteredSource): void {
    if (this.watched.has(source.revoked)) return;
    this.watched.add(source.revoked);
    source.revoked.addEventListener('abort', () => {
      const ids: string[] = [];
      for (const [id, context] of this.prepared) {
        if (context.sourceId !== source.config.id || this.commits.has(id)) continue;
        this.forgetPreview(id);
        ids.push(id);
      }
      // Drop sensitive plans synchronously. The journal serializes this change
      // ahead of new previews and disables writes on any persistence failure.
      if (ids.length) void this.journal.expirePreviews(ids).catch(() => {});
    }, { once: true });
  }

  private async select(source: RegisteredSource, choose: () => Promise<void>) {
    await raceWithAbort(choose(), source.revoked);
    if (this.refresh) await this.refresh();
    source.revoked.throwIfAborted();
  }

  private checkPreviousWrites(sourceId: string, connection: SourceConnection): void {
    for (const pending of this.active.values()) {
      // A recovered connection may serve reads while the old one is still recording a final write outcome.
      if (pending.sourceId === sourceId && pending.connection !== connection) throw new SafeError('SOURCE_UNAVAILABLE');
    }
  }

  async prepare(tool: string, input: Record<string, unknown>, callerSignal: AbortSignal, requireSourceSelection?: () => Promise<void>): Promise<unknown> {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    if (!this.journal.healthy()) throw new SafeError('JOURNAL_UNAVAILABLE');
    const { source } = this.allowed(input.sourceId as string);
    if (this.journal.hasUnknown(source.config.id)) throw new SafeError('WRITE_OUTCOME_UNKNOWN');
    const { items, ...scope } = input;
    const batch = Array.isArray(items);
    const inputs: Record<string, unknown>[] = batch ? items.map(item => ({ ...item, ...scope })) : [input];
    // Check every action and condition before selection or any driver I/O.
    const plans = inputs.map(change => authorizeWrite(source.config, tool, change));
    if (requireSourceSelection) await this.select(source, requireSourceSelection);
    const lease = await this.registry.acquire(source.config.id, callerSignal, source);
    const { connection, release } = lease;
    const timeout = new AbortController();
    const previewDeadline = performance.now() + lease.queryTimeoutMs;
    const timer = setTimeout(() => timeout.abort(new SafeError('REQUEST_CANCELLED')), lease.queryTimeoutMs);
    let actual: Promise<PreparedItem[]> | undefined;
    const identities = plans.map(plan => this.identities.track(plan));
    const releaseIdentities = () => { for (const identity of identities) identity?.release(); };
    let retained = false;
    try {
      const writer = connection.adapter.writer;
      if (!writer) throw new SafeError('SOURCE_UNAVAILABLE');
      this.checkPreviousWrites(source.config.id, connection);

      const signal = AbortSignal.any([callerSignal, source.revoked, connection.signal, timeout.signal]);
      const checkConnection = () => {
        source.revoked.throwIfAborted();
        if (connection.signal.aborted) throw new SafeError('SOURCE_UNAVAILABLE');
      };
      const checkAdmission = () => {
        checkConnection();
        if (signal.aborted || performance.now() >= previewDeadline) throw new SafeError('REQUEST_CANCELLED');
        if (this.journal.hasUnknown(source.config.id)) throw new SafeError('WRITE_OUTCOME_UNKNOWN');
      };
      actual = lease.run(async () => {
        if (this.refresh) await this.refresh();
        checkAdmission();
        const prepared: PreparedItem[] = [];
        const close = batch && writer.beginBatch?.(signal);
        try {
          for (const [index, plan] of plans.entries()) {
            const identity = identities[index];
            identity?.check();
            // Check again before another read, including when the previous
            // condition failed and we would otherwise expose a target detail.
            const preview = await writer.preview(plan, signal).finally(async () => {
              if (batch && this.refresh && !signal.aborted) await this.refresh();
              checkAdmission();
            });
            identity?.check();
            if (preview.condition !== 'match') throw new SafeError(preview.condition === 'missing' ? 'TARGET_NOT_FOUND' : 'VERSION_CONFLICT');
            prepared.push({ input: inputs[index], identity, fingerprint: preview.fingerprint, mysqlStatement: preview.mysqlStatement });
          }
          return prepared;
        } finally { if (close) await close(); }
      }, signal);
      let preview: PreparedItem[];
      try { preview = await raceWithAbort(actual, signal); }
      catch (error) {
        checkConnection();
        if (signal.aborted) throw new SafeError('REQUEST_CANCELLED');
        throw error;
      }
      checkAdmission();
      const disconnectedPreviews = new Set<string>();
      const now = Date.now();
      for (const [id, previous] of this.prepared) {
        if (this.commits.has(id)) continue;
        const record = this.journal.get(id);
        if (!record || record.expiresAt <= now) this.forgetPreview(id);
        else if (previous.lifetime.aborted && !this.commits.has(id)) disconnectedPreviews.add(id);
      }
      for (const [id] of this.commits) if (!this.journal.get(id)) this.commits.delete(id);
      // Shutdown must keep the journal writable until an in-flight reservation
      // is issued or discarded. Selection and driver work have no reservation.
      const issuing = this.journal.prepare(source.config.id, tool, disconnectedPreviews, checkAdmission, batch ? plans.length : undefined).then(async record => {
        for (const id of disconnectedPreviews) this.forgetPreview(id);
        try {
          if (this.refresh) await this.refresh();
          checkAdmission();
          if (record.expiresAt <= Date.now()) throw new SafeError('PREVIEW_EXPIRED');
        } catch (error) {
          // No caller can commit an operation ID we have not returned.
          await this.journal.discardUnissuedPreview(record);
          throw error;
        }
        const releasePreview = this.registry.keepPreview(source.config.id, connection, record.expiresAt, () => {
          if (!this.commits.has(record.operationId)) this.forgetPreview(record.operationId);
        });
        this.watchPreviews(source);
        this.prepared.set(record.operationId, {
          sourceId: source.config.id, items: preview, lifetime: connection.signal,
          release() { releasePreview(); releaseIdentities(); },
        });
        retained = true;
        return { ...record, action: batch ? 'batch' : plans[0].action, directTargets: plans.length,
          notice: batch ? 'Ordered writes stop at the first failure. Completed items are not rolled back. Check completed before retrying.' :
            'Preview is not human approval, a backup or a guarantee against later conflicts.' };
      });
      this.issuingPreviews.add(issuing);
      try { return await issuing; }
      finally { this.issuingPreviews.delete(issuing); }
    } finally {
      clearTimeout(timer);
      if (!retained) releaseIdentities();
      // A caller may leave before the driver has unwound its real operation.
      if (actual) void actual.then(release, release);
      else release();
    }
  }

  private forgetPreview(operationId: string): void {
    this.prepared.get(operationId)?.release();
    this.prepared.delete(operationId);
  }

  commit(sourceId: string, operationId: string, callerSignal: AbortSignal, requestApproval?: RequestApproval,
    requireSourceSelection?: () => Promise<void>): Promise<OperationRecord & { journalDegraded?: boolean }> {
    const { source, record } = this.allowed(sourceId, operationId);
    const observed = this.status(sourceId, operationId);
    if (observed.state !== 'prepared' && observed.state !== 'pending') {
      if (record!.state === 'prepared' && observed.code === 'PREVIEW_EXPIRED') {
        this.forgetPreview(operationId);
        return this.journal.finish(operationId, { state: 'not_started', code: 'PREVIEW_EXPIRED' });
      }
      return Promise.resolve(observed);
    }
    const existing = this.commits.get(operationId);
    if (existing) return existing;
    if (record!.state !== 'prepared') return Promise.resolve(record!);
    const context = this.prepared.get(operationId);
    if (!context || record!.expiresAt <= Date.now()) {
      this.forgetPreview(operationId);
      return this.journal.finish(operationId, { state: 'not_started', code: 'PREVIEW_EXPIRED' });
    }
    if (this.journal.hasUnknown(sourceId)) throw new SafeError('WRITE_OUTCOME_UNKNOWN');
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    const connection = source.connection;
    const writer = connection?.adapter.writer;
    if (!connection || connection.signal !== context.lifetime || !writer || source.status !== 'ready') throw new SafeError('SOURCE_UNAVAILABLE');
    this.checkPreviousWrites(sourceId, connection);
    if (requireSourceSelection) {
      // A preview may expire or another commit may start while the user chooses a source.
      return this.select(source, requireSourceSelection).then(() => this.commit(sourceId, operationId, callerSignal, requestApproval));
    }
    const controller = new AbortController(); this.controllers.add(controller);
    const interrupted = AbortSignal.any([callerSignal, source.revoked, connection.signal]);
    const cancellationCode = () => source.revoked.aborted ? 'SCOPE_DENIED' : connection.signal.aborted ? 'SOURCE_UNAVAILABLE' : 'REQUEST_CANCELLED';
    const cancel = () => controller.abort();
    interrupted.addEventListener('abort', cancel, { once: true }); if (interrupted.aborted) cancel();
    let release: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    let sendDeadline = Infinity;
    let sent = false;
    const batch = record!.batchSize !== undefined;
    let completed = 0, directAffected = 0;
    const checkWriteAdmission = () => {
      if (controller.signal.aborted || this.closed) throw new SafeError(cancellationCode());
      if (!this.journal.healthy()) throw new SafeError('JOURNAL_UNAVAILABLE');
      if (this.journal.hasUnknown(sourceId)) throw new SafeError('WRITE_OUTCOME_UNKNOWN');
      if (source.connection !== connection || source.status !== 'ready') throw new SafeError('SOURCE_UNAVAILABLE');
      // A busy event loop can resume the driver before the timeout callback.
      // Check the elapsed budget at admission and again immediately before DML.
      if (performance.now() >= sendDeadline) throw new SafeError('REQUEST_CANCELLED');
    };
    const persist = async (outcome: JournalOutcome) => {
      try { return await this.journal.finish(operationId, outcome); }
      catch {
        const current = this.degradedResults.get(operationId) ?? this.journal.get(operationId)!;
        if (['success', 'failed', 'not_started'].includes(current.state)) return { ...current, journalDegraded: true };
        const { code: _code, directAffected: _count, effect: _effect, version: _version, ...header } = current;
        const result = { ...header, ...outcome };
        this.degradedResults.set(operationId, result);
        return { ...result, journalDegraded: true };
      }
    };
    // Cancellation may race a terminal save. Only an unknown result can
    // be refined by a later database acknowledgement.
    let terminal: ReturnType<typeof persist> | undefined;
    let uncertain: ReturnType<typeof persist> | undefined;
    const finish = (outcome: JournalOutcome) => {
      if (terminal) return terminal;
      const beforeSend = outcome.state === 'not_started';
      if (batch) {
        const state = completed === context.items.length ? 'success' :
          completed > 0 && beforeSend ? 'failed' : outcome.state;
        outcome = { state, completed, directAffected, ...(state !== 'success' && outcome.code && { code: outcome.code }) };
      }
      if (outcome.state === 'unknown_outcome') return uncertain ??= persist(outcome);
      return terminal = persist(outcome);
    };
    const failure = (error: unknown): JournalOutcome => sent
      ? { state: 'unknown_outcome', code: 'WRITE_OUTCOME_UNKNOWN' }
      : { state: 'not_started', code: controller.signal.aborted ? cancellationCode() : safeError(error).code };
    const actual = (async () => {
      try {
        // The preview timer can fire during approval or the subsequent reload.
        // Keep the commit's own lease until its outcome is recorded.
        release = this.registry.pin(sourceId);
        const plans = context.items.map(item => authorizeWrite(source.config, record!.tool, item.input));
        if (source.config.writes?.approvalMode !== 'full_access') {
          if (controller.signal.aborted) throw new SafeError(cancellationCode());
          if (!requestApproval) throw new SafeError('APPROVAL_UNAVAILABLE');
          const remaining = record!.expiresAt - Date.now();
          if (remaining <= 0) throw new SafeError('PREVIEW_EXPIRED');
          const deadline = AbortSignal.timeout(remaining);
          const signal = AbortSignal.any([controller.signal, deadline]);
          const changes = plans.map((plan, i) => approvalDetail(plan, context.items[i].mysqlStatement));
          const pages = writeApprovalPages(operationId, plans, changes, batch);
          for (const [index, message] of pages.entries()) {
            const kind = index + 1 < pages.length ? 'write_review' : undefined;
            let decision;
            try {
              const approval = Promise.resolve().then(() => {
                signal.throwIfAborted();
                const timeout = record!.expiresAt - Date.now();
                if (timeout <= 0) throw new SafeError('PREVIEW_EXPIRED');
                return requestApproval(message, signal, timeout, kind);
              });
              decision = await raceWithAbort(approval, signal);
            } catch {
              if (controller.signal.aborted) throw new SafeError(cancellationCode());
              throw new SafeError(deadline.aborted || record!.expiresAt <= Date.now() ? 'PREVIEW_EXPIRED' : 'APPROVAL_UNAVAILABLE');
            }
            if (deadline.aborted || record!.expiresAt <= Date.now()) throw new SafeError('PREVIEW_EXPIRED');
            if (decision !== 'accept') throw new SafeError(decision === 'cancel' ? 'REQUEST_CANCELLED' : 'APPROVAL_DENIED');
            if (this.refresh) await this.refresh();
          }
        }
        checkWriteAdmission();
        if (record!.expiresAt <= Date.now()) throw new SafeError('PREVIEW_EXPIRED');
        this.checkPreviousWrites(sourceId, connection);
        sendDeadline = performance.now() + source.config.budgets.queryTimeoutMs;
        timer = setTimeout(cancel, source.config.budgets.queryTimeoutMs);
        await this.journal.pending(operationId);
        const execute = async () => {
          for (const [index, plan] of plans.entries()) {
            if (this.refresh) await this.refresh();
            checkWriteAdmission();
            const { identity, fingerprint } = context.items[index];
            identity?.check();
            let item;
            try {
              item = await writer.write(plan, fingerprint, controller.signal, {
                beforeSend: this.refresh, sent: () => {
                  checkWriteAdmission();
                  identity?.sent();
                  sent = true;
                },
              });
            } finally {
              identity?.settle(item?.state === 'success');
            }
            if (!batch || item.state !== 'success') return item;
            completed++;
            directAffected += item.directAffected ?? 0;
            sent = false;
            if (completed < plans.length) {
              checkWriteAdmission();
              await this.journal.progress(operationId, completed, directAffected,
                source.config.engine === 'sqlite' ? 'append' : 'snapshot');
            }
          }
          return { state: 'success' as const };
        };
        const outcome = await this.registry.globalLimiter.runCancellable(async () => {
          const close = batch && writer.beginBatch?.(controller.signal);
          if (!close) return execute();
          const result = await execute().catch(failure);
          // Establish the source block or latch the known result before cleanup
          // can race another send or the deadline. Keep capacity until child exit.
          void finish(result);
          await close();
          return result;
        }, controller.signal, source.config.budgets.queueTimeoutMs, source.limiter);
        return await finish(outcome);
      } catch (error) {
        return await finish(failure(error));
      } finally {
        this.forgetPreview(operationId); release?.(); clearTimeout(timer);
        interrupted.removeEventListener('abort', cancel); this.controllers.delete(controller);
      }
    })();
    this.active.set(actual, { sourceId, connection }); void actual.finally(() => this.active.delete(actual)).catch(() => {});
    const result = (async () => {
      let onAbort: () => void = () => {};
      const aborted = new Promise<undefined>(resolve => { onAbort = () => resolve(undefined);
        controller.signal.addEventListener('abort', onAbort, { once: true }); if (controller.signal.aborted) onAbort(); });
      try {
        const confirmed = await Promise.race([actual, aborted]);
        if (confirmed) return confirmed;
        return await finish({ state: sent ? 'unknown_outcome' : 'not_started', code: sent ? 'WRITE_OUTCOME_UNKNOWN' : cancellationCode() });
      } finally { controller.signal.removeEventListener('abort', onAbort); }
    })();
    this.commits.set(operationId, result);
    return result;
  }

  async stop(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    await this.registry.close();
    await Promise.allSettled([...this.active.keys(), ...this.issuingPreviews]);
    await this.journal.close();
  }
}
