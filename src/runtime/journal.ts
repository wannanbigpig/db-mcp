import { constants } from 'node:fs';
import { open, lstat, readdir, rename, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isUtf8 } from 'node:buffer';
import { SafeError } from './errors.js';
import type { WriteOutcome } from './write-policy.js';
import { maxBatchItems } from './write-input.js';

export type JournalOptions = { directory: string; maxOperations: number; retentionDays: number; previewTtlMs: number; maxPrepared: number };
const recordSchema = z.object({ operationId: z.string().uuid(), sourceId: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
  tool: z.enum(['sql_prepare_write', 'clickhouse_prepare_write', 'mysql_prepare_write', 'redis_prepare_write', 'mongodb_prepare_write', 'es_prepare_write']),
  state: z.enum(['prepared', 'pending', 'not_started', 'success', 'failed', 'unknown_outcome']),
  createdAt: z.number().int(), expiresAt: z.number().int(), retainUntil: z.number().int(), generation: z.string().uuid(),
  code: z.string().regex(/^[A-Z_]{1,64}$/).optional(), directAffected: z.number().int().min(0).max(maxBatchItems).optional(),
  batchSize: z.number().int().min(1).max(maxBatchItems).optional(),
  completed: z.number().int().min(0).max(maxBatchItems).optional(),
  effect: z.enum(['inserted', 'updated', 'deleted', 'no_change']).optional(), version: z.number().int().min(0).optional(),
}).strict().refine(record => {
  if (record.batchSize === undefined) return record.completed === undefined && (record.directAffected ?? 0) <= 1;
  if (record.completed === undefined || record.completed > record.batchSize || (record.directAffected ?? 0) > record.completed) return false;
  if (record.state === 'prepared' || record.state === 'not_started') return record.completed === 0;
  return (record.state === 'success') === (record.completed === record.batchSize);
});
export type OperationRecord = z.infer<typeof recordSchema>;
export type JournalOutcome = WriteOutcome & { completed?: number };
const maxSnapshotRecords = 10000;
const snapshotSchema = z.object({ version: z.literal(1), instance: z.string().min(1).max(64),
  records: z.array(recordSchema).max(maxSnapshotRecords) }).strict();
const detailSchema = z.object({ version: z.literal(2), instance: z.string().min(1).max(64), record: recordSchema }).strict();
const detailName = (id: string) => 'write-v2-' + id + '.json';
const detailPattern = /^write-v2-[a-f0-9-]{36}\.json$/;
const initialized = 'journal.initialized';
const modernTool = (record: OperationRecord) => record.tool === 'sql_prepare_write' || record.tool === 'clickhouse_prepare_write';
const extended = (record: OperationRecord) => !!record.batchSize || modernTool(record);
const unresolved = (record: OperationRecord) => record.state === 'pending' || record.state === 'unknown_outcome';

// Keep the original writer's strict v1 snapshot readable. Never present a
// batch count as a single-row outcome. An old writer must still see pending
// and unknown IDs. If even the tool is unknown to it, fail closed on downgrade.
function summary(record: OperationRecord) {
  if (!extended(record)) return record;
  if (modernTool(record) && !unresolved(record)) return;
  const { batchSize, completed, directAffected, ...header } = record;
  return { ...header, code: 'BATCH_DETAILS' };
}

async function readText(file: FileHandle, limit: number, appending = false) {
  const info = await file.stat();
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > limit) throw new Error();
  if (appending && info.nlink !== 1) throw new Error();
  const bytes = Buffer.alloc(info.size + 1);
  const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
  if (bytesRead !== info.size || !isUtf8(bytes.subarray(0, bytesRead))) throw new Error();
  return bytes.subarray(0, bytesRead).toString('utf8');
}

async function readSnapshot(filename: string, limit: number) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return await readText(file, limit); } finally { await file.close(); }
}

// An active SQLite batch appends one small JSON line to its durable pending
// snapshot per acknowledgement. Bind each line to the exact preceding bytes.
const detailLimit = 4096;
const logLimit = detailLimit + maxBatchItems * 64;
function checkpoint(previous: string, completed: number, affected: number) {
  const digest = createHash('sha256').update(previous).update(':' + completed + ':' + affected).digest('base64url');
  return JSON.stringify([digest, completed, affected]);
}

