import { isUtf8 } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { ReadPlan } from './policy.js';

export const maskingSchema = z.object({
  fields: z.array(z.string().max(256).regex(/^[\p{L}\p{N}_@$-]+(?:\.[\p{L}\p{N}_@$-]+)*$/u)).max(128).optional()
    .describe('Additional case-insensitive field names or dotted paths to fully redact. Arrays do not add a path component.'),
}).strict().describe('Enable built-in result masking. Omit to leave query results unchanged.');

const hidden = '[REDACTED]';
const dataTools = new Set(['select_rows', 'mysql_select', 'mysql_select_raw_sql', 'mongodb_find', 'mongodb_find_one',
  'mongodb_find_raw', 'mongodb_aggregate', 'es_query_dsl', 'es_select_raw_sql', 'es_search', 'es_get_document', 'es_aggregate']);
const bsonTags = new Set(['$binary', '$uuid', '$numberLong', '$numberInt', '$numberDouble', '$numberDecimal', '$date',
  '$timestamp', '$oid', '$regularExpression', '$minKey', '$maxKey', '$symbol', '$code', '$ref', '$undefined']);

// Carry the driver's result type without reserving a user-visible column name.
// JSON strings and plain SQL text can otherwise be indistinguishable.
const jsonColumns = Symbol('jsonColumns');
export function markJsonColumns(row: object, columns: ReadonlySet<string>) {
  Object.defineProperty(row, jsonColumns, { value: columns });
}

// Node 22 supports source-aware parsing and raw JSON. Never round unmasked
// numbers when rewriting a JSON column returned by a SQL driver as text.
const exactJson = JSON as typeof JSON & {
  rawJSON(value: string): object;
  isRawJSON(value: unknown): value is { rawJSON: string };
};
function preserveNumber(_key: string, value: unknown, context?: { source: string }) {
  return typeof value === 'number' ? exactJson.rawJSON(context!.source) : value;
}

function fieldKind(field: string) {
  const name = field.replace(/[_\s-]/g, '').toLowerCase();
  if (/password|passwd|passphrase|secret|token|apikey|privatekey|authorization|credential|sessionid|cookie|密码|密钥|令牌|(?:pwd|jwt|bearer)$/.test(name)) return 'secret';
  if (/(?:phone|mobile|^tel)(?:number|no)?$|手机|电话/.test(name)) return 'phone';
  if (/(?:mail|emailaddress)$|邮箱|电子邮件/.test(name)) return 'email';
  if (/(?:idcard|identitycard|nationalid|identitynumber|idnumber|ssn)(?:number|no)?$|身份证/.test(name)) return 'identity';
  if (/(?:cardnumber|cardno|bankcard|creditcard|debitcard|bankaccount)(?:number|no)?$|银行卡/.test(name)) return 'card';
}
type Kind = ReturnType<typeof fieldKind>;

