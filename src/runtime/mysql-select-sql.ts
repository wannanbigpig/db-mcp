import { SafeError } from './errors.js';
import { splitExplain } from './explain.js';

export type MysqlSqlValue = string | number | boolean | null;
export type MysqlSqlPlaceholder = { offset: number; avoidOrdinal?: true };
type Engine = 'mysql' | 'mariadb' | 'sqlite';

type SqlToken = {
  kind: 'word' | 'identifier' | 'string' | 'number' | 'symbol';
  text: string;
  start: number;
  end: number;
};

const aggregateFunctions = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);
const castTypes = new Set(['SIGNED', 'UNSIGNED', 'INTEGER', 'DECIMAL', 'CHAR', 'BINARY', 'DATE', 'TIME', 'DATETIME',
  'FLOAT', 'DOUBLE', 'REAL', 'JSON', 'TEXT', 'NUMERIC', 'BLOB']);
const scalarFunctions = new Set([
  'JSON_EXTRACT', 'JSON_UNQUOTE', 'JSON_LENGTH', 'JSON_TYPE', 'JSON_CONTAINS', 'JSON_VALID', 'JSON_OBJECT', 'JSON_ARRAY',
  'NOW', 'UTC_TIMESTAMP', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURDATE', 'CURTIME', 'DATE_ADD', 'DATE_SUB', 'DATE', 'TIME',
  'TIMESTAMP', 'STRFTIME', 'DATETIME', 'DATE_FORMAT', 'DATEDIFF', 'YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND',
  'UNIX_TIMESTAMP', 'FROM_UNIXTIME', 'IF', 'IFNULL', 'NULLIF', 'COALESCE', 'GREATEST', 'LEAST', 'ABS', 'ROUND', 'FLOOR',
  'CEIL', 'CEILING', 'MOD', 'POWER', 'SQRT', 'LENGTH', 'CHAR_LENGTH', 'SUBSTR', 'SUBSTRING', 'LEFT', 'RIGHT', 'TRIM',
  'LTRIM', 'RTRIM', 'LOWER', 'UPPER', 'CONCAT', 'CONCAT_WS', 'REPLACE', 'INSTR', 'LOCATE', 'HEX', 'UNHEX',
  'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE', 'NTILE', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG',
]);
const intervalUnits = new Set(['MICROSECOND', 'SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR']);
const keywords = new Set([
  'SELECT', 'ALL', 'DISTINCT', 'DISTINCTROW', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_BIG_RESULT',
  'SQL_BUFFER_RESULT', 'SQL_CALC_FOUND_ROWS', 'SQL_NO_CACHE', 'SQL_SMALL_RESULT',
  'FROM', 'AS', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING',
  'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET',
  'NOT', 'AND', 'OR', 'IS', 'NULL', 'TRUE', 'FALSE', 'BETWEEN', 'IN', 'LIKE',
  'FOR', 'LOCK', 'INTO', 'WINDOW', 'UNION', 'INTERSECT', 'EXCEPT', 'WITH', 'TABLE',
  'PROCEDURE', 'PARTITION', 'USE', 'FORCE', 'IGNORE',
  'UPDATE', 'INSERT', 'DELETE', 'REPLACE',
]);
const comparisonOperators = new Set(['=', '<>', '!=', '<', '>', '<=', '>=', '<=>']);
const arithmeticPrecedence = new Map([['+', 1], ['-', 1], ['*', 2], ['/', 2], ['%', 2]]);
const ordinalExpressionTokens = new Set(['?', '+', '-', '(', ')']);

function unsupportedSql(): never {
  throw new SafeError('INVALID_ARGUMENT', { reason: 'unsupported_sql', path: '$.sql' });
}

