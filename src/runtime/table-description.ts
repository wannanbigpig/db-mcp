import type { SourceConfig } from '../config/v2.js';
import { SafeError } from './errors.js';
import { ListProgress, ListRow, ReadByteLimit } from './pagination.js';
import type { ReadPlan } from './policy.js';
import type { ReadAdapter } from './sources.js';
import { sourceAllows } from './tool-catalog.js';

const sections = [
  { kind: 'table', option: 'table_comment', tool: 'list_tables' },
  { kind: 'column', tool: 'describe_table' },
  { kind: 'index', option: 'indexes', tool: 'list_indexes' },
  { kind: 'foreign_key', option: 'foreign_keys', tool: 'list_foreign_keys' },
] as const;
type Section = (typeof sections)[number];

export function tableDescriptionSections(source: SourceConfig, include: readonly string[]): Section[] {
  const selected = sections.filter(section => !('option' in section) || include.includes(section.option));
  for (const section of selected) {
    if (source.engine === 'clickhouse' && section.kind === 'foreign_key') continue;
    if (!sourceAllows(source, section.tool)) throw new SafeError('SCOPE_DENIED');
  }
  return selected;
}

// Wrap the existing catalog streams so one signed cursor, deadline and byte budget
// cover every section, including Oracle pages containing only filtered entries.
export async function* readTableDescription(adapter: ReadAdapter, plan: ReadPlan, selected: Section[],
  engine: SourceConfig['engine'], signal: AbortSignal): AsyncIterable<ListRow | ListProgress | ReadByteLimit> {
  const [start, offset] = Array.isArray(plan.position) ? plan.position : [selected[0].kind, 0];
  let returned = 0;
  for (const section of selected.slice(selected.findIndex(section => section.kind === start))) {
    signal.throwIfAborted();
    const position = section.kind === start ? offset : 0;
    if (engine === 'clickhouse' && section.kind === 'foreign_key') {
      if (position === 0) yield new ListRow({ kind: 'unsupported', section: 'foreign_keys' }, [section.kind, 1]);
      continue;
    }
    if (section.kind === 'table' && position > 0) continue;
    const limit = section.kind === 'table' ? 1 : Math.max(1, plan.limit - returned);
    for await (const item of adapter.read({ ...plan, tool: section.tool, limit, position }, signal)) {
      if (item instanceof ReadByteLimit) { yield item; return; }
      if (!(item instanceof ListRow || item instanceof ListProgress) || typeof item.next !== 'number') {
        throw new Error('Expected a paginated SQL catalog row');
      }
      if (item instanceof ListProgress) {
        yield new ListProgress([section.kind, item.next], item.reason);
        return;
      }
      returned++;
      yield new ListRow({ kind: section.kind, ...(item.value as Record<string, unknown>) }, [section.kind, item.next]);
    }
  }
}
