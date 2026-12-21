import { postgresSchemaPattern } from './database-scope.js';
import { SafeError } from './errors.js';

export type PostgresSqlValue = string | number | boolean | null;
export type PostgresSqlPlaceholder = { start: number; end: number; index: number; avoidOrdinal?: true };
export type PostgresSqlRelation = { schema: string; table: string };

type Token = { kind: 'word' | 'identifier' | 'string' | 'number' | 'parameter' | 'symbol'; text: string; start: number; end: number };
type Edit = Pick<Token, 'start' | 'end' | 'text'>;

const aggregateFunctions = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);
const readFunctions = new Set([...aggregateFunctions, 'LOWER', 'UPPER', 'LENGTH', 'ABS', 'ROUND', 'FLOOR', 'CEIL',
  'SUBSTR', 'CONCAT', 'COALESCE', 'NULLIF']);
const keywords = new Set([
  'WHEN', 'THEN', 'ELSE', 'END', 'CASE', 'EXISTS',
  'SELECT', 'DISTINCT', 'ALL', 'FROM', 'AS', 'ONLY', 'TABLE', 'LATERAL', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING',
  'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'NULLS', 'FIRST', 'LAST', 'LIMIT', 'OFFSET', 'FETCH', 'ROWS', 'ROW',
  'NOT', 'AND', 'OR', 'IS', 'NULL', 'TRUE', 'FALSE', 'BETWEEN', 'IN', 'LIKE', 'ILIKE', 'ESCAPE', 'COLLATE', 'OPERATOR',
  'FOR', 'UPDATE', 'NO', 'KEY', 'SHARE', 'NOWAIT', 'SKIP', 'LOCKED', 'INTO', 'WINDOW', 'OVER', 'FILTER', 'UNION', 'INTERSECT', 'EXCEPT', 'WITH',
]);
const comparisons = new Set(['=', '<>', '!=', '<', '>', '<=', '>=']);
const arithmetic = new Map([['+', 1], ['-', 1], ['*', 2], ['/', 2], ['%', 2]]);
const ordinalTokens = new Set(['(', ')', '+', '-']);

function unsupported(): never {
  throw new SafeError('INVALID_ARGUMENT', { reason: 'unsupported_sql', path: '$.sql' });
}

export function quotePostgresIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

export type NativeDialect = 'oracle' | 'clickhouse';

function tokenize(sql: string, dialect?: NativeDialect | 'elasticsearch'): Token[] {
  if (Buffer.byteLength(sql) > 16384 || Buffer.from(sql).toString('utf8') !== sql) unsupported();
  // PostgreSQL's standard string mode is pinned by the connection. Reject all
  // other forms of quoting, comments and user-defined operator syntax.
  const pattern = /(?<space>[ \t\r\n]+)|(?<identifier>"(?:[^"\\\x00-\x1f\x7f]|"")+")|(?<string>'(?:[^'\\\x00-\x1f\x7f]|'')*')|(?<word>[A-Za-z_][A-Za-z0-9_$]*)|(?<parameter>\$[1-9][0-9]{0,2})|(?<number>[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|<=|>=|<>|!=|[.,()*+/%=;<>-]/y;
  const nativeToken = dialect === 'elasticsearch' ? /\?/y : dialect === 'oracle' ? /:[1-9][0-9]{0,2}/y :
    /`[A-Za-z_][A-Za-z0-9_$]{0,62}`|\{p[1-9][0-9]{0,2}:(?:Nullable\((?:String|Bool|U?Int(?:8|16|32|64)|Float(?:32|64)|Date|DateTime|UUID)\)|String|Bool|U?Int(?:8|16|32|64)|Float(?:32|64)|Date|DateTime|UUID)\}/y;
  const tokens: Token[] = [];
  let depth = 0;
  for (let start = 0; start < sql.length; start = pattern.lastIndex) {
    if (sql.startsWith('/*', start) || sql.startsWith('--', start)) unsupported();
    if (dialect) {
      nativeToken.lastIndex = start;
      const special = nativeToken.exec(sql);
      if (special) {
        const raw = special[0];
        pattern.lastIndex = nativeToken.lastIndex;
        if (tokens.length >= 1024 || /[A-Za-z0-9_$]/.test(sql[pattern.lastIndex] ?? '')) unsupported();
        tokens.push({ kind: raw[0] === '`' ? 'identifier' : 'parameter',
          text: raw, start, end: pattern.lastIndex });
        continue;
      }
    }
    const match = pattern.exec(sql);
    if (!match) unsupported();
    const groups = match.groups!;
    if (groups.space !== undefined) continue;
    const raw = match[0];
    if (tokens.length >= 1024 || (raw === '(' && ++depth > 32) || (raw === ')' && --depth < 0)) unsupported();
    const kind = groups.word !== undefined ? 'word' : groups.identifier !== undefined ? 'identifier' :
      groups.string !== undefined ? 'string' : groups.number !== undefined ? 'number' : groups.parameter !== undefined ? 'parameter' : 'symbol';
    if (kind === 'parameter' && dialect) unsupported();
    if (kind === 'parameter' && /[A-Za-z0-9_$]/.test(sql[pattern.lastIndex] ?? '')) unsupported();
    tokens.push({ kind, text: kind === 'word' ? raw.toUpperCase() : raw, start, end: pattern.lastIndex });
  }
  if (depth !== 0) unsupported();
  return tokens;
}

