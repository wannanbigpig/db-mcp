import type { SourceConfig } from '../config/v2.js';
import { authorizeElasticWrite, type ElasticWritePlan } from './elasticsearch-policy.js';
import { SafeError } from './errors.js';
import { mongoCollectionPattern, mysqlIdentifierPattern, sourceAllows } from './tool-catalog.js';
import { databaseKey, postgresIdentifierPattern, resolveDatabase } from './database-scope.js';

type WriteTarget = { tool: string; sourceId: string; target: string };
type VersionedWritePlan<E extends 'mysql' | 'mariadb' | 'sqlite' | 'mongodb' | 'postgres' | 'oracle'> = WriteTarget & {
  engine: E; database?: string; key: Record<string, unknown>; versionColumn: string;
} & (
  | { action: 'insert'; values: Record<string, unknown>; expectedVersion?: never }
  | { action: 'update'; values: Record<string, unknown>; expectedVersion: number }
  | { action: 'delete'; values?: never; expectedVersion: number }
);
export type MysqlWritePlan = VersionedWritePlan<'mysql'> | VersionedWritePlan<'mariadb'>;
export type SqliteWritePlan = VersionedWritePlan<'sqlite'>;
export type MongoWritePlan = VersionedWritePlan<'mongodb'>;
export const mongoInitialVersion = 0;
export const mongoVersionIncrement = 1;
export type RedisTtl = { mode: 'keep' } | { mode: 'clear' } | { mode: 'expire'; seconds: number };
export type RedisExpectedTtl = { mode: 'persistent' } | { mode: 'expiring'; minMs: number; maxMs: number };
export type RedisWritePlan = WriteTarget & { engine: 'redis'; database?: number } & (
  | { action: 'create'; value: string; ttl: Exclude<RedisTtl, { mode: 'keep' }>; expectedValue?: never; expectedTtl?: never }
  | { action: 'replace'; value: string; ttl: RedisTtl; expectedValue: string; expectedTtl: RedisExpectedTtl }
  | { action: 'delete'; value?: never; ttl?: never; expectedValue: string; expectedTtl: RedisExpectedTtl }
);
export type SchemaWritePlan = VersionedWritePlan<'postgres' | 'oracle'> & { schema: string };
export type ClickHouseWritePlan = WriteTarget & { engine: 'clickhouse'; database: string; schema: string;
  action: 'insert'; values: Record<string, unknown> };
export type WritePlan = SchemaWritePlan | ClickHouseWritePlan | MysqlWritePlan | SqliteWritePlan | MongoWritePlan | RedisWritePlan | ElasticWritePlan;
export type WriteOutcome = { state: 'not_started' | 'success' | 'failed' | 'unknown_outcome';
  code?: string; directAffected?: number; effect?: 'inserted' | 'updated' | 'deleted' | 'no_change'; version?: number };
export type MysqlStatement = { sql: string; params: unknown[] };
export type WritePreview = { fingerprint: string; condition: 'match' | 'missing' | 'conflict'; mysqlStatement?: MysqlStatement };
// Refresh permissions after asynchronous driver setup. Keep sent() synchronous
// with the first mutating command so cancellation has a precise boundary.
export interface WriteHooks { beforeSend?(): Promise<void>; sent(): void }
export interface WriteAdapter {
  beginBatch?(signal: AbortSignal): () => Promise<void>;
  preview(plan: WritePlan, signal: AbortSignal): Promise<WritePreview>;
  write(plan: WritePlan, fingerprint: string, signal: AbortSignal, hooks: WriteHooks): Promise<WriteOutcome>;
}