function readDetail(text: string) {
  const start = text.indexOf('\n[');
  let prefix = start < 0 ? text : text.slice(0, start);
  if (Buffer.byteLength(prefix) > detailLimit) throw new Error();
  const detail = detailSchema.parse(JSON.parse(prefix));
  if (start < 0) return detail;
  const { record } = detail;
  if (record.state !== 'pending' || !record.batchSize || record.completed !== 0 || record.directAffected) throw new Error();
  const lines = text.slice(start + 1).split('\n');
  for (const [index, line] of lines.entries()) {
    const count = index + 1;
    if (count >= record.batchSize) throw new Error();
    // Each item changes zero or one row. Only a torn final append can
    // match a strict prefix of one of the two legal next checkpoints.
    const previous = record.directAffected ?? 0;
    const choices = [checkpoint(prefix, count, previous), checkpoint(prefix, count, previous + 1)];
    const changed = choices.indexOf(line);
    if (changed < 0) {
      if (count === lines.length && choices.some(value => value.startsWith(line))) break;
      throw new Error();
    }
    record.completed = count;
    record.directAffected = previous + changed;
    prefix += '\n' + line;
  }
  return detail;
}

// Single local writer. A leftover crash lock is deliberately not auto-deleted: the operator
// must stop all instances and remove that exact lock before recovery. No PID/lease guessing.
export class OperationJournal {
  private records = new Map<string, OperationRecord>();
  // Progress never queues behind the full index or vice versa. The overlay
  // prevents a concurrent index snapshot from replacing a newer checkpoint.
  private readonly progressWrites = new Map<string, Promise<void>>();
  private readonly confirmed = new Map<string, { record: OperationRecord; log?: string }>();
  private readonly unpersistedUnknown = new Map<string, string>();
  private tail: Promise<unknown> = Promise.resolve();
  private failed = false;
  private closed = false;
  readonly generation = randomUUID();
  private constructor(readonly options: JournalOptions, private readonly instance: string,
    private readonly lock: Awaited<ReturnType<typeof open>>) {}