class SelectParser {
  private readonly tokens: Token[];
  readonly relations = new Map<string, PostgresSqlRelation>();
  private readonly edits: Edit[] = [];
  private readonly ordinalParams = new Set<number>();
  private readonly tableAliases = new Set<string>();
  private readonly columnQualifiers = new Set<string>();
  private readonly ctes = new Set<string>();
  private i = 0;

  constructor(private readonly sql: string, private readonly defaultSchema: string, private readonly allowedSchemas: readonly string[],
    private readonly dialect: 'postgres' | 'elasticsearch' | NativeDialect = 'postgres') {
    if (Buffer.byteLength(sql) > (dialect === 'postgres' ? 8192 : 16384) || !allowedSchemas.includes(defaultSchema)) unsupported();
    this.tokens = tokenize(sql);
  }

  private selectBlock(): void {
    this.expect('SELECT');
    if (!this.take('DISTINCT')) this.take('ALL');
    // Only the standalone version query can omit FROM on ClickHouse.
    if (this.dialect === 'clickhouse' && this.take('VERSION')) {
      this.expect('(');
      this.expect(')');
      this.alias();
      return;
    }
    this.list(() => this.projection());
    if (this.take('FROM')) {
      this.relation();
      if (this.dialect !== 'elasticsearch') while (this.join()) {}
    } else if (this.dialect !== 'postgres') unsupported();
    if (this.take('WHERE')) this.expression();
    if (this.take('GROUP')) {
      this.expect('BY');
      this.list(() => this.positionExpression());
    }
    if (this.take('HAVING')) this.expression();
  }

  private query(limit?: number): void {
    const local: string[] = [];
    if (this.dialect === 'postgres' && this.take('WITH')) {
      this.list(() => {
        const name = this.name(this.identifier());
        if (this.ctes.has(name)) unsupported();
        this.expect('AS');
        this.expect('(');
        this.query();
        this.expect(')');
        this.ctes.add(name);
        local.push(name);
      });
    }
    this.selectBlock();
    const clickhouseUnion = this.dialect === 'clickhouse' && this.current?.text === 'UNION';
    while (this.dialect !== 'elasticsearch' && this.take('UNION')) {
      if (!this.take('ALL')) this.take('DISTINCT');
      this.selectBlock();
    }
    for (const name of local) this.ctes.delete(name);
    if (this.take('ORDER')) {
      this.expect('BY');
      this.list(() => {
        this.positionExpression();
        if (!this.take('ASC')) this.take('DESC');
        if (this.take('NULLS') && !this.take('FIRST')) this.expect('LAST');
      });
    }
    const boundsStart = this.tokens[this.i - 1]!.end;
    const requested = this.take('LIMIT') ? this.integer() : undefined;
    const offset = this.take('OFFSET') ? this.integer() : undefined;
    // Cap only the outer data query. Inner queries and plans retain their own bounds.
    if (limit !== undefined && clickhouseUnion) {
      // In ClickHouse a trailing LIMIT belongs to the final branch. Preserve
      // that branch's bounds and apply the tool budget to the combined rows.
      this.edits.push({ start: 0, end: 0, text: 'SELECT * FROM (' },
        { start: this.tokens[this.i - 1].end, end: this.sql.length, text: ') LIMIT ' + limit });
    } else if (limit !== undefined) {
      const rowLimit = Math.min(limit, requested ?? limit);
      this.edits.push({ start: boundsStart, end: this.sql.length, text: ' LIMIT ' + rowLimit + (offset === undefined ? '' : ' OFFSET ' + offset) });
    }
  }

