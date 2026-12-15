import { fork, type ChildProcess } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { SafeError } from '../errors.js';
import { ListRow, ReadByteLimit, supportsPagination } from '../pagination.js';
import type { ReadPlan } from '../policy.js';
import type { ReadAdapter } from '../sources.js';
import type { SqliteWritePlan, WriteAdapter, WriteHooks, WriteOutcome, WritePreview } from '../write-policy.js';
import { check, type EngineSource } from './shared.js';

type Task = { kind: 'connect' } | { kind: 'read'; plan: ReadPlan } |
  { kind: 'preview'; plan: SqliteWritePlan } | { kind: 'write'; plan: SqliteWritePlan; fingerprint: string };
export type SqliteRequest = { source: EngineSource<'sqlite'>; identity?: string; task: Task; batch?: boolean };
export type SqliteResponse = { kind: 'ready' } | { kind: 'error'; code: SafeError['code']; details?: SafeError['details'] } |
  { kind: 'connected'; identity: string } | { kind: 'rows'; rows: unknown[]; stopped?: ReadByteLimit['reason'] } | { kind: 'preview'; preview: WritePreview } |
  { kind: 'outcome'; outcome: WriteOutcome };

// node:sqlite runs synchronously and cannot interrupt an executing statement.
// Keep the deadline on the MCP event loop. A disposable process can be stopped
// even during a native scan or lock wait, without blocking unrelated sources.
export class SqliteReadAdapter implements ReadAdapter {
  private readonly workers = new Map<ChildProcess, Promise<void>>();
  private readonly batches = new WeakMap<AbortSignal, ChildProcess>();
  private connected = false;
  private closed = false;
  readonly writer?: WriteAdapter;

  constructor(private readonly source: EngineSource<'sqlite'>, private readonly file: { identity?: string } = {}) {
    if (source.writes) this.writer = {
      beginBatch: this.beginBatch,
      preview: async (plan, signal) => {
        if (plan.engine !== 'sqlite') throw new SafeError('SCOPE_DENIED');
        const reply = await this.request({ kind: 'preview', plan }, signal);
        if (reply.kind !== 'preview') throw new SafeError('SOURCE_UNAVAILABLE');
        return reply.preview;
      },
      write: async (plan, fingerprint, signal, hooks) => {
        if (plan.engine !== 'sqlite') throw new SafeError('SCOPE_DENIED');
        const reply = await this.request({ kind: 'write', plan, fingerprint }, signal, hooks);
        if (reply.kind !== 'outcome') throw new SafeError('SOURCE_UNAVAILABLE');
        return reply.outcome;
      },
    };
  }

  readonly beginBatch = (signal: AbortSignal) => {
    check(signal);
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    // The execution limiter owns this worker for one ordered phase.
    // Never share it across callers, or between preview and commit.
    const worker = this.startWorker();
    this.batches.set(signal, worker);
    return async () => {
      this.batches.delete(signal);
      // The last request has removed its abort listener. The phase deadline
      // must also cover the idle child waiting for its final IPC message.
      const stop = () => worker.kill('SIGKILL');
      signal.addEventListener('abort', stop, { once: true });
      try {
        if (signal.aborted) stop();
        else if (worker.connected) worker.send('finish');
      } catch { stop(); }
      finally {
        await this.workers.get(worker);
        signal.removeEventListener('abort', stop);
        this.workers.delete(worker);
      }
    };
  };

  async connect(): Promise<void> {
    const reply = await this.request({ kind: 'connect' }, AbortSignal.timeout(this.source.budgets.connectTimeoutMs));
    if (reply.kind !== 'connected') throw new SafeError('SOURCE_UNAVAILABLE');
    this.file.identity ??= reply.identity;
    if (this.file.identity !== reply.identity) throw new SafeError('SCHEMA_CHANGED', { reason: 'sqlite_file_changed' });
    this.connected = true;
  }

  async validateCachedRead(): Promise<void> {
    const info = await lstat(this.source.filename, { bigint: true });
    if (!info.isFile() || this.file.identity !== info.dev + ':' + info.ino) {
      throw new SafeError('SCHEMA_CHANGED', { reason: 'sqlite_file_changed' });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const worker of this.workers.keys()) worker.kill('SIGKILL');
    await Promise.all(this.workers.values());
  }

  private startWorker() {
    const sourceMode = import.meta.url.endsWith('.ts');
    const worker = fork(new URL(sourceMode ? './sqlite-process.ts' : './sqlite-process.js', import.meta.url), [], {
      env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: sourceMode ? ['--import', 'tsx'] : [],
    });
    worker.on('error', () => worker.kill('SIGKILL'));
    this.workers.set(worker, new Promise<void>(resolve => worker.once('close', () => resolve())));
    return worker;
  }

  private async request(task: Task, signal: AbortSignal, hooks?: WriteHooks): Promise<SqliteResponse> {
    check(signal);
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    if (task.kind !== 'connect' && !this.connected) throw new SafeError('SOURCE_UNAVAILABLE');
    const shared = this.batches.get(signal);
    const worker = shared ?? this.startWorker();
    if (shared && !worker.connected) throw new SafeError('SOURCE_UNAVAILABLE');
    const closed = this.workers.get(worker)!;
    let done!: () => void;
    const replyReceived = new Promise<void>(resolve => { done = resolve; });
    let failure: unknown, result: SqliteResponse | undefined;
    const stop = (reason: unknown) => {
      failure ??= reason;
      worker.kill('SIGKILL');
    };
    const abort = () => stop(new SafeError('REQUEST_CANCELLED'));
    worker.on('error', stop);
    const message = async (reply: SqliteResponse) => {
      if (reply.kind !== 'ready') { result = reply; done(); return; }
      try {
        // The child holds the transaction lock and has validated the schema
        // and row. Do the final journal/cancellation check before allowing DML.
        await hooks?.beforeSend?.();
        if (failure || this.closed || !hooks || !worker.connected) throw new SafeError('SOURCE_UNAVAILABLE');
        check(signal);
        hooks.sent();
        worker.send('execute');
      } catch (error) { stop(error); }
    };
    worker.on('message', message);
    signal.addEventListener('abort', abort, { once: true });
    try {
      worker.send({ source: this.source, identity: this.file.identity, task, batch: !!shared } satisfies SqliteRequest);
      if (shared) await Promise.race([replyReceived, closed]);
      else await closed;
      if (result?.kind === 'error') throw new SafeError(result.code, result.details);
      if (!result) throw failure ?? new SafeError('SOURCE_UNAVAILABLE');
      return result;
    } finally {
      signal.removeEventListener('abort', abort);
      worker.off('message', message);
      worker.off('error', stop);
      if (!shared) this.workers.delete(worker);
    }
  }

  async *read(plan: ReadPlan, signal: AbortSignal): AsyncIterable<unknown> {
    const result = await this.request({ kind: 'read', plan }, signal);
    if (result.kind !== 'rows') throw new SafeError('SOURCE_UNAVAILABLE');
    const paged = supportsPagination(plan.tool);
    let offset = typeof plan.position === 'number' ? plan.position : 0;
    for (const row of result.rows) {
      check(signal);
      yield paged ? new ListRow(row, ++offset) : row;
    }
    if (result.stopped) yield new ReadByteLimit(result.stopped);
  }
}