const credentials = /\b(?:bearer|basic)\s+\S|(?:password|passwd|pwd|token|secret|api[_-]?key|authorization)["']?\s*[:=]|\beyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [^-\n]{0,48}PRIVATE KEY-----/i;
const email = /[a-z0-9._%+-]{1,64}@([a-z0-9.-]{1,253}\.[a-z]{2,63})/gi;
const phone = /(?<!\d)(?:\+?86[ -]?)?(1[3-9]\d)[ -]?\d{4}[ -]?(\d{4})(?!\d)/g;
const identity = /(?<!\d)(\d{6})(?:18|19|20)\d{6}(\d{3}[\dXx])(?!\d)/g;
const card = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
const binaryControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function maskText(text: string, kind?: Kind): string {
  if (kind === 'secret' || credentials.test(text)) return hidden;
  // Do not expose a second unrecognised address/value in a named field.
  if (kind) {
    const pattern = { phone, email, identity, card }[kind];
    const matches = text.match(pattern);
    if (!matches || matches[0] !== text) return hidden;
  }
  if (text.includes('@')) text = text.replace(email, (address: string, domain: string) =>
    address.slice(0, Math.min(2, address.indexOf('@') - 1)) + '***@' + domain);
  return text.replace(phone, '$1****$2')
    .replace(identity, '$1********$2')
    .replace(card, value => {
      const digits = value.replace(/\D/g, '');
      return digits.slice(0, 4) + ' **** **** ' + digits.slice(-4);
    });
}

function maskRedis(row: Record<string, unknown>, kind: (name: string) => Kind, visit: (value: unknown, path: string) => unknown) {
  // A suffix, short prefix or binary value cannot be classified safely. Never
  // send the original Base64, even when a caller chooses arbitrary offsets.
  const sensitiveKey = typeof row.key !== 'string' || binaryControls.test(row.key) || kind('key') || row.key.split(':').some(part => kind(part));
  const key = sensitiveKey ? hidden : visit(row.key, 'key');
  if (typeof row.value !== 'string') return { ...row, key };
  let masked = hidden;
  if (!sensitiveKey && key === row.key && row.complete === true && row.offset === 0 && row.hasMore === false) {
    const bytes = Buffer.from(row.value, 'base64');
    const text = isUtf8(bytes) ? bytes.toString('utf8') : undefined;
    if (text !== undefined && !binaryControls.test(text)) masked = String(visit(text, 'value'));
  }
  const value = Buffer.from(masked).toString('base64');
  return value === row.value ? { ...row, key } :
    { ...row, key, value, bytes: Buffer.byteLength(masked), masked: true };
}

export function maskReadRow(config: z.infer<typeof maskingSchema>, plan: ReadPlan, value: unknown): unknown {
  if (plan.tool === 'ping') return value;
  const fields = new Set(config.fields?.map(name => name.toLowerCase()));
  const mongo = plan.tool.startsWith('mongodb_');
  const typedJson = (value as { [jsonColumns]?: ReadonlySet<string> } | null)?.[jsonColumns];
  function rule(name: string, parent = ''): Kind {
    // Bound dotted-path expansion even for arbitrary document keys and SQL aliases.
    if (name.length > 256) return 'secret';
    let path = parent;
    let kind: Kind;
    for (const part of name.toLowerCase().split('.')) {
      path = path ? path + '.' + part : part;
      if (fields.has(path) || fields.has(part)) return 'secret';
      kind ??= fieldKind(part);
    }
    return kind;
  }

  function visit(item: unknown, path: string, depth = 0, kind?: Kind): unknown {
    if (item == null) return item;
    if (depth > 32 || kind === 'secret' || item instanceof Uint8Array) return hidden;
    if (typeof item === 'string') {
      if (!kind && /^\s*[\[{]/.test(item)) {
        try {
          const json = JSON.parse(item, preserveNumber);
          return JSON.stringify(visit(json, path, depth + 1));
        } catch { return hidden; }
      }
      return maskText(item, kind);
    }
    if (typeof item === 'number' || typeof item === 'bigint' || exactJson.isRawJSON(item)) {
      const text = typeof item === 'object' ? item.rawJSON : String(item);
      const masked = /^\d+$/.test(text) ? maskText(text, kind) : kind ? hidden : text;
      return masked === text ? item : masked;
    }
    if (kind) return hidden;
    if (item instanceof Date || typeof item !== 'object') return item;
    if (Array.isArray(item)) return item.map(child => visit(child, path, depth + 1));
    if (mongo && Object.keys(item).length === 1) {
      // Canonical Extended JSON dates store epoch milliseconds as a 13-digit
      // string. Keep actual timestamps and ObjectIds usable for subsequent reads.
      if ('$date' in item && item.$date && typeof item.$date === 'object' && Object.keys(item.$date).length === 1 &&
          '$numberLong' in item.$date && typeof item.$date.$numberLong === 'string' && /^-?\d+$/.test(item.$date.$numberLong) &&
          !rule('$date.$numberLong', path)) return item;
      if ('$oid' in item && typeof item.$oid === 'string' && /^[a-f0-9]{24}$/i.test(item.$oid) && !rule('$oid', path)) return item;
    }
    // Object.fromEntries defines data properties even for untrusted "__proto__".
    const masked = Object.fromEntries(Object.entries(item).map(([key, child]) => {
      const name = depth === 0 && key === 'key' && plan.tool === 'es_aggregate' ? plan.elastic?.field ?? key : key;
      const source = depth === 0 && key === '_source' && (plan.tool === 'es_get_document' || plan.tool === 'es_search' || plan.tool === 'es_query_dsl');
      const next = source ? '' : (path ? path + '.' : '') + name.toLowerCase();
      const childKind = rule(name, path);
      if (depth === 0 && typedJson?.has(key) && typeof child === 'string') {
        try { return [key, JSON.stringify(visit(JSON.parse(child, preserveNumber), next, depth + 1, childKind))]; }
        catch { return [key, JSON.stringify(hidden)]; }
      }
      if (key === '$binary' || key === 'base64') return [key, hidden];
      return [key, visit(child, next, depth + 1, childKind)];
    }));
    // Rewriting part of a BSON scalar (e.g. $numberLong or $binary) makes
    // the entire document undecodable. Keep its original tag or redact it whole.
    return mongo && depth > 0 && Object.keys(item).some(key => bsonTags.has(key)) &&
      !isDeepStrictEqual(item, masked) ? hidden : masked;
  }

  // Native plans may include predicates with bound literals in the optimizer output.
  if (dataTools.has(plan.tool) || (plan.tool === 'mysql_explain' && (plan.mysqlSql || plan.postgresSql || plan.relationalSql))) return visit(value, '');
  if (!value || typeof value !== 'object') return value;
  if (plan.tool.startsWith('redis_')) {
    return maskRedis(value as Record<string, unknown>, rule, (text, name) => visit(text, '', 0, rule(name)));
  }
  // Leave catalog identifiers, structural attributes and protocol fields intact.
  if ('comment' in value && typeof value.comment === 'string') return { ...value, comment: maskText(value.comment, rule('comment')) };
  return value;
}
