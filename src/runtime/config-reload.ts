import { createHash } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { loadV2Config, type SourceConfig, type V2Config } from '../config/v2.js';
import { SafeError } from './errors.js';
import { OperationJournal } from './journal.js';
import { warmLocalAskpass } from './local-ssh-tunnel.js';
import { Operations } from './operations.js';
import type { SourceRegistry } from './sources.js';
import { catalogChanged } from './tool-catalog.js';

// Updating connection timers must not retire the source or invalidate active work.
// Compare every other field, including all admission and authorization limits.
function withoutTimers<T extends { budgets: { idleTimeoutMs?: number }; healthCheckIntervalMs?: number }>(config: T) {
  const { healthCheckIntervalMs: _health, budgets: { idleTimeoutMs: _idle, ...budgets }, ...rest } = config;
  return { ...rest, budgets };
}

async function signature(filename: string): Promise<string> {
  const link = await lstat(filename, { bigint: true });
  const file = link.isSymbolicLink() ? await stat(filename, { bigint: true }) : link;
  const identity = (item: typeof file) => [item.dev, item.ino, item.size, item.mtimeNs, item.ctimeNs].join(':');
  return file === link ? identity(file) : identity(link) + '/' + identity(file);
}

function references(source: SourceConfig): string[] {
  if (source.engine === 'sqlite') return [];
  const refs: Array<string | undefined> = [source.engine === 'mongodb' ? source.connectionStringRef : source.passwordRef];
  if (source.tls.mode === 'verify_identity') {
    const { caFile, certFile, keyRef, passphraseRef } = source.tls;
    refs.push(caFile && 'file:' + caFile, certFile && 'file:' + certFile, keyRef, passphraseRef);
  }
  if (source.ssh) {
    const auth = 'auth' in source.ssh ? source.ssh.auth : source.ssh;
    if ('privateKeyRef' in auth) refs.push(auth.privateKeyRef, auth.passphraseRef);
    else refs.push(auth.passwordRef);
  }
  return refs.filter((ref): ref is string => !!ref);
}

async function fingerprint(ref: string): Promise<string> {
  if (ref.startsWith('env:')) {
    const value = process.env[ref.slice(4)];
    return value ? createHash('sha256').update(value).digest('hex') : '';
  }
  // A removed/unreadable credential invalidates the old adapter. A later repair
  // also changes this signature, even after a failed first connection.
  return signature(ref.slice(5)).catch(() => 'unavailable');
}

// Match the same source and credential changes that invalidate a live selection.
export async function selectionFingerprint(source: SourceConfig): Promise<string> {
  const credentials = await Promise.all(references(source).map(fingerprint));
  return createHash('sha256').update(JSON.stringify([withoutTimers(source), credentials])).digest('hex');
}

export class ConfigReload {
  private lastSignature?: string;
  private pending?: Promise<void>;
  private writer?: Operations;
  private stopped = false;
  private readonly watched = new Map<SourceConfig, Map<string, Promise<string>>>();
  private readonly listeners = new Set<() => void>();
  error?: 'INVALID_CONFIG' | 'RESTART_REQUIRED' | 'HTTP_READ_ONLY' | 'JOURNAL_UNAVAILABLE';

  constructor(private readonly filename: string, private readonly registry: SourceRegistry, private readonly http = false) {
    // No secret reads or file probes for sources never requested by a caller.
    // Recheck a queued ping under the request deadline, before timing the dial.
    registry.beforeProbe = async background => {
      await this.recheck();
      // Active requests retain the last valid snapshot on reload errors. Do not
      // start unattended probes until the replacement can be applied.
      if (background && this.error) throw new SafeError('INVALID_CONFIG');
    };
    registry.beforePrepare = async source => {
      if (this.watched.has(source)) return;
      const refs = new Map(references(source).map(ref => [ref, fingerprint(ref)]));
      if (refs.size) this.watched.set(source, refs);
      await Promise.all(refs.values());
    };
  }