  parse(limit?: number): { text: string; placeholderOffsets: PostgresSqlPlaceholder[] } {
    this.query(limit);
    const end = this.tokens[this.i - 1].end;
    this.take(';');
    if (this.current || (this.dialect !== 'postgres' && [...this.columnQualifiers].some(name => !this.tableAliases.has(name)))) unsupported();
    let position = 0;
    let result = '';
    for (const edit of this.edits.sort((a, b) => a.start - b.start)) {
      result += this.sql.slice(position, edit.start) + edit.text;
      position = edit.end;
    }
    if (limit === undefined) result += this.sql.slice(position, end);
    const originalParams = this.tokens.filter(item => item.kind === 'parameter');
    // Generated relation and aggregate names contain no parameter tokens, so
    // their rewrites preserve the parameter sequence and only move offsets.
    const placeholderOffsets = tokenize(result).filter(item => item.kind === 'parameter').map(({ start, end, text }, index) => ({
      start, end, index: Number(text.slice(1)) - 1,
      ...(this.ordinalParams.has(originalParams[index].start) && { avoidOrdinal: true as const }),
    }));
    return { text: result, placeholderOffsets };
  }

  private get current(): Token | undefined { return this.tokens[this.i]; }

  private take(text: string): Token | undefined {
    const token = this.current;
    if (token?.text !== text) return undefined;
    this.i++;
    return token;
  }

  private expect(text: string): Token { return this.take(text) ?? unsupported(); }

  private list(item: () => void): void {
    item();
    while (this.take(',')) item();
  }

  private isIdentifier(token: Token | undefined): token is Token {
    return token?.kind === 'identifier' || (token?.kind === 'word' && !keywords.has(token.text));
  }

  private identifier(): Token {
    const token = this.current;
    if (!this.isIdentifier(token)) unsupported();
    const value = this.name(token);
    if (Buffer.byteLength(value) > (this.dialect === 'elasticsearch' ? 255 : 63)) unsupported();
    this.i++;
    return token;
  }

  private name(token: Token): string {
    return token.kind === 'word' ? token.text.toLowerCase() : token.text.slice(1, -1).replaceAll('""', '"');
  }

  private alias(): string | undefined {
    if (this.take('AS') || this.isIdentifier(this.current)) return this.name(this.identifier());
  }

  private projection(): void {
    if (this.take('*')) return;
    const [prefix, dot, star] = this.tokens.slice(this.i, this.i + 3);
    if (this.isIdentifier(prefix) && dot?.text === '.' && star?.text === '*') {
      this.columnQualifiers.add(this.name(this.identifier()));
      this.i += 2;
      return;
    }
    this.expression();
    this.alias();
  }