export function authorizeWrite(source: SourceConfig, tool: string, input: Record<string, unknown>): WritePlan {
  if (!source.writes || !sourceAllows(source, tool)) throw new SafeError('SCOPE_DENIED');
  const database = resolveDatabase(source, input.database);
  const action = input.action as WritePlan['action'];
  const permission = action === 'create' ? 'insert' : action === 'replace' ? 'update' : action;
  if (!source.writes.actions.some(item => item === permission)) throw new SafeError('SCOPE_DENIED');
  if (source.engine === 'elasticsearch') return authorizeElasticWrite(source, tool, input);
  if (source.engine === 'postgres' || source.engine === 'oracle' || source.engine === 'clickhouse') {
    const schema = input.schema ?? source.access.schemas[0];
    const table = input.table;
    if (typeof schema !== 'string' || typeof table !== 'string' || !postgresIdentifierPattern.test(schema) ||
        !postgresIdentifierPattern.test(table)) throw new SafeError('INVALID_ARGUMENT');
    const scope = schema + '.' + table;
    if (!source.writes.tables.includes(scope)) throw new SafeError('SCOPE_DENIED');
    const columns = source.access.columns[scope];
    const values = input.values as Record<string, unknown> | undefined;
    const fields = Object.keys(values ?? {});
    const allowed = (name: string) => postgresIdentifierPattern.test(name) && (!columns || columns.includes(name));
    if (fields.some(name => !allowed(name))) throw new SafeError('SCOPE_DENIED');
    if (action === 'delete' ? values !== undefined : !fields.length || fields.length > 32) throw new SafeError('INVALID_ARGUMENT');
    const identity = { tool, sourceId: source.id, database: source.database, schema, target: table };
    if (source.engine === 'clickhouse') {
      if (action !== 'insert' || !values) throw new SafeError('SCOPE_DENIED');
      return { ...identity, engine: source.engine, action, values };
    }
    const key = input.key as Record<string, unknown>;
    const keys = Object.keys(key ?? {});
    const { versionColumn } = source.writes;
    if (!allowed(versionColumn) || fields.includes(versionColumn) || !keys.length || keys.length > 8 ||
        keys.some(name => !allowed(name) || key[name] == null || name === versionColumn || fields.includes(name))) {
      throw new SafeError('SCOPE_DENIED');
    }
    const base = { ...identity, engine: source.engine, key, versionColumn };
    const expectedVersion = input.expectedVersion;
    if (action === 'insert' && expectedVersion === undefined && values) return { ...base, action, values };
    if (typeof expectedVersion === 'number' && Number.isSafeInteger(expectedVersion) && expectedVersion >= 0) {
      if (action === 'delete') return { ...base, action, expectedVersion };
      if (action === 'update' && values) return { ...base, action, values, expectedVersion };
    }
    throw new SafeError('INVALID_ARGUMENT');
  }
  if (source.engine !== 'sqlite' && source.writes.excludeDatabases?.some(entry => databaseKey(entry) === databaseKey(database))) {
    throw new SafeError('SCOPE_DENIED');
  }
  if (source.engine === 'redis') {
    const key = input.key as string, writes = source.writes;
    if (typeof key !== 'string' || !['create', 'replace', 'delete'].includes(action) ||
        Buffer.from(key).toString('utf8') !== key || writes.excludeKeyPrefixes?.some(prefix => key.startsWith(prefix)) ||
        (source.access.readScope === 'allowlist' && !source.access.keyPrefixes.some(prefix => key.startsWith(prefix)))) {
      throw new SafeError('SCOPE_DENIED');
    }
    const ttl = input.ttl as RedisTtl | undefined;
    if ((action === 'delete' && (input.value !== undefined || ttl !== undefined)) ||
        (action !== 'delete' && typeof input.value !== 'string') ||
        (action === 'create' && (input.expectedValue !== undefined || input.expectedTtl !== undefined))) throw new SafeError('INVALID_ARGUMENT');
    const expectation = input.expectedTtl as RedisExpectedTtl | undefined;
    if (expectation?.mode === 'expiring' && expectation.minMs > expectation.maxMs) throw new SafeError('INVALID_ARGUMENT');
    if (action !== 'delete' && (!ttl || (action === 'create' && ttl.mode === 'keep') ||
        (ttl.mode === 'expire' && (!ttl.seconds || ttl.seconds > writes.maxTtlSeconds)))) throw new SafeError('INVALID_ARGUMENT');
    if (action !== 'create' && (typeof input.expectedValue !== 'string' || !input.expectedTtl)) throw new SafeError('INVALID_ARGUMENT');
    for (const value of [input.value, input.expectedValue]) if (typeof value === 'string' && Buffer.byteLength(value) > Math.min(4096, source.budgets.maxItemBytes)) throw new SafeError('BUDGET_EXCEEDED');
    const target = { engine: 'redis' as const, tool, sourceId: source.id, database: database as number, target: key };
    if (action === 'create' && typeof input.value === 'string' && ttl && ttl.mode !== 'keep') {
      return { ...target, action, value: input.value, ttl };
    }
    if (typeof input.expectedValue !== 'string' || !expectation) throw new SafeError('INVALID_ARGUMENT');
    if (action === 'delete') return { ...target, action, expectedValue: input.expectedValue, expectedTtl: expectation };
    if (action === 'replace' && typeof input.value === 'string' && ttl) {
      return { ...target, action, value: input.value, ttl, expectedValue: input.expectedValue, expectedTtl: expectation };
    }
    throw new SafeError('INVALID_ARGUMENT');
  }
  const target = input[source.engine === 'mongodb' ? 'collection' : 'table'];
  const pattern = source.engine === 'mongodb' ? mongoCollectionPattern : mysqlIdentifierPattern;
  const versionColumn = source.writes.versionColumn;
  if (typeof target !== 'string' || !pattern.test(target) || !['insert', 'update', 'delete'].includes(action) ||
      Object.entries(source.writes.excludeTables ?? {}).some(([db, tables]) => databaseKey(db) === databaseKey(database) &&
        tables?.some(table => table.toLowerCase() === target.toLowerCase()))) throw new SafeError('SCOPE_DENIED');
  const key = input.key as Record<string, unknown>;
  const keys = Object.keys(key ?? {});
  if (!keys.length || keys.length > 8 || keys.some(name => !mysqlIdentifierPattern.test(name) || name === versionColumn || key[name] == null) ||
      (source.engine === 'mongodb' && (keys.length !== 1 || keys[0] !== '_id'))) throw new SafeError('INVALID_ARGUMENT');
  const values = input.values as Record<string, unknown> | undefined;
  const fields = Object.keys(values ?? {});
  // A lossy conversion would bind different text from the approved row or key.
  if ((source.engine === 'mariadb' || source.engine === 'sqlite') &&
      [...Object.values(key), ...Object.values(values ?? {})].some(value =>
        typeof value === 'string' && Buffer.from(value).toString('utf8') !== value)) {
    throw new SafeError('INVALID_ARGUMENT');
  }
  if (action === 'delete' ? values !== undefined : !fields.length || fields.length > 32) throw new SafeError('INVALID_ARGUMENT');
  if (fields.some(name => !mysqlIdentifierPattern.test(name) || name === versionColumn || keys.includes(name) ||
      (source.engine === 'mongodb' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))) throw new SafeError('SCOPE_DENIED');
  if (source.access.readScope === 'allowlist') {
    const targets = source.engine === 'mongodb' ? source.access.collections : source.access.tables;
    const readable = source.engine === 'mongodb' ? source.access.fields : source.access.columns;
    if (!targets.includes(target)) throw new SafeError('SCOPE_DENIED');
    if (Object.hasOwn(readable, target)) {
      const allowed = readable[target];
      if ([...keys, versionColumn, ...fields].some(name => !allowed.includes(name))) throw new SafeError('SCOPE_DENIED');
    } else if (source.engine === 'mongodb') throw new SafeError('SCOPE_DENIED');
  }
  if (action !== 'insert' && (!Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 0)) throw new SafeError('INVALID_ARGUMENT');
  if (action === 'insert' && input.expectedVersion !== undefined) throw new SafeError('INVALID_ARGUMENT');
  const identity = { tool, sourceId: source.id, database: database as string, target, key, versionColumn };
  const changes = action === 'insert' && values ? { action, values } :
    action === 'update' && values ? { action, values, expectedVersion: input.expectedVersion as number } :
    action === 'delete' ? { action, expectedVersion: input.expectedVersion as number } : undefined;
  if (!changes) throw new SafeError('INVALID_ARGUMENT');
  return { ...identity, ...changes, engine: source.engine };
}