  static async open(options: JournalOptions, instance: string): Promise<OperationJournal> {
    let lock: Awaited<ReturnType<typeof open>> | undefined;
    let journal: OperationJournal | undefined;
    try {
      if (!process.getuid || !path.isAbsolute(options.directory)) throw new Error();
      const dir = await lstat(options.directory);
      if (!dir.isDirectory() || dir.isSymbolicLink() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw new Error();
      lock = await open(path.join(options.directory, 'writer.lock'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await lock.writeFile(JSON.stringify({ pid: process.pid, generation: randomUUID() })); await lock.sync();
      journal = new OperationJournal(options, instance, lock);
      await journal.recover();
      return journal;
    } catch {
      if (lock) { await lock.close().catch(() => {}); await unlink(path.join(options.directory, 'writer.lock')).catch(() => {}); }
      throw new SafeError('JOURNAL_UNAVAILABLE');
    }
  }

  private async recover() {
    const directory = this.options.directory;
    const files = await readdir(directory);
    const restored = new Map<string, OperationRecord>();
    if (!files.includes('operations.json')) {
      // An index-only single write may be the one blocking this source. Never
      // reconstruct a missing index from a subset of the operation records.
      if (files.includes(initialized) || files.some(file => detailPattern.test(file))) throw new Error();
    } else {
      const snapshot = snapshotSchema.parse(JSON.parse(await readSnapshot(path.join(directory, 'operations.json'), 4 * 1024 * 1024)));
      if (snapshot.instance !== this.instance) throw new Error();
      for (const record of snapshot.records) {
        if (restored.has(record.operationId)) throw new Error();
        restored.set(record.operationId, record);
      }
    }
    // A downgraded writer can fill the v1 index without seeing v2-only
    // records. Bound both inputs, but enforce maxOperations on new admissions.
    let detailOnly = 0;
    for (const file of files) {
      if (!detailPattern.test(file)) continue;
      const detail = readDetail(await readSnapshot(path.join(directory, file), logLimit));
      const { record } = detail;
      const previous = restored.get(record.operationId);
      if (detail.instance !== this.instance || detailName(record.operationId) !== file || !extended(record) ||
          (previous && (record.generation !== previous.generation || record.sourceId !== previous.sourceId ||
            record.tool !== previous.tool || record.createdAt !== previous.createdAt))) throw new Error();
      // A previous writer can expire v1 entries but cannot update v2 details.
      // Never discard an uncertain operation based on age.
      if (!previous && !unresolved(record) && record.retainUntil < Date.now()) {
        await unlink(path.join(directory, file));
        continue;
      }
      if (!previous && !modernTool(record) && record.state === 'prepared') {
        // Crash between registering a detail and publishing its preview ID.
        await unlink(path.join(directory, file));
        continue;
      }
      if (!previous && ++detailOnly > maxSnapshotRecords) throw new Error();
      restored.set(record.operationId, record);
      this.records.set(record.operationId, record);
    }
    for (const [id, record] of restored) {
      if (record.code === 'BATCH_DETAILS') throw new Error();
      if (record.state === 'pending') restored.set(id, { ...record, state: 'unknown_outcome', code: 'WRITE_OUTCOME_UNKNOWN' });
      if (record.state === 'prepared') restored.set(id, { ...record, state: 'not_started', code: 'PREVIEW_EXPIRED' });
    }
    await this.persist(restored);
    if (!files.includes(initialized)) await this.save(initialized, '1\n');
    this.records = restored;
  }

  get(id: string): OperationRecord | undefined {
    const record = this.confirmed.get(id)?.record ?? this.records.get(id);
    return record && (record.retainUntil >= Date.now() || ['pending', 'unknown_outcome'].includes(record.state)) ? { ...record } : undefined;
  }
  healthy(): boolean { return !this.failed && !this.closed; }
  hasUnknown(sourceId: string): boolean {
    return [...this.unpersistedUnknown.values()].includes(sourceId) ||
      [...this.records.values()].some(record => record.sourceId === sourceId && record.state === 'unknown_outcome');
  }

  private change<T extends OperationRecord | void>(fn: (draft: Map<string, OperationRecord>) => T): Promise<T> {
    const operation = this.tail.then(async () => {
      if (!this.healthy()) throw new SafeError('JOURNAL_UNAVAILABLE');
      // Updates replace records in the draft. Readers keep using the last snapshot
      // whose file and directory have both been synced.
      const draft = new Map(this.records);
      const result = fn(draft);
      if (result && result === this.records.get(result.operationId)) return { ...result };
      try { await this.persist(draft); } catch { this.failed = true; throw new SafeError('JOURNAL_UNAVAILABLE'); }
      this.records = draft;
      if (result && result.state !== 'pending') this.confirmed.delete(result.operationId);
      return result && { ...result };
    });
    this.tail = operation.catch(() => {});
    return operation;
  }

  // A reload can invalidate many previews at once. Never expire a pending
  // operation here: only its writer knows whether DML has already been sent.
  expirePreviews(ids: readonly string[]): Promise<void> {
    return this.change(draft => {
      for (const id of ids) {
        const record = draft.get(id);
        if (record?.state === 'prepared') draft.set(id, { ...record, state: 'not_started', code: 'PREVIEW_EXPIRED' });
      }
    });
  }

  prepare(sourceId: string, tool: string, disconnectedPreviews?: ReadonlySet<string>, checkAdmission?: () => void,
    batchSize?: number): Promise<OperationRecord> {
    return this.change(draft => {
      checkAdmission?.();
      const now = Date.now();
      for (const [id, record] of draft) {
        if (!['pending', 'unknown_outcome'].includes(record.state) && record.retainUntil < now) {
          draft.delete(id);
        } else if (record.state === 'prepared' && (record.expiresAt <= now || disconnectedPreviews?.has(id))) {
          draft.set(id, { ...record, state: 'not_started', code: 'PREVIEW_EXPIRED' });
        }
      }
      if (draft.size >= this.options.maxOperations || [...draft.values()].filter(r => r.state === 'prepared').length >= this.options.maxPrepared) throw new SafeError('BUDGET_EXCEEDED');
      const record = recordSchema.parse({ operationId: randomUUID(), sourceId, tool, state: 'prepared', createdAt: now,
        ...(batchSize !== undefined && { batchSize, completed: 0 }),
        expiresAt: now + this.options.previewTtlMs, retainUntil: now + this.options.retentionDays * 86400000, generation: this.generation });
      draft.set(record.operationId, record); return record;
    });
  }

  async discardUnissuedPreview(reservation: OperationRecord): Promise<void> {
    if (!this.records.has(reservation.operationId)) return;
    await this.change(draft => {
      const record = draft.get(reservation.operationId);
      if (record) {
        // Another prepare may expire this reservation while cleanup is queued.
        const expired = record.state === 'not_started' && record.code === 'PREVIEW_EXPIRED';
        if (record.generation !== this.generation || record.generation !== reservation.generation ||
            (record.state !== 'prepared' && !expired)) {
          throw new SafeError('PREVIEW_EXPIRED');
        }
        draft.delete(record.operationId);
      }
      return reservation;
    });
  }

  pending(id: string): Promise<OperationRecord> {
    return this.change(draft => {
      const record = draft.get(id);
      if (!record || record.state !== 'prepared' || record.generation !== this.generation || record.expiresAt <= Date.now()) throw new SafeError('PREVIEW_EXPIRED');
      const pending = { ...record, state: 'pending' } as const;
      draft.set(id, pending); return pending;
    });
  }

  // Once a prefix is confirmed, persist it before dispatching the next item.
  // A crash leaves only the item at index completed in doubt.
  progress(id: string, completed: number, directAffected: number, mode: 'snapshot' | 'append' = 'snapshot'): Promise<void> {
    const record = this.get(id);
    if (!this.healthy() || this.progressWrites.has(id) || record?.state !== 'pending' || !record.batchSize ||
        ![0, 1].includes(directAffected - (record.directAffected ?? 0)) ||
        completed !== record.completed! + 1 || completed >= record.batchSize) return Promise.reject(new SafeError('JOURNAL_UNAVAILABLE'));
    const next = { ...record, completed, directAffected };
    const write = mode === 'append' ? this.appendProgress(record, completed, directAffected) : this.persistProgress(next);
    const save = write.then(log => {
      this.confirmed.set(id, { record: next, log: log || undefined });
    }, () => {
      this.failed = true;
      throw new SafeError('JOURNAL_UNAVAILABLE');
    }).finally(() => { this.progressWrites.delete(id); });
    this.progressWrites.set(id, save);
    return save;
  }

  async finish(id: string, outcome: JournalOutcome): Promise<OperationRecord> {
    const current = this.records.get(id);
    // Uncertainty must block new writes even while the snapshot waits its turn.
    // A failed save leaves this guard in place and disables all new writes.
    if (outcome.state === 'unknown_outcome' && current?.state === 'pending') this.unpersistedUnknown.set(id, current.sourceId);
    const progress = this.progressWrites.get(id);
    if (progress) await progress;
    return this.change(draft => {
      const record = draft.get(id);
      if (!record) throw new SafeError('OPERATION_NOT_FOUND');
      if (['success', 'failed', 'not_started'].includes(record.state)) return record;
      // A late database acknowledgement can refine an in-process unknown, never trigger replay.
      const { code: _code, directAffected: _count, effect: _effect, version: _version, ...header } = record;
      const finished = { ...header, ...outcome };
      draft.set(id, finished); return finished;
    }).then(record => {
      this.unpersistedUnknown.delete(id);
      return record;
    });
  }

  private async persist(records: ReadonlyMap<string, OperationRecord>): Promise<void> {
    const entries = [];
    const afterIndex: OperationRecord[] = [];
    for (const [id, record] of records) {
      if (extended(record) && record !== this.records.get(id)) {
        // Publish the downgrade guard first. Only a durable pending detail
        // permits dispatch. A crash before that leaves the prepared detail
        // authoritative, even if the index already says pending.
        // A v2-only preview has no index entry to distinguish an orphan.
        // Publish its detail only after the index and cleanup have succeeded.
        if (record.state === 'pending' || (record.state === 'prepared' && modernTool(record))) afterIndex.push(record);
        else await this.persistProgress(record);
      }
      const legacy = summary(record);
      if (legacy) entries.push(legacy);
    }
    const encoded = JSON.stringify({ version: 1, instance: this.instance, records: entries });
    if (Buffer.byteLength(encoded) > 4 * 1024 * 1024) throw new Error();
    await this.save('operations.json', encoded);
    for (const [id, record] of this.records) {
      if (extended(record) && !records.has(id)) await unlink(path.join(this.options.directory, detailName(id)));
    }
    for (const record of afterIndex) {
      try { await this.persistProgress(record); }
      catch (error) {
        // Directory sync can fail after the rename. Only a brand-new preview
        // is safe to remove: pending must survive any ambiguous failure.
        if (record.state === 'prepared' && !this.records.has(record.operationId)) {
          await unlink(path.join(this.options.directory, detailName(record.operationId))).catch(() => {});
        }
        throw error;
      }
    }
  }

  private encodeDetail(record: OperationRecord) {
    return JSON.stringify({ version: 2, instance: this.instance, record });
  }

  private persistProgress(record: OperationRecord) {
    return this.save(detailName(record.operationId), this.encodeDetail(record));
  }

  private async appendProgress(record: OperationRecord, completed: number, affected: number) {
    const previous = this.confirmed.get(record.operationId)?.log ?? this.encodeDetail(record);
    const line = '\n' + checkpoint(previous, completed, affected);
    const file = await open(path.join(this.options.directory, detailName(record.operationId)),
      constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (await readText(file, logLimit, true) !== previous) throw new Error();
      // The pending file and its directory entry were already synced. No rename
      // occurs here. Never release the next item before this fsync completes.
      await file.writeFile(line);
      await file.sync();
      return previous + line;
    } finally { await file.close(); }
  }

  private async save(filename: string, encoded: string): Promise<void> {
    const temporary = path.join(this.options.directory, 'snapshot-' + randomUUID() + '.tmp');
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { await file.writeFile(encoded); await file.sync(); } finally { await file.close(); }
      await rename(temporary, path.join(this.options.directory, filename));
      const dir = await open(this.options.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await dir.sync(); } finally { await dir.close(); }
    } finally { await unlink(temporary).catch(() => {}); }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled(this.progressWrites.values());
    await this.tail;
    await this.lock.close();
    await unlink(path.join(this.options.directory, 'writer.lock'));
  }
}