function tokenize(sql: string): SqlToken[] {
  if (Buffer.byteLength(sql) > 8192 || Buffer.from(sql).toString('utf8') !== sql) unsupportedSql();

  // Restrict quoting to doubled delimiters. No interpretation depends on
  // ANSI_QUOTES, NO_BACKSLASH_ESCAPES, or MySQL comment and hint handling.
  const pattern = /(?<space>[ \t\r\n]+)|(?<identifier>[\x60](?:[^\x60\\\x00-\x1f\x7f]|[\x60][\x60])+[\x60])|(?<string>'(?:[^'\\\x00-\x1f\x7f]|'')*')|(?<word>[A-Za-z_][A-Za-z0-9_$]*)|(?<number>[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|->>?|<=>|<=|>=|<>|!=|[.?,()*+/%=;<>-]/y;
  const tokens: SqlToken[] = [];
  let depth = 0;
  for (let start = 0; start < sql.length; start = pattern.lastIndex) {
    if (sql.startsWith('/*', start) || sql.startsWith('--', start)) unsupportedSql();
    const match = pattern.exec(sql);
    if (!match) unsupportedSql();
    const groups = match.groups!;
    if (groups.space !== undefined) continue;
    if (tokens.length >= 1024) unsupportedSql();
    const text = match[0];
    if (text === '(' && ++depth > 32) unsupportedSql();
    if (text === ')' && --depth < 0) unsupportedSql();
    const kind = groups.word !== undefined ? 'word' : groups.identifier !== undefined ? 'identifier' :
      groups.string !== undefined ? 'string' : groups.number !== undefined ? 'number' : 'symbol';
    tokens.push({ kind, text: kind === 'word' ? text.toUpperCase() : text, start, end: pattern.lastIndex });
  }
  if (depth !== 0) unsupportedSql();
  return tokens;
}

class SelectParser {
  private readonly tokens: SqlToken[];
  private readonly databases = new Set<string>();
  readonly tables = new Set<string>();
  private position = 0;
  private readonly placeholderOffsets: MysqlSqlPlaceholder[] = [];

  constructor(private readonly sql: string, private readonly engine: Engine, private readonly explain?: 'estimate' | 'analyze') {
    this.tokens = tokenize(sql);
  }

  parse(paramCount: number): { limit?: SqlToken; semicolon?: SqlToken; databases: string[]; placeholderOffsets: MysqlSqlPlaceholder[] } {
    const limit = this.select();
    const semicolon = this.take(';');
    if (this.current) unsupportedSql();
    if (this.placeholderOffsets.length !== paramCount) {
      throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_sql_params', path: '$.params' });
    }
    return { limit, semicolon, databases: [...this.databases], placeholderOffsets: this.placeholderOffsets };
  }

  // Nested SELECTs share the token/depth budgets, database checks and parameter order.
  private select(): SqlToken | undefined {
    if (this.take('WITH')) {
      this.take('RECURSIVE');
      this.list(() => {
        this.identifier();
        if (this.take('(')) { this.list(() => this.identifier()); this.expect(')'); }
        this.expect('AS');
        this.expect('(');
        this.select();
        this.expect(')');
      });
    }
    this.selectBlock();
    while (this.take('UNION') || this.take('INTERSECT') || this.take('EXCEPT')) {
      if (!this.take('ALL')) this.take('DISTINCT');
      this.selectBlock();
    }
    this.order();
    const limit = this.take('LIMIT') ? this.limit() : undefined;
    const lockingPlan = this.explain === 'estimate' && this.engine !== 'sqlite';
    if (lockingPlan && this.take('FOR')) {
      if (!this.take('SHARE')) this.expect('UPDATE');
      if (this.take('OF')) this.list(() => this.identifier());
      if (this.take('SKIP')) this.expect('LOCKED');
      else this.take('NOWAIT');
    } else if (lockingPlan && this.take('LOCK')) {
      this.expect('IN'); this.expect('SHARE'); this.expect('MODE');
    }
    return limit;
  }

  private selectBlock(): void {
    if (this.take('(')) { this.select(); this.expect(')'); return; }
    this.expect('SELECT');
    if (!this.take('DISTINCT')) this.take('ALL');
    this.take('STRAIGHT_JOIN');
    this.list(() => this.projection());
    if (this.take('FROM')) {
      this.list(() => {
        this.relation();
        while (this.join()) {}
      });
    }
    if (this.take('WHERE')) this.expression();
    if (this.take('GROUP')) {
      this.expect('BY');
      this.list(() => this.positionExpression());
    }
    if (this.take('HAVING')) this.expression();
  }

  private order(): void {
    if (this.take('ORDER')) {
      this.expect('BY');
      this.list(() => {
        this.positionExpression();
        if (!this.take('ASC')) this.take('DESC');
      });
    }
  }