  private relation(): void {
    if (this.dialect !== 'elasticsearch' && this.take('(')) {
      this.query();
      this.expect(')');
      const alias = this.alias();
      if (!alias) unsupported();
      this.tableAliases.add(alias);
      return;
    }
    const first = this.identifier();
    if (this.dialect === 'elasticsearch') {
      if (this.name(first) !== this.defaultSchema) unsupported();
      this.edits.push({ start: first.start, end: first.end, text: quotePostgresIdentifier(this.defaultSchema) });
      this.tableAliases.add(this.alias() ?? this.defaultSchema);
      return;
    }
    const second = this.take('.') ? this.identifier() : undefined;
    const schema = second ? this.name(first) : this.defaultSchema;
    const table = this.name(second ?? first);
    if (!second && this.ctes.has(table)) {
      this.alias();
      return;
    }
    if (!this.allowedSchemas.includes(schema) || (this.dialect === 'postgres' && !postgresSchemaPattern.test(schema))) unsupported();
    const qualified = quotePostgresIdentifier(schema) + '.' + quotePostgresIdentifier(table);
    this.relations.set(qualified, { schema, table });
    // Qualify the relation and exclude inheritance children. The server also
    // verifies this exact physical relation before running the projection.
    this.edits.push({ start: first.start, end: (second ?? first).end, text: 'ONLY ' + qualified });
    this.tableAliases.add(this.alias() ?? table);
  }

  private join(): boolean {
    if (this.take('CROSS')) {
      this.expect('JOIN');
      this.relation();
      return true;
    }
    if (this.take('LEFT') || this.take('RIGHT') || this.take('FULL')) {
      this.take('OUTER');
      this.expect('JOIN');
    } else if (this.take('INNER')) this.expect('JOIN');
    else if (!this.take('JOIN')) return false;
    this.relation();
    this.expect('ON');
    this.expression();
    return true;
  }

  private expression(): void {
    this.and();
    while (this.take('OR')) this.and();
  }

  private positionExpression(): void {
    const start = this.i;
    this.expression();
    const tokens = this.tokens.slice(start, this.i).filter(token => !ordinalTokens.has(token.text));
    if (tokens.length === 1 && tokens[0].kind === 'parameter') this.ordinalParams.add(tokens[0].start);
  }

  private and(): void {
    this.predicate();
    while (this.take('AND')) this.predicate();
  }

  private predicate(): void {
    this.take('NOT');
    this.calculate();
    if (this.current && comparisons.has(this.current.text)) {
      this.i++;
      this.calculate();
    } else if (this.take('IS')) {
      this.take('NOT');
      if (!this.take('NULL') && !this.take('TRUE')) this.expect('FALSE');
    } else {
      const not = this.take('NOT');
      if (this.take('BETWEEN')) {
        this.calculate();
        this.expect('AND');
        this.calculate();
      } else if (this.take('IN')) {
        this.expect('(');
        if (this.dialect !== 'elasticsearch' && this.current?.text === 'SELECT') this.query();
        else this.list(() => this.calculate());
        this.expect(')');
      } else if (this.take('LIKE') || this.take('ILIKE')) this.calculate();
      else if (not) unsupported();
    }
  }

  private calculate(precedence = 1): void {
    if (!this.take('+')) this.take('-');
    this.atom();
    while (this.current) {
      const rank = arithmetic.get(this.current.text) ?? 0;
      if (rank < precedence) break;
      this.i++;
      this.calculate(rank + 1);
    }
  }

