import { raceWithAbort } from '../utils/async.js';
import { SourceRegistry, type RegisteredSource, type SourceConnection } from './sources.js';
import { OperationJournal, type OperationRecord } from './journal.js';
import { authorizeWrite, mongoInitialVersion, mongoVersionIncrement, type MysqlStatement, type WritePlan, type WriteOutcome } from './write-policy.js';
import { sourceAllows } from './tool-catalog.js';
import { SafeError, safeError } from './errors.js';

export type RequestApproval = (message: string, signal: AbortSignal, timeoutMs: number,
  kind?: 'mysql_sql') => Promise<'accept' | 'decline' | 'cancel'>;

function usesSqlStatement(engine: WritePlan['engine']): boolean {
  return engine === 'mysql' || engine === 'mariadb' || engine === 'sqlite';
}

export class Operations {
  private readonly prepared = new Map<string, {
    plan: WritePlan; fingerprint: string; mysqlStatement?: MysqlStatement; lifetime: AbortSignal; release: () => void;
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
        if (context.plan.sourceId !== source.config.id || this.commits.has(id)) continue;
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
    const plan = authorizeWrite(source.config, tool, input);
    if (requireSourceSelection) await this.select(source, requireSourceSelection);
    const lease = await this.registry.acquire(source.config.id, callerSignal, source);
    const { connection, release } = lease;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new SafeError('REQUEST_CANCELLED')), lease.queryTimeoutMs);
    let actual: ReturnType<NonNullable<typeof connection.adapter.writer>['preview']> | undefined;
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
        if (signal.aborted) throw new SafeError('REQUEST_CANCELLED');
        if (this.journal.hasUnknown(source.config.id)) throw new SafeError('WRITE_OUTCOME_UNKNOWN');
      };
      actual = lease.run(async () => {
        if (this.refresh) await this.refresh();
        checkAdmission();
        return writer.preview(plan, signal);
      }, signal);
      let preview;
      try { preview = await raceWithAbort(actual, signal); }
      catch (error) {
        checkConnection();
        if (signal.aborted) throw new SafeError('REQUEST_CANCELLED');
        throw error;
      }
      checkAdmission();
      if (preview.condition !== 'match') throw new SafeError(preview.condition === 'missing' ? 'TARGET_NOT_FOUND' : 'VERSION_CONFLICT');
      const disconnectedPreviews = new Set<string>();
      const now = Date.now();
      for (const [id, previous] of this.prepared) {
        const record = this.journal.get(id);
        if (!record || record.expiresAt <= now) this.forgetPreview(id);
        else if (previous.lifetime.aborted && !this.commits.has(id)) disconnectedPreviews.add(id);
      }
      for (const [id] of this.commits) if (!this.journal.get(id)) this.commits.delete(id);
      // Shutdown must keep the journal writable until an in-flight reservation
      // is issued or discarded. Selection and driver work have no reservation.
      const issuing = this.journal.prepare(source.config.id, tool, disconnectedPreviews, checkAdmission).then(async record => {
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
        const releasePreview = this.registry.keepPreview(source.config.id, connection, record.expiresAt);
        this.watchPreviews(source);
        this.prepared.set(record.operationId, {
          plan, fingerprint: preview.fingerprint, mysqlStatement: preview.mysqlStatement, lifetime: connection.signal, release: releasePreview,
        });
        return { ...record, action: plan.action, directTargets: 1, notice: 'Preview is not human approval, a backup or a guarantee against later conflicts.' };
      });
      this.issuingPreviews.add(issuing);
      try { return await issuing; }
      finally { this.issuingPreviews.delete(issuing); }
    } finally {
      clearTimeout(timer);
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
    let sent = false;
    const checkWriteAdmission = () => {
      if (controller.signal.aborted || this.closed) throw new SafeError(cancellationCode());
      if (!this.journal.healthy()) throw new SafeError('JOURNAL_UNAVAILABLE');
      if (this.journal.hasUnknown(sourceId)) throw new SafeError('WRITE_OUTCOME_UNKNOWN');
      if (source.connection !== connection || source.status !== 'ready') throw new SafeError('SOURCE_UNAVAILABLE');
    };
    const persist = async (outcome: WriteOutcome) => {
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
    // The abort race and the interrupted task can both report the same
    // cancellation. A second fsync would keep the retired writer active after
    // the caller has already received not_started. Late acknowledgements after
    // sent() still need their own snapshot to resolve an unknown outcome.
    let notStarted: ReturnType<typeof persist> | undefined;
    const finish = (outcome: WriteOutcome) => {
      if (outcome.state === 'not_started') return notStarted ??= persist(outcome);
      return persist(outcome);
    };
    const actual = (async () => {
      try {
        // The preview timer can fire during approval or the subsequent reload.
        // Keep the commit's own lease until its outcome is recorded.
        release = this.registry.pin(sourceId);
        if (source.config.writes?.approvalMode !== 'full_access') {
          if (controller.signal.aborted) throw new SafeError(cancellationCode());
          if (!requestApproval || (usesSqlStatement(context.plan.engine) && !context.mysqlStatement)) throw new SafeError('APPROVAL_UNAVAILABLE');
          const remaining = record!.expiresAt - Date.now();
          if (remaining <= 0) throw new SafeError('PREVIEW_EXPIRED');
          const deadline = AbortSignal.timeout(remaining);
          const signal = AbortSignal.any([controller.signal, deadline]);
          const { tool: _tool, ...change } = context.plan;
          const versionChange = change.engine === 'mongodb' && (change.action === 'insert' ?
            { field: change.versionColumn, setTo: mongoInitialVersion } : change.action === 'update' ?
              { field: change.versionColumn, incrementBy: mongoVersionIncrement, when: '有字段值变化时' } : undefined);
          const detail = usesSqlStatement(change.engine) ?
            { sourceId, engine: change.engine, database: change.database, table: change.target, action: change.action, ...context.mysqlStatement } :
            { ...change, ...(versionChange ? { versionChange } : {}) };
          const message = '请核对以下变更并决定是否批准本次数据库写入。\n' + JSON.stringify({ operationId, ...detail }, null, 2);
          let decision;
          try {
            const approval = Promise.resolve().then(() => {
              signal.throwIfAborted();
              return requestApproval(message, signal, remaining);
            });
            decision = await raceWithAbort(approval, signal);
          } catch {
            if (controller.signal.aborted) throw new SafeError(cancellationCode());
            throw new SafeError(deadline.aborted || record!.expiresAt <= Date.now() ? 'PREVIEW_EXPIRED' : 'APPROVAL_UNAVAILABLE');
          }
          if (record!.expiresAt <= Date.now()) throw new SafeError('PREVIEW_EXPIRED');
          if (decision !== 'accept') throw new SafeError(decision === 'cancel' ? 'REQUEST_CANCELLED' : 'APPROVAL_DENIED');
          if (this.refresh) await this.refresh();
        }
        checkWriteAdmission();
        if (record!.expiresAt <= Date.now()) throw new SafeError('PREVIEW_EXPIRED');
        this.checkPreviousWrites(sourceId, connection);
        timer = setTimeout(cancel, source.config.budgets.queryTimeoutMs);
        await this.journal.pending(operationId);
        const outcome = await this.registry.globalLimiter.runCancellable(async () => {
          // A different operation may degrade the journal while this durable pending waits.
          if (this.refresh) await this.refresh();
          checkWriteAdmission();
          return writer.write(context.plan, context.fingerprint, controller.signal, { beforeSend: this.refresh, sent: () => {
            // Driver setup/metadata checks can await after admission. Recheck synchronously
            // at the first DML boundary; already sent writes remain in-flight, not retried.
            checkWriteAdmission();
            sent = true;
          } });
        }, controller.signal, source.config.budgets.queueTimeoutMs, source.limiter);
        return await finish(outcome);
      } catch (error) {
        return await finish({ state: sent ? 'unknown_outcome' : 'not_started', code: sent ? 'WRITE_OUTCOME_UNKNOWN' : controller.signal.aborted ? cancellationCode() : safeError(error).code });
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