  private get current(): SqlToken | undefined {
    return this.tokens[this.position];
  }

  private take(text: string): SqlToken | undefined {
    const token = this.current;
    if (token?.text !== text) return undefined;
    this.position++;
    return token;
  }

  private expect(text: string): SqlToken {
    return this.take(text) ?? unsupportedSql();
  }

  private list(item: () => void): void {
    item();
    while (this.take(',')) item();
  }

  private isIdentifier(token: SqlToken | undefined): token is SqlToken {
    return token?.kind === 'identifier' || (token?.kind === 'word' && !keywords.has(token.text));
  }

  private identifier(): SqlToken {
    const token = this.current;
    if (!this.isIdentifier(token)) unsupportedSql();
    this.position++;
    return token;
  }

  private recordDatabase(token: SqlToken): void {
    const text = this.sql.slice(token.start, token.end);
    const database = token.kind === 'identifier' ? text.slice(1, -1).replaceAll('``', '`') : text;
    this.databases.add(database);
  }

  private alias(): void {
    if (this.take('AS') || this.isIdentifier(this.current)) this.identifier();
  }

  private projection(): void {
    if (this.take('*')) return;
    const [prefix, dot, relation, secondDot, star] = this.tokens.slice(this.position, this.position + 5);
    if (this.isIdentifier(prefix) && dot?.text === '.') {
      if (relation?.text === '*') {
        this.position += 3;
        return;
      }
      if (this.isIdentifier(relation) && secondDot?.text === '.' && star?.text === '*') {
        this.recordDatabase(prefix);
        this.position += 5;
        return;
      }
    }
    this.expression();
    this.alias();
  }

  private relation(): void {
    if (this.take('(')) {
      this.select();
      this.expect(')');
      this.take('AS');
      this.identifier();
      return;
    }
    const token = this.identifier();
    let table = token;
    if (this.take('.')) {
      table = this.identifier();
      this.recordDatabase(token);
    }
    this.tables.add(this.sql.slice(token.start, table.end));
    this.alias();
    while (this.take('USE') || this.take('FORCE') || this.take('IGNORE')) {
      if (!this.take('INDEX')) this.expect('KEY');
      if (this.take('FOR') && !this.take('JOIN')) {
        if (!this.take('ORDER')) this.expect('GROUP');
        this.expect('BY');
      }
      this.expect('(');
      this.list(() => this.identifier());
      this.expect(')');
    }
  }

  private join(): boolean {
    if (this.take('CROSS')) {
      this.expect('JOIN');
      this.relation();
      return true;
    }
    if (this.take('LEFT') || this.take('RIGHT')) {
      this.take('OUTER');
      this.expect('JOIN');
    } else if (this.take('INNER')) {
      this.expect('JOIN');
    } else if (!this.take('JOIN') && !this.take('STRAIGHT_JOIN')) {
      return false;
    }
    this.relation();
    if (this.take('ON')) {
      this.expression();
    } else {
      this.expect('USING');
      this.expect('(');
      this.list(() => this.identifier());
      this.expect(')');
    }
    return true;
  }

  private expression(): void {
    do {
      this.predicate();
      while (this.take('AND')) this.predicate();
    } while (this.take('OR'));
  }

  private positionExpression(): void {
    const firstToken = this.position;
    const firstPlaceholder = this.placeholderOffsets.length;
    this.expression();
    if (this.placeholderOffsets.length === firstPlaceholder + 1 &&
        this.tokens.slice(firstToken, this.position).every(token => ordinalExpressionTokens.has(token.text))) {
      // A single parameter with only parentheses or unary signs around it
      // must not preview as a positional GROUP BY or ORDER BY integer.
      this.placeholderOffsets[firstPlaceholder].avoidOrdinal = true;
    }
  }

