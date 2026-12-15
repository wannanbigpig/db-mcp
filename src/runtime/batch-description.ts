import type { SourceConfig } from '../config/v2.js';
import { SafeError } from './errors.js';
import { ListProgress, ListRow, ReadByteLimit } from './pagination.js';
import { authorize, type ReadPlan } from './policy.js';
import type { ReadAdapter } from './sources.js';
import { tableDescriptionSections } from './table-description.js';

type Metadata = { table: string; kind: string; name?: string; type?: string; comment?: string;
  columns?: string[]; unique?: boolean; partial?: boolean; referencedTable?: string };

export function describePlan(source: SourceConfig, input: Record<string, unknown>) {
  const tables = input.tables as string[] | undefined;
  const include = (input.include ?? []) as string[];
  const infer = include.includes('inferred_relationships');
  if (!!tables === !!input.table || (tables && new Set(tables).size !== tables.length) || (infer && (!tables || tables.length < 2))) {
    throw new SafeError('INVALID_ARGUMENT', { reason: 'invalid_value', path: '$.tables' });
  }
  // Validate the entire batch, including implicit dependencies, before taking a lease.
  const plans = (tables ?? [input.table]).map(table => authorize(source, 'describe_table', { ...input, table }));
  const plan = plans[0];
  if (tables) {
    plan.batch = plans.map(p => ({ table: p.target!, fields: p.fields }));
    delete plan.target;
    delete plan.fields;
  }
  const sections = tableDescriptionSections(source, infer ? [...include, 'indexes', 'foreign_keys'] : include);
  return { plan, sections, infer, include };
}
type Description = ReturnType<typeof describePlan>;

// One columns query per page (one transaction and worker on SQLite). For the
// optional sections reuse each engine's exact index and foreign-key policies.
export async function* readBatchDescription(adapter: ReadAdapter, source: SourceConfig, description: Description, signal: AbortSignal) {
  const { plan, sections } = description;
  const [start, offset] = Array.isArray(plan.position) ? plan.position : [sections[0].kind === 'table' ? '0:table' : 'column', 0];
  let waiting = true;
  let count = 0;
  for (const section of sections) {
    const columns = section.kind === 'column';
    const targets = columns ? [undefined] : plan.batch!;
    for (const [index, target] of targets.entries()) {
      const tag = columns ? 'column' : index + ':' + section.kind;
      if (waiting && tag !== start) continue;
      const position = waiting ? offset : 0;
      waiting = false;
      if (position && section.kind === 'table') continue;
      signal.throwIfAborted();
      if (source.engine === 'clickhouse' && section.kind === 'foreign_key') {
        if (position === 0) yield new ListRow({ table: target!.table, kind: 'unsupported', section: 'foreign_keys' }, [tag, 1]);
        continue;
      }
      const limit = Math.max(1, plan.limit - count);
      const read = { ...plan, tool: section.tool, position, limit, batch: columns ? plan.batch : undefined,
        target: target?.table, fields: target?.fields };
      for await (const item of adapter.read(read, signal)) {
        signal.throwIfAborted();
        if (item instanceof ReadByteLimit) { yield item; return; }
        if (!(item instanceof ListRow || item instanceof ListProgress) || typeof item.next !== 'number') {
          throw new SafeError('SOURCE_UNAVAILABLE');
        }
        if (item instanceof ListProgress) { yield new ListProgress([tag, item.next], item.reason); return; }
        const row = item.value as Metadata;
        const table = columns ? row.table : target!.table;
        yield new ListRow({ ...row, table, kind: section.kind }, [tag, item.next]);
        if (++count > plan.limit) return;
      }
    }
  }
}

const normalize = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const singular = (name: string) => normalize(name).replace(/ies$/, 'y').replace(/([^s])s$/, '$1');
function compatible(type: string) {
  const value = type.toLowerCase().replace(/^nullable\((.*)\)$/, '$1');
  return /^(?:(?:tiny|small|medium|big)?int(?:eger|[0-9]+)?|number)(?:\(\d+\))?(?: unsigned)?$/.test(value) ? 'integer' : value;
}

function* inferred(rows: Metadata[]) {
  const columns = rows.filter(row => row.kind === 'column');
  const ids = columns.filter(row => normalize(row.name!) === 'id');
  for (const row of columns) {
    const field = normalize(row.name!);
    if (!field.endsWith('_id') || rows.some(key => key.kind === 'foreign_key' && key.table === row.table && key.columns?.includes(row.name!))) continue;
    const type = row.type?.trim();
    if (!type) continue;
    const matches = ids.filter(id => id.table !== row.table && [normalize(id.table), singular(id.table)].includes(field.slice(0, -3)) &&
      id.type?.trim() && compatible(id.type.trim()) === compatible(type));
    if (matches.length !== 1) continue;
    const target = matches[0];
    const unique = rows.some(key => key.table === target.table && key.kind === 'index' && key.unique && !key.partial &&
      key.columns?.length === 1 && key.columns[0] === target.name);
    const comment = row.comment?.toLowerCase().includes(target.table.toLowerCase());
    yield { kind: 'inferred_relationship', inferred: true, table: row.table, columns: [row.name!],
      referencedTable: target.table, referencedColumns: [target.name!], confidence: unique ? 'high' : 'medium',
      evidence: ['name', 'type', ...(unique ? ['unique_index'] : []), ...(comment ? ['comment'] : [])] };
  }
}

export async function analyzeRelationships(adapter: ReadAdapter, source: SourceConfig, description: Description, signal: AbortSignal) {
  // Do not infer from a partial graph (e.g. a missing FK page). The graph is
  // bounded independently of the caller's page size, using the source limits.
  const { plan, include } = description;
  const { maxRows, maxResponseBytes, maxItemBytes } = source.budgets;
  const scan = { ...description, plan: { ...plan, position: undefined, limit: maxRows } };
  const rows: Metadata[] = [];
  let bytes = 0;
  for await (const item of readBatchDescription(adapter, source, scan, signal)) {
    if (!(item instanceof ListRow) || rows.length >= maxRows) throw new SafeError('BUDGET_EXCEEDED');
    const size = Buffer.byteLength(JSON.stringify(item.value));
    if (size > maxItemBytes || (bytes += size) > maxResponseBytes) throw new SafeError('BUDGET_EXCEEDED');
    rows.push(item.value as Metadata);
  }
  const visible = rows.filter(row => row.kind === 'column' || row.kind === 'table' ||
    include.includes(row.kind === 'index' ? 'indexes' : 'foreign_keys'));
  visible.push(...inferred(rows));
  return visible;
}
