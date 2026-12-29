import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { SafeError } from '../runtime/errors.js';
import { maskingSchema } from '../runtime/masking.js';
import { definitions, toolSupportsEngine } from '../runtime/tool-catalog.js';
import { elasticFieldPattern, elasticIndexPattern } from '../runtime/elasticsearch-policy.js';
import { databaseExcluded, databaseKey, maxRedisDatabaseIndex, mongoDatabasePattern, mysqlDatabasePattern, oracleServiceNamePattern,
  postgresIdentifierPattern, postgresSchemaPattern, redisDatabases } from '../runtime/database-scope.js';

const identifier = z.string().regex(/^[A-Za-z0-9_$]+$/).max(128)
  .refine(value => !['__proto__', 'constructor', 'prototype'].includes(value));
const field = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/).max(128)
  .refine(value => !value.split('.').some(part => ['__proto__', 'constructor', 'prototype'].includes(part)));
const absolutePath = z.string().max(4096).refine(path.isAbsolute);
export const secretRef = z.string().max(4096).refine(value =>
  /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(value) || (value.startsWith('file:') && path.isAbsolute(value.slice(5))));
const inlineSecret = z.string().min(1).max(65536).refine(value =>
  !value.includes('\0') && Buffer.byteLength(value) <= 65536 && Buffer.from(value).toString('utf8') === value)
  .meta({ writeOnly: true });
const databasePassword = { password: inlineSecret.optional(), passwordRef: secretRef.optional() };
const integer = (max: number, fallback: number, min = 1) => z.number().int().min(min).max(max).default(fallback);
const sshHost = z.string().min(1).max(253).refine(value => isIP(value) !== 0 ||
  /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value));
const sshPassword = z.object({ method: z.literal('password'), passwordRef: secretRef }).strict();
const localSsh = z.object({
  host: sshHost,
  passwordRef: secretRef.optional(),
}).strict();
const pinnedSsh = z.object({
  host: sshHost,
  port: integer(65535, 22), username: z.string().min(1).max(128).regex(/^[^\x00-\x20\x7f]+$/),
  hostKeySha256: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/).refine(value =>
    Buffer.from(value.slice(7), 'base64').toString('base64').replace(/=+$/, '') === value.slice(7)),
  auth: z.discriminatedUnion('method', [
    sshPassword,
    z.object({ method: z.literal('private_key'), privateKeyRef: secretRef, passphraseRef: secretRef.optional() }).strict(),
  ]),
}).strict();
const ssh = z.union([localSsh, pinnedSsh]);
const verifiedTls = z.object({
  mode: z.literal('verify_identity'), caFile: absolutePath.optional(),
  certFile: absolutePath.optional().describe('PEM client certificate chain, leaf first. Supply keyRef with certFile.'),
  keyRef: secretRef.optional().describe('Client private key PEM via env:NAME or file:/absolute/path.'),
  passphraseRef: secretRef.optional().describe('Optional passphrase reference for an encrypted client key.'),
}).strict();
const tls = z.discriminatedUnion('mode', [
  verifiedTls,
  z.object({ mode: z.literal('disabled') }).strict(),
]);
// Node timers overflow above 2^31 - 1 ms. Zero disables only idle retirement.
const idleTimeoutMs = z.number().int().min(0).max(2_147_483_647)
  .describe('Close idle database connections and SSH tunnels after this many milliseconds. Zero disables the idle timer.');
