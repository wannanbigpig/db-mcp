// The package also builds against @types/node 20. Only the SQLite child needs
// node:sqlite (Node 22.16+), so keep the native surface local to this adapter.
import { createRequire } from 'node:module';
import { SafeError } from '../errors.js';

export type SqliteRow = Record<string, string | number | bigint | Uint8Array | null>;
interface Statement {
  get(...params: unknown[]): SqliteRow | undefined;
  iterate(...params: unknown[]): Iterable<SqliteRow>;
  all(...params: unknown[]): SqliteRow[];
  run(...params: unknown[]): { changes: number };
  setReadBigInts(enabled: boolean): void;
  columns(): { name: string }[];
}
export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

export function openSqlite(filename: string, readOnly: boolean): SqliteDatabase {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  return new DatabaseSync(filename, { readOnly, allowExtension: false, enableDoubleQuotedStringLiterals: false,
    enableForeignKeyConstraints: true });
}

export function bind(value: unknown) {
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && Buffer.from(value).toString('utf8') === value) return value;
  if (typeof value === 'number' || value === null) return value;
  throw new SafeError('INVALID_ARGUMENT');
}

export type Column = { name: string; type: string; notnull: number; pk: number; hidden: number };
// node:sqlite can truncate TEXT containing NUL. Return the storage class and
// full text bytes, preserving the distinction between TEXT and BLOB.
export function storedColumns(names: string[]): string {
  return names.map((name, i) => 'typeof(' + name + ') AS t' + i + ', CASE typeof(' + name +
    ") WHEN 'text' THEN CAST(" + name + ' AS BLOB) ELSE ' + name + ' END AS v' + i).join(',');
}

export function columns(db: SqliteDatabase, table: string): Column[] {
  return db.prepare("SELECT name, type, [notnull], pk, hidden FROM pragma_table_xinfo(?, 'main') ORDER BY cid").all(table) as Column[];
}

export function rowidKey(db: SqliteDatabase, table: string, fields: Column[]): string | undefined {
  // An INTEGER PRIMARY KEY alias has no separate primary index. Ordinary
  // SQLite primary keys (including INTEGER PRIMARY KEY DESC) can accept NULL.
  const pk = fields.filter(column => column.pk);
  if (pk.length !== 1 || pk[0].type.toUpperCase() !== 'INTEGER' ||
      db.prepare("SELECT 1 FROM pragma_index_list(?, 'main') WHERE origin = 'pk'").get(table)) return;
  return pk[0].name;
}
