import { SafeError } from '../errors.js';
import type { SchemaWritePlan, WriteAdapter, WriteHooks, WriteOutcome, WritePlan, WritePreview } from '../write-policy.js';
import { check, digest, versionOf } from './shared.js';

type Row = Record<string, unknown>;
export interface WriteSession {
  rows(sql: string, params: unknown[]): Promise<Row[]>;
  execute(sql: string, params: unknown[]): Promise<number>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): Promise<void>;
}

// The full primary key must be immediate. Reject inheritance, rewrite rules,
// row security and indirect changes, including cascades from other schemas.
const pgColumns = `SELECT t.oid AS identity, a.attname AS name, a.atttypid AS type, a.atttypmod AS size,
    a.attnotnull AS required, a.attnum = ANY(pk.conkey) AS pk
  FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
  JOIN pg_constraint pk ON pk.conrelid=t.oid AND pk.contype='p' AND NOT pk.condeferrable AND pk.convalidated
  JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped
  WHERE n.nspname=$1 AND t.relname=$2 AND t.relkind='r' AND NOT t.relrowsecurity
    AND NOT t.relispartition AND NOT t.relhassubclass AND NOT t.relhasrules
    AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=t.oid AND NOT tgisinternal)
    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE confrelid=t.oid AND confdeltype IN ('c','n','d'))
    AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=t.oid AND (attgenerated<>'' OR attidentity<>''))
  ORDER BY a.attnum LIMIT 257`;

// ALL_* alone may omit a referencing table or trigger owned by another user.
const oracleColumns = `SELECT o.object_id "identity", c.column_name "name", c.data_type "type", c.data_scale "scale",
    c.data_precision "precision", c.data_length "size", c.nullable "nullable",
    CASE WHEN p.position IS NULL THEN 0 ELSE 1 END "pk"
  FROM SYS.ALL_TABLES t JOIN SYS.ALL_OBJECTS o ON o.owner=t.owner AND o.object_name=t.table_name AND o.object_type='TABLE'
  JOIN SYS.ALL_TAB_COLUMNS c ON c.owner=t.owner AND c.table_name=t.table_name
  JOIN SYS.ALL_CONSTRAINTS k ON k.owner=t.owner AND k.table_name=t.table_name AND k.constraint_type='P'
    AND k.status='ENABLED' AND k.validated='VALIDATED' AND k.deferrable='NOT DEFERRABLE'
  LEFT JOIN SYS.ALL_CONS_COLUMNS p ON p.owner=k.owner AND p.constraint_name=k.constraint_name AND p.column_name=c.column_name
  WHERE t.owner=:1 AND t.table_name=:2 AND t.temporary='N' AND t.nested='NO' AND t.secondary='N'
    AND DB_MCP_GUARD.WRITE_ALLOWED(t.owner,t.table_name)=1
    AND NOT EXISTS (SELECT 1 FROM SYS.ALL_TAB_COLS x WHERE x.owner=t.owner AND x.table_name=t.table_name
      AND (x.virtual_column='YES' OR x.identity_column='YES'))
  ORDER BY c.column_id FETCH FIRST 257 ROWS ONLY`;

const unsafe = () => new SafeError('SCHEMA_UNSAFE');
// Names are exact, validated schema, table and column identifiers from authorizeWrite.
const quote = (name: string) => '"' + name + '"';

const tableName = (plan: SchemaWritePlan) => quote(plan.schema) + '.' + quote(plan.target);

function validateColumns(plan: SchemaWritePlan, rows: Row[]) {
  const pg = plan.engine === 'postgres';
  const columns = new Map(rows.map(column => [column.name, column]));
  const keys = rows.filter(column => pg ? column.pk === true : column.pk === '1');
  if (rows.length > 256 || !keys.length || keys.length !== Object.keys(plan.key).length ||
      keys.some(col => !Object.hasOwn(plan.key, String(col.name)))) throw unsafe();
  const integer = (col: Row) => pg ? [20, 21, 23].includes(Number(col.type)) : col.type === 'NUMBER' && col.scale === '0';
  const version = columns.get(plan.versionColumn);
  if (!version || !integer(version) || !(pg ? version.required : version.nullable === 'N')) throw unsafe();
  for (const [name, value] of Object.entries({ ...plan.key, ...plan.values })) {
    const col = columns.get(name);
    if (!col) throw unsafe();
    const text = pg ? [25, 1043].includes(Number(col.type)) : col.type === 'VARCHAR2';
    const bool = pg && col.type === 16 && !Object.hasOwn(plan.key, name);
    if (!integer(col) && !text && !bool) throw unsafe();
    if (value === null && (pg ? !col.required : col.nullable === 'Y')) continue;
    if (integer(col) ? !Number.isSafeInteger(value) : bool ? typeof value !== 'boolean' :
        typeof value !== 'string' || (!pg && !value) || value.includes('\0') || Buffer.from(value).toString() !== value) {
      throw new SafeError('INVALID_ARGUMENT');
    }
  }
  if (pg) {
    if (version.type === 21) return 32767;
    if (version.type === 23) return 2147483647;
  } else if (Number(version.precision) > 0 && Number(version.precision) <= 15) {
    return 10 ** Number(version.precision) - 1;
  }
  return Number.MAX_SAFE_INTEGER;
}