const budgets = z.object({
  maxRows: integer(1000, 200), maxResponseBytes: integer(1024 * 1024, 65536, 1024),
  maxItemBytes: integer(256 * 1024, 16384, 256), maxRequestBytes: integer(256 * 1024, 32768, 1024),
  maxConcurrent: integer(16, 2), maxQueued: integer(100, 20), maxConnections: integer(8, 2),
  idleTimeoutMs: idleTimeoutMs.optional(), connectTimeoutMs: integer(30000, 10000), queueTimeoutMs: integer(10000, 2000),
  queryTimeoutMs: integer(30000, 5000), maxScanPages: integer(1000, 50),
}).strict().prefault({});
const tools = z.array(z.string().max(64)).max(32).optional();
// Scope inference runs before parsing so the input schema remains useful to editors.
function readAccess<T extends z.ZodRawShape>(shape: T) {
  return z.object({ ...shape, readScope: z.enum(['database', 'allowlist']).default('database') }).strict();
}
export function defaultRelationalSchema(engine: 'postgres' | CatalogEngine, database: string, username: string): string {
  if (engine === 'postgres') return 'public';
  return engine === 'clickhouse' ? database : username.toUpperCase();
}
function normalizeReadScopes(input: unknown): unknown {
  if (!input || typeof input !== 'object' || !Array.isArray((input as { sources?: unknown }).sources)) return input;
  const value = input as { sources: unknown[] };
  return { ...value, sources: value.sources.map(source => {
    if (!source || typeof source !== 'object') return source;
    let item = source as { engine?: unknown; access?: unknown };
    if (isCatalogEngine(item.engine)) {
      const { username, database } = source as { username?: string; database?: string };
      const schema = defaultRelationalSchema(item.engine, typeof database === 'string' ? database : '',
        typeof username === 'string' ? username : '');
      if (item.access === undefined || (item.access && typeof item.access === 'object' && !Array.isArray(item.access))) {
        item = { ...item, access: { schemas: [schema], ...item.access } };
      }
    }
    if (!item.access || typeof item.access !== 'object' || Array.isArray(item.access)) return source;
    const access = item.access as Record<string, unknown>;
    const rangeFields = item.engine === 'elasticsearch' ? ['indices', 'fields'] :
      item.engine === 'mongodb' ? ['collections', 'fields'] : item.engine === 'redis' ? ['keyPrefixes'] : ['tables', 'columns'];
    return { ...item, access: { ...access, readScope: access.readScope === undefined ?
      rangeFields.some(field => Object.hasOwn(access, field)) ? 'allowlist' : 'database' : access.readScope } };
  }) };
}
const writeActions = z.array(z.enum(['insert', 'update', 'delete'])).min(1).max(3)
  .refine(actions => new Set(actions).size === actions.length);
const writeMode = { actions: writeActions, approvalMode: z.enum(['require_approval', 'full_access']).default('require_approval')
  .describe('Whether every write requires user approval. Defaults to require_approval.') };
const versionedWrites = { ...writeMode, versionColumn: identifier.default('version') };
const keyPrefix = z.string().min(1).max(128)
  .refine(v => !/[\x00-\x1f*?\[\]\\]/.test(v) && Buffer.from(v).toString('utf8') === v);
const journal = z.object({ directory: absolutePath, maxOperations: integer(10000, 1000),
  retentionDays: integer(90, 7), previewTtlMs: integer(300000, 60000, 1000), maxPrepared: integer(100, 20) }).strict();
