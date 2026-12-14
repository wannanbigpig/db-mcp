import { fork, type ChildProcess } from 'node:child_process';
import { SafeError } from '../errors.js';
import { ListRow, OversizedItem, supportsPagination } from '../pagination.js';
import type { ReadPlan } from '../policy.js';
import type { ReadAdapter } from '../sources.js';
import type { SqliteWritePlan, WriteAdapter, WriteHooks, WriteOutcome, WritePreview } from '../write-policy.js';
import { check, type EngineSource } from './shared.js';

type Task = { kind: 'connect' } | { kind: 'read'; plan: ReadPlan } |
  { kind: 'preview'; plan: SqliteWritePlan } | { kind: 'write'; plan: SqliteWritePlan; fingerprint: string };
export type SqliteRequest = { source: EngineSource<'sqlite'>; identity?: string; task: Task };
export type SqliteResponse = { kind: 'ready' } | { kind: 'error'; code: SafeError['code']; details?: SafeError['details'] } |
  { kind: 'connected'; identity: string } | { kind: 'rows'; rows: unknown[]; oversized?: boolean } | { kind: 'preview'; preview: WritePreview } |
  { kind: 'outcome'; outcome: WriteOutcome };

// node:sqlite runs synchronously and cannot interrupt an executing statement.
// Keep the deadline on the MCP event loop. A disposable process can be stopped
// even during a native scan or lock wait, without blocking unrelated sources.
export class SqliteReadAdapter implements ReadAdapter {
  private readonly workers = new Map<ChildProcess, Promise<void>>();
  private connected = false;
  private closed = false;
  readonly writer?: WriteAdapter;

  constructor(private readonly source: EngineSource<'sqlite'>, private readonly file: { identity?: string } = {}) {
    if (source.writes) this.writer = {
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

  async connect(): Promise<void> {
    const reply = await this.request({ kind: 'connect' }, AbortSignal.timeout(this.source.budgets.connectTimeoutMs));
    if (reply.kind !== 'connected') throw new SafeError('SOURCE_UNAVAILABLE');
    this.file.identity ??= reply.identity;
    if (this.file.identity !== reply.identity) throw new SafeError('SCHEMA_CHANGED', { reason: 'sqlite_file_changed' });
    this.connected = true;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const worker of this.workers.keys()) worker.kill('SIGKILL');
    await Promise.all(this.workers.values());
  }

  private async request(task: Task, signal: AbortSignal, hooks?: WriteHooks): Promise<SqliteResponse> {
    check(signal);
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    if (task.kind !== 'connect' && !this.connected) throw new SafeError('SOURCE_UNAVAILABLE');
    const sourceMode = import.meta.url.endsWith('.ts');
    const worker = fork(new URL(sourceMode ? './sqlite-process.ts' : './sqlite-process.js', import.meta.url), [], {
      env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: sourceMode ? ['--import', 'tsx'] : [],
    });
    const closed = new Promise<void>(resolve => worker.once('close', () => resolve()));
    this.workers.set(worker, closed);
    let failure: unknown, result: SqliteResponse | undefined;
    const stop = (reason: unknown) => {
      failure ??= reason;
      worker.kill('SIGKILL');
    };
    const abort = () => stop(new SafeError('REQUEST_CANCELLED'));
    worker.on('error', stop);
    worker.on('message', async (reply: SqliteResponse) => {
      if (reply.kind !== 'ready') { result = reply; return; }
      try {
        // The child holds the transaction lock and has validated the schema
        // and row. Do the final journal/cancellation check before allowing DML.
        await hooks?.beforeSend?.();
        if (failure || this.closed || !hooks) throw new SafeError('SOURCE_UNAVAILABLE');
        check(signal);
        hooks.sent();
        worker.send('execute');
      } catch (error) { stop(error); }
    });
    signal.addEventListener('abort', abort, { once: true });
    try {
      worker.send({ source: this.source, identity: this.file.identity, task } satisfies SqliteRequest);
      await closed;
      if (result?.kind === 'error') throw new SafeError(result.code, result.details);
      if (!result) throw failure ?? new SafeError('SOURCE_UNAVAILABLE');
      return result;
    } finally {
      signal.removeEventListener('abort', abort);
      this.workers.delete(worker);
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
    if (result.oversized) yield new OversizedItem();
  }
}