function statements(plan: SchemaWritePlan, columns: Row[]) {
  const postgres = plan.engine === 'postgres';
  const table = tableName(plan);
  const version = quote(plan.versionColumn);
  const keys = Object.keys(plan.key);
  const fields = Object.keys(plan.values ?? {});
  const bind = (params: unknown[], value: unknown) => (postgres ? '$' : ':') + params.push(value);
  const where = (params: unknown[]) => keys.map(name => quote(name) + '=' + bind(params, plan.key[name])).join(' AND ');
  const selectParams: unknown[] = [];
  const target = (postgres ? 'ONLY ' : '') + table;
  // PostgreSQL text can be much larger than a 4096-character input value.
  // One extra character suffices to distinguish it from every approved value.
  const compare = fields.map(name => {
    const field = quote(name);
    return postgres && [25, 1043].includes(Number(columns.find(col => col.name === name)?.type)) ?
      'left(' + field + ',4097) AS ' + field : field;
  });
  const select = 'SELECT ' + [version, ...(plan.action === 'update' ? compare : [])].join(', ') +
    ' FROM ' + target + ' WHERE ' + where(selectParams);
  const params: unknown[] = [];
  let sql: string;
  if (plan.action === 'insert') {
    const names = [...keys, ...fields, plan.versionColumn];
    const values = [...Object.values(plan.key), ...Object.values(plan.values), 0];
    sql = 'INSERT INTO ' + table + ' (' + names.map(quote).join(', ') + ') VALUES (' + values.map(v => bind(params, v)).join(', ') + ')';
  } else {
    sql = plan.action === 'delete' ? 'DELETE FROM ' + target : 'UPDATE ' + target + ' SET ' +
      fields.map(name => quote(name) + '=' + bind(params, plan.values[name])).join(', ') + ', ' + version + '=' + version + '+1';
    sql += ' WHERE ' + where(params) + ' AND ' + version + '=' + bind(params, plan.expectedVersion);
  }
  return { select, selectParams, statement: { sql, params } };
}

async function inspect(session: WriteSession, plan: SchemaWritePlan, writing: boolean) {
  const table = tableName(plan);
  const pg = plan.engine === 'postgres';
  if (writing && pg) await session.execute('LOCK TABLE ONLY ' + table + ' IN ROW EXCLUSIVE MODE', []);
  const metadata = () => session.rows(pg ? pgColumns : oracleColumns, [plan.schema, plan.target]);
  const columns = await metadata();
  const versionLimit = validateColumns(plan, columns);
  const { statement, select, selectParams } = statements(plan, columns);
  const fingerprint = digest(columns);
  const rows = await session.rows(select + (writing ? ' FOR UPDATE' : ''), selectParams);
  if (rows.length > 1) throw unsafe();
  // Recheck Oracle metadata after SELECT FOR UPDATE and before sending DML.
  if (writing && !pg && digest(await metadata()) !== fingerprint) throw new SafeError('SCHEMA_CHANGED');
  const current = rows.length ? versionOf(rows[0][plan.versionColumn]) : undefined;
  const match = plan.action === 'insert' ? !rows.length : current === plan.expectedVersion;
  const preview: WritePreview = { fingerprint, mysqlStatement: statement,
    condition: match ? 'match' : rows.length ? 'conflict' : 'missing' };
  const unchanged = plan.action === 'update' && match && Object.entries(plan.values).every(([name, value]) =>
    typeof value === 'number' ? String(rows[0][name]) === String(value) : rows[0][name] === value);
  return { preview, statement, unchanged, versionLimit };
}

async function apply(session: WriteSession, plan: SchemaWritePlan, fingerprint: string, signal: AbortSignal,
  hooks: WriteHooks): Promise<WriteOutcome> {
  const { preview, statement, unchanged, versionLimit } = await inspect(session, plan, true);
  if (preview.fingerprint !== fingerprint) throw new SafeError('SCHEMA_CHANGED');
  if (preview.condition !== 'match') throw new SafeError(preview.condition === 'missing' ? 'TARGET_NOT_FOUND' : 'VERSION_CONFLICT');
  await hooks.beforeSend?.();
  check(signal);
  if (unchanged) return { state: 'success', effect: 'no_change', version: plan.expectedVersion, directAffected: 0 };
  if (plan.action === 'update' && plan.expectedVersion >= versionLimit) throw new SafeError('VERSION_LIMIT_REACHED');
  hooks.sent();
  try {
    if (await session.execute(statement.sql, statement.params) !== 1) throw unsafe();
    check(signal);
  } catch (error) {
    // Only a confirmed rollback proves failure. A lost COMMIT reply must
    // reach Operations as unknown_outcome, even if a later rollback succeeds.
    await session.rollback();
    return { state: 'failed', code: error instanceof SafeError ? error.code : 'WRITE_REJECTED' };
  }
  await session.commit();
  return { state: 'success', directAffected: 1, effect: plan.action === 'insert' ? 'inserted' : plan.action === 'delete' ? 'deleted' : 'updated',
    version: plan.action === 'delete' ? undefined : plan.action === 'insert' ? 0 : plan.expectedVersion + 1 };
}

export function versionedWriter(engine: SchemaWritePlan['engine'],
  open: (signal: AbortSignal, writing: boolean) => Promise<WriteSession>): WriteAdapter {
  async function run<T>(plan: WritePlan, signal: AbortSignal, writing: boolean,
    action: (session: WriteSession, target: SchemaWritePlan) => Promise<T>) {
    if (plan.engine !== engine) throw new SafeError('SCOPE_DENIED');
    const session = await open(signal, writing);
    try { return await action(session, plan); }
    finally { await session.close(); }
  }
  return {
    preview: (plan, signal) => run(plan, signal, false, async (session, target) => (await inspect(session, target, false)).preview),
    write: (plan, fingerprint, signal, hooks) => run(plan, signal, true, (session, target) => apply(session, target, fingerprint, signal, hooks)),
  };
}