  private predicate(): void {
    while (this.take('NOT')) {}
    this.arithmetic(1);
    if (comparisonOperators.has(this.current?.text ?? '')) {
      this.position++;
      this.arithmetic(1);
    } else if (this.take('IS')) {
      this.take('NOT');
      if (!this.take('NULL') && !this.take('TRUE')) this.expect('FALSE');
    } else {
      const negated = this.take('NOT');
      if (this.take('IN')) {
        this.expect('(');
        if (this.current?.text === 'SELECT' || this.current?.text === 'WITH') this.select();
        else this.list(() => this.expression());
        this.expect(')');
      } else if (this.take('BETWEEN')) {
        this.arithmetic(1);
        this.expect('AND');
        this.arithmetic(1);
      } else if (this.take('LIKE') || this.take('REGEXP') || this.take('RLIKE')) {
        this.arithmetic(1);
      } else if (negated) {
        unsupportedSql();
      }
    }
  }

  private arithmetic(minPrecedence: number): void {
    while (this.take('+') || this.take('-')) {}
    this.primary();
    if (this.take('->') || this.take('->>')) {
      if (this.current?.kind !== 'string') unsupportedSql();
      this.position++;
    }
    if (this.tokens[this.position + 1]?.text === '(' && this.take('OVER')) {
      this.expect('(');
      if (this.take('PARTITION')) { this.expect('BY'); this.list(() => this.expression()); }
      this.order();
      this.expect(')');
    }
    for (;;) {
      const precedence = arithmeticPrecedence.get(this.current?.text ?? '');
      if (precedence === undefined || precedence < minPrecedence) return;
      this.position++;
      this.arithmetic(precedence + 1);
    }
  }

  private primary(): void {
    const placeholder = this.take('?');
    if (placeholder) {
      this.placeholderOffsets.push({ offset: placeholder.start });
      return;
    }
    if (this.take('(')) {
      if (this.current?.text === 'SELECT' || this.current?.text === 'WITH') this.select();
      else this.list(() => this.expression());
      this.expect(')');
      return;
    }
    if (this.take('CASE')) {
      if (this.current?.text !== 'WHEN') this.expression();
      do { this.expect('WHEN'); this.expression(); this.expect('THEN'); this.expression(); } while (this.current?.text === 'WHEN');
      if (this.take('ELSE')) this.expression();
      this.expect('END');
      return;
    }
    if (this.take('EXISTS')) {
      this.expect('(');
      this.select();
      this.expect(')');
      return;
    }
    const next = this.tokens[this.position + 1];
    if ((next?.kind === 'number' || next?.kind === 'string' || next?.text === '?') && this.take('INTERVAL')) {
      this.primary();
      if (!intervalUnits.has(this.current?.text ?? '')) unsupportedSql();
      this.position++;
      return;
    }
    if (this.take('NULL') || this.take('TRUE') || this.take('FALSE')) return;
    const token = this.current;
    if (token?.kind === 'number' || token?.kind === 'string') {
      this.position++;
      return;
    }
    const name = token?.kind === 'word' && scalarFunctions.has(token.text) && this.tokens[this.position + 1]?.text === '('
      ? this.tokens[this.position++] : this.identifier();
    const open = this.take('(');
    if (open) {
      if (name.kind !== 'word' || name.end !== open.start) unsupportedSql();
      if (name.text === 'VERSION' && this.engine !== 'sqlite') {
        this.expect(')');
        return;
      }
      if (name.text === 'CAST') {
        this.expression();
        this.expect('AS');
        const type = this.current?.text;
        if (!type || !castTypes.has(type)) unsupportedSql();
        this.position++;
        if (type === 'SIGNED' || type === 'UNSIGNED') this.take('INTEGER');
        else if (this.take('(')) {
          this.unsignedInteger();
          if (this.take(',')) this.unsignedInteger();
          this.expect(')');
        }
        this.expect(')');
        return;
      }
      if (name.text === 'GROUP_CONCAT') {
        this.take('DISTINCT');
        this.list(() => this.expression());
        this.order();
        if (this.take('SEPARATOR')) {
          if (this.current?.kind !== 'string') unsupportedSql();
          this.position++;
        }
        this.expect(')');
        return;
      }
      if (scalarFunctions.has(name.text)) {
        if (!this.take(')')) {
          this.list(() => this.expression());
          this.expect(')');
        }
        return;
      }
      if (!aggregateFunctions.has(name.text)) unsupportedSql();
      const distinct = this.take('DISTINCT');
      if (name.text === 'COUNT' && !distinct && this.take('*')) {
        this.expect(')');
        return;
      }
      if (name.text === 'COUNT' && distinct) this.list(() => this.expression());
      else this.expression();
      this.expect(')');
    } else if (this.take('.')) {
      this.identifier();
      if (this.take('.')) {
        this.identifier();
        this.recordDatabase(name);
      }
    }
  }

