import { SafeError } from './errors.js';

export type MysqlSqlValue = string | number | boolean | null;
export type MysqlSqlPlaceholder = { offset: number; avoidOrdinal?: true };

type SqlToken = {
  kind: 'word' | 'identifier' | 'string' | 'number' | 'symbol';
  text: string;
  start: number;
  end: number;
};

const aggregateFunctions = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);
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
  const pattern = /(?<space>[ \t\r\n]+)|(?<identifier>[\x60](?:[^\x60\\\x00-\x1f\x7f]|[\x60][\x60])+[\x60])|(?<string>'(?:[^'\\\x00-\x1f\x7f]|'')*')|(?<word>[A-Za-z_][A-Za-z0-9_$]*)|(?<number>[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|<=>|<=|>=|<>|!=|[.?,()*+/%=;<>-]/y;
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
  private position = 0;
  private readonly placeholderOffsets: MysqlSqlPlaceholder[] = [];

  constructor(private readonly sql: string) {
    this.tokens = tokenize(sql);
  }

  parse(paramCount: number): { limit?: SqlToken; semicolon?: SqlToken; databases: string[]; placeholderOffsets: MysqlSqlPlaceholder[] } {
    this.expect('SELECT');
    if (!this.take('DISTINCT')) this.take('ALL');
    this.list(() => this.projection());
    if (this.take('FROM')) {
      this.relation();
      while (this.join()) {}
    }
    if (this.take('WHERE')) this.expression();
    if (this.take('GROUP')) {
      this.expect('BY');
      this.list(() => this.positionExpression());
    }
    if (this.take('HAVING')) this.expression();
    if (this.take('ORDER')) {
      this.expect('BY');
      this.list(() => {
        this.positionExpression();
        if (!this.take('ASC')) this.take('DESC');
      });
    }
    const limit = this.take('LIMIT') ? this.limit() : undefined;
    const semicolon = this.take(';');
    if (this.current) unsupportedSql();
    if (this.placeholderOffsets.length !== paramCount) {
      throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_sql_params', path: '$.params' });
    }
    return { limit, semicolon, databases: [...this.databases], placeholderOffsets: this.placeholderOffsets };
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
    const token = this.identifier();
    if (this.take('.')) {
      this.identifier();
      this.recordDatabase(token);
    }
    this.alias();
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
    } else if (!this.take('JOIN')) {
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
        this.list(() => this.expression());
        this.expect(')');
      } else if (this.take('BETWEEN')) {
        this.arithmetic(1);
        this.expect('AND');
        this.arithmetic(1);
      } else if (this.take('LIKE')) {
        this.arithmetic(1);
      } else if (negated) {
        unsupportedSql();
      }
    }
  }

  private arithmetic(minPrecedence: number): void {
    while (this.take('+') || this.take('-')) {}
    this.primary();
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
      this.expression();
      this.expect(')');
      return;
    }
    if (this.take('NULL') || this.take('TRUE') || this.take('FALSE')) return;
    const token = this.current;
    if (token?.kind === 'number' || token?.kind === 'string') {
      this.position++;
      return;
    }
    const name = this.identifier();
    const open = this.take('(');
    if (open) {
      if (name.kind !== 'word' || !aggregateFunctions.has(name.text) || name.end !== open.start) unsupportedSql();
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
    const token = this.current;
    if (token?.kind !== 'number' || !/^\d+$/.test(token.text) || BigInt(token.text) > 0xffff_ffff_ffff_ffffn) unsupportedSql();
    this.position++;
    return token;
  }
}

export function parseMysqlSelectSql(sql: string, paramCount: number, rowLimit: number) {
  const { limit, semicolon, databases, placeholderOffsets } = new SelectParser(sql).parse(paramCount);
  const end = semicolon?.start ?? sql.length;
  let text = sql.slice(0, end);
  if (!limit) {
    text = text.trimEnd() + ' LIMIT ' + rowLimit;
  } else if (BigInt(limit.text) > BigInt(rowLimit)) {
    text = sql.slice(0, limit.start) + rowLimit + sql.slice(limit.end, end);
  }
  // LIMIT always follows every placeholder. Only leading whitespace moves
  // their offsets when normalizing the executable statement.
  const trimmed = text.trimStart();
  const leadingWhitespace = text.length - trimmed.length;
  return { text: trimmed.trimEnd(), databases, placeholderOffsets: placeholderOffsets.map(placeholder => ({
    ...placeholder, offset: placeholder.offset - leadingWhitespace,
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