  private atom(): void {
    if (this.take('(')) {
      if (this.dialect !== 'elasticsearch' && this.current?.text === 'SELECT') this.query();
      else this.expression();
      this.expect(')');
      return;
    }
    if (this.dialect !== 'elasticsearch' && this.take('EXISTS')) {
      this.expect('(');
      this.query();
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
    const token = this.current;
    if (!token) unsupported();
    if (['number', 'string', 'parameter'].includes(token.kind) || ['TRUE', 'FALSE', 'NULL'].includes(token.text)) {
      this.i++;
      return;
    }
    this.identifier();
    if (this.take('.')) {
      this.columnQualifiers.add(this.name(token));
      this.identifier();
    } else if (this.take('(')) {
      if (this.dialect === 'postgres' && token.text === 'VERSION') {
        this.expect(')');
        this.edits.push({ start: token.start, end: token.end, text: 'pg_catalog.version' });
        return;
      }
      if (token.kind !== 'word' || !readFunctions.has(token.text)) unsupported();
      if (this.dialect !== 'elasticsearch' && !(this.dialect === 'postgres' && ['COALESCE', 'NULLIF'].includes(token.text))) {
        this.edits.push({ start: token.start, end: token.end, text: 'pg_catalog.' + token.text.toLowerCase() });
      }
      if (token.text !== 'COUNT' || !this.take('*')) {
        if (aggregateFunctions.has(token.text)) this.take('DISTINCT');
        this.list(() => this.expression());
      }
      this.expect(')');
    }
  }

  private integer(): number {
    const token = this.current;
    if (token?.kind !== 'number' || !/^[0-9]+$/.test(token.text) || !Number.isSafeInteger(Number(token.text))) unsupported();
    this.i++;
    return Number(token.text);
  }
}

// Elasticsearch SQL shares the SELECT grammar but has one concrete index,
// positional question marks and no PostgreSQL schema or inheritance syntax.
export function compileElasticSelect(sql: string, index: string, params: PostgresSqlValue[], limit: number) {
  let count = 0;
  const tokens = tokenize(sql, 'elasticsearch').map(token =>
    token.kind === 'parameter' ? '$' + ++count : sql.slice(token.start, token.end));
  if (count !== params.length) throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_sql_params', path: '$.params' });
  const parsed = new SelectParser(tokens.join(' '), index, [index], 'elasticsearch').parse(limit);
  let text = parsed.text;
  for (const { start, end } of parsed.placeholderOffsets.reverse()) text = text.slice(0, start) + '?' + text.slice(end);
  return { text, params };
}

export function parsePostgresSelectSql(sql: string, paramCount: number, limit: number, defaultSchema: string, allowedSchemas: readonly string[], prefix = '') {
  const parser = new SelectParser(sql, defaultSchema, allowedSchemas);
  const { text, placeholderOffsets } = parser.parse(prefix ? undefined : limit);
  const indexes = new Set(placeholderOffsets.map(item => item.index));
  if (indexes.size !== paramCount || [...indexes].some(index => index >= paramCount)) {
    throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_sql_params', path: '$.params' });
  }
  for (const item of placeholderOffsets) { item.start += prefix.length; item.end += prefix.length; }
  return { text: prefix + text, placeholderOffsets, relations: [...parser.relations.values()] };
}

function previewValue(value: PostgresSqlValue, avoidOrdinal?: true): string {
  const literal = typeof value === 'string' ?
    "E'" + value.replaceAll('\\', '\\\\').replaceAll("'", "''").replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t').replaceAll('\0', '\\000') + "'" :
    String(value).toUpperCase();
  // A bare PostgreSQL GROUP/ORDER BY constant is either positional or invalid.
  // Show a bound value at its location without turning it into that syntax.
  if (avoidOrdinal) {
    const type = typeof value === 'number' ? Number.isInteger(value) ? 'int8' : 'numeric' : typeof value === 'boolean' ? 'bool' : 'text';
    return 'CAST(' + literal + ' AS pg_catalog.' + type + ')';
  }
  // A negative value immediately after a minus must not form a SQL comment.
  return typeof value === 'number' && value < 0 ? '(' + literal + ')' : literal;
}

export function previewPostgresSql(text: string, offsets: readonly PostgresSqlPlaceholder[], params: readonly PostgresSqlValue[]): string {
  let result = '';
  let last = 0;
  for (const offset of offsets) {
    result += text.slice(last, offset.start) + previewValue(params[offset.index]!, offset.avoidOrdinal);
    last = offset.end;
  }
  return result + text.slice(last);
}

// Oracle and ClickHouse pass through the same SELECT grammar as PostgreSQL.
// Re-emit tokens rather than substituting text in SQL literals or identifiers.
export type NativeSelect = {
  engine: NativeDialect; text: string; params: PostgresSqlValue[]; relations: PostgresSqlRelation[];
};

export function compileNativeSelect(engine: NativeDialect, sql: string, params: PostgresSqlValue[], limit: number,
  schema: string, schemas: readonly string[], prefix = ''): NativeSelect {
  if (Buffer.byteLength(sql) > 8192) unsupported();
  const input = tokenize(sql, engine);
  if (input.at(-1)?.text === ';') input.pop();
  const tokens = input.map((token, index) => {
    const raw = sql.slice(token.start, token.end);
    if (token.kind === 'parameter') {
      const number = Number(raw.match(/\d+/)![0]);
      return '$' + number;
    }
    if (engine === 'clickhouse' && token.text === '(' && input[index - 1]?.text === 'COUNT' && input[index + 1]?.text === ')') return '( *';
    if (engine === 'clickhouse' && token.text === 'VERSION' && input[index + 1]?.text === '(') return 'VERSION';
    if (token.kind === 'string' || token.kind === 'number' || token.kind === 'symbol') return raw;
    if (token.kind === 'word' && (keywords.has(token.text) || token.text === 'NEXT' ||
        (readFunctions.has(token.text) && input[index + 1]?.text === '('))) return token.text;
    const name = token.kind === 'identifier' ? raw.slice(1, -1) : engine === 'oracle' ? token.text : raw;
    if (!/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(name)) unsupported();
    if (engine === 'oracle' && /^(?:NEXTVAL|CURRVAL|ROWID|ROWNUM|ORA_ROWSCN)$/i.test(name)) unsupported();
    return quotePostgresIdentifier(name);
  });
  const number = (token?: string) => {
    if (!token || !/^\d+$/.test(token) || !Number.isSafeInteger(Number(token))) unsupported();
    return Number(token);
  };
  let maxRows = limit;
  if (engine === 'oracle') {
    if (tokens.includes('LIMIT')) unsupported();
    const fetch = tokens.indexOf('FETCH');
    if (fetch !== -1) {
      const clause = tokens.slice(fetch);
      if (clause.length !== 5 || !['FIRST', 'NEXT'].includes(clause[1]) || !['ROW', 'ROWS'].includes(clause[3]) || clause[4] !== 'ONLY') unsupported();
      maxRows = Math.min(maxRows, number(clause[2]));
      tokens.splice(fetch);
    }
    const offset = tokens.indexOf('OFFSET');
    if (offset !== -1) {
      if (offset + 3 !== tokens.length || !['ROW', 'ROWS'].includes(tokens.at(-1)!)) unsupported();
      number(tokens[offset + 1]);
      tokens.pop();
    }
  }
  const parser = new SelectParser(tokens.join(' '), schema, schemas, engine);
  const parsed = parser.parse(prefix ? undefined : maxRows);
  const used = new Set(parsed.placeholderOffsets.map(p => p.index));
  if (used.size !== params.length || [...used].some(index => index >= params.length)) {
    throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_sql_params', path: '$.params' });
  }
  const compiled = tokenize(parsed.text);
  const bounds = engine === 'oracle' ? compiled.findIndex(token => token.text === 'LIMIT') : compiled.length;
  const body = compiled.slice(0, bounds);
  const inputs = input.filter(token => token.kind === 'parameter');
  const values: PostgresSqlValue[] = engine === 'oracle' ? [] : [...params];
  const output: string[] = [];
  let param = 0;
  for (let i = 0; i < body.length; i++) {
    const token = body[i];
    if (token.text === 'ONLY') continue;
    if (engine === 'clickhouse' && token.text === 'VERSION') {
      output.push('version');
      continue;
    }
    if (token.text === 'PG_CATALOG' && body[i + 1]?.text === '.' && readFunctions.has(body[i + 2]?.text)) {
      const fn = body[i + 2].text;
      output.push(engine === 'clickhouse' ? fn.toLowerCase() : fn);
      i += 2;
      continue;
    }
    if (token.kind === 'parameter') {
      const index = Number(token.text.slice(1)) - 1;
      if (engine === 'oracle') {
        const value = params[index];
        values.push(typeof value === 'boolean' ? Number(value) : value);
        output.push(':' + values.length);
      } else output.push(inputs[param++].text);
    } else output.push(token.text);
  }
  if (engine === 'oracle') {
    const rowCount = number(compiled[bounds + 1]?.text);
    const offset = compiled[bounds + 2]?.text === 'OFFSET' ? number(compiled[bounds + 3]?.text) : undefined;
    if (offset !== undefined) output.push('OFFSET ' + offset + ' ROWS');
    output.push('FETCH FIRST ' + rowCount + ' ROWS ONLY');
  }
  const text = prefix + output.join(' ');
  return { engine, text, params: values, relations: [...parser.relations.values()] };
}
