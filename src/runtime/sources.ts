import { sourceConnectionLimit, type SourceConfig, type V2Config } from '../config/v2.js';
import type { ReadPlan } from './policy.js';
import { SafeError, connectionError, type ErrorCode } from './errors.js';
import { ConcurrencyLimiter } from '../utils/concurrency.js';
import { raceWithAbort } from '../utils/async.js';
import type { WriteAdapter } from './write-policy.js';

export interface ReadAdapter {
  connect(): Promise<void>;
  close(): Promise<void>;
  read(plan: ReadPlan, signal: AbortSignal): AsyncIterable<unknown>;
  writer?: WriteAdapter;
  onUnavailable?(callback: (code: ErrorCode) => void): void;
}
export type AdapterFactory = (source: SourceConfig, config: V2Config) => Promise<ReadAdapter>;
export type SourceConnection = Readonly<{ adapter: ReadAdapter; signal: AbortSignal }>;
export type RegisteredSource = Readonly<{
  config: SourceConfig;
  connection?: SourceConnection;
  status: 'disconnected' | 'connecting' | 'ready' | 'unavailable' | 'reconnecting';
  errorCode?: ErrorCode;
  limiter: ConcurrencyLimiter;
}>;

type ManagedConnection = SourceConnection & {
  abort(reason: SafeError): void;
  releaseCapacity(): void;
  connecting?: Promise<void>;
  previews: Set<NodeJS.Timeout>;
};
type SourceEntry = {
  config: SourceConfig;
  connection?: ManagedConnection;
  status: RegisteredSource['status'];
  errorCode?: ErrorCode;
  limiter: ConcurrencyLimiter;
  weight: number;
  leases: number;
  coldRequests: number;
  lastUsed: number;
  retryCount: number;
  retryAt: number;
  attempt?: { controller: AbortController; promise: Promise<void> };
  retiring?: Promise<void>;
};
type CapacityWaiter = {
  weight: number;
  bypassBudget: number;
  grant(): void;
  reject(error: unknown): void;
};

const transient = new Set<ErrorCode>(['SSH_UNAVAILABLE', 'SOURCE_UNAVAILABLE', 'REQUEST_CANCELLED']);
const capacityError = () => new SafeError('BUDGET_EXCEEDED', { reason: 'connection_capacity' });

export class SourceRegistry {
  private readonly sources = new Map<string, SourceEntry>();
  private readonly waiting = new Set<CapacityWaiter>();
  private reserved = 0;
  private retiringWeight = 0;
  private coldRequests = 0;
  private lastUsed = 0;
  private closing?: Promise<void>;
  private closed = false;
  readonly globalLimiter: ConcurrencyLimiter;

  constructor(readonly config: V2Config, private readonly factory: AdapterFactory) {
    this.globalLimiter = new ConcurrencyLimiter(config.instance.budgets.maxConcurrent, config.instance.budgets.maxQueued);
    this.register(config.sources);
  }

  private register(sources: readonly SourceConfig[]): void {
    for (const source of sources) {
      this.sources.set(source.id, { config: source, status: 'disconnected', retryCount: 0, retryAt: 0,
        weight: sourceConnectionLimit(source), leases: 0, coldRequests: 0, lastUsed: 0,
        limiter: new ConcurrencyLimiter(Math.min(source.budgets.maxConcurrent, source.budgets.maxConnections), source.budgets.maxQueued) });
    }
  }

  addReadOnlySources(sources: readonly SourceConfig[]): void {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    if (sources.some(source => source.writes || this.sources.has(source.id))) throw new SafeError('INVALID_CONFIG');
    this.register(sources);
  }

  get(id: string): RegisteredSource { return this.entry(id); }

  private entry(id: string): SourceEntry {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    const source = this.sources.get(id);
    if (!source) throw new SafeError('SCOPE_DENIED');
    return source;
  }

  list() {
    return [...this.sources.values()].map(s => ({ id: s.config.id, engine: s.config.engine, purpose: s.config.purpose,
      status: s.status, ...(s.errorCode ? { errorCode: s.errorCode } : {}) }));
  }

  get sourceCount(): number { return this.sources.size; }

  connectionStatus() {
    return { reserved: this.reserved, queued: this.waiting.size, maxConnections: this.config.instance.budgets.maxConnections };
  }

  pin(id: string): () => void {
    const source = this.entry(id);
    source.leases++;
    return () => {
      source.lastUsed = ++this.lastUsed;
      source.leases--;
      this.drain();
    };
  }