const readOptions = {
  masking: maskingSchema.optional(),
  healthCheckIntervalMs: z.number().int().min(0).max(2_147_483_647).optional(),
  schemaCache: z.object({
    ttlMs: integer(3_600_000, 60_000), maxEntries: integer(1024, 64),
    maxBytes: integer(16 * 1024 * 1024, 2 * 1024 * 1024, 1024),
  }).strict().optional(),
};
const base = {
  ...readOptions,
  id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
  required: z.boolean().optional().meta({ deprecated: true }), purpose: z.string().max(200).default(''),
  tls, budgets, ssh: ssh.optional(), databaseScope: z.enum(['default', 'visible']).optional(),
};
const redisDatabase = z.number().int().min(0).max(maxRedisDatabaseIndex);
const mongoDatabase = z.string().regex(mongoDatabasePattern);
const mysqlDatabase = z.string().regex(mysqlDatabasePattern);
const mongoCollection = z.string().regex(/^[A-Za-z0-9_.-]+$/).max(128);
const mysql = z.object({
  ...base, engine: z.literal('mysql'), host: z.string().min(1).max(253), port: integer(65535, 3306),
  database: z.string().regex(mysqlDatabasePattern), username: z.string().min(1).max(128).refine(v => v.toLowerCase() !== 'root'), ...databasePassword,
  excludeDatabases: z.array(z.string().regex(mysqlDatabasePattern)).max(128).optional(),
  writes: z.object({ ...versionedWrites, metadataGuard: identifier.default('mcp_write_metadata'),
    excludeDatabases: z.array(mysqlDatabase).max(128).optional(),
    excludeTables: z.record(mysqlDatabase, z.array(identifier).max(128)).optional() }).strict().optional(),
  access: readAccess({ tables: z.array(identifier).max(128).default([]),
    columns: z.record(z.string(), z.array(identifier).min(1).max(128)).default({}),
    rawSql: z.boolean().default(false).describe('Enable read-only SQL without confirmation on a dedicated reader.'), allowedTools: tools }).prefault({}),
}).strict();
const mariadb = mysql.extend({ engine: z.literal('mariadb') });
const fixedDatabase = {
  databaseScope: z.literal('default').default('default'), excludeDatabases: z.never().optional(),
};
const sqlite = z.object({
  ...readOptions,
  id: base.id, required: base.required, purpose: base.purpose, budgets, ...fixedDatabase,
  engine: z.literal('sqlite'), filename: absolutePath.refine(value => !value.includes('\0')),
  database: z.literal('main').default('main'), ssh: z.never().optional(),
  access: mysql.shape.access,
  writes: z.object({ ...versionedWrites,
    excludeTables: z.object({ main: z.array(identifier).max(128).optional() }).strict().optional(),
  }).strict().optional(),
}).strict();
const rawQuery = z.boolean().optional().describe('Enable native reads without confirmation on a dedicated database-scope reader.');
const elasticIndex = z.string().regex(elasticIndexPattern);
const elasticsearch = z.object({
  ...base, ...fixedDatabase, engine: z.literal('elasticsearch'), host: sshHost, port: integer(65535, 9200),
  database: z.literal('default').default('default'),
  username: z.string().min(1).max(128).regex(/^[^:\x00-\x1f\x7f]+$/), ...databasePassword,
  access: readAccess({ rawQuery, indices: z.array(elasticIndex).max(128).default([]),
    fields: z.record(elasticIndex, z.array(z.string().regex(elasticFieldPattern)).min(1).max(128)).default({}), allowedTools: tools }).prefault({}),
  writes: z.object({ ...writeMode, excludeIndices: z.array(elasticIndex).max(128).optional() }).strict().optional(),
}).strict();
const postgresIdentifier = z.string().regex(postgresIdentifierPattern);
const qualifiedTable = z.string().refine(value => {
  const parts = value.split('.');
  return parts.length === 2 && parts.every(part => postgresIdentifierPattern.test(part));
});
const writeTables = z.array(qualifiedTable).min(1).max(128).describe('Explicit schema.table write targets.');
const scopedWrites = { ...writeMode, tables: writeTables };
const postgres = z.object({
  ...base, engine: z.literal('postgres'), host: z.string().min(1).max(253), port: integer(65535, 5432),
  database: z.string().regex(mysqlDatabasePattern).max(63), databaseScope: z.literal('default').default('default'),
  username: z.string().min(1).max(63), ...databasePassword,
  writes: z.object({ ...scopedWrites, versionColumn: postgresIdentifier.default('version') }).strict().optional(), excludeDatabases: z.never().optional(),
  access: readAccess({
    discoverSchemas: z.boolean().optional(),
    schemas: z.array(z.string().regex(postgresSchemaPattern)).min(1).max(128).default(['public']),
    tables: z.array(qualifiedTable).max(128).default([]),
    columns: z.record(qualifiedTable, z.array(postgresIdentifier).min(1).max(128)).default({}),
    rawSql: z.boolean().default(false), allowedTools: tools,
  }).prefault({}),
}).strict();
const catalogEngines = ['oracle', 'clickhouse'] as const;
// normalizeReadScopes derives this from the Oracle owner or the ClickHouse database.
const catalogSchemas = z.array(postgresIdentifier).min(1).max(128).default([]);
export type CatalogEngine = typeof catalogEngines[number];
export function isCatalogEngine(value: unknown): value is CatalogEngine {
  return catalogEngines.some(engine => engine === value);
}
function catalogSource<E extends CatalogEngine>(engine: E, port: number) {
  return postgres.extend({
    engine: z.literal(engine), host: sshHost, port: integer(65535, port),
    access: postgres.shape.access.unwrap().extend({ schemas: catalogSchemas,
      discoverSchemas: engine === 'oracle' ? z.boolean().optional() : z.never().optional() }).prefault({}),
  });
}
// Thin compares a map of simple DN components. Reject ambiguous and repeated names.
export const oracleServerCertDN = z.string().max(1024).refine(value => {
  const parts = value.split(',').map(part => part.trim());
  return parts.every(part => /^(CN|OU|O|L|ST|C|DC|emailAddress)=[\p{L}\p{N} ._@*-]+$/u.test(part)) &&
    parts.some(part => part.startsWith('CN=')) && new Set(parts.map(part => part.split('=')[0])).size === parts.length;
});
const oracle = catalogSource('oracle', 1521).extend({
  writes: z.object({ ...scopedWrites, versionColumn: postgresIdentifier.default('VERSION') }).strict().optional(),
  sslServerCertDN: oracleServerCertDN.optional(),
  database: z.string().regex(oracleServiceNamePattern).describe('Oracle Net SERVICE_NAME, for example sales.us.example.com.'),
});
const clickhouse = catalogSource('clickhouse', 8123).extend({ database: postgresIdentifier,
  writes: z.object({ ...scopedWrites, actions: z.array(z.literal('insert')).length(1) }).strict().optional(),
});
const redis = z.object({
  ...base, schemaCache: z.never().optional(),
  engine: z.literal('redis'), host: z.string().min(1).max(253), port: integer(65535, 6379),
  username: z.string().min(1).max(128).default('default'), ...databasePassword,
  database: redisDatabase.default(0), databases: z.array(redisDatabase).max(16).optional(),
  excludeDatabases: z.array(redisDatabase).max(16).optional(),
  writes: z.object({ ...writeMode, excludeDatabases: z.array(redisDatabase).max(16).optional(),
    excludeKeyPrefixes: z.array(keyPrefix).max(128).optional(), maxTtlSeconds: integer(604800, 86400) }).strict().optional(),
  access: readAccess({ rawQuery, keyPrefixes: z.array(keyPrefix).max(16).default([]),
    allowKeyspaceScan: z.boolean().default(false), allowedTools: tools }).prefault({}),
}).strict();
const mongodb = z.object({
  ...base, engine: z.literal('mongodb'), database: mongoDatabase,
  excludeDatabases: z.array(mongoDatabase).max(128).optional(),
  connectionString: inlineSecret.optional(), connectionStringRef: secretRef.optional(), requireIndexedReads: z.boolean().default(false),
  writes: z.object({ ...versionedWrites, excludeDatabases: z.array(mongoDatabase).max(128).optional(),
    excludeTables: z.record(mongoDatabase, z.array(mongoCollection).max(128)).optional() }).strict().optional(),
  access: readAccess({ rawQuery, collections: z.array(mongoCollection).max(128).default([]),
    fields: z.record(z.string(), z.array(field).min(1).max(128)).default({}), allowedTools: tools }).prefault({}),
}).strict();
const sourceSchemas = [mysql, postgres, oracle, clickhouse, redis, mongodb, sqlite, mariadb, elasticsearch] as const;
const schema = z.object({
  $schema: z.string().max(4096).optional(), version: z.literal(4),
  instance: z.object({ name: z.string().min(1).max(64),
    environment: z.enum(['production', 'development', 'test']), journal: journal.optional(),
    budgets: z.object({ maxSources: z.number().int().positive().optional().meta({ deprecated: true }), maxConcurrent: integer(32, 4),
      maxQueued: integer(200, 40), maxConnections: integer(32, 8), idleTimeoutMs: idleTimeoutMs.default(600_000),
      maxRequestBytes: integer(1024 * 1024, 65536, 1024) }).strict().prefault({}),
  }).strict(),
  // Deleting the last source leaves a live, empty service that can accept additions.
  sources: z.array(z.discriminatedUnion('engine', sourceSchemas)),
}).strict();
// Runtime keeps only the ID and original position of an unsupported source.
// Do not interpret or retain its driver-specific settings.
const unsupportedEngine = '$unsupported';
const runtimeSchema = schema.extend({ sources: z.array(z.discriminatedUnion('engine', [...sourceSchemas,
  z.object({ id: base.id, engine: z.literal(unsupportedEngine) }).strict(),
])) });

