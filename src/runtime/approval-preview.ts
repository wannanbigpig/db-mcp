import type { ReadPlan } from './policy.js';
import { formatRedisReadKey } from './redis-key.js';
import type { WritePlan } from './write-policy.js';

function escapeControls(text: string): string {
  return text.replace(/[\u007f-\u009f\p{Bidi_Control}\u2028\u2029]/gu, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

function format(details: object): string {
  // Keep top-level fields and individual batch items / pipeline stages on separate lines.
  // JSON.stringify escapes newlines in values, so only indentation is folded.
  return escapeControls(JSON.stringify(details, null, 2).replace(/\n {4}(?!\{) */g, ' '));
}

// MCP clients choose their own wrapping and button layout. Reserve space for the controls.
export function approvalPreview(details: object, summarize?: () => object): string {
  const text = format(details);
  if (!summarize) return text;
  const lines = text.split('\n').reduce((total, line) =>
    total + Math.ceil(line.replace(/[^\x00-\x7f]/g, 'xx').length / 64), 0);
  return lines <= 24 ? text : format({ notice: '内容较长，仅展示摘要，执行范围不变。', ...summarize() });
}

function label(text: string): string {
  const visible = text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  return visible.length > 96 ? visible.slice(0, 96) + '…' : visible;
}

export function readSummary(plan: ReadPlan) {
  const query = plan.nativeQuery;
  const tables = plan.mysqlSql?.tables ?? (plan.postgresSql ?? plan.relationalSql)?.relations.map(r => r.schema + '.' + r.table);
  const pipeline = query?.engine === 'mongodb' ? query.pipeline : undefined;
  const key = plan.redisKey && formatRedisReadKey(plan.redisKey);
  const action = plan.tool === 'mysql_explain' ? '查看预估执行计划' : pipeline ? '只读聚合' :
    query?.engine === 'redis' ? '只读命令 ' + query.command : '只读查询';
  return { action, tool: plan.tool, schema: plan.schema, target: plan.target && label(plan.target),
    ...(tables?.length ? { tables: label(tables.join(', ')) } : {}),
    ...(plan.mysqlSql?.databases.length ? { referencedDatabases: label(plan.mysqlSql.databases.join(', ')) } : {}),
    ...(pipeline && { stages: pipeline.map(stage => Object.keys(stage)[0]).join(' → ') }),
    ...(key !== undefined ? { key: label(typeof key === 'string' ? key : 'base64 ' + key.base64),
      ...(query?.engine === 'redis' && query.command === 'GET' && { bytes: plan.bytes }) } : { maxRows: plan.limit }) };
}

const actions = { insert: '新增', create: '创建', update: '更新', replace: '替换', delete: '删除' };
const quoted = (value: unknown) => escapeControls(JSON.stringify(value));

// Count non-ASCII characters as two columns. Break long keys and values explicitly,
// including tokens that a client may not wrap. Only generated labels start a line.
function wrap(text: string): string[] {
  const lines: string[] = [];
  let line = '', width = 0;
  for (const char of text) {
    const size = char.charCodeAt(0) > 127 ? 2 : 1;
    if (width + size > 60) {
      lines.push(line);
      line = '  ↳ ';
      width = 5;
    }
    line += char;
    width += size;
  }
  return [...lines, line];
}

function pack(parts: string[]): string[] {
  const lines: string[] = [];
  for (const part of parts) {
    const joined = lines.at(-1) + '  ' + part;
    if (lines.length && wrap(joined).length === 1) lines[lines.length - 1] = joined;
    else lines.push(...wrap(part));
  }
  return lines;
}

function versionDetail(plan: Extract<WritePlan, { versionColumn: string }>): string {
  return quoted(plan.versionColumn) + ' = ' + (plan.expectedVersion ?? 0) + (plan.action === 'update' ? '（有变更时 +1）' : '');
}

function changeLines(plan: WritePlan, index: number, sharedVersion: boolean): string[] {
  const number = '#' + (index + 1);
  if (sharedVersion && 'key' in plan) {
    const row = [number, quoted(plan.key)];
    if (plan.action !== 'delete') row.push('→ ' + quoted(plan.values));
    return pack(row);
  }
  const parts = [number + ' ' + actions[plan.action]];
  if (plan.engine === 'redis') {
    parts.push('键 ' + quoted(plan.target));
    if (plan.action !== 'create') parts.push('旧值 ' + quoted(plan.expectedValue), '原 TTL ' + quoted(plan.expectedTtl));
    if (plan.action !== 'delete') parts.push('新值 ' + quoted(plan.value), '新 TTL ' + quoted(plan.ttl));
  } else {
    if (plan.engine === 'elasticsearch') {
      parts.push('ID ' + quoted(plan.id));
      if (plan.action !== 'insert') parts.push('ifSeqNo ' + plan.ifSeqNo + ' · ifPrimaryTerm ' + plan.ifPrimaryTerm);
    } else if ('key' in plan) {
      parts.push('主键 ' + quoted(plan.key));
      parts.push(versionDetail(plan));
    }
    if (plan.action !== 'delete') parts.push('写入 ' + quoted(plan.values));
  }
  return pack(parts);
}

export function writeApprovalPages(operationId: string, plans: WritePlan[], changes: object[], batch: boolean): string[] {
  const first = plans[0];
  const { sourceId, engine, database } = first;
  const prompt = batch ? `请核对全部 ${plans.length} 项写入。按顺序执行，失败即停，已成功项不会回滚。` :
    '请核对以下变更并决定是否批准本次数据库写入。';
  const full = format({ operationId, ...(batch ? { sourceId, items: changes } : changes[0]) });
  if (full.split('\n').reduce((n, line) => n + wrap(line).length, 0) <= 19 &&
      !full.split(/\s+/).some(token => wrap(token).length > 1)) {
    return [prompt + '\n' + full];
  }

  // The write schema fixes the scope for a batch. Redis keys are per item.
  const scope = ['数据源 ' + quoted(sourceId) + ' · ' + engine];
  if (database !== undefined) scope.push('库 ' + quoted(database));
  if ('schema' in first) scope.push('Schema ' + quoted(first.schema));
  if (engine !== 'redis') scope.push('目标 ' + quoted(first.target));
  const context = pack(scope);
  const counts = new Map<string, number>();
  for (const plan of plans) {
    const action = actions[plan.action];
    counts.set(action, (counts.get(action) ?? 0) + 1);
  }
  const header = ['操作 ' + operationId, ...wrap('共 ' + plans.length + ' 项 · ' +
    Array.from(counts, ([action, count]) => action + ' ' + count).join(' · '))];
  if (batch) header.push('按序执行，失败即停，已成功项不会回滚。');
  if (context.length <= 6) header.push(...context);
  // Only lift identical conditions. Mixed batches keep the action and version beside each key.
  const sharedVersion = plans.length > 1 && 'key' in first && plans.every(plan =>
    'key' in plan && plan.action === first.action && plan.versionColumn === first.versionColumn &&
    plan.expectedVersion === first.expectedVersion);
  if (sharedVersion) {
    const columns = first.action === 'delete' ? '序号  主键' : '序号  主键 → 写入值';
    header.push(...pack(['全部 ' + versionDetail(first), columns]));
  }
  const capacity = 19 - header.length;
  const pages: string[][] = [[]];
  function append(lines: string[], title: string) {
    let page = pages[pages.length - 1];
    if (page.length && page.length + lines.length > capacity) pages.push(page = []);
    for (const line of lines) {
      if (page.length === capacity) pages.push(page = [title + '（续）']);
      page.push(line);
    }
  }
  if (context.length > 6) append(context, '操作范围');
  plans.forEach((plan, i) => append(changeLines(plan, i, sharedVersion), '#' + (i + 1) + ' ' + actions[plan.action]));
  return pages.map((page, i) => {
    const step = i + 1 < pages.length ? '核对后继续，尚未批准' : '核对后批准全部写入';
    return ['第 ' + (i + 1) + '/' + pages.length + ' 页 · ' + step, ...header, ...page].join('\n');
  });
}
