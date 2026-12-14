import type { SourceConfig } from '../config/v2.js';
import { SafeError } from './errors.js';
import { ListRow } from './pagination.js';

export const mysqlIdentifierPattern = /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_$]{1,128}$/;
const mysqlDatabaseCharacters = '[A-Za-z0-9_$-]{1,128}';
export const mysqlDatabaseDiscoveryPattern = '^' + mysqlDatabaseCharacters + '$';
export const mysqlDatabasePattern = new RegExp('^(?!(?:__proto__|constructor|prototype)$)' + mysqlDatabaseCharacters + '$');
// Oracle Net uses NETWORK_NAME (up to 512 characters), including dot-separated service domains.
export const oracleServiceNamePattern = /^(?=.{1,512}$)(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/;
export const mongoDatabasePattern = /^[A-Za-z0-9_-]{1,64}$/;
// Source configuration and tools use exact, quoted identifiers within PostgreSQL's 63-byte limit.
export const postgresIdentifierPattern = /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
export const postgresSchemaPattern = /^(?!pg_|information_schema$)(?!(?:__proto__|constructor|prototype)$)[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
export type Database = string | number;

export function databaseKey(value: Database): Database {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

export function databaseExcluded(source: SourceConfig, database: Database): boolean {
  const key = databaseKey(database);
  return source.excludeDatabases?.some(value => databaseKey(value) === key) ?? false;
}

type RedisSource = Extract<SourceConfig, { engine: 'redis' }>;
export const maxRedisDatabaseIndex = 15;

export function redisDatabases(source: RedisSource): number[] {
  const databases = source.databaseScope === 'visible'
    ? source.databases ?? Array.from({ length: maxRedisDatabaseIndex + 1 }, (_, index) => index) : [];
  return [...new Set([source.database, ...databases])].filter(database => !databaseExcluded(source, database)).sort((a, b) => a - b);
}

export function resolveDatabase(source: SourceConfig, requested: unknown, path = '$.database'): Database {
  if (requested === undefined || requested === source.database) return source.database;
  if (source.databaseScope !== 'visible') {
    throw new SafeError('INVALID_ARGUMENT', { reason: 'database_selection_disabled', path });
  }
  if (source.engine === 'redis') {
    if (typeof requested !== 'number' || !redisDatabases(source).includes(requested)) throw databaseDenied(path);
  } else if (typeof requested !== 'string' || databaseExcluded(source, requested)) throw databaseDenied(path);
  return requested;
}

export function databaseDenied(path = '$.database'): SafeError {
  return new SafeError('SCOPE_DENIED', { reason: 'database_denied', path });
}

export function* databasePage<T extends Database>(databases: readonly T[], offset: number, limit: number): Iterable<ListRow> {
  for (let index = offset; index < Math.min(databases.length, offset + limit + 1); index++) {
    yield new ListRow({ database: databases[index] }, index + 1);
  }
}
