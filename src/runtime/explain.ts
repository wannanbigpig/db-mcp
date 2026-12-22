import { SafeError } from './errors.js';

export const explainFormats = ['TRADITIONAL', 'JSON', 'TREE', 'TEXT', 'XML', 'YAML', 'QUERY PLAN', 'BYTECODE',
  'PLAN', 'PIPELINE', 'AST', 'SYNTAX', 'ESTIMATE'] as const;
type ExplainEngine = 'mysql' | 'mariadb' | 'sqlite' | 'postgres' | 'clickhouse';

const formats = {
  mysql: ['TRADITIONAL', 'JSON', 'TREE'],
  mariadb: ['TRADITIONAL', 'JSON'],
  sqlite: ['QUERY PLAN', 'BYTECODE'],
  postgres: ['TEXT', 'JSON', 'YAML', 'XML'],
  clickhouse: ['PLAN', 'PIPELINE', 'AST', 'SYNTAX', 'ESTIMATE'],
};

// Rebuild every prefix from fixed tokens. The dialect parser must still accept
// the entire remaining query, including all database references and bindings.
export function splitExplain(engine: ExplainEngine, sql: string, requested?: unknown) {
  const analyze = engine === 'mysql' && /^\s*EXPLAIN\s+ANALYZE\b\s*/i.exec(sql);
  const head = analyze || (engine === 'mysql' || engine === 'mariadb' ? /^\s*(?:EXPLAIN|DESCRIBE|DESC)\b\s*/i : /^\s*EXPLAIN\b\s*/i).exec(sql);
  let body = head ? sql.slice(head[0].length) : sql;
  let inline: string | undefined;
  let verbose = false;
  if (head) {
    if (engine === 'mysql' || engine === 'mariadb') {
      const match = /^FORMAT\s*=\s*([a-z]+)\b\s*/i.exec(body);
      if (match) { inline = match[1].toUpperCase(); body = body.slice(match[0].length); }
    } else if (engine === 'sqlite') {
      const plan = /^QUERY\s+PLAN\b\s*/i.exec(body);
      inline = plan ? 'QUERY PLAN' : 'BYTECODE';
      if (plan) body = body.slice(plan[0].length);
    } else if (engine === 'postgres') {
      const options = /^\(([^()]*)\)\s*/.exec(body);
      if (options) {
        for (const value of options[1].split(',')) {
          const option = value.trim().toUpperCase();
          if (option === 'VERBOSE' && !verbose) verbose = true;
          else if (/^FORMAT\s+[A-Z]+$/.test(option) && !inline) inline = option.split(/\s+/)[1];
          else throw new SafeError('INVALID_ARGUMENT', { reason: 'unsupported_sql', path: '$.sql' });
        }
        body = body.slice(options[0].length);
      } else if (/^VERBOSE\s+/i.test(body)) {
        verbose = true;
        body = body.replace(/^VERBOSE\s+/i, '');
      }
    } else {
      const kind = /^(PLAN|PIPELINE|AST|SYNTAX|ESTIMATE)\b\s*/i.exec(body);
      if (kind) { inline = kind[1].toUpperCase(); body = body.slice(kind[0].length); }
    }
  }
  const chosen = typeof requested === 'string' ? requested.trim().toUpperCase() : requested;
  if (analyze) {
    if ((inline && inline !== 'TREE') || (chosen !== undefined && chosen !== 'TREE')) {
      throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_value', path: '$.format' });
    }
    // MySQL 8.0.18–8.0.20 support ANALYZE only without an explicit format.
    return { body, prefix: inline || chosen ? 'EXPLAIN ANALYZE FORMAT=TREE ' : 'EXPLAIN ANALYZE ', analyze: true as const };
  }
  const format = formats[engine].find(name => name === (chosen === undefined ? inline ?? formats[engine][0] : chosen));
  if (!format || (inline && format !== inline)) throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_value', path: '$.format' });
  const prefix = engine === 'sqlite' ? (format === 'BYTECODE' ? 'EXPLAIN ' : 'EXPLAIN QUERY PLAN ') :
    engine === 'postgres' ? 'EXPLAIN (' + (verbose ? 'VERBOSE, ' : '') + 'FORMAT ' + format + ') ' :
    engine === 'clickhouse' ? 'EXPLAIN ' + format + ' ' : 'EXPLAIN FORMAT=' + format + ' ';
  return { body, prefix };
}
