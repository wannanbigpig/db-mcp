import { z } from 'zod';

export const maxBatchItems = 100;

// Keep the MCP input an object with sourceId at the root. A batch cannot
// change source, database, schema or target object between items.
export function writeInput(scope: z.ZodRawShape, fields: Record<string, z.ZodType>): z.ZodObject {
  const item = z.strictObject(fields);
  const names = Object.keys(fields);
  const required = names.filter(key => !fields[key].safeParse(undefined).success);
  return z.strictObject({
    ...scope, ...item.partial().shape,
    items: z.array(item).min(1).max(maxBatchItems).optional()
      .describe('批量写入时传入，每项独立提供 action、目标键、条件及所需值。不能与顶层单笔字段混用。按顺序执行，失败即停，已成功项不回滚。'),
  }).superRefine((input, ctx) => {
    if (input.items !== undefined) {
      if (names.some(key => Object.hasOwn(input, key))) ctx.addIssue({ code: 'custom', path: ['items'] });
      return;
    }
    for (const key of required) {
      if (Reflect.get(input, key) === undefined) ctx.addIssue({ code: 'invalid_type', expected: 'nonoptional', path: [key] });
    }
  }).meta({
    // superRefine is runtime-only. Publish the same exclusive forms in
    // draft-07 while keeping sourceId and all properties on the root object.
    if: { required: ['items'] },
    then: { properties: Object.fromEntries(names.map(name => [name, false])) },
    else: { required },
  });
}