  keepPreview(id: string, connection: SourceConnection, expiresAt: number): () => void {
    const current = this.entry(id).connection;
    if (!current || current !== connection) throw new SafeError('SOURCE_UNAVAILABLE');
    const release = () => {
      clearTimeout(timer);
      if (current.previews.delete(timer)) this.drain();
    };
    const timer = setTimeout(release, Math.max(0, expiresAt - Date.now()));
    timer.unref();
    current.previews.add(timer);
    return release;
  }

  async acquire(id: string, signal: AbortSignal): Promise<{ connection: SourceConnection; release: () => void }> {
    signal.throwIfAborted();
    const source = this.entry(id);
    const cold = source.status !== 'ready';
    const budgets = this.config.instance.budgets;
    if (cold && (this.coldRequests >= budgets.maxConnections + budgets.maxQueued ||
        source.coldRequests >= source.config.budgets.maxConcurrent + source.config.budgets.maxQueued)) {
      throw new SafeError('BUDGET_EXCEEDED', { reason: 'queue_full' });
    }
    const release = this.pin(id);
    if (cold) { this.coldRequests++; source.coldRequests++; }
    try {
      if (cold) {
        const previous = source.attempt;
        if (previous?.controller.signal.aborted) await raceWithAbort(previous.promise.catch(() => {}), signal);
        if (source.retryAt > Date.now()) throw this.unavailableError(source);
        signal.throwIfAborted();
        if (!source.connection || source.status !== 'ready') {
          await raceWithAbort(source.attempt?.promise ?? this.start(source), signal);
        }
      }
      signal.throwIfAborted();
      if (!source.connection || source.status !== 'ready') throw this.unavailableError(source);
      return { connection: source.connection, release };
    } catch (error) {
      release();
      throw error;
    } finally {
      if (cold) {
        this.coldRequests--;
        if (--source.coldRequests === 0 && source.status !== 'ready') {
          source.attempt?.controller.abort(new SafeError('REQUEST_CANCELLED'));
        }
      }
    }
  }

  private unavailableError(source: SourceEntry): SafeError {
    const code = source.errorCode ?? 'SOURCE_UNAVAILABLE';
    return new SafeError(code, code === 'SOURCE_UNAVAILABLE' ?
      { reason: source.status === 'reconnecting' ? 'source_reconnecting' : 'source_unavailable' } : undefined);
  }

  private start(source: SourceEntry): Promise<void> {
    const controller = new AbortController();
    const previousStatus = source.status;
    source.status = source.status === 'reconnecting' ? 'reconnecting' : 'connecting';
    const promise = this.open(source, controller.signal).catch(error => {
      if (this.closed || controller.signal.aborted || error instanceof SafeError && error.code === 'BUDGET_EXCEEDED') {
        source.status = this.closed ? 'unavailable' : previousStatus;
        throw error;
      }
      this.markUnavailable(source, connectionError(error, source.config.engine).code);
      throw this.unavailableError(source);
    }).finally(() => { source.attempt = undefined; });
    source.attempt = { controller, promise };
    return promise;
  }