  get operations(): Operations | undefined {
    return this.registry.config.instance.journal ? this.writer : undefined;
  }

  async start(): Promise<void> {
    const { journal, name } = this.registry.config.instance;
    if (journal) {
      if (this.http) throw new SafeError('HTTP_READ_ONLY');
      this.writer = this.operationsFor(await OperationJournal.open(journal, name));
    }
    warmLocalAskpass(this.registry.config.sources);
  }

  private operationsFor(journal: OperationJournal) {
    return new Operations(this.registry, journal, () => this.recheck());
  }

  refresh(): Promise<void> {
    if (this.stopped) return Promise.reject(new SafeError('SERVER_CLOSED'));
    this.pending ??= this.apply().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  // A decision returned from an interactive prompt must not use a scan that
  // started before the user responded.
  async recheck(): Promise<void> {
    if (this.pending) await this.pending;
    await this.refresh();
  }

  onToolsChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async rotated(): Promise<Set<string>> {
    const changed = new Set<string>();
    const probes = new Map<string, Promise<string>>();
    for (const [source, refs] of this.watched) {
      for (const [ref, previous] of refs) {
        const next = probes.get(ref) ?? fingerprint(ref);
        probes.set(ref, next);
        if (await previous !== await next) { changed.add(source.id); break; }
      }
    }
    return changed;
  }

  private async apply(): Promise<void> {
    const current = this.registry.config;
    let next = current;
    let journal: OperationJournal | undefined;
    let observed: string | undefined;
    let error = this.error;
    try {
      observed = await signature(this.filename);
      if (observed !== this.lastSignature) {
        const candidate = await loadV2Config(this.filename, true);
        const { journal: options, ...instance } = candidate.instance;
        const { journal: _active, ...previous } = current.instance;
        if (options && this.http) error = 'HTTP_READ_ONLY';
        else if (!isDeepStrictEqual(withoutTimers(instance), withoutTimers(previous)) ||
          (options && this.writer && !isDeepStrictEqual(options, this.writer.journal.options))) {
          error = 'RESTART_REQUIRED';
        } else {
          if (options && !this.writer) journal = await OperationJournal.open(options, instance.name);
          next = candidate;
          error = undefined;
        }
      }
    } catch (cause) {
      error = cause instanceof SafeError && cause.code === 'JOURNAL_UNAVAILABLE' ? cause.code : 'INVALID_CONFIG';
    }

    try {
      const changed = await this.rotated();
      // Never publish a torn snapshot, including a configuration replaced
      // while waiting for the first writer's exclusive journal lock.
      if (observed && observed !== await signature(this.filename).catch(() => undefined)) {
        next = current;
        observed = undefined;
        error = 'INVALID_CONFIG';
      }
      if (this.stopped) return;
      const updated = next !== current && !isDeepStrictEqual(current, next);
      if (updated) {
        const previous = new Map(current.sources.map(source => [source.id, source]));
        for (const source of next.sources) {
          const before = previous.get(source.id);
          if (!before || !isDeepStrictEqual(withoutTimers(source), withoutTimers(before))) changed.add(source.id);
          previous.delete(source.id);
        }
        for (const id of previous.keys()) changed.add(id);
      }
      const notify = updated && catalogChanged(current.sources, next.sources);
      if (updated || changed.size) {
        this.registry.replaceSources(next, changed);
        if (updated) warmLocalAskpass(next.sources);
        for (const source of this.watched.keys()) if (changed.has(source.id)) this.watched.delete(source);
        if (journal && next !== current) {
          this.writer = this.operationsFor(journal);
          journal = undefined;
        }
      }
      // Retain the journal, including unsettled writes and its lock, across
      // removal and re-addition of the last writer. Never switch journals live.
      this.error = error;
      this.lastSignature = error === 'JOURNAL_UNAVAILABLE' ? undefined : observed;
      if (notify) for (const listener of this.listeners) listener();
    } finally {
      await journal?.close();
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.pending;
    if (this.writer) await this.writer.stop();
    else await this.registry.close();
  }
}
