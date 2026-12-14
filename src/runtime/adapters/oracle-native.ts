import { postgresIdentifierPattern } from '../database-scope.js';
import { SafeError } from '../errors.js';
import type { OracleConnection } from './oracle-driver.js';
import { oracleIdentifierKey } from './oracle-catalog.js';

type Relation = { schema: string; table: string };
type Statement = { text: string; params: readonly (string | number | boolean | null)[]; relations: readonly Relation[] };

const reader = `SELECT 1 "allowed" FROM SYS.DUAL
  WHERE SYS_CONTEXT('USERENV','ISDBA') = 'FALSE'
    AND NOT EXISTS (SELECT 1 FROM SYS.USER_ROLE_PRIVS)
    AND NOT EXISTS (SELECT 1 FROM SYS.SESSION_PRIVS WHERE PRIVILEGE <> 'CREATE SESSION')
    AND NOT EXISTS (SELECT 1 FROM SYS.USER_SYS_PRIVS WHERE PRIVILEGE <> 'CREATE SESSION' OR ADMIN_OPTION = 'YES')
    AND NOT EXISTS (SELECT 1 FROM SYS.USER_OBJECTS)
    AND NOT EXISTS (SELECT 1 FROM SYS.USER_DB_LINKS)
    AND NOT EXISTS (SELECT 1 FROM SYS.USER_COL_PRIVS_RECD)
    AND NOT EXISTS (SELECT 1 FROM SYS.USER_TAB_PRIVS_RECD WHERE PRIVILEGE NOT IN ('SELECT','READ') OR GRANTABLE = 'YES' OR HIERARCHY = 'YES')`;

const same = (left: string, right: string) => `${oracleIdentifierKey(left)} = ${oracleIdentifierKey(right)}`;
const catalogEntry = (view: string, owner = 'OWNER', name = 'TABLE_NAME') =>
  `SELECT 1 "allowed" FROM SYS.${view} WHERE ${same(owner, ':1')} AND ${same(name, ':2')}`;
const physicalTable = catalogEntry('ALL_TABLES') + ` AND TEMPORARY = 'N' AND NESTED = 'NO' AND SECONDARY = 'N'
  AND PARTITIONED = 'NO' AND IOT_TYPE IS NULL AND CLUSTER_NAME IS NULL`;
const directGrant = catalogEntry('USER_TAB_PRIVS_RECD') + ` AND PRIVILEGE = 'SELECT' AND GRANTABLE = 'NO' AND TYPE = 'TABLE'`;

// Separate lookups keep Oracle from expanding several complex dictionary views into one expensive statement.
const excludedTableFeatures = [
  catalogEntry('ALL_EXTERNAL_TABLES'),
  catalogEntry('ALL_MVIEWS', 'OWNER', 'MVIEW_NAME'),
  catalogEntry('ALL_POLICIES', 'OBJECT_OWNER', 'OBJECT_NAME'),
  catalogEntry('ALL_INDEXES', 'TABLE_OWNER') + ` AND (INDEX_TYPE LIKE 'DOMAIN%' OR INDEX_TYPE LIKE 'FUNCTION-BASED%')`,
  catalogEntry('ALL_TAB_COLS') + ` AND (VIRTUAL_COLUMN = 'YES' OR DATA_TYPE_OWNER IS NOT NULL OR
    (DATA_TYPE NOT IN ('CHAR','NCHAR','VARCHAR2','NVARCHAR2','NUMBER','FLOAT','BINARY_FLOAT','BINARY_DOUBLE',
      'RAW','DATE','CLOB','NCLOB','BLOB') AND NOT REGEXP_LIKE(DATA_TYPE, '^TIMESTAMP\\([0-9]\\)( WITH (LOCAL )?TIME ZONE)?$', 'c')))`,
];

async function allowed(connection: OracleConnection, sql: string, params: readonly string[], signal: AbortSignal) {
  for await (const row of connection.query(sql, params, signal)) return row.allowed === '1';
  return false;
}

export async function* readOracleNativeSql(connection: OracleConnection, statement: Statement, signal: AbortSignal) {
  const version = connection.oracleMajorVersion;
  if (!Number.isSafeInteger(version) || !statement.relations.length) {
    throw new SafeError('SCOPE_DENIED');
  }
  // Schema-wide grants were introduced in Oracle Database 23ai.
  const grants = version >= 23 ? reader + ' AND NOT EXISTS (SELECT 1 FROM SYS.USER_SCHEMA_PRIVS)' : reader;
  if (!await allowed(connection, grants, [], signal)) throw new SafeError('SCOPE_DENIED', { reason: 'unsafe_oracle_grants' });

  const denied = () => new SafeError('SCOPE_DENIED', { reason: 'unsupported_oracle_relation', path: '$.sql' });
  for (const { schema, table: name } of statement.relations) {
    const reference = [schema, name];
    if (!postgresIdentifierPattern.test(schema) || !postgresIdentifierPattern.test(name) ||
        !await allowed(connection, directGrant, reference, signal) || !await allowed(connection, physicalTable, reference, signal)) throw denied();
    // Row share mode permits concurrent readers and writers while holding the table for this transaction.
    await connection.executeControl(`LOCK TABLE "${schema}"."${name}" IN ROW SHARE MODE NOWAIT`, signal);
    if (!await allowed(connection, physicalTable, reference, signal)) throw denied();
    for (const excluded of excludedTableFeatures) {
      if (await allowed(connection, excluded, reference, signal)) throw denied();
    }
  }
  yield* connection.query(statement.text, statement.params, signal, 'native');
}