  private async open(source: SourceEntry, signal: AbortSignal): Promise<void> {
    // A replacement must wait for the old driver's actual teardown.
    if (source.retiring) {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(capacityError()), source.config.budgets.queueTimeoutMs);
      try { await raceWithAbort(source.retiring, AbortSignal.any([signal, deadline.signal])); }
      finally { clearTimeout(timer); }
    }
    const releaseCapacity = await this.reserve(source, signal);
    const lifetime = new AbortController();
    const opening = AbortSignal.any([signal, lifetime.signal]);
    const timer = setTimeout(() => lifetime.abort(new SafeError('SOURCE_UNAVAILABLE')), source.config.budgets.connectTimeoutMs);
    let preparing: Promise<ReadAdapter> | undefined;
    let connection: ManagedConnection | undefined;
    try {
      opening.throwIfAborted();
      preparing = this.factory(source.config, this.config);
      const adapter = await raceWithAbort(preparing, opening);
      const current = { adapter, signal: lifetime.signal, abort: (reason: SafeError) => lifetime.abort(reason),
        releaseCapacity, previews: new Set<NodeJS.Timeout>(), connecting: undefined as Promise<void> | undefined };
      connection = current;
      source.connection = current;
      opening.throwIfAborted();
      let failedWhileConnecting: ErrorCode | undefined;
      adapter.onUnavailable?.(code => {
        if (this.closed || source.connection !== current) return;
        if (source.status === 'ready') {
          this.markUnavailable(source, code);
          void this.retire(source, new SafeError(code));
        } else {
          failedWhileConnecting = code;
        }
      });
      const connecting = Promise.resolve().then(() => {
        opening.throwIfAborted();
        return adapter.connect();
      });
      current.connecting = connecting;
      await raceWithAbort(connecting, opening);
      opening.throwIfAborted();
      if (failedWhileConnecting) throw new SafeError(failedWhileConnecting);
      current.connecting = undefined;
      source.status = 'ready';
      source.errorCode = undefined;
      source.retryCount = 0;
      source.retryAt = 0;
    } catch (error) {
      if (connection) void this.retire(source, connectionError(error, source.config.engine));
      else if (preparing) {
        // An abandoned factory can still return a driver. Close it before another
        // source takes its permits or a new attempt starts for this source.
        const closing = preparing.then(adapter => adapter.close(), () => {});
        void this.trackRetirement(source, closing, releaseCapacity);
      } else releaseCapacity();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private markUnavailable(source: SourceEntry, code: ErrorCode): void {
    const retry = transient.has(code);
    source.status = source.config.ssh && retry ? 'reconnecting' : 'unavailable';
    source.errorCode = code;
    source.retryAt = retry ? Date.now() + Math.min(30000, 500 * 2 ** Math.min(source.retryCount++, 6)) : Infinity;
  }

  private reserve(source: SourceEntry, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.waiting.delete(waiter);
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      };
      const waiter: CapacityWaiter = {
        weight: source.weight,
        bypassBudget: this.config.instance.budgets.maxConnections,
        grant: () => {
          finish();
          this.reserved += source.weight;
          resolve(() => { this.reserved -= source.weight; this.drain(); });
        },
        reject: error => { finish(); reject(error); this.drain(); },
      };
      const cancel = () => waiter.reject(signal.reason);
      const timer = setTimeout(() => waiter.reject(capacityError()), source.config.budgets.queueTimeoutMs);
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.add(waiter);
      this.drain();
      if (this.waiting.size > this.config.instance.budgets.maxQueued) waiter.reject(capacityError());
    });
  }

  private drain(): void {
    if (this.closed) return;
    const limit = this.config.instance.budgets.maxConnections;
    let oldestBlocked: CapacityWaiter | undefined;
    for (const waiter of this.waiting) {
      if (this.reserved + waiter.weight <= limit) {
        if (oldestBlocked) {
          // Use spare capacity, but allow at most one instance's worth of
          // younger reservations to pass this waiter across all drain calls.
          if (waiter.weight > oldestBlocked.bypassBudget) continue;
          oldestBlocked.bypassBudget -= waiter.weight;
        }
        waiter.grant();
        continue;
      }
      if (oldestBlocked) continue;
      oldestBlocked = waiter;
      let needed = this.reserved + waiter.weight - limit - this.retiringWeight;
      if (needed > 0) {
        const idle = [...this.sources.values()].filter(s =>
          s.status === 'ready' && !s.leases && s.connection?.previews.size === 0).sort((a, b) => a.lastUsed - b.lastUsed);
        for (const source of idle) {
          source.status = 'disconnected';
          void this.retire(source, new SafeError('SOURCE_UNAVAILABLE'));
          needed -= source.weight;
          if (needed <= 0) break;
        }
      }
      if (!waiter.bypassBudget) break;
    }
  }

  private retire(source: SourceEntry, reason: SafeError): Promise<void> | undefined {
    const connection = source.connection;
    if (!connection) return source.retiring;
    source.connection = undefined;
    connection.abort(reason);
    for (const timer of connection.previews) clearTimeout(timer);
    connection.previews.clear();
    const closing = Promise.resolve().then(() => connection.adapter.close());
    return this.trackRetirement(source, closing, connection.releaseCapacity, connection.connecting);
  }

  private trackRetirement(source: SourceEntry, closing: Promise<void>, releaseCapacity: () => void, connecting?: Promise<void>): Promise<void> {
    this.retiringWeight += source.weight;
    const retiring = Promise.allSettled([closing, connecting]).then(([closed]) => {
      source.retiring = undefined;
      this.retiringWeight -= source.weight;
      // A failed teardown cannot certify that its sockets have been released.
      if (closed.status === 'fulfilled') releaseCapacity();
      else this.drain();
    });
    source.retiring = retiring;
    return retiring;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    const reason = new SafeError('SERVER_CLOSED');
    for (const waiter of this.waiting) waiter.reject(reason);
    this.closing = Promise.all([...this.sources.values()].map(async source => {
      source.attempt?.controller.abort(reason);
      source.status = 'unavailable';
      this.retire(source, reason);
      await source.attempt?.promise.catch(() => {});
      // An in-flight factory can enter retirement in response to the abort above.
      await source.retiring;
    })).then(() => {});
    return this.closing;
  }
}
