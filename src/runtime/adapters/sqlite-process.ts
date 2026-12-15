import { lstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SafeError } from '../errors.js';
import type { SqliteRequest, SqliteResponse } from './sqlite.js';
import { openSqlite } from './sqlite-driver.js';
import { sqliteRead } from './sqlite-read.js';
import { sqliteTransaction } from './sqlite-write.js';

function identity(filename: string): string {
  const info = lstatSync(filename, { bigint: true });
  if (!info.isFile()) throw new SafeError('SOURCE_UNAVAILABLE');
  return info.dev + ':' + info.ino;
}

async function execute({ source, identity: expected, task }: SqliteRequest): Promise<SqliteResponse> {
  const current = identity(source.filename);
  if (expected && expected !== current) throw new SafeError('SCHEMA_CHANGED', { reason: 'sqlite_file_changed' });
  const writing = task.kind === 'write';
  // Never create an absent database. Escape the configured path as a file URL
  // before adding the SQLite open mode, including filenames containing '?'.
  const url = pathToFileURL(source.filename);
  url.searchParams.set('mode', writing ? 'rw' : 'ro');
  const db = openSqlite(url.href, !writing);
  try {
    if (current !== identity(source.filename)) throw new SafeError('SCHEMA_CHANGED', { reason: 'sqlite_file_changed' });
    const timeout = task.kind === 'connect' ? source.budgets.connectTimeoutMs : source.budgets.queryTimeoutMs;
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA hard_heap_limit=67108864; ' +
      'PRAGMA busy_timeout=' + timeout);
    if (!writing) db.exec('PRAGMA query_only=ON');
    if (task.kind === 'connect' || (task.kind === 'read' && task.plan.tool === 'ping')) {
      const probe = db.prepare('SELECT name FROM main.sqlite_schema LIMIT 1');
      if (typeof probe.columns !== 'function') throw new SafeError('INVALID_CONFIG');
      probe.get();
      if (task.kind === 'read') return { kind: 'rows', rows: [{ ok: true }] };
      return { kind: 'connected', identity: current };
    }
    if (task.kind === 'read') {
      db.exec('BEGIN');
      try { return { kind: 'rows', ...sqliteRead(db, source, task.plan) }; }
      catch (error) {
        if (error instanceof SafeError) throw error;
        throw new SafeError('SOURCE_UNAVAILABLE', { reason: 'query_rejected' });
      }
    }
    return await sqliteTransaction(db, source, task, async () => {
      const permit = new Promise<void>((resolve, reject) => process.once('message', command => {
        if (command === 'execute') resolve();
        else reject(new SafeError('REQUEST_CANCELLED'));
      }));
      process.send!({ kind: 'ready' } satisfies SqliteResponse);
      await permit;
    });
  } finally { db.close(); }
}

async function receive(request: SqliteRequest | 'finish') {
  if (request === 'finish') { process.disconnect(); return; }
  let result: SqliteResponse;
  try { result = await execute(request); }
  catch (error) {
    const safe = error instanceof SafeError ? error : new SafeError('SOURCE_UNAVAILABLE');
    result = { kind: 'error', code: safe.code, details: safe.details };
  }
  // execute() closed the file and transaction. Re-arm only now so a DML
  // admission message can never be mistaken for the next task.
  if (request.batch) process.once('message', receive);
  process.send!(result);
  if (!request.batch) process.disconnect();
}
process.once('message', receive);