export type UnsupportedSource = Readonly<{ id: string; index: number }>;
export type V2Config = z.infer<typeof schema> & { unsupportedSources?: readonly UnsupportedSource[] };
export type SourceConfig = V2Config['sources'][number];
export type SshConfig = NonNullable<SourceConfig['ssh']>;
export type PinnedSshConfig = z.infer<typeof pinnedSsh>;
export type ReadBudgets = SourceConfig['budgets'];

export function sourceConnectionLimit(source: SourceConfig): number {
  if (source.engine !== 'redis') return source.budgets.maxConnections + (source.engine === 'mongodb' ? 2 : 0);
  return source.writes || redisDatabases(source).length > 1
    ? 1 + Math.min(source.budgets.maxConcurrent, source.budgets.maxConnections) : 1;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

export type ConfigDiagnostic = { path: string; reason: string };
export class ConfigValidationError extends SafeError {
  constructor(public readonly diagnostics: readonly ConfigDiagnostic[]) {
    const unsupported = diagnostics.find(issue => issue.reason === 'UNSUPPORTED_DRIVER');
    super('INVALID_CONFIG', unsupported && { reason: 'unsupported_driver_config', path: unsupported.path });
  }
}
// Never expose arbitrary object keys, Zod messages, input values, or filesystem errors.
const diagnosticFields = new Set(['$schema', 'version', 'instance', 'name', 'transport', 'environment', 'journal',
  'schemaCache', 'maxEntries', 'maxBytes', 'ttlMs', 'healthCheckIntervalMs', 'masking', 'discoverSchemas',
  'directory', 'maxOperations', 'retentionDays', 'previewTtlMs', 'maxPrepared', 'budgets', 'maxSources', 'maxConcurrent',
  'rawQuery', 'sslServerCertDN', 'maxQueued', 'maxConnections', 'maxRows', 'maxResponseBytes', 'maxItemBytes', 'maxRequestBytes', 'connectTimeoutMs',
  'idleTimeoutMs', 'queueTimeoutMs', 'queryTimeoutMs', 'maxScanPages', 'sources', 'id', 'engine', 'required', 'purpose', 'tls', 'mode', 'caFile', 'certFile', 'keyRef',
  'ssh', 'host', 'port', 'username', 'hostKeySha256', 'auth', 'method', 'password', 'passwordRef', 'privateKeyRef', 'passphraseRef',
  'database', 'databaseScope', 'databases', 'excludeDatabases', 'connectionString', 'connectionStringRef', 'requireIndexedReads', 'access', 'readScope', 'schemas', 'tables', 'columns', 'collections', 'fields',
  'keyPrefixes', 'allowKeyspaceScan', 'rawSql', 'allowedTools', 'writes', 'metadataGuard', 'versionColumn', 'writableColumns',
  'actions', 'approvalMode', 'excludeTables', 'excludeKeyPrefixes', 'maxTtlSeconds', 'filename', 'indices', 'excludeIndices']);
function diagnosticPath(parts: PropertyKey[]): string {
  return '$' + parts.map(part => typeof part === 'number' ? '[' + part + ']' : '.' +
    (typeof part === 'string' && diagnosticFields.has(part) ? part : '*')).join('');
}
function invalid(path: string, reason: string): never { throw new ConfigValidationError([{ path, reason }]); }

export function configJsonSchema() {
  return { ...z.toJSONSchema(schema, { io: 'input', override: ({ zodSchema, jsonSchema }) => {
    if (zodSchema === verifiedTls) jsonSchema.dependentRequired = {
      certFile: ['keyRef'], keyRef: ['certFile'], passphraseRef: ['certFile', 'keyRef'],
    };
    if (zodSchema === catalogSchemas) delete jsonSchema.default;
    if (zodSchema === mysql || zodSchema === mariadb || zodSchema === postgres || zodSchema === oracle || zodSchema === clickhouse ||
        zodSchema === redis || zodSchema === elasticsearch) jsonSchema.oneOf = [{ required: ['password'] }, { required: ['passwordRef'] }];
    if (zodSchema === mongodb) jsonSchema.oneOf = [{ required: ['connectionString'] }, { required: ['connectionStringRef'] }];
  } }), title: 'db-mcp v4 configuration',
    description: 'Editor assistance only. Run db-mcp --check for runtime cross-field policies and credential validation. '
      + 'Omitted readScope is inferred from explicit range fields at runtime; no ranges means database scope.' };
}

function configuredSources(input: unknown): unknown[] | undefined {
  if (input && typeof input === 'object' && 'sources' in input && Array.isArray(input.sources)) return input.sources;
}

function unsupportedDriver(input: unknown): input is { engine: string; id?: unknown } {
  return !!input && typeof input === 'object' && 'engine' in input && typeof input.engine === 'string' &&
    !sourceSchemas.some(sourceSchema => sourceSchema.shape.engine.value === input.engine);
}

export function parseV2Config(input: unknown, allowUnsupported = false): V2Config {
  const originalSources = configuredSources(input);
  const normalizedInput = allowUnsupported && originalSources ? { ...(input as object), sources: originalSources.map(source =>
    unsupportedDriver(source) ? { engine: unsupportedEngine, id: source.id } : source) } : input;
  let parsed: z.infer<typeof runtimeSchema>;
  try { parsed = (allowUnsupported ? runtimeSchema : schema).parse(normalizeReadScopes(normalizedInput)); }
  catch (error) {
    if (error instanceof z.ZodError) throw new ConfigValidationError(error.issues.slice(0, 16).map(issue => ({
      path: diagnosticPath(issue.path), reason: issue.path[0] === 'sources' && typeof issue.path[1] === 'number' &&
        issue.path[2] === 'engine' && unsupportedDriver(originalSources?.[issue.path[1]]) ? 'UNSUPPORTED_DRIVER' :
        issue.code === 'unrecognized_keys' ? 'UNKNOWN_FIELD' :
        issue.code === 'invalid_type' ? 'INVALID_TYPE' : issue.code === 'too_big' ? 'TOO_LARGE' :
        issue.code === 'too_small' ? 'TOO_SMALL' : 'INVALID_VALUE',
    })));
    invalid('$', 'INVALID_VALUE');
  }
  const sources: SourceConfig[] = [];
  const sourceIndexes: number[] = [];
  const unsupportedSources: UnsupportedSource[] = [];
  for (const [index, source] of parsed.sources.entries()) {
    if (source.engine === unsupportedEngine) unsupportedSources.push({ id: source.id, index });
    else { sources.push(source); sourceIndexes.push(index); }
  }
  const config: V2Config = { ...parsed, sources, ...(unsupportedSources.length && { unsupportedSources }) };
  if (config.sources.some(source => source.writes)) {
    if (config.instance.environment === 'production') invalid('$.instance.environment', 'PRODUCTION_WRITE_DISABLED');
    if (!config.instance.journal) invalid('$.instance.journal', 'JOURNAL_REQUIRED');
    if (!process.getuid) invalid('$.instance.journal', 'UNSUPPORTED_PLATFORM');
  } else if (config.instance.journal) {
    // Dropping the last writes block must revoke access even if the admin kept
    // the journal settings for a later writer. Never activate a journal by itself.
    const unsupportedWriter = unsupportedSources.some(({ index }) => {
      const source = originalSources?.[index];
      return source && typeof source === 'object' && 'writes' in source &&
        source.writes !== null && typeof source.writes === 'object' && !Array.isArray(source.writes);
    });
    if (!unsupportedWriter && config.instance.environment === 'production') invalid('$.instance.journal', 'READ_ONLY_JOURNAL');
    delete config.instance.journal;
  }
  const global = config.instance.budgets;
  const ids = new Set<string>();
  for (const [index, source] of parsed.sources.entries()) {
    if (ids.has(source.id)) invalid('$.sources[' + index + '].id', 'DUPLICATE_SOURCE_ID');
    ids.add(source.id);
  }
  for (const [index, source] of config.sources.entries()) {
    const location = '$.sources[' + sourceIndexes[index] + ']';
    source.databaseScope ??= 'visible';
    if (databaseExcluded(source, source.database)) invalid(location + '.excludeDatabases', 'DEFAULT_DATABASE_EXCLUDED');
    if (source.excludeDatabases && new Set(source.excludeDatabases.map(databaseKey)).size !== source.excludeDatabases.length) {
      invalid(location + '.excludeDatabases', 'DUPLICATE_DATABASE');
    }
    if (source.engine === 'redis' && source.databases) {
      if (source.databaseScope !== 'visible') invalid(location + '.databases', 'VISIBLE_DATABASE_SCOPE_REQUIRED');
      if (new Set(source.databases).size !== source.databases.length) invalid(location + '.databases', 'DUPLICATE_DATABASE');
    }
    if (source.engine !== 'sqlite') {
      const key = source.engine === 'mongodb' ? 'connectionString' : 'password';
      const credential = source.engine === 'mongodb' ? source.connectionString : source.password;
      const reference = source.engine === 'mongodb' ? source.connectionStringRef : source.passwordRef;
      if (credential !== undefined && reference !== undefined) invalid(location + '.' + key, 'CREDENTIAL_CONFLICT');
      if (credential === undefined && reference === undefined) invalid(location + '.' + key + 'Ref', 'CREDENTIAL_REQUIRED');
    }
    for (const [toolIndex, name] of (source.access.allowedTools ?? []).entries()) {
      const field = location + '.access.allowedTools[' + toolIndex + ']';
      const tool = definitions.find(tool => tool.name === name);
      if (!tool) invalid(field, 'UNKNOWN_TOOL');
      if (tool.name === 'list_databases') {
        if (source.databaseScope !== 'visible') invalid(field, 'VISIBLE_DATABASE_SCOPE_REQUIRED');
        continue;
      }
      if (!tool.engine) invalid(field, 'TOOL_NOT_SOURCE_SCOPED');
      if (!toolSupportsEngine(tool, source.engine)) invalid(field, 'TOOL_ENGINE_MISMATCH');
    }
    const access = source.access;
    if ('rawQuery' in access && access.rawQuery && (access.readScope !== 'database' || source.writes)) {
      invalid(location + '.access.rawQuery', 'RAW_QUERY_REQUIRES_DEDICATED_READER');
    }
    const targets = 'tables' in access ? access.tables : 'indices' in access ? access.indices :
      'collections' in access ? access.collections : access.keyPrefixes;
    if (access.readScope === 'database') {
      const fields = 'columns' in access ? access.columns : 'fields' in access ? access.fields : {};
      if (targets.length || Object.keys(fields).length) invalid(location + '.access.readScope', 'DATABASE_SCOPE_CONFLICT');
    } else if (!targets.length) {
      invalid(location + '.access.readScope', 'EMPTY_ALLOWLIST');
    }
    if (source.engine === 'redis' && source.username === 'default' && source.writes) {
      invalid(location + '.username', 'NAMED_WRITER_REQUIRED');
    }
    if (source.engine === 'mongodb' && source.writes && (source.writes.versionColumn === '_id' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(source.writes.versionColumn))) {
      invalid(location + '.writes.versionColumn', 'INVALID_WRITE_FIELDS');
    }
    for (const budget of ['maxConcurrent', 'maxQueued', 'maxRequestBytes'] as const) {
      if (source.budgets[budget] > global[budget]) invalid(location + '.budgets.' + budget, 'INSTANCE_BUDGET_EXCEEDED');
    }
    if (source.budgets.maxItemBytes > source.budgets.maxResponseBytes) invalid(location + '.budgets.maxItemBytes', 'RESPONSE_BUDGET_EXCEEDED');
    if (source.engine !== 'sqlite' && source.tls.mode === 'verify_identity') {
      const { certFile, keyRef, passphraseRef, caFile } = source.tls;
      if (certFile && !keyRef) invalid(location + '.tls.keyRef', 'CLIENT_KEY_REQUIRED');
      if (!certFile && (keyRef || passphraseRef)) invalid(location + '.tls.certFile', 'CLIENT_CERT_REQUIRED');
      if (source.engine === 'oracle') {
        if (certFile && !caFile) invalid(location + '.tls.caFile', 'ORACLE_MTLS_CA_REQUIRED');
        if (!certFile && caFile) invalid(location + '.tls.caFile', 'ORACLE_USE_PROCESS_CA');
        if (source.ssh && !source.sslServerCertDN) invalid(location + '.sslServerCertDN', 'ORACLE_TUNNEL_CERT_DN_REQUIRED');
      }
    }
    if (source.engine === 'oracle' && source.sslServerCertDN && (!source.ssh || source.tls.mode !== 'verify_identity')) {
      invalid(location + '.sslServerCertDN', 'ORACLE_TUNNEL_TCPS_REQUIRED');
    }
    if (source.writes && source.engine !== 'sqlite' && source.tls.mode === 'disabled' &&
        source.engine !== 'mongodb' && !['127.0.0.1', '::1', 'localhost'].includes(source.host)) {
      invalid(location + '.tls.mode', 'TLS_REQUIRED');
    }
    if (source.engine === 'elasticsearch') {
      const { indices, fields } = source.access;
      if (new Set(indices).size !== indices.length || Object.keys(fields).some(index => !indices.includes(index))) {
        invalid(location + '.access.indices', 'INVALID_INDEX_SCOPE');
      }
    } else if (source.engine !== 'mongodb' && source.engine !== 'redis') {
      if ('schemas' in source.access) {
        if (source.access.discoverSchemas) {
          const original = originalSources?.[sourceIndexes[index]] as { access?: object };
          if (source.access.readScope !== 'database' || source.access.rawSql || Object.hasOwn(original.access ?? {}, 'schemas')) {
            invalid(location + '.access.discoverSchemas', 'SCHEMA_DISCOVERY_CONFLICT');
          }
        }
        const { schemas, tables } = source.access;
        if (source.writes && 'tables' in source.writes && (source.access.discoverSchemas ||
            source.writes.tables.some(table => !schemas.includes(table.split('.')[0]) ||
              source.access.readScope === 'allowlist' && !tables.includes(table)))) {
          invalid(location + '.writes.tables', 'INVALID_WRITE_SCOPE');
        }
        if (source.engine === 'clickhouse' && (schemas.length !== 1 || schemas[0] !== source.database)) {
          invalid(location + '.access.schemas', 'CLICKHOUSE_FIXED_DATABASE');
        }
        if (!schemas.length || new Set(schemas).size !== schemas.length || tables.some(table => !schemas.includes(table.split('.')[0]))) {
          invalid(location + '.access.schemas', 'INVALID_SCHEMA_SCOPE');
        }
      }
      if (source.access.rawSql && (source.access.readScope !== 'database' || source.writes)) {
        invalid(location + '.access.rawSql', source.engine.toUpperCase() + '_RAW_SQL_REQUIRES_DEDICATED_READER');
      }
      // mysql2 does not consistently verify IP SAN before authentication. Fail closed until supported.
      if ((source.engine === 'mysql' || source.engine === 'mariadb') && source.tls.mode === 'verify_identity' && isIP(source.host)) invalid(location + '.host', 'MYSQL_TLS_DNS_REQUIRED');
      if (new Set(source.access.tables).size !== source.access.tables.length || Object.keys(source.access.columns).some(t => !source.access.tables.includes(t))) {
        invalid(location + '.access.tables', 'INVALID_TABLE_SCOPE');
      }
    } else if (source.engine === 'mongodb') {
      if (new Set(source.access.collections).size !== source.access.collections.length ||
          source.access.collections.some(c => !Object.hasOwn(source.access.fields, c)) ||
          Object.keys(source.access.fields).some(c => !source.access.collections.includes(c))) invalid(location + '.access.collections', 'INVALID_COLLECTION_SCOPE');
    }
  }
  if (config.sources.some(source => sourceConnectionLimit(source) > global.maxConnections)) {
    invalid('$.instance.budgets.maxConnections', 'CONNECTION_BUDGET_EXCEEDED');
  }
  return freeze(config);
}

export async function loadV2Config(filename: string, allowUnsupported = false): Promise<V2Config> {
  if (!path.isAbsolute(filename)) invalid('$', 'CONFIG_PATH_ABSOLUTE');
  let content: string;
  let privateFile: boolean;
  try {
    let followedSymlink = false;
    const flags = constants.O_RDONLY | constants.O_NONBLOCK;
    const handle = await open(filename, flags | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
      // Keep reference-only profiles behind symlinks working.
      if (error.code !== 'ELOOP') throw error;
      followedSymlink = true;
      return open(filename, flags);
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) invalid('$', 'CONFIG_NOT_REGULAR');
      if (info.size > 1024 * 1024) invalid('$', 'CONFIG_TOO_LARGE');
      privateFile = !followedSymlink && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
      content = await handle.readFile('utf8');
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof ConfigValidationError) throw error;
    invalid('$', 'CONFIG_UNREADABLE');
  }
  if (Buffer.byteLength(content) > 1024 * 1024) invalid('$', 'CONFIG_TOO_LARGE');
  let input: unknown;
  try { input = JSON.parse(content); } catch { invalid('$', 'INVALID_JSON'); }
  const config = parseV2Config(input, allowUnsupported);
  const rawSources = configuredSources(input);
  if (!privateFile && (config.sources.some(source =>
    source.engine === 'mongodb' ? source.connectionString !== undefined : source.engine !== 'sqlite' && source.password !== undefined) ||
    config.unsupportedSources?.some(({ index }) => {
      const source = rawSources?.[index];
      return unsupportedDriver(source) && (Object.hasOwn(source, 'password') || Object.hasOwn(source, 'connectionString'));
    }))) {
    invalid('$', 'CONFIG_SECRET_FILE_UNSAFE');
  }
  return config;
}