  private limit(): SqlToken {
    const first = this.limitNumber();
    if (this.take(',')) return this.limitNumber();
    if (this.take('OFFSET')) this.limitNumber();
    return first;
  }

  private limitNumber(): SqlToken {
    if (this.explain && this.current?.text === '?') {
      const placeholder = this.expect('?');
      this.placeholderOffsets.push({ offset: placeholder.start });
      return placeholder;
    }
    return this.unsignedInteger();
  }

  private unsignedInteger(): SqlToken {
    const token = this.current;
    if (token?.kind !== 'number' || !/^\d+$/.test(token.text) || BigInt(token.text) > 0xffff_ffff_ffff_ffffn) unsupportedSql();
    this.position++;
    return token;
  }
}

export function parseMysqlSelectSql(sql: string, paramCount: number, rowLimit: number, engine: Engine = 'mysql') {
  const parser = new SelectParser(sql, engine);
  const { limit, semicolon, databases, placeholderOffsets } = parser.parse(paramCount);
  const end = semicolon?.start ?? sql.length;
  let text = sql.slice(0, end);
  if (!limit) {
    text = text.trimEnd() + ' LIMIT ' + rowLimit;
  } else if (BigInt(limit.text) > BigInt(rowLimit)) {
    text = sql.slice(0, limit.start) + rowLimit + sql.slice(limit.end, end);
  }
  return { ...statement(text, databases, placeholderOffsets), tables: [...parser.tables] };
}

export function compileMysqlExplain(sql: string, paramCount: number, format?: unknown, engine: Engine = 'mysql') {
  const { body, prefix, analyze } = splitExplain(engine, sql, format);
  const parser = new SelectParser(body, engine, analyze ? 'analyze' : 'estimate');
  const { semicolon, databases, placeholderOffsets } = parser.parse(paramCount);
  // Return only the prefixed statement. Changing a SELECT's LIMIT can change its plan.
  return { ...statement(body.slice(0, semicolon?.start), databases, placeholderOffsets, prefix),
    tables: [...parser.tables], ...(analyze && { analyze }) };
}

function statement(text: string, databases: string[], placeholderOffsets: MysqlSqlPlaceholder[], prefix = '') {
  const trimmed = text.trimStart();
  const leadingWhitespace = text.length - trimmed.length;
  return { text: prefix + trimmed.trimEnd(), databases, placeholderOffsets: placeholderOffsets.map(placeholder => ({
    ...placeholder, offset: placeholder.offset - leadingWhitespace + prefix.length,
  })) };
}

function mysqlPreviewLiteral(value: MysqlSqlValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  const bytes = Buffer.from(value, 'utf8');
  const text = bytes.toString('utf8');
  // Hex keeps backslashes and invisible controls legible regardless of SQL mode.
  if (/[\\\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)) return "_utf8mb4 X'" + bytes.toString('hex') + "'";
  return "'" + text.replaceAll("'", "''") + "'";
}

export function previewMysqlSql(text: string, placeholderOffsets: readonly MysqlSqlPlaceholder[], params: readonly MysqlSqlValue[]): string {
  const parts: string[] = [];
  const tokenEdge = /[A-Za-z0-9_$'\x60]/;
  let start = 0;
  for (const [index, { offset, avoidOrdinal }] of placeholderOffsets.entries()) {
    const value = params[index];
    const literal = mysqlPreviewLiteral(value);
    const preview = avoidOrdinal && typeof value === 'number' && Number.isInteger(value) ? 'CAST(' + literal + ' AS SIGNED)' : literal;
    const before = text[offset - 1] ?? '';
    const after = text[offset + 1] ?? '';
    parts.push(text.slice(start, offset));
    if (tokenEdge.test(before) || (before === '-' && preview.startsWith('-'))) parts.push(' ');
    parts.push(preview);
    if (tokenEdge.test(after)) parts.push(' ');
    start = offset + 1;
  }
  parts.push(text.slice(start));
  return parts.join('');
}
