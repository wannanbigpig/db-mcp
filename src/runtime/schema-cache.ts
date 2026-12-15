import type { SourceConfig } from '../config/v2.js';
import { raceWithAbort } from '../utils/async.js';
import type { ListPosition } from './pagination.js';
import type { SourceConnection } from './sources.js';

export type TruncationReason = 'item_bytes' | 'response_bytes' | 'row_limit' | 'scan_pages';
export type ReadPage = {
  rows: string[];
  reason?: TruncationReason;
  next?: ListPosition;
};
type Candidate = { size: number; page: ReadPage };
type Entry = Candidate & { expires: number };
type Options = NonNullable<SourceConfig['schemaCache']>;

// The connection identity is shared by HTTP sessions, but never survives
// retirement, credential rotation or source replacement. Store unsigned
// positions only: the receiving session signs its own cursor.
const caches = new WeakMap<SourceConnection, SchemaCache>();

export class SchemaCache {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, { request: Promise<Candidate>; owner: AbortSignal }>();
  private bytes = 0;

  static forConnection(connection: SourceConnection, refresh: boolean) {
    let cache = caches.get(connection);
    // Swap the generation so old in-flight reads cannot refill a refreshed cache.
    if (refresh || !cache) caches.set(connection, cache = new SchemaCache());
    return cache;
  }

  async read(connection: SourceConnection, options: Options, key: string, signal: AbortSignal,
    load: () => Promise<ReadPage>, check: () => void, beforePublish: (page: ReadPage) => Promise<void>): Promise<ReadPage> {
    check();
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.expires > performance.now()) {
        this.entries.delete(key);
        this.entries.set(key, existing);
        await connection.adapter.validateCachedRead?.();
        signal.throwIfAborted();
        return existing.page;
      }
      this.remove(key, existing);
    }
    const pending = this.pending.get(key);
    if (pending && !pending.owner.aborted) {
      try {
        const { page } = await raceWithAbort(pending.request, AbortSignal.any([signal, pending.owner]));
        await connection.adapter.validateCachedRead?.();
        return page;
      } catch (error) {
        signal.throwIfAborted();
        // A cancelled leader cannot cancel an independently admitted reader.
        if (!pending.owner.aborted) throw error;
        return this.read(connection, options, key, signal, load, check, beforePublish);
      }
    }
    const request = load().then(page => {
      const size = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(page));
      // Iterator cleanup or serialization can cross a deadline before the timer
      // runs. Check before both publishing the page and resolving any followers.
      check();
      return { page, size };
    });
    this.pending.set(key, { request, owner: signal });
    try {
      const { page, size } = await request;
      // Share the completed read, not a caller-specific projection failure.
      await beforePublish(page);
      check();
      if (size <= options.maxBytes && !connection.signal.aborted) {
        while (this.entries.size >= options.maxEntries || this.bytes + size > options.maxBytes) {
          const [oldest, entry] = this.entries.entries().next().value!;
          this.remove(oldest, entry);
        }
        this.entries.set(key, { page, size, expires: performance.now() + options.ttlMs });
        this.bytes += size;
      }
      return page;
    } finally {
      if (this.pending.get(key)?.request === request) this.pending.delete(key);
    }
  }

  private remove(key: string, entry: Entry) {
    this.entries.delete(key);
    this.bytes -= entry.size;
  }
}
