# db-mcp 工具参考

[返回首页](../README.md) · [English](TOOLS.en.md) · [完整配置](CONFIGURATION.md) · [写入与恢复](WRITES.md)

[选源与连接](#选源与连接) · [SQL 数据库](#sql-数据库) · [Redis](#redis) · [MongoDB](#mongodb) · [Elasticsearch](#elasticsearch) · [受控写入](#受控写入) · [分页与错误](#分页与错误)

下方 JSON 均为工具的输入参数。示例中的数据源 ID、库名、表名和字段名需换成实际获准使用的值。**先用 `list_sources` 查看目标源的 `enabledTools`**。客户端工具列表可能同时包含其他源的工具。

查表、查询文档、聚合和 Redis 扫描省略工具参数 `limit` 时，默认最多返回 **100** 条。显式传入 `limit` 可调整，实际数量仍受数据源 `maxRows` 和字节预算限制。SQL 只限制最外层查询结果，不改写子查询的条数。限制返回行数无法保证只扫描 100 行。

## 选源与连接

| 工具 | 何时使用 | 会访问数据库吗 |
| --- | --- | --- |
| `list_sources` | 查看源 ID、用途、状态、默认库、`readScope`、`enabledTools` 和 `maxRows`。默认每页 50 个 | 否 |
| `select_source` | 传 `{}` 确认数据源，已识别的 Codex 对话会复用原选择。传 `{"switchSource":true}` 主动切换 | 否 |
| `server_runtime_status` | 传 `{}` 查看实例的连接额度、并发、排队和重载状态 | 否 |
| `ping` | 仅传 `sourceId`，对任一驱动做只读连通性检查 | 是 |
| `list_databases` | 分页列出多库源可选的库名或 Redis 库编号 | 是 |

- 目标不明确时，先查看 `list_sources.selectedSourceId`。尚未选择时，在对话中列出候选 ID，再调用 `select_source`。多源首次访问和切换数据源需要 MCP 表单。若用户选择其他源，原请求停止。仅一个源时可直接传 `sourceId`。
- 表单超时、被拒绝、取消或未返回有效 ID 时，停止批量请求。后续请求仍可使用原来已确认的源。用户要求重试时，调用 `select_source` 并传 `{"switchSource":true}` 重新打开表单。
- MySQL、MariaDB、MongoDB 和 Redis 的多库源可传 `database`，省略时使用默认库。其他 SQL 源使用配置的库。Elasticsearch 使用 `index`。
- 可写源的 `list_sources` 记录包含 `writeActions` 和 `approvalMode`。选源表单未完成时，查看错误中的候选 ID，名单较长时通过 `list_sources` 翻页。
- `access.allowedTools` 进一步收窄权限。显式配置了名单时，需逐个加入要使用的工具，包括 `ping`。配置更新后如有 `configReloadError`，应先核对生效中的权限。

例如，用 `ping` 检查报表源。

```json
{ "sourceId": "reports" }
```

成功时 `rows` 为 `[{"ok":true}]`，表权限和写入权限仍需单独验证。首次探测复用建连检查，已有连接会再次访问数据库。`ping` 重置空闲计时，查看状态和选源不会。默认空闲 10 分钟后释放连接和 SSH 隧道，下次按需重连。

临时断线时等退避期结束再试。首次连接因认证或证书错误停在 `unavailable` 时，更新该源配置或凭据文件后重试。若只在数据库端修复，重启对应 MCP 进程。SQLite 文件被替换后，探测和读取会返回 `SCHEMA_CHANGED` 和 `sqlite_file_changed`。可恢复原文件重试，或为新文件设置不同的 `filename`。

## SQL 数据库

MySQL、MariaDB、SQLite、PostgreSQL、Oracle 和 ClickHouse 共用下列工具。先用 `list_tables` 找表，再用 `describe_table` 核对字段，最后调用 `select_rows`。

| 工具 | 参数和返回内容 |
| --- | --- |
| `list_schemas` | 仅 PostgreSQL、Oracle、ClickHouse。列出授权命名空间。支持 `schema` 的工具省略此参数时使用 `defaultSchema` |
| `list_tables` | 表和视图名称、类型及可用的表注释。只列出符合结构化工具命名规则的对象 |
| `describe_table` | 传 `table` 返回列名、类型、可空性和可用的列注释。可选 `include` 见下例 |
| `list_indexes` | 传 `table` 查看索引及有序字段。ClickHouse 可查主键和数据跳过索引，主键允许重复值 |
| `list_foreign_keys` | 除 ClickHouse 外，列出源表和引用表两端的列都获授权的完整外键 |
| `select_rows` | 传 `table`，可选 `columns`、`where`、`orderBy` 和 `limit`。等值过滤中的 `null` 表示 `IS NULL` |
| `mysql_explain` | MySQL、MariaDB、SQLite、PostgreSQL 支持结构化和原生查询计划。ClickHouse 仅支持原生查询计划 |
| `mysql_select_raw_sql` | 六种 SQL 源共用的单条只读 `SELECT`，默认关闭，同源同库复用会话授权 |

### 一次读取结构和注释

`describe_table` 可把表注释、列、索引和外键放入同一组分页结果。

```json
{
  "sourceId": "reports",
  "table": "orders",
  "include": ["table_comment", "indexes", "foreign_keys"],
  "limit": 50
}
```

- 不传 `include` 时只返回列。传入后用 `kind` 区分 `table`、`column`、`index` 和 `foreign_key`。各部分共用页大小、响应字节预算和游标。
- `table_comment`、`indexes` 和 `foreign_keys` 分别要求 `list_tables`、`list_indexes` 和 `list_foreign_keys` 权限。SQLite 没有原生表列注释。ClickHouse 请求外键时返回 `{"kind":"unsupported","section":"foreign_keys"}`。

### 批量查表与关系推断

`describe_table` 可传 `table` 或 `tables`，两者选一。批量模式每次接收同库、同 Schema 内 1 至 32 个不重复的表名。先检查全部权限，再读取数据。每行带 `table` 和 `kind`，续页时保留表名顺序和 `include`。

```json
{
  "sourceId": "reports",
  "tables": ["orders", "users"],
  "include": ["table_comment", "indexes", "foreign_keys", "inferred_relationships"]
}
```

只需列信息时省略 `include`。网络 SQL 驱动按页合并列查询，SQLite 在同一个工作进程和读事务中处理。其余部分复用各表的权限过滤，共用一次请求的超时、行数和字节限制。

关系推断至少需要两张表，还需有 `list_indexes` 权限和数据库支持时的 `list_foreign_keys` 权限。服务只比较这些表的可见字段，例如 `orders.user_id` 与 `users.id`。名称和类型匹配且目标唯一时给出建议，单列唯一索引提高置信度，注释可提供额外依据。已有可见外键的列和歧义匹配不重复推断。若完整分析所需元数据超过源预算，缩小表范围再试。

推断行带 `kind: "inferred_relationship"`、`inferred: true`、`confidence` 和 `evidence`。只有 `kind: "foreign_key"` 表示数据库声明的外键。任一列缺少类型时跳过推断，例如 SQLite 未声明类型的列。

开启缓存且容量足够时，同库、同 Schema、相同表顺序和 `include` 的分析结果可以跨页复用。需要最新结构时在首页传 `"refresh": true` [刷新该源的元数据缓存](CONFIGURATION.md#元数据缓存)，续页省略该选项。

### 结构化查询与兼容工具

下面的参数适用于 `select_rows`，也可原样传给 MySQL、MariaDB 的 `mysql_select`。

```json
{ "sourceId": "reports", "table": "v_report_safe", "columns": ["id", "name"], "where": { "id": 1 }, "limit": 10 }
```

排序用 `"orderBy": [{"field":"id","direction":"desc"}]`。返回、过滤和排序使用的字段都须获授权。MySQL 的 JSON 列、PostgreSQL 的 `json` 和 `jsonb` 列，以及 Oracle 在 `select_rows` 中的原生 JSON 列以文本返回，保留大整数和小数精度。JSON 空值返回字符串 `"null"`，SQL 空值返回 `null`。PostgreSQL 的 JSON 数字标量命中脱敏规则时会变成带引号的 JSON 字符串。需要精确数值时使用无损 JSON 解析器。

MySQL 和 MariaDB 保留旧工具名和原有返回格式。白名单按实际调用的工具名匹配，新增共用工具时须单独授权。

| 旧工具 | 共用工具 | 旧工具行为 |
| --- | --- | --- |
| `mysql_list_tables` | `list_tables` | 表和视图名称、类型 |
| `mysql_describe_table` | `describe_table` | 列名、类型及可空性 |
| `mysql_list_indexes` | `list_indexes` | 索引名、列顺序、唯一性、类型及估算基数。只展示所有索引列都获授权的索引 |
| `mysql_select` | `select_rows` | 参数化查询授权表和视图 |

用 `mysql_explain` 检查基表上按 `id` 查询的计划。`limit` 限制被分析的查询。

```json
{ "sourceId": "reports", "table": "orders", "columns": ["id"], "where": { "id": 1 }, "limit": 1 }
```

结构化模式下，MySQL 使用 [`EXPLAIN FORMAT=TRADITIONAL`](https://dev.mysql.com/doc/refman/8.4/en/explain.html)。开放全部列时可见候选索引、选中索引及优化器备注。配置列名单后隐藏索引与分区细节。PostgreSQL 可另传 `schema`，通过 `EXPLAIN (FORMAT JSON)` 返回节点类型 `type` 和估算行数 `rows`。

### 原生 SQL 预估计划

在[MCP 只读源](CONFIGURATION.md#共用原生只读查询)上，确认 `enabledTools` 同时包含 `mysql_explain` 和 `mysql_select_raw_sql`。传入单条受支持的 `SELECT`，也可以粘贴带 `EXPLAIN` 的语句。预估计划与原生 SQL 共用会话授权。拒绝写语句和多语句。Oracle 的 [EXPLAIN PLAN](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/EXPLAIN-PLAN.html) 会将计划写入表，因此未开放。

| 引擎 | `format` 可选值，首项为默认值 | 可直接粘贴的前缀示例 |
| --- | --- | --- |
| MySQL | `TRADITIONAL`、`JSON`、`TREE` | `EXPLAIN FORMAT=TREE` |
| MariaDB | `TRADITIONAL`、`JSON` | `EXPLAIN FORMAT=JSON` |
| PostgreSQL | `TEXT`、`JSON`、`XML`、`YAML` | `EXPLAIN (VERBOSE, FORMAT JSON)` |
| SQLite | `QUERY PLAN`、`BYTECODE` | `EXPLAIN QUERY PLAN`，单独的 `EXPLAIN` 返回字节码 |
| ClickHouse | `PLAN`、`PIPELINE`、`AST`、`SYNTAX`、`ESTIMATE` | `EXPLAIN PIPELINE` |

以下示例用于 MySQL。

```json
{
  "sourceId": "reports-sql",
  "sql": "SELECT a.id FROM tasks a WHERE a.due_at <= UTC_TIMESTAMP(3) + INTERVAL 8 HOUR AND EXISTS (SELECT 1 FROM events e WHERE e.task_id = a.id AND JSON_UNQUOTE(JSON_EXTRACT(e.payload, '$.version')) = ?) ORDER BY a.due_at, a.id LIMIT 1 FOR UPDATE SKIP LOCKED",
  "params": ["2"],
  "format": "JSON"
}
```

- `params` 占位符和 `database`、`schema` 范围与下方原生查询一致。省略 `table`、`columns`、`where`、`orderBy` 和工具参数 `limit`。若前缀已指定格式，`format` 必须与其一致。
- 保留 SQL 原有的 `LIMIT` 或不设限的状态。计划本身受行数和字节预算限制，请检查 `truncated`。MySQL 的 `JSON`、`TREE` 计划文本在 `rows[0].EXPLAIN`。
- MySQL 和 MariaDB 可查看带 `FOR UPDATE SKIP LOCKED` 的预估计划。普通查询仍拒绝锁定读。具体语法和格式还须由数据库版本支持。

### MySQL 实际执行计划

仅 MySQL 支持在 `mysql_explain.sql` 传入 [`EXPLAIN ANALYZE`](https://dev.mysql.com/doc/refman/8.0/en/explain.html#explain-analyze)。需要与原生预估计划相同的两个工具权限。MySQL 8.0.18 起支持，输出格式为 `TREE`。8.0.21 起可显式指定 `FORMAT=TREE` 或传入 `"format": "TREE"`。

```json
{
  "sourceId": "reports-sql",
  "sql": "EXPLAIN ANALYZE SELECT id FROM tasks WHERE status = ? LIMIT 20",
  "params": ["pending"]
}
```

**每次都须用户单独勾选确认**，包括重复调用和并发请求。表单展示数据源、数据库和代入参数的完整 SQL。未勾选、拒绝、取消、60 秒超时或客户端不支持表单时均不执行。本次确认不会授予后续读取权限。

确认后会在只读事务中实际执行单条非锁定 `SELECT`，保留原查询的 `LIMIT`，不会自动给无限制查询加上限。大查询可能消耗较多资源。请在 `rows[0].EXPLAIN` 查看实际耗时和行数。仅需估算时使用普通 `EXPLAIN`。

### 原生只读 SQL

为 MCP 只读源设置 `access.rawSql: true` 和 `access.readScope: "database"`，不配置 `writes`。有工具名单时加入 `mysql_select_raw_sql`。账号可以有额外的写权限。该工具只接受受支持的单条 `SELECT`，具体见[权限与对象要求](CONFIGURATION.md#共用原生只读查询)。

| 数据库 | 占位符示例 |
| --- | --- |
| MySQL、MariaDB、SQLite | `?` |
| PostgreSQL | `$1` |
| Oracle | `:1` |
| ClickHouse | `{p1:String}` |

在 MySQL、MariaDB、PostgreSQL 和 ClickHouse 上，可用 `mysql_select_raw_sql` 执行 `SELECT VERSION() AS version` 读取数据库服务端版本，无需指定表或传入 `params`。

以下 `mysql_select_raw_sql` 示例在 MySQL 上跨库关联并汇总。`database` 指定未限定表名所用的库，省略时使用默认库。多库查询中的每个库都须获原生授权且不能被 `excludeDatabases` 排除。按占位符顺序传 `params`，用 `AS` 区分同名结果列。

```json
{
  "sourceId": "reports-sql",
  "database": "reporting",
  "sql": "SELECT c.name AS customer, COUNT(*) AS order_count FROM orders AS o JOIN crm.customers AS c ON c.id = o.customer_id WHERE o.created_at >= ? GROUP BY c.id, c.name ORDER BY order_count DESC",
  "params": ["2026-01-01"],
  "limit": 50
}
```

六种 SQL 引擎支持单条只读查询，包括子查询、`UNION`、`CASE` 和常用内置函数。MySQL、MariaDB、SQLite 和 PostgreSQL 还支持 `WITH`。MySQL 可用 `EXISTS`、派生表、JSON 提取、时间运算、窗口排序和索引选择。嵌套引用同样检查授权。写语句、多语句、注释、优化器提示、未知函数、锁定读和 `INTO` 会被拒绝。

首次请求须在 60 秒内通过 MCP 表单确认。后续原生只读请求在同一会话、同源同库内复用授权。切源、换库或配置变化后重新确认，跨库 SQL 逐次确认。长请求只展示摘要。选源和写入审批独立，详见[会话授权规则](CONFIGURATION.md#共用原生只读查询)。

## 原生只读查询

以下五个工具使用 `access.rawQuery`。仅在专用只读源设置 `"access": {"rawQuery": true, "readScope": "database"}`，省略 `writes`。服务逐次校验参数，同源同库复用本会话的只读授权。返回结果仍受行数、字节、超时和脱敏配置限制。

| 工具 | 参数范围 |
| --- | --- |
| `redis_read_command` | 单个 `key`，支持 `GET`、`TYPE`、`TTL`、`PTTL`、`EXISTS`、`STRLEN`、`LLEN`、`HLEN`、`SCARD`、`ZCARD`、`XLEN`、`EXPIRETIME`、`PEXPIRETIME`。`HEXISTS`、`HSTRLEN`、`SISMEMBER`、`ZRANK`、`ZREVRANK` 还须用 `argument` 指定字段或成员。`GET` 使用 `GETRANGE`，与 `redis_get` 返回相同的 Base64 片段，`TYPE` 返回 `type`，其他命令返回 `result` |
| `mongodb_find_raw` | `filter` 支持标量、`$oid`、`$eq`、`$ne`、`$gt`、`$gte`、`$lt`、`$lte`、`$in`、`$nin`、`$exists`、`$all`、`$size`、`$type` 和一层 `$and`、`$or`、`$nor`。`projection` 使用 0 或 1，`sort` 使用 1 或 -1 |
| `mongodb_aggregate` | `pipeline` 最多 16 个阶段，支持 `$match`、`$project`、`$sort`、`$skip`、`$limit`、`$count`、`$unwind`、`$sortByCount` 和 `$group`。分组键用字段路径或 `null`，累加器支持 `$sum`、`$avg`、`$min`、`$max`、`$first`、`$last`。末尾自动限制行数，禁用磁盘溢写。开启 `requireIndexedReads` 时，无法确认索引计划将拒绝执行 |
| `es_query_dsl` | `query` 接受 `match_all`、`term`、`terms`、`ids`、`prefix`、`match`、`match_phrase`、`range`、`exists` 或一层 `bool`。用 `orderBy` 排序，不接受脚本。`fields` 限制返回的 `_source` |
| `es_select_raw_sql` | 调用 `/_sql`。`FROM` 仅限与 `index` 一致的具体索引，不支持 JOIN。可用 `?` 和 `params` 绑定参数，返回按列名组织的行 |

以下各行是独立的参数示例，按上表顺序调用。Redis 和 MongoDB 的多库源可另传 `database`。

```jsonl
{"sourceId":"cache","key":"reports:daily","command":"TTL"}
{"sourceId":"docs","collection":"orders","filter":{"amount":{"$gte":100}},"projection":{"_id":0,"amount":1},"limit":10}
{"sourceId":"docs","collection":"orders","pipeline":[{"$match":{"status":"paid"}},{"$count":"total"}]}
{"sourceId":"search","index":"orders","query":{"bool":{"filter":[{"term":{"status":"paid"}}]}},"fields":["amount"]}
{"sourceId":"search","index":"orders","sql":"SELECT amount FROM orders WHERE status = ?","params":["paid"],"limit":10}
```

## Redis

| 工具 | 用法 |
| --- | --- |
| `redis_type`、`redis_memory_usage` | 传精确 `key` 查看类型或内存估算，内存采样固定为 `SAMPLES 5` |
| `redis_keys` | 分页扫描。默认关闭，需设置 `access.allowKeyspaceScan: true`。名单模式传 `list_sources` 返回的某个 `scanPrefixes` 字面量，全库模式省略 `prefix` 或传空字符串 |
| `redis_get`、`redis_get_range` | 用有界的 `GETRANGE` 读取字符串，返回 Base64 片段。后者可指定字节偏移 `offset` 和长度 `bytes` |

例如，向 `redis_get_range` 请求从偏移 1024 开始的 512 字节。

```json
{ "sourceId": "cache", "key": "reports:daily", "offset": 1024, "bytes": 512 }
```

- `hasMore` 为真时，将 `nextOffset` 作为同一库、同一 key 的下一次 `offset`。`complete` 仅在从零开始且返回整个值时为真。尾片可以同时有 `hasMore: false` 和 `complete: false`。空值和不存在的 key 都可能返回空片段。分段读取不保证并发修改下的快照一致性。
- `redis_keys` 返回的 `key` 可直接用于精确读取。UTF-8 key 返回字符串，其余返回 `{"base64":"..."}`。扫描按原始字节去重和匹配前缀。读取上限为 4096 字节的 key，仍受请求和响应预算约束。扫描遇到过长或无法放入请求预算的匹配项时返回 `BUDGET_EXCEEDED`。
- Redis ACL 的 key 模式不能隔离 `SCAN` 返回的名称，`COUNT` 也不保证限制回复大小。共享生产库建议保持扫描关闭。
- 字符串读取返回 `REDIS_WRONG_TYPE` 时，用 `redis_type` 核对类型。命令超时会关闭阻塞的共享读连接。SSH 源显示 `reconnecting`，直连源显示 `unavailable`。

## MongoDB

| 工具 | 用法 |
| --- | --- |
| `mongodb_list_collections` | 分页列出选定库内的授权集合 |
| `list_indexes` | 传 `collection` 查看索引，判断唯一性时检查 `partial` 和 `sparse` |
| `mongodb_find` | 支持 `filter`、`fields`、`orderBy` 和 `limit`。过滤条件只接受等值标量或 `$oid` |
| `mongodb_find_one` | 使用相同的过滤与字段投影规则，最多一条，不接受排序和行数参数 |

`mongodb_find` 按 ObjectId 查找文档。

```json
{ "sourceId": "documents", "collection": "reports", "filter": { "_id": { "$oid": "507f1f77bcf86cd799439011" } }, "fields": ["name"], "limit": 10 }
```

名单模式下服务强制应用字段投影。父字段授权包含其子字段。用 canonical Extended JSON 解码结果，保留 ObjectId、整数、非有限数、正则和二进制子类型。旧版 BSON Undefined 表示为 `{"$undefined":true}`。超出 JavaScript Date 范围的日期返回 `BSON_DATE_OUT_OF_RANGE`。

源级 `requireIndexedReads: true` 会预检同一授权查询的获胜计划。集合扫描或无法确认的计划返回 `QUERY_REQUIRES_INDEX`。预检默认关闭，不返回内部计划，也不能锁定后续索引和计划。

## Elasticsearch

| 工具 | 用法 |
| --- | --- |
| `list_indexes` | 只传 `sourceId` 和可选分页参数，列出授权的普通索引 |
| `es_describe_index` | 传 `index` 分页查看设置、映射、字段类型和多字段 |
| `es_search`、`es_get_document` | 搜索或按 `id` 实时读取，返回授权的 `_source`、文档 ID、`_seq_no` 和 `_primary_term`。指定 ID 不存在时返回空结果 |
| `es_count`、`es_aggregate` | 统计匹配数或按 `field` 做 terms 分桶，后者返回按文档数排名的前 `limit` 项，多分片计数可能有误差 |
| `es_cluster_health` | 仅 `database` 读取范围且账号有集群监控权限时可用 |

`es_search`、`es_count` 和 `es_aggregate` 共用 `filter` 等值条件、`match` 全文匹配和 `range` 范围。`filter` 中的 `null` 表示没有已索引的值。使用具体索引名，不接受通配符、别名或数据流。下面的 `es_search` 只返回已支付订单中的指定字段。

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

## 受控写入

只在开发或测试环境的 stdio 实例上启用，须先配置独立写账号、写入动作和持久日志。详见[写入与恢复](WRITES.md)。

| 预览工具 | 每项操作的目标和并发条件 |
| --- | --- |
| `mysql_prepare_write` | MySQL、MariaDB 或 SQLite 的一行，完整主键和整数版本 |
| `sql_prepare_write` | PostgreSQL 或 Oracle 的一行，传 `schema`、`table`、完整 `key`，更新和删除传 `expectedVersion` |
| `clickhouse_prepare_write` | 只接受 `action: "insert"`，`values` 须含整行全部列。没有主键去重保证 |
| `mongodb_prepare_write` | 一个文档，按 `_id` 和版本执行事务写入 |
| `redis_prepare_write` | 一个字符串 key，替换和删除需核对预期值与 TTL |
| `es_prepare_write` | 一个文档，更新和删除需将读取的 `_seq_no` 和 `_primary_term` 分别填入 `ifSeqNo` 和 `ifPrimaryTerm` |

1. 每次预览在日志中登记一个新 `operationId`，默认 60 秒有效。预览不修改业务数据，提交所需的审批另行执行。
2. 用 `sourceId` 和 `operationId` 调用 `commit_write`。默认按操作 ID 批准。长请求省略 SQL，保留目标、逐项条件和写入值。放不下一页时分多页核对，共用预览有效期。只有最后一页批准后才开始写入。并发提交同一 ID 共用确认与执行结果。
3. 用 `operation_status` 查询持久状态。`unknown_outcome` 会阻止该源的新写入，即使删除再添加同一 ID 也不会解除。不要换 ID 重试。替换或移除源会使旧预览失效，已发送的操作不会自动重放。

工具名单只能收窄已有权限。允许 `*_prepare_write` 会在写入条件满足时同时允许对应的提交和状态查询。`commit_write` 和 `operation_status` 不单独写进源的名单。

### 批量写入

上表中的预览工具都支持传入 `items`，沿用已有写入权限。单笔调用保留原参数。每批 1–100 项，共用一个数据源、数据库及目标表、集合或索引。Redis 在同一库内逐项指定键。单批仍受请求字节数、排队和执行时限约束。

例如，使用 `mysql_prepare_write` 操作测试表 `items`，假设已授权三种操作且主键为 `id`。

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

- 把 `sourceId`、`database`、`schema` 和目标表、集合或索引等公共参数放在顶层。每项单独传 `action` 和该动作需要的参数。顶层不能混用单笔的 `action`、`key`、`values` 等字段。
- **更新和删除必须逐项带条件**。SQL 需完整主键 `key` 和 `expectedVersion`，MongoDB 需 `key._id` 和 `expectedVersion`。Redis 替换和删除需 `key`、`expectedValue` 和 `expectedTtl`。Elasticsearch 需 `id`、`ifSeqNo` 和 `ifPrimaryTerm`。不接受通配符或任意 SQL 条件来选取一组目标。ClickHouse 仅支持新增。
- 整批通过权限和预览检查才返回一个 `operationId`。用这个 ID 调用 `commit_write`。按数组顺序逐项执行，任一项失败即停，**不会回滚已成功的项**。每一项都要能在预览时独立匹配，不能依赖前一项先写入。
- 删除后重建同一个键可能令版本回到 0。同一进程、同一数据源观测到同键重建时，旧的单笔或批量更新、删除会返回 `VERSION_CONFLICT`。其他写入方、数据源别名或数据库判定相等的不同键值可能超出检查范围。预览期间请勿复用键，冲突后重新读取并预览。
- `batchSize` 是总项数，`completed` 是从头连续成功的项数（含无变化），`directAffected` 是确认发生变化的目标数量。若三项中第二项发生版本冲突，返回 `failed`、`VERSION_CONFLICT`、`completed: 1`，第三项未执行。结果未知时用原 ID 查询 `operation_status`，参见[中断与恢复](WRITES.md#批量写入与中断恢复)。

## 分页与错误

读取结果位于 MCP text content 的 JSON 中。`rows` 为结果行，`truncated` 标明是否截断，超预算时还会给出 `reason`。非分页多行查询达到行数上限时会保守标记截断。单条读取仍受字节限制。状态、选源和写入工具各有返回格式。

- **支持游标的工具**包括 `list_sources`、`list_databases`、SQL 元数据工具及其旧名称、`mongodb_list_collections`、`es_describe_index`、`list_indexes` 和 `redis_keys`。首页省略 `cursor`，有 `nextCursor` 时原样传入下一页的 `cursor`。沿用同一工具、源、库、schema、表、集合、索引、前缀及 `include` 选项。
- **空页仍可能有后续结果。** Redis 到达 `maxScanPages` 时可返回 `reason: "scan_pages"` 和游标。结果被字节预算截断且无游标时，缩小投影或查询范围。
- **游标只在当前进程内有效。** 每页重新检查权限和预算。MySQL 使用稳定排序，MongoDB 按服务器枚举顺序跳过前面的记录，深页仍受超时限制。Redis 使用原生扫描位置。并发增删可能造成跨页重复或遗漏。
- `maxItemBytes` 按单条记录的 JSON 大小计算。`maxResponseBytes` 按整个序列化 MCP 结果的 UTF-8 字节计算，包括文本转义和截断信息。

错误返回 `isError: true`，文本 JSON 包含 `code`、`message`、`requestId`，可附带脱敏的 `details.reason`、`details.path` 和读取建议 `details.nextAction`。例如 `invalid_cursor` 需从同一列表首页重读，`queue_full` 可稍后重试读取。SQL、Elasticsearch 和 MongoDB 等值过滤或写入键值中的 JSON 数值超出 JavaScript 安全整数范围时，返回 `INVALID_ARGUMENT` 和 `UNSAFE_INTEGER`，并指明参数路径。
