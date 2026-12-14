import assert from 'node:assert/strict';

type Row = Record<string, unknown>;
type Page = { rows: Row[]; truncated: boolean; nextCursor?: string };

export async function verifyTableDescription(call: (args: Row) => Promise<Page>,
  expected: { table: Row; columns: Row[]; indexes: Row[]; foreignKeys?: Row[] }, limit = 2) {
  const rows: Row[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await call({ include: ['table_comment', 'indexes', 'foreign_keys'], limit, cursor });
    assert.ok(page.rows.length <= limit);
    assert.equal(page.truncated, Boolean(page.nextCursor));
    rows.push(...page.rows);
    cursor = page.nextCursor;
    if (cursor) {
      assert.ok(!seen.has(cursor), 'cursor must advance, including on filtered pages');
      seen.add(cursor);
    }
  } while (cursor);
  assert.deepEqual(rows, [
    { kind: 'table', ...expected.table },
    ...expected.columns.map(row => ({ kind: 'column', ...row })),
    ...expected.indexes.map(row => ({ kind: 'index', ...row })),
    ...(expected.foreignKeys ? expected.foreignKeys.map(row => ({ kind: 'foreign_key', ...row })) :
      [{ kind: 'unsupported', section: 'foreign_keys' }]),
  ]);
}
