# db-mcp tool reference

[Home](../README.en.md) · [中文](TOOLS.md) · [Configuration](CONFIGURATION.en.md) · [Writes and recovery](WRITES.md)

[Sources and connections](#sources-and-connections) · [SQL databases](#sql-databases) · [Redis](#redis) · [MongoDB](#mongodb) · [Elasticsearch](#elasticsearch) · [Controlled writes](#controlled-writes) · [Pagination and errors](#pagination-and-errors)

The JSON examples show tool arguments. Substitute authorized source IDs, databases, tables and fields. **Check `enabledTools` for the target source in `list_sources`**. The client’s tool list may include tools available only on other sources.

Table and document reads, aggregations and Redis scans default to **100** results when you omit the tool's `limit` argument. Set `limit` to request another size, subject to the source's `maxRows` and byte budgets. SQL limits apply to the outer result. Subqueries retain their own limits. The engine may scan more rows than it returns.

## Sources and connections

| Tool | When to use it | Contacts the database |
| --- | --- | --- |
| `list_sources` | Inspect IDs, purposes, status, default databases, `readScope`, `enabledTools` and `maxRows`. Defaults to 50 sources per page | No |
| `select_source` | Send `{}` to confirm the source or reuse the choice in an identified Codex thread. Send `{"switchSource":true}` to switch | No |
| `server_runtime_status` | Send `{}` to check connection budgets, concurrency, queues and configuration reload status | No |
| `ping` | Send only `sourceId` for a live, read-only check on any driver | Yes |
| `list_databases` | Page through permitted database names or Redis database numbers on a multi-database source | Yes |

- If the target is unclear, check `list_sources.selectedSourceId` first. If there is no selection, show the candidate IDs in chat before calling `select_source`. Multi-source sessions require MCP forms for first use and source changes. Choosing a different source stops the original request. For one source, pass its `sourceId` directly.
- Stop the batch if the form times out, is declined or cancelled, or returns no valid ID. The previous selection remains available. When the user requests a retry, call `select_source` with `{"switchSource":true}` to reopen the form.
- Multi-database MySQL, MariaDB, MongoDB and Redis sources accept `database`. Omit it to use the default. Other SQL sources use the configured database. Elasticsearch uses `index`.
- Writable entries in `list_sources` include `writeActions` and `approvalMode`. If the form does not complete, check the error for candidate IDs and use `list_sources` to page through longer lists.
- An explicit `access.allowedTools` list must include each tool you use, including `ping`. If a reload reports `configReloadError`, verify which permissions are still in effect.

To check the reporting source, call `ping`.

```json
{ "sourceId": "reports" }
```

Success returns `[{"ok":true}]` in `rows`. Check table and write permissions separately. The first ping uses the connection probe. Later pings check the live database again. A ping resets the idle timer. Viewing status or selecting a source leaves it unchanged. Idle connections and SSH tunnels close after 10 minutes by default and reopen on demand.

After a transient failure, wait for the retry interval to end. If authentication or certificate errors leave a source `unavailable` on first use, update its configuration or credential files and retry. Restart the MCP process if you fixed only the database side. After a SQLite file replacement, probes and reads return `SCHEMA_CHANGED` with `sqlite_file_changed`. Restore the original file to retry or set a different `filename` for the new file.

## SQL databases

MySQL, MariaDB, SQLite, PostgreSQL, Oracle and ClickHouse share the tools below, with exceptions noted in the table. Start with `list_tables`, check fields with `describe_table` and read data with `select_rows`.

| Tool | Inputs and results |
| --- | --- |
| `list_schemas` | Authorized namespaces for PostgreSQL, Oracle and ClickHouse. Tools that accept `schema` use `defaultSchema` if omitted |
| `list_tables` | Names, types and available comments for authorized tables and views whose names work with the structured tools |
| `describe_table` | Pass `table` for column names, types, nullability and available comments. See `include` below |
| `list_indexes` | Pass `table` for indexes and ordered fields. ClickHouse exposes primary and data skipping indexes. Its primary key can contain duplicates |
| `list_foreign_keys` | Complete relationships with all columns authorized on both ends. Unavailable on ClickHouse |
| `select_rows` | Pass `table` and optionally `columns`, `where`, `orderBy` and `limit`. A `null` equality filter means `IS NULL` |
| `mysql_explain` | Structured and native plans for MySQL, MariaDB, SQLite and PostgreSQL. Native plans only for ClickHouse |
| `mysql_select_raw_sql` | One read-only `SELECT` on any of the six SQL engines. Disabled by default. Uses session approval |

### Read structure and comments together

Use `describe_table` to combine table comments, columns, indexes and foreign keys in one paginated result.

```json
{
  "sourceId": "reports",
  "table": "orders",
  "include": ["table_comment", "indexes", "foreign_keys"],
  "limit": 50
}
```

- Omit `include` to get columns only. With `include`, `kind` identifies each row as `table`, `column`, `index` or `foreign_key`. All sections share one page size, response byte budget and cursor.
- `table_comment`, `indexes` and `foreign_keys` require access to `list_tables`, `list_indexes` and `list_foreign_keys` respectively. SQLite has no native table or column comments. ClickHouse returns `{"kind":"unsupported","section":"foreign_keys"}` when asked to include foreign keys.

### Batch descriptions and relationship inference

Pass either `table` or `tables` to `describe_table`. A batch accepts 1–32 distinct table names in the same database and schema. Authorization covers the entire batch before any read. Each row has a `table` and a `kind`. Keep table order and `include` unchanged when continuing a page.

```json
{
  "sourceId": "reports",
  "tables": ["orders", "users"],
  "include": ["table_comment", "indexes", "foreign_keys", "inferred_relationships"]
}
```

Omit `include` for columns alone. Network SQL drivers combine column lookups per page. SQLite uses one worker and one read transaction. Other sections reuse each table's permission checks. All sections share a single request deadline, row limit and byte budget.

Inference requires at least two tables, access to `list_indexes` and, where supported, `list_foreign_keys`. Only visible fields in the supplied tables are candidates, for example `orders.user_id` and `users.id`. Matching names and compatible types must identify a single target. A unique single-column index raises confidence. Comments can provide additional evidence. Ambiguous matches and columns already covered by visible foreign keys are skipped. Use fewer tables if the complete metadata exceeds the source budget.

Suggestions carry `kind: "inferred_relationship"`, `inferred: true`, `confidence` and `evidence`. Only `kind: "foreign_key"` identifies a declared constraint. Inference skips pairs where either column lacks a declared type, including untyped SQLite columns.

With sufficient cache capacity, pages for the same database, schema, ordered table list and `include` selection can share a single analysis. Pass `"refresh": true` on the first page to [refresh the source's metadata cache](CONFIGURATION.en.md#schema-cache), then omit it on subsequent pages.

### Structured queries and compatibility

The same arguments work with `select_rows` and the MySQL and MariaDB tool `mysql_select`.

```json
{ "sourceId": "reports", "table": "v_report_safe", "columns": ["id", "name"], "where": { "id": 1 }, "limit": 10 }
```

Use `"orderBy": [{"field":"id","direction":"desc"}]` for sorting. All projected, filtered and sorted fields must be authorized. MySQL JSON columns, PostgreSQL `json` and `jsonb` columns, and Oracle native JSON columns in `select_rows` return text to preserve numeric precision. JSON null is the string `"null"`. SQL NULL remains `null`. Masked PostgreSQL JSON numeric scalars become quoted JSON strings. Use a lossless JSON parser for exact numbers.

MySQL and MariaDB retain the existing tool names and response formats. An allowlist checks the exact name called. Grant shared tool names separately.

| Existing tool | Shared tool | Existing behavior |
| --- | --- | --- |
| `mysql_list_tables` | `list_tables` | Table and view names and types |
| `mysql_describe_table` | `describe_table` | Column names, types and nullability |
| `mysql_list_indexes` | `list_indexes` | Index names, column order, uniqueness, type and estimated cardinality. Shows only indexes with all key columns authorized |
| `mysql_select` | `select_rows` | Parameterized reads on authorized tables and views |

Call `mysql_explain` to examine a lookup by `id` on a base table. The `limit` applies to the query being planned.

```json
{ "sourceId": "reports", "table": "orders", "columns": ["id"], "where": { "id": 1 }, "limit": 1 }
```

Structured MySQL queries use [`EXPLAIN FORMAT=TRADITIONAL`](https://dev.mysql.com/doc/refman/8.4/en/explain.html). Full column access exposes candidate indexes, chosen indexes and optimizer notes. A column allowlist hides index and partition details. PostgreSQL accepts `schema` and uses `EXPLAIN (FORMAT JSON)` to return the plan node `type` and estimated `rows`.

### Native SQL estimated plans

Use a [read-only MCP source](CONFIGURATION.en.md#native-sql) with both `mysql_explain` and `mysql_select_raw_sql` in `enabledTools`. Supply one supported `SELECT` with or without an `EXPLAIN` prefix. Estimated plans share approval with native SQL. The tool rejects writes and multiple statements. Oracle [EXPLAIN PLAN](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/EXPLAIN-PLAN.html) stores plan rows in a table, so this tool excludes Oracle.

| Engine | `format` values, default first | Example prefix |
| --- | --- | --- |
| MySQL | `TRADITIONAL`, `JSON`, `TREE` | `EXPLAIN FORMAT=TREE` |
| MariaDB | `TRADITIONAL`, `JSON` | `EXPLAIN FORMAT=JSON` |
| PostgreSQL | `TEXT`, `JSON`, `XML`, `YAML` | `EXPLAIN (VERBOSE, FORMAT JSON)` |
| SQLite | `QUERY PLAN`, `BYTECODE` | `EXPLAIN QUERY PLAN` or `EXPLAIN` for bytecode |
| ClickHouse | `PLAN`, `PIPELINE`, `AST`, `SYNTAX`, `ESTIMATE` | `EXPLAIN PIPELINE` |

This example uses MySQL.

```json
{
  "sourceId": "reports-sql",
  "sql": "SELECT a.id FROM tasks a WHERE a.due_at <= UTC_TIMESTAMP(3) + INTERVAL 8 HOUR AND EXISTS (SELECT 1 FROM events e WHERE e.task_id = a.id AND JSON_UNQUOTE(JSON_EXTRACT(e.payload, '$.version')) = ?) ORDER BY a.due_at, a.id LIMIT 1 FOR UPDATE SKIP LOCKED",
  "params": ["2"],
  "format": "JSON"
}
```

- The same placeholders and `database` and `schema` rules apply as for native SQL below. Omit `table`, `columns`, `where`, `orderBy` and the tool's `limit` argument. If you supply a format in both places, the values must agree.
- The tool preserves the original SQL `LIMIT` or its absence. Check `truncated` for row and byte limits on the plan itself. MySQL returns `JSON` and `TREE` plans in `rows[0].EXPLAIN`.
- MySQL and MariaDB allow `FOR UPDATE SKIP LOCKED` in estimated plans. Regular reads still reject locking clauses. Syntax and format availability depend on the database version.

### MySQL actual execution plans

Only MySQL supports [`EXPLAIN ANALYZE`](https://dev.mysql.com/doc/refman/8.0/en/explain.html#explain-analyze) in `mysql_explain.sql`. Enable both tools required for native estimates. MySQL 8.0.18 and later return a `TREE` plan. From 8.0.21, you can explicitly specify `FORMAT=TREE` or pass `"format": "TREE"`.

```json
{
  "sourceId": "reports-sql",
  "sql": "EXPLAIN ANALYZE SELECT id FROM tasks WHERE status = ? LIMIT 20",
  "params": ["pending"]
}
```

**The user must check the box for each call**, including repeated and concurrent requests. The form shows the source, database and full SQL with parameter values. An unchecked box, refusal, cancellation, 60-second timeout or missing form support prevents execution. Approval grants no access to later requests.

After approval, MySQL runs one non-locking `SELECT` in a read-only transaction. The tool preserves the original `LIMIT` or its absence. Large queries can consume significant resources. Inspect `rows[0].EXPLAIN` for actual timing and row counts. Use plain `EXPLAIN` for estimates.

### Native read-only SQL

Use a read-only MCP source with `access.rawSql: true`, `access.readScope: "database"` and no `writes`. Add `mysql_select_raw_sql` to any explicit tool allowlist. Only a single supported `SELECT` is accepted, even if the account has write access. See the [configuration guide](CONFIGURATION.en.md#native-sql) for engine-specific requirements.

| Engine | Placeholder |
| --- | --- |
| MySQL, MariaDB, SQLite | `?` |
| PostgreSQL | `$1` |
| Oracle | `:1` |
| ClickHouse | `{p1:String}` |

On MySQL, MariaDB, PostgreSQL and ClickHouse, run `SELECT VERSION() AS version` with `mysql_select_raw_sql` to read the database server version. No table or `params` are required.

This `mysql_select_raw_sql` example joins and aggregates across MySQL databases. The optional `database` selects the database for unqualified table names. The default applies when omitted. Each referenced database must be authorized and outside `excludeDatabases`. Pass `params` in placeholder order and use `AS` for distinct output names.

```json
{
  "sourceId": "reports-sql",
  "database": "reporting",
  "sql": "SELECT c.name AS customer, COUNT(*) AS order_count FROM orders AS o JOIN crm.customers AS c ON c.id = o.customer_id WHERE o.created_at >= ? GROUP BY c.id, c.name ORDER BY order_count DESC",
  "params": ["2026-01-01"],
  "limit": 50
}
```

All six SQL engines accept a single read-only query with subqueries, `UNION`, `CASE` and selected built-in functions. MySQL, MariaDB, SQLite and PostgreSQL also support `WITH`. MySQL supports `EXISTS`, derived tables, JSON extraction, date arithmetic, window ordering and index selection. Nested references undergo the same authorization checks. The parser rejects writes, multiple statements, comments, optimizer hints, unknown functions, locking reads and `INTO`.

Approve the first request within 60 seconds. The grant covers native reads and estimated plans within the same MCP session, source and database. Changing source, database or configuration ends the grant. Cross-database SQL needs approval each time. Long requests show a summary. See [session approval](CONFIGURATION.en.md#native-sql).

## Native reads for Redis, MongoDB and Elasticsearch

Enable `access.rawQuery` on a dedicated database-scope reader without `writes`. Native reads use the same [session approval rules](CONFIGURATION.en.md#native-sql). Source row, byte, timeout and masking settings still apply. Examples below follow the order of the table.

| Tool | Accepted input |
| --- | --- |
| `redis_read_command` | One `key`. Use `GET`, `TYPE`, `TTL`, `PTTL`, `EXISTS`, `STRLEN`, `LLEN`, `HLEN`, `SCARD`, `ZCARD`, `XLEN`, `EXPIRETIME` or `PEXPIRETIME`. For `HEXISTS`, `HSTRLEN`, `SISMEMBER`, `ZRANK` and `ZREVRANK`, pass the field or member in `argument`. GET uses bounded GETRANGE and returns the same Base64 fragment as `redis_get`. TYPE returns `type`. Other commands return `result`. |
| `mongodb_find_raw` | Scalar or `$oid` equality and field operators `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$exists`, `$all`, `$size`, `$type` and one layer of `$and`, `$or` or `$nor`. Projection uses 0 or 1. Sort uses 1 or -1. |
| `mongodb_aggregate` | Up to 16 stages of `$match`, `$project`, `$sort`, `$skip`, `$limit`, `$count`, `$unwind`, `$sortByCount` and `$group`. Group by field path or `null` using `$sum`, `$avg`, `$min`, `$max`, `$first` or `$last`. The adapter appends a row limit and disables disk spill. With `requireIndexedReads`, unrecognized plans are denied. |
| `es_query_dsl` | Send `match_all`, `term`, `terms`, `ids`, `prefix`, `match`, `match_phrase`, `exists`, `range` or a single `bool` layer in `query`. Sort with `orderBy`. Use `fields` for the returned source. |
| `es_select_raw_sql` | One SELECT via `/_sql`. FROM must match the concrete `index`. Use `?` parameters. No joins. |

```jsonl
{"sourceId":"cache","key":"reports:daily","command":"TTL"}
{"sourceId":"docs","collection":"orders","filter":{"amount":{"$gte":100}},"projection":{"_id":0,"amount":1},"limit":10}
{"sourceId":"docs","collection":"orders","pipeline":[{"$match":{"status":"paid"}},{"$count":"total"}]}
{"sourceId":"search","index":"orders","query":{"bool":{"filter":[{"term":{"status":"paid"}}]}},"fields":["amount"]}
{"sourceId":"search","index":"orders","sql":"SELECT amount FROM orders WHERE status = ?","params":["paid"],"limit":10}
```

## Redis

| Tool | Usage |
| --- | --- |
| `redis_type`, `redis_memory_usage` | Inspect the type or estimated memory of an exact `key`. Memory sampling uses `SAMPLES 5` |
| `redis_keys` | Paginated scan, disabled by default. Enable `access.allowKeyspaceScan: true`. In allowlist mode use a literal prefix from `scanPrefixes` in `list_sources`. In database mode omit `prefix` or pass an empty string |
| `redis_get`, `redis_get_range` | Read Base64 fragments with bounded `GETRANGE` calls. The latter accepts a byte `offset` and length in `bytes` |

This `redis_get_range` request reads up to 512 bytes from offset 1024.

```json
{ "sourceId": "cache", "key": "reports:daily", "offset": 1024, "bytes": 512 }
```

- When `hasMore` is true, pass `nextOffset` as `offset` for the same database and key. Only a complete value from offset zero has `complete: true`. A final fragment can have both `hasMore: false` and `complete: false`. An empty fragment can mean an empty or missing key. Concurrent updates can affect successive fragments.
- Pass `key` from `redis_keys` directly to exact-key reads. UTF-8 keys are strings. Other keys use `{"base64":"..."}`. Scans deduplicate and match prefixes by raw bytes. Keys up to 4096 bytes are subject to request and response budgets. An oversized matching key or one too large for the request budget causes `BUDGET_EXCEEDED`.
- Redis ACL key patterns cannot isolate names returned by `SCAN`. `COUNT` does not bound response size. Keep scans disabled on shared production databases.
- For `REDIS_WRONG_TYPE`, check the key with `redis_type`. A command timeout closes the stalled shared read connection. SSH sources report `reconnecting` and direct sources report `unavailable`.

## MongoDB

| Tool | Usage |
| --- | --- |
| `mongodb_list_collections` | Page through authorized collections in the selected database |
| `list_indexes` | Pass `collection`. Check `partial` and `sparse` when assessing uniqueness |
| `mongodb_find` | Accepts `filter`, `fields`, `orderBy` and `limit`. Filters support equality with scalars or `$oid` |
| `mongodb_find_one` | Same filtering and projection rules, at most one document. No sort or limit arguments |

Use `mongodb_find` to look up an ObjectId.

```json
{ "sourceId": "documents", "collection": "reports", "filter": { "_id": { "$oid": "507f1f77bcf86cd799439011" } }, "fields": ["name"], "limit": 10 }
```

The server enforces field projection in allowlist mode. Allowing a parent field includes its descendants. Decode canonical Extended JSON to preserve ObjectId, integers, non-finite values, regexes and binary subtypes. Legacy BSON Undefined uses `{"$undefined":true}`. Dates outside JavaScript’s Date range return `BSON_DATE_OUT_OF_RANGE`.

The optional source setting `requireIndexedReads: true` checks the winning plan for the same authorized query. A collection scan or unverifiable plan returns `QUERY_REQUIRES_INDEX`. The check is off by default, hides internal plans and cannot prevent later plan or index changes.

## Elasticsearch

| Tool | Usage |
| --- | --- |
| `list_indexes` | Pass only `sourceId` and optional pagination arguments to list authorized concrete indexes |
| `es_describe_index` | Pass `index` to page through settings, mappings, field types and multi-fields |
| `es_search`, `es_get_document` | Search or read in real time by `id`. Returns the authorized `_source`, document ID, `_seq_no` and `_primary_term`. A missing ID returns no rows |
| `es_count`, `es_aggregate` | Count matches or group by `field` into terms buckets. Aggregation returns the top `limit` buckets by document count. Counts may be approximate across shards |
| `es_cluster_health` | Requires `database` read scope and cluster monitoring privileges |

`es_search`, `es_count` and `es_aggregate` share equality filters via `filter`, full-text `match` and `range`. In `filter`, `null` means no indexed value. Use a concrete index name. Wildcards, aliases and data streams are rejected. This `es_search` returns selected fields for paid orders.

```json
{
  "sourceId": "search",
  "index": "orders",
  "filter": { "status": "paid" },
  "range": { "field": "amount", "gte": 100 },
  "fields": ["status", "amount"],
  "limit": 10
}
```

## Controlled writes

Enable writes only on a development or test stdio instance with a dedicated account, permitted actions and a persistent journal. See [writes and recovery](WRITES.md).

| Preview tool | Target and concurrency checks per item |
| --- | --- |
| `mysql_prepare_write` | One MySQL, MariaDB or SQLite row, full primary key and integer version |
| `sql_prepare_write` | One PostgreSQL or Oracle row. Pass `schema`, `table` and the full `key`. Supply `expectedVersion` for updates and deletes. |
| `clickhouse_prepare_write` | One append with `action: "insert"` and all columns in `values`. Primary keys do not enforce uniqueness. |
| `mongodb_prepare_write` | One document in a transaction using `_id` and a version |
| `redis_prepare_write` | One string key. Replacement and deletion check the expected value and TTL |
| `es_prepare_write` | One document. For updates and deletes, supply `_seq_no` and `_primary_term` as `ifSeqNo` and `ifPrimaryTerm` |

1. Each preview records a new `operationId` in the journal, valid for 60 seconds by default. Business data stays unchanged. Commit approval is separate.
2. Call `commit_write` with `sourceId` and `operationId`. By default, approval covers the entire operation ID. Long requests omit SQL and show the target, conditions and values for each change. If needed, review multiple pages within the original preview deadline. Writes start only after approval on the final page. Concurrent commits of the same ID share the decision and outcome.
3. Call `operation_status` for durable status. An `unknown_outcome` blocks new writes on that source even after removing and re-adding the same ID. Never retry with a new ID. Replacing or removing a source invalidates its previews. Sent operations are never replayed automatically.

An allowlist can only narrow permissions. Allowing `*_prepare_write` includes the corresponding commit and status workflow when all write requirements are met. Do not add `commit_write` or `operation_status` separately to a source allowlist.

### Batch writes

All preview tools above accept `items`. Existing write grants apply. Single-item calls keep their original arguments. Each batch contains 1–100 items in one source and database, targeting one table, collection or index. Redis accepts separate keys in the same database. The entire request shares the byte limits and the queue and execution deadlines.

This example uses `mysql_prepare_write` on a test table with primary key `id` and all three actions enabled.

```json
{
  "sourceId": "dev-mysql",
  "table": "items",
  "items": [
    { "action": "insert", "key": { "id": 101 }, "values": { "name": "new" } },
    { "action": "update", "key": { "id": 102 }, "expectedVersion": 3, "values": { "name": "changed" } },
    { "action": "delete", "key": { "id": 103 }, "expectedVersion": 1 }
  ]
}
```

- Keep the source, database, schema and target object at the top level. Put `action` and its arguments in each item. Do not mix `items` with top-level single-item fields such as `action`, `key` or `values`.
- **Each update or delete requires its own conditions.** For SQL, supply the complete primary `key` and `expectedVersion`. MongoDB requires `key._id` and `expectedVersion`. Redis replacement and deletion require `key`, `expectedValue` and `expectedTtl`. Elasticsearch requires `id`, `ifSeqNo` and `ifPrimaryTerm`. Wildcard filters and arbitrary SQL predicates cannot select a group of targets. ClickHouse supports inserts only.
- All items must pass authorization and preview against the current database before you receive one `operationId`. Submit it with `commit_write`. Items run in order and stop at the first failure. **Earlier changes remain committed.** Each item must be valid at preview time, independently of earlier writes.
- A delete and recreate can reset a version to zero. The server rejects stale updates and deletes when it observes the same key being replaced on the same source in this process. Other writers, source aliases and database-specific key equivalences can escape this check. Avoid reusing keys during previews. Use a fresh preview after a conflict.
- `batchSize` counts all items. `completed` counts consecutive successes from the start, including unchanged items. `directAffected` counts confirmed changes. If the second of three items has a version conflict, expect `failed`, `VERSION_CONFLICT` and `completed: 1`. The third item never runs. For an unknown outcome, query `operation_status` with the original ID and investigate before retrying.

## Pagination and errors

Read results appear as JSON in MCP text content. The `rows` array contains results. `truncated` indicates truncation, with a `reason` for budget limits. Multi-row queries without pagination report truncation whenever they reach the row limit. Single results are still subject to byte limits. Status, selection and write tools have their own response formats.

- **Cursor support** covers `list_sources`, `list_databases`, SQL metadata tools and their existing names, `mongodb_list_collections`, `es_describe_index`, `list_indexes` and `redis_keys`. Omit `cursor` on the first request. Pass `nextCursor` unchanged as the next `cursor`. Keep the same tool, source, database, schema, table, collection, index, prefix and `include` options.
- **An empty page can still have a continuation.** Redis can return `reason: "scan_pages"` and a cursor on reaching `maxScanPages`. For byte truncation without a cursor, narrow the projection or query.
- **Cursors work only in the current process.** Each page rechecks permissions and budgets. MySQL uses stable ordering. MongoDB skips prior entries in server enumeration order, with deep pages subject to the same deadline. Redis resumes from a native SCAN position. Concurrent changes can cause repeated or missing entries.
- `maxItemBytes` measures each record as JSON. `maxResponseBytes` measures the entire serialized MCP result in UTF-8, including escaped text and truncation metadata.

Errors return `isError: true` and text JSON with `code`, `message` and `requestId`. Diagnostics may include sanitized `details.reason`, `details.path` and a read suggestion in `details.nextAction`. Restart the same list from page one after `invalid_cursor`. Retry a read later after `queue_full`. SQL, Elasticsearch and MongoDB equality filters and write keys and values reject JSON numbers outside the JavaScript safe integer range with `INVALID_ARGUMENT`, `UNSAFE_INTEGER` and the argument path.
