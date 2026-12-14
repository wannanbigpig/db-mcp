import { sourceConnectionLimit, type SourceConfig, type UnsupportedSource, type V2Config } from '../config/v2.js';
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
export type AdapterFactory = (source: SourceConfig, config: V2Config, tlsSecretEnv?: ReadonlySet<string>) => Promise<ReadAdapter>;

// Register names only, including for sources that have never been opened.
export function collectTlsSecretEnv(sources: readonly SourceConfig[], names = new Set<string>()): Set<string> {
  for (const source of sources) {
    if (source.engine === 'sqlite' || source.tls.mode !== 'verify_identity') continue;
    for (const ref of [source.tls.keyRef, source.tls.passphraseRef]) {
      if (ref?.startsWith('env:')) names.add(ref.slice(4));
    }
  }
  return names;
}

export type SourceConnection = Readonly<{ adapter: ReadAdapter; signal: AbortSignal }>;
export type RegisteredSource = Readonly<{
  config: SourceConfig;
  revoked: AbortSignal;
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
  idleSince?: number;
  idleTimer?: NodeJS.Timeout;
};
type SourceLease = {
  connection: SourceConnection;
  freshlyConnected: boolean;
  queryTimeoutMs: number;
  run<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T>;
  release(): void;
};
type OpenAttempt = {
  controller: AbortController;
  previousStatus: RegisteredSource['status'];
  dialStarted?: AbortController;
  capacity: Promise<() => void>;
  connecting?: Promise<void>;
};
type SourceEntry = {
  config: SourceConfig;
  // Stable key for credential tracking and the adapter factory across timer-only reloads.
  adapterConfig: SourceConfig;
  revoked: AbortSignal;
  revocation: AbortController;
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
  attempt?: OpenAttempt;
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

function newEntry(config: SourceConfig): SourceEntry {
  const revocation = new AbortController();
  return { config, adapterConfig: config, revocation, revoked: revocation.signal, status: 'disconnected', retryCount: 0, retryAt: 0,
    weight: sourceConnectionLimit(config), leases: 0, coldRequests: 0, lastUsed: 0,
    limiter: new ConcurrencyLimiter(Math.min(config.budgets.maxConcurrent, config.budgets.maxConnections), config.budgets.maxQueued) };
}

function idleTimeout(source: SourceConfig, config: V2Config): number {
  return source.budgets.idleTimeoutMs ?? config.instance.budgets.idleTimeoutMs;
}

function isIdle(source: SourceEntry): boolean {
  return source.status === 'ready' && !source.leases && source.connection?.previews.size === 0;
}

function sameOrder(before: readonly { id: string }[] = [], after: readonly { id: string }[] = []): boolean {
  return before.length === after.length && before.every(({ id }, i) => id === after[i].id);
}

export class SourceRegistry {
  private sources: Map<string, SourceEntry>;
  private roster = {};
  private readonly retiringSources = new Map<string, Promise<void>>();
  private readonly tlsSecretEnv = new Set<string>();
  private unsupportedSources: ReadonlyMap<string, UnsupportedSource>;
  private readonly waiting = new Set<CapacityWaiter>();
  private reserved = 0;
  private retiringWeight = 0;
  private replacing = false;
  private coldRequests = 0;
  private lastUsed = 0;
  private closing?: Promise<void>;
  private closed = false;
  readonly globalLimiter: ConcurrencyLimiter;
  beforeProbe?: () => Promise<void>;
  beforePrepare?: (source: SourceConfig) => Promise<void>;

  constructor(private snapshot: V2Config, private readonly factory: AdapterFactory) {
    this.globalLimiter = new ConcurrencyLimiter(snapshot.instance.budgets.maxConcurrent, snapshot.instance.budgets.maxQueued);
    this.unsupportedSources = new Map(snapshot.unsupportedSources?.map(source => [source.id, source]));
    this.sources = new Map(snapshot.sources.map(source => [source.id, newEntry(source)]));
    collectTlsSecretEnv(snapshot.sources, this.tlsSecretEnv);
  }

  get config(): V2Config { return this.snapshot; }
  get rosterVersion(): object { return this.roster; }

  replaceSources(config: V2Config, changed: ReadonlySet<string>): void {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    const previous = this.sources;
    const next = new Map<string, SourceEntry>();
    const reschedule: SourceEntry[] = [];
    const sources = config.sources.map(source => {
      const kept = changed.has(source.id) ? undefined : previous.get(source.id);
      if (kept) {
        if (idleTimeout(kept.config, this.config) !== idleTimeout(source, config)) reschedule.push(kept);
        if (kept.config.budgets.idleTimeoutMs !== source.budgets.idleTimeoutMs) kept.config = source;
      }
      // A credential can rotate without any JSON change. Each replacement needs
      // a fresh identity for the adapter factory's cached first-use material.
      const entry = kept ?? newEntry(Object.freeze({ ...source }));
      next.set(source.id, entry);
      return entry.config;
    });
    Object.freeze(sources);
    // A timer-only reload changes the config object but not the list being paged.
    if (changed.size || !sameOrder(this.snapshot.sources, sources) ||
        !sameOrder(this.snapshot.unsupportedSources, config.unsupportedSources)) this.roster = {};
    this.snapshot = Object.freeze({ ...config, sources });
    this.sources = next;
    this.unsupportedSources = new Map(config.unsupportedSources?.map(source => [source.id, source]));
    // Existing SSH builders share this set. Previously used secrets may still
    // be in the process environment after a source has been removed.
    collectTlsSecretEnv(sources, this.tlsSecretEnv);
    // Revocation listeners can release leases and previews synchronously.
    // Account for every retiring adapter before evicting any unchanged ones.
    this.replacing = true;
    try {
      for (const [id, entry] of previous) {
        if (next.get(id) !== entry) this.revoke(entry, new SafeError('SCOPE_DENIED'));
      }
      for (const entry of reschedule) this.updateIdle(entry);
    } finally {
      this.replacing = false;
      this.drain();
    }
  }

  addReadOnlySources(sources: readonly SourceConfig[], unsupportedSources?: readonly UnsupportedSource[]): void {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    if (sources.some(source => source.writes || this.sources.has(source.id))) throw new SafeError('INVALID_CONFIG');
    this.replaceSources({ ...this.config, sources: [...this.config.sources, ...sources],
      ...(unsupportedSources && { unsupportedSources }) }, new Set(sources.map(source => source.id)));
  }

  get(id: string): RegisteredSource { return this.entry(id); }

  unsupportedSourceError(id?: string): SafeError | undefined {
    const source = id === undefined ? this.unsupportedSources.values().next().value : this.unsupportedSources.get(id);
    if (source) return new SafeError('UNSUPPORTED_DRIVER', { reason: 'unsupported_driver_config', path: `$.sources[${source.index}].engine` });
  }

  private entry(id: string): SourceEntry {
    if (this.closed) throw new SafeError('SERVER_CLOSED');
    const source = this.sources.get(id);
    if (!source) throw this.unsupportedSourceError(id) ?? new SafeError('SCOPE_DENIED');
    return source;
  }

  listSupported() {
    return [...this.sources.values()].map(s => ({ id: s.config.id, engine: s.config.engine, purpose: s.config.purpose,
      status: s.status, ...(s.errorCode ? { errorCode: s.errorCode } : {}) }));
  }

  list() {
    return [...this.listSupported(), ...Array.from(this.unsupportedSources.values(), source => ({
      id: source.id, engine: 'unsupported' as const, purpose: '', status: 'unsupported' as const,
      errorCode: 'UNSUPPORTED_DRIVER' as const, enabledTools: [],
    }))];
  }

  get sourceCount(): number { return this.sources.size; }

  connectionStatus() {
    return { reserved: this.reserved, queued: this.waiting.size, maxConnections: this.config.instance.budgets.maxConnections };
  }

  pin(id: string): () => void {
    const source = this.entry(id);
    source.leases++;
    this.updateIdle(source);
    return () => {
      source.lastUsed = ++this.lastUsed;
      source.leases--;
      this.updateIdle(source);
      this.drain();
    };
  }

  keepPreview(id: string, connection: SourceConnection, expiresAt: number): () => void {
    const source = this.entry(id);
    const current = source.connection;
    if (!current || current !== connection) throw new SafeError('SOURCE_UNAVAILABLE');
    const release = () => {
      clearTimeout(timer);
      if (current.previews.delete(timer)) {
        this.updateIdle(source);
        this.drain();
      }
    };
    const timer = setTimeout(release, Math.max(0, expiresAt - Date.now()));
    timer.unref();
    current.previews.add(timer);
    this.updateIdle(source);
    return release;
  }

  private updateIdle(source: SourceEntry): void {
    const connection = source.connection;
    if (!connection) return;
    clearTimeout(connection.idleTimer);
    connection.idleTimer = undefined;
    if (!isIdle(source)) {
      connection.idleSince = undefined;
      return;
    }
    // Reloading a timeout changes the deadline, not when the connection became idle.
    const now = performance.now();
    connection.idleSince ??= now;
    const timeout = idleTimeout(source.config, this.config);
    if (!timeout) return;
    const remaining = timeout - (now - connection.idleSince);
    if (remaining <= 0) return this.evict(source);
    const timer = setTimeout(() => {
      if (source.connection === connection && connection.idleTimer === timer) this.updateIdle(source);
    }, Math.ceil(remaining));
    timer.unref();
    connection.idleTimer = timer;
  }

  async acquire(id: string, signal: AbortSignal, expected?: RegisteredSource, probe = false): Promise<SourceLease> {
    signal.throwIfAborted();
    expected?.revoked.throwIfAborted();
    const source = this.entry(id);
    if (expected && expected !== source) throw new SafeError('SCOPE_DENIED');
    signal = AbortSignal.any([signal, source.revoked]);
    const cold = source.status !== 'ready';
    const budgets = this.config.instance.budgets;
    if (cold && (this.coldRequests >= budgets.maxConnections + budgets.maxQueued ||
        source.coldRequests >= source.config.budgets.maxConcurrent + source.config.budgets.maxQueued)) {
      throw new SafeError('BUDGET_EXCEEDED', { reason: 'queue_full' });
    }
    const unpin = this.pin(id);
    let freshlyConnected = false;
    let execution: (() => void) | undefined;
    let { queryTimeoutMs, queueTimeoutMs } = source.config.budgets;
    let attempt: OpenAttempt | undefined;
    // Abort listeners run before the next release can drain the capacity queue.
    // One cancelled caller must never abort an opening still needed by another.
    const leave = () => {
      this.coldRequests--;
      if (--source.coldRequests === 0 && source.status !== 'ready') this.cancelOpening(source);
    };
    if (cold) {
      this.coldRequests++;
      source.coldRequests++;
      signal.addEventListener('abort', leave, { once: true });
    }
    try {
      if (cold) {
        const previous = source.attempt;
        if (previous?.controller.signal.aborted && previous.connecting) {
          await raceWithAbort(previous.connecting.catch(() => {}), signal);
        }
        signal.throwIfAborted();
        if (source.retryAt > Date.now()) throw this.unavailableError(source);
        if (!source.connection || source.status !== 'ready') {
          attempt = source.attempt ?? this.beginOpening(source, probe);
          const releaseCapacity = await raceWithAbort(attempt.capacity, signal);
          signal.throwIfAborted();
          // Share the reservation and the actual dial, never an individual
          // caller's position in the execution queue or its query deadline.
          if (attempt.dialStarted && !attempt.connecting) {
            const admission = await this.admitProbe(source, signal, attempt.dialStarted.signal);
            execution = admission.release;
            queryTimeoutMs = admission.queryTimeoutMs;
            queueTimeoutMs = admission.queueTimeoutMs;
            signal.throwIfAborted();
          }
          if (!attempt.connecting) {
            freshlyConnected = true;
            attempt.connecting = this.connect(source, attempt, releaseCapacity);
            // The real dial has its own deadline. Followers stop competing for
            // execution slots until it finishes, then use their remaining time.
            attempt.dialStarted?.abort();
          } else if (execution) {
            execution();
            execution = undefined;
          }
          await raceWithAbort(attempt.connecting, signal);
        }
      }
      signal.throwIfAborted();
      if (!source.connection || source.status !== 'ready') throw this.unavailableError(source);
      const run = async <T>(task: () => Promise<T>, active: AbortSignal) => {
        if (!execution) return this.globalLimiter.runCancellable(task, active, queueTimeoutMs, source.limiter);
        try {
          active.throwIfAborted();
          return await task();
        } finally { execution(); execution = undefined; }
      };
      return { connection: source.connection, freshlyConnected, queryTimeoutMs, run, release() { execution?.(); unpin(); } };
    } catch (error) {
      if (execution && freshlyConnected && attempt?.connecting) {
        // Caller cancellation can precede both the end of connect() and teardown.
        void attempt.connecting.catch(() => source.retiring).then(execution, execution);
      } else execution?.();
      unpin();
      throw error;
    } finally {
      if (cold && !signal.aborted) {
        signal.removeEventListener('abort', leave);
        leave();
      }
    }
  }

  private cancelOpening(source: SourceEntry): void {
    const attempt = source.attempt;
    if (!attempt) return;
    attempt.controller.abort(new SafeError('REQUEST_CANCELLED'));
    // Once a dial starts, the adapter owns the reservation until teardown.
    if (!attempt.connecting) {
      source.attempt = undefined;
      if (!source.revoked.aborted) source.status = attempt.previousStatus;
      void attempt.capacity.then(release => release(), () => {});
    }
  }

  private async admitProbe(source: SourceEntry, signal: AbortSignal, dialStarted: AbortSignal) {
    const { queueTimeoutMs, queryTimeoutMs } = source.config.budgets;
    const timeout = new AbortController();
    const active = AbortSignal.any([signal, timeout.signal, dialStarted]);
    const expired = new SafeError('REQUEST_CANCELLED', { reason: 'query_timeout' });
    const start = performance.now();
    const timer = setTimeout(() => timeout.abort(expired), queryTimeoutMs);
    let granted: number | undefined;
    let release: (() => void) | undefined;
    try {
      release = await this.globalLimiter.acquireCancellable(active, queueTimeoutMs, source.limiter);
      granted = performance.now();
      active.throwIfAborted();
      if (this.beforeProbe) await raceWithAbort(this.beforeProbe(), active);
      active.throwIfAborted();
    } catch (error) {
      release?.();
      release = undefined;
      signal.throwIfAborted();
      timeout.signal.throwIfAborted();
      if (!dialStarted.aborted || error !== dialStarted.reason &&
          !(error instanceof SafeError && error.code === 'REQUEST_CANCELLED' && !error.details)) throw error;
    } finally { clearTimeout(timer); }
    const now = performance.now();
    const remaining = Math.ceil(queryTimeoutMs - (now - start));
    if (remaining <= 0) {
      release?.();
      throw expired;
    }
    const queueRemaining = Math.ceil(queueTimeoutMs - ((granted ?? now) - start));
    if (!release && queueRemaining <= 0) throw new SafeError('REQUEST_CANCELLED', { reason: 'queue_timeout' });
    return { release, queryTimeoutMs: remaining, queueTimeoutMs: Math.max(1, queueRemaining) };
  }

  private unavailableError(source: SourceEntry): SafeError {
    const code = source.errorCode ?? 'SOURCE_UNAVAILABLE';
    return new SafeError(code, code === 'SOURCE_UNAVAILABLE' ?
      { reason: source.status === 'reconnecting' ? 'source_reconnecting' : 'source_unavailable' } : undefined);
  }

  private beginOpening(source: SourceEntry, probe: boolean): OpenAttempt {
    const controller = new AbortController();
    const previousStatus = source.status;
    source.status = previousStatus === 'reconnecting' ? 'reconnecting' : 'connecting';
    const attempt = { controller, previousStatus, dialStarted: probe ? new AbortController() : undefined,
      capacity: this.waitForCapacity(source, controller.signal) };
    source.attempt = attempt;
    return attempt;
  }

  private async connect(source: SourceEntry, attempt: OpenAttempt, releaseCapacity: () => void): Promise<void> {
    const { controller, previousStatus } = attempt;
    try {
      await this.open(source, controller.signal, releaseCapacity);
    } catch (error) {
      // A displaced SQLite file can be restored. Retry against the same pinned identity.
      if (this.closed || controller.signal.aborted || error instanceof SafeError &&
          (error.code === 'BUDGET_EXCEEDED' || source.config.engine === 'sqlite' && error.code === 'SCHEMA_CHANGED')) {
        source.status = this.closed ? 'unavailable' : previousStatus;
        throw error;
      }
      this.markUnavailable(source, connectionError(error, source.config.engine).code);
      throw this.unavailableError(source);
    } finally { source.attempt = undefined; }
  }

  private async waitForCapacity(source: SourceEntry, signal: AbortSignal) {
    // Teardown and the capacity queue share one wait budget. The driver's
    // connect timeout only starts once the reservation has been granted.
    const retiring = source.retiring ?? this.retiringSources.get(source.config.id);
    const deadline = new AbortController();
    const waiting = AbortSignal.any([signal, deadline.signal]);
    const timeout = setTimeout(() => deadline.abort(capacityError()), source.config.budgets.queueTimeoutMs);
    try {
      if (retiring) await raceWithAbort(retiring, waiting);
      return await this.reserve(source, waiting);
    } finally { clearTimeout(timeout); }
  }

  private async open(source: SourceEntry, signal: AbortSignal, releaseCapacity: () => void): Promise<void> {
    const lifetime = new AbortController();
    const opening = AbortSignal.any([signal, lifetime.signal]);
    const timer = setTimeout(() => lifetime.abort(new SafeError('SOURCE_UNAVAILABLE')), source.config.budgets.connectTimeoutMs);
    let preparing: Promise<ReadAdapter> | undefined;
    let connection: ManagedConnection | undefined;
    try {
      opening.throwIfAborted();
      if (this.beforePrepare) {
        await raceWithAbort(this.beforePrepare(source.adapterConfig), opening);
        opening.throwIfAborted();
      }
      preparing = this.factory(source.adapterConfig, this.config, this.tlsSecretEnv);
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
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.add(waiter);
      this.drain();
      if (this.waiting.size > this.config.instance.budgets.maxQueued) waiter.reject(capacityError());
    });
  }

  private drain(): void {
    if (this.closed || this.replacing) return;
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
        const idle = [...this.sources.values()].filter(isIdle).sort((a, b) => a.lastUsed - b.lastUsed);
        for (const source of idle) {
          this.evict(source);
          needed -= source.weight;
          if (needed <= 0) break;
        }
      }
      if (!waiter.bypassBudget) break;
    }
  }

  private evict(source: SourceEntry): void {
    source.status = 'disconnected';
    void this.retire(source, new SafeError('SOURCE_UNAVAILABLE'));
  }

  private retire(source: SourceEntry, reason: SafeError): Promise<void> | undefined {
    const connection = source.connection;
    if (!connection) return source.retiring;
    source.connection = undefined;
    clearTimeout(connection.idleTimer);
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

  private revoke(source: SourceEntry, reason: SafeError): void {
    const { id } = source.config;
    if (source.attempt || source.connection || source.retiring) {
      // An interrupted factory can enter retirement after the entry disappears.
      // Deleting and immediately re-adding an ID must wait for all prior drains.
      const done = Promise.allSettled([this.retiringSources.get(id), source.attempt?.connecting ?? source.attempt?.capacity])
        .then(() => source.retiring)
        .then(() => { if (this.retiringSources.get(id) === done) this.retiringSources.delete(id); });
      this.retiringSources.set(id, done);
    }
    source.status = 'unavailable';
    source.revocation.abort(reason);
    source.attempt?.controller.abort(reason);
    this.retire(source, reason);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    const reason = new SafeError('SERVER_CLOSED');
    for (const waiter of this.waiting) waiter.reject(reason);
    for (const source of this.sources.values()) this.revoke(source, reason);
    this.closing = Promise.all(this.retiringSources.values()).then(() => {});
    return this.closing;
  }
}
