// Catalog subqueries expose fixed aliases for paging and result authorization.
export const oracleIdentifierKey = (expression: string) => `NLSSORT(${expression},'NLS_SORT=BINARY')`;
const oracleSameIdentifier = (left: string, right: string) => `${oracleIdentifierKey(left)}=${oracleIdentifierKey(right)}`;

// ALL_TAB_* includes Oracle-maintained objects granted to PUBLIC. Consult the
// dictionary in the same read-only transaction as every discovered owner.
export const oracleUserSchema = (owner: string) => `EXISTS (SELECT 1 FROM SYS.ALL_USERS u
  WHERE u.ORACLE_MAINTAINED='N' AND ${oracleSameIdentifier('u.USERNAME', owner)})`;

// Honor table SELECT grants, including enabled roles and PUBLIC, before
// publishing metadata from the ALL_* dictionary views.
const canRead = (owner: string, table: string) => `(${oracleSameIdentifier(owner, 'USER')} OR EXISTS (
  SELECT 1 FROM SYS.ALL_TAB_PRIVS p WHERE ${oracleSameIdentifier('p.TABLE_SCHEMA', owner)} AND ${oracleSameIdentifier('p.TABLE_NAME', table)}
  AND p.PRIVILEGE IN ('SELECT','READ') AND (${oracleIdentifierKey('p.GRANTEE')} IN (${oracleIdentifierKey('USER')},${oracleIdentifierKey("'PUBLIC'")})
  OR ${oracleIdentifierKey('p.GRANTEE')} IN (SELECT ${oracleIdentifierKey('ROLE')} FROM SYS.SESSION_ROLES))))`;
const names = (column: string, ordinal: string) =>
  `LISTAGG(LENGTH(${column}) || ':' || ${column}, '') WITHIN GROUP (ORDER BY ${ordinal})`;
const oracleGroup = (...identifiers: string[]) => identifiers.flatMap(name => [name, oracleIdentifierKey(name)]).join(',');

export const oracleCatalog = {
  list_schemas: `SELECT t.OWNER "schema" FROM SYS.ALL_TAB_COMMENTS t
    WHERE t.TABLE_TYPE IN ('TABLE','VIEW') AND ${canRead('t.OWNER','t.TABLE_NAME')} GROUP BY ${oracleGroup('t.OWNER')}`,
  list_tables: `SELECT t.OWNER "owner",t.TABLE_NAME "name",CASE WHEN t.TABLE_TYPE='TABLE' THEN 'BASE TABLE' ELSE 'VIEW' END "type",
    t.COMMENTS "comment" FROM SYS.ALL_TAB_COMMENTS t WHERE t.TABLE_TYPE IN ('TABLE','VIEW') AND ${canRead('t.OWNER','t.TABLE_NAME')}`,
  describe_table: `SELECT c.OWNER "owner",c.TABLE_NAME "tableName",c.COLUMN_NAME "name",c.DATA_TYPE || CASE
      WHEN c.DATA_TYPE IN ('CHAR','VARCHAR','VARCHAR2') THEN '(' || c.CHAR_LENGTH ||
        CASE c.CHAR_USED WHEN 'B' THEN ' BYTE' WHEN 'C' THEN ' CHAR' END || ')'
      WHEN c.DATA_TYPE IN ('NCHAR','NVARCHAR2') THEN '(' || c.CHAR_LENGTH || ')'
      WHEN c.DATA_TYPE='RAW' THEN '(' || c.DATA_LENGTH || ')'
      WHEN c.DATA_TYPE='FLOAT' AND c.DATA_PRECISION IS NOT NULL THEN '(' || c.DATA_PRECISION || ')'
      WHEN c.DATA_TYPE IN ('NUMBER','DECIMAL','NUMERIC') AND c.DATA_SCALE IS NOT NULL THEN
        '(' || COALESCE(TO_CHAR(c.DATA_PRECISION),'*') || ',' || c.DATA_SCALE || ')'
      ELSE '' END "type",c.COLUMN_ID "position",
    CASE WHEN c.NULLABLE='Y' THEN 1 ELSE 0 END "nullable",d.COMMENTS "comment" FROM SYS.ALL_TAB_COLUMNS c
    LEFT JOIN SYS.ALL_COL_COMMENTS d ON ${oracleSameIdentifier('d.OWNER','c.OWNER')} AND ${oracleSameIdentifier('d.TABLE_NAME','c.TABLE_NAME')}
      AND ${oracleSameIdentifier('d.COLUMN_NAME','c.COLUMN_NAME')}
    WHERE ${canRead('c.OWNER','c.TABLE_NAME')}`,
  list_indexes: `SELECT i.TABLE_OWNER "owner",i.TABLE_NAME "tableName",i.INDEX_NAME "name",i.INDEX_TYPE "type",
    CASE WHEN i.UNIQUENESS='UNIQUE' THEN 1 ELSE 0 END "isUnique",${names('c.COLUMN_NAME','c.COLUMN_POSITION')} "members"
    FROM SYS.ALL_INDEXES i JOIN SYS.ALL_IND_COLUMNS c ON ${oracleSameIdentifier('c.INDEX_OWNER','i.OWNER')}
      AND ${oracleSameIdentifier('c.INDEX_NAME','i.INDEX_NAME')}
    WHERE ${canRead('i.TABLE_OWNER','i.TABLE_NAME')} AND i.INDEX_TYPE NOT LIKE 'FUNCTION-BASED%'
    GROUP BY ${oracleGroup('i.TABLE_OWNER','i.TABLE_NAME','i.INDEX_NAME','i.OWNER')},i.INDEX_TYPE,i.UNIQUENESS`,
  list_foreign_keys: `SELECT f.OWNER "owner",f.TABLE_NAME "tableName",f.CONSTRAINT_NAME "name",
    f.R_OWNER "refSchema",f.R_CONSTRAINT_NAME "refConstraint" FROM SYS.ALL_CONSTRAINTS f
    WHERE f.CONSTRAINT_TYPE='R' AND f.OWNER=:1 AND f.TABLE_NAME=:2
      AND ${oracleSameIdentifier('f.OWNER', ':3')} AND ${oracleSameIdentifier('f.TABLE_NAME', ':4')}`,
};

export const oracleForeignKeyTableGrant = `SELECT 1 "allowed" FROM (SELECT :1 owner_name,:2 table_name FROM SYS.DUAL) requested
  WHERE ${canRead('requested.owner_name', 'requested.table_name')}`;

export const oracleForeignKeyTarget = `SELECT OWNER "owner",CONSTRAINT_NAME "constraintName",TABLE_NAME "tableName"
  FROM SYS.ALL_CONSTRAINTS WHERE OWNER=:1 AND CONSTRAINT_NAME=:2 AND CONSTRAINT_TYPE IN ('P','U')
    AND ${oracleSameIdentifier('OWNER', ':3')} AND ${oracleSameIdentifier('CONSTRAINT_NAME', ':4')}`;

export const oracleForeignKeyColumns = `SELECT ${names('COLUMN_NAME', 'POSITION')} "members",
    COUNT(*) "count",MIN(POSITION) "first",MAX(POSITION) "last"
  FROM SYS.ALL_CONS_COLUMNS WHERE OWNER=:1 AND CONSTRAINT_NAME=:2 AND TABLE_NAME=:3
    AND ${oracleSameIdentifier('OWNER', ':4')} AND ${oracleSameIdentifier('CONSTRAINT_NAME', ':5')}
    AND ${oracleSameIdentifier('TABLE_NAME', ':6')}`;
