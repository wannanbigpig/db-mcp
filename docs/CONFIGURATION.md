# db-mcp 配置参考

数据库连接集中写在一个 `config.json`，每个连接在 `sources` 中占一项。可从[最小 MySQL 模板](../config.example.json)开始，也可使用 [README 中的交互向导](../README.md#新手快速开始推荐)。

查找某个字段时，可以打开[完整带注释示例](config.full.example.jsonc)，查看实例预算、三个引擎的字段、TLS、三种 SSH 认证配置、读取名单、逐笔批准和写入日志。完整示例用 `test` 展示写入配置。下面的三库示例可用于只读配置。复制到 `config.json` 时，请去掉注释并使用标准 JSON。

## 三库只读示例

示例使用环境变量引用。填写实际连接时，保留自己需要的 source，给每项使用唯一的 `id`。示例采用 TLS 身份校验。

```jsonc
{
  // 可选。构建后为支持 JSON Schema 的编辑器提供补全。
  "$schema": "./dist/config/config.schema.json",
  "version": 4, // 必填。默认发现账号可读库。
  "instance": {
    "name": "db-mcp-read",       // 必填。自定义实例名。
    "environment": "production" // 必填。也可填 development 或 test。
  },
  "sources": [
    {
      "id": "reports-mysql",       // 必填。工具调用里的 sourceId。
      "engine": "mysql",          // 必填。选择 MySQL 驱动。
      "purpose": "ERP 生产库，用于核对订单报表", // 可选。list_sources 会显示这段用途。
      "host": "mysql.example.com", // 必填。可加 port，默认 3306。
      "database": "reporting",    // 必填。省略工具参数 database 时使用这个库。
      "username": "mcp_reader",   // 必填。使用专用只读 MySQL 账号。
      "passwordRef": "env:DB_MCP_MYSQL_PASSWORD", // 与 password 二选一。
      "tls": { "mode": "verify_identity" },        // 必填。校验证书和数据库 DNS 名。
      "access": {}               // 可省略。空对象采用默认的库内读取范围。
    },
    {
      "id": "reports-redis",
      "engine": "redis",
      "host": "redis.example.com", // 必填。可加 port，默认 6379。
      "database": 0,                // 可省略，默认 DB 0。取值为 0–15 的整数。
      "username": "mcp_reader",     // 可省略，默认 Redis 的 default 用户。
      "passwordRef": "env:DB_MCP_REDIS_PASSWORD",
      "tls": { "mode": "verify_identity" },
      "access": {}                 // 默认可按已知 key 读取，扫描默认关闭。
    },
    {
      "id": "reports-mongo",
      "engine": "mongodb",
      "database": "reporting",                // 必填。须与连接串的库路径一致。
      "connectionStringRef": "env:DB_MCP_MONGO_URI", // 与 connectionString 二选一。
      "tls": { "mode": "verify_identity" },
      "access": {}
    }
  ]
}
```

## 凭据、TLS 和 SSH

| 配置项 | 怎么填 |
| --- | --- |
| 网络 SQL 数据源、Elasticsearch 和 Redis 的 `password` 或 `passwordRef` | 在私有配置里直接填密码，或使用 `env:变量名`、`file:/绝对路径`。每项选一种。MySQL 的 `username` 不能用 `root`。 |
| MongoDB 的 `connectionString` 或 `connectionStringRef` | 直接填 URI，或引用存放完整 URI 的环境变量或文件。URI 包含一个主机、有效账号密码及默认库路径。账号建在其他认证库时，通过 URI 的 `authSource` 指定。对账号密码中的 URI 保留字符做百分号编码。 |
| `tls.mode` | `verify_identity` 验证数据库证书和主机身份。`disabled` 用于只读源连接明文端口，开发或测试的可写回环源也可使用。 |
| `tls.caFile` | 验证服务器证书的 PEM CA 文件绝对路径，最大 1 MiB。默认使用进程信任库。Oracle 单向 TCPS 省略此项，双向 TCPS 必填此项。 |
| `tls.certFile` | 双向 TLS 的客户端 PEM 证书链绝对路径，最大 1 MiB。按叶证书、中间证书的顺序排列，不要包含私钥或根证书。 |
| `tls.keyRef` | 客户端 PEM 私钥，使用 `file:/绝对路径` 或 `env:变量名` 引用。必须与 `certFile` 同时出现，且仅用于 `verify_identity`。 |
| `tls.passphraseRef` | 私钥解密口令，引用方式同 `keyRef`。未加密私钥省略此项。 |
| `ssh.host` | 仅在通过跳板机时填写。支持 IP、DNS 名称及 `~/.ssh/config` 中的别名。系统 OpenSSH 使用本机的用户、端口、密钥和已知主机配置。 |
| `ssh.passwordRef` | 密码方式登录跳板机时填写。支持环境变量或私有文件引用。数据库密码仍填在数据源对应的密码字段。 |

把直接填写凭据的配置保存为当前用户拥有的普通文件，权限设为 `0600` 或更严。用 `chmod 600 config.json` 设置权限。文件引用采用相同的所有者和权限规则。Windows 可以用环境变量引用凭据。通过 SSH 时，数据库地址填写跳板机侧可访问的地址。见 [SSH 通道说明](SSH.md)。

MySQL、MariaDB、PostgreSQL、Oracle、ClickHouse、Redis、MongoDB、Elasticsearch 均支持[双向 TLS 配置示例](../README.md#双向-tlsmtls)。向导选择用途 `3`。服务端须要求并验证客户端证书，数据源仍须提供原有账号凭据。MongoDB 在数据源的 `tls` 对象中配置证书，保持原有 URI。SSH 私钥用于登录跳板机，`tls.keyRef` 用于数据库认证。

`--check` 和首次授权连接都逐张解析 CA 包和客户端链。证书文件中混入私钥、PEM 证书不完整、客户端链中后一张证书未签发前一张，或私钥与叶证书不匹配时，会返回 `DATABASE_TLS_INVALID`。单向 TLS 也会检查提供的 CA 文件。首次获准使用后，MCP 会在工具请求时检查引用文件的变化。轮换私钥、CA 或证书文件后调用 `list_sources`，再对目标源执行一次受限读取。

除 [Oracle 钱包](#oracle-双向-tls) 外，各驱动分别读取 `caFile` 和 `certFile`。前者用于验证数据库服务端，后者用于向服务端出示客户端身份。两端可以使用不同的签发机构。只提供客户端叶证书时，本地可以验证私钥配对，服务端能否补全和信任签发链需通过真实握手确认。`--check` 不连接数据库，证书有效期、对端信任和账号授权需另行验证。

加载 MCP、刷新工具列表、列出或选择数据源、检查运行状态都不触发数据库或 SSH 连接。首次获准执行 `ping`、查询元数据、读取数据或预览写入时才连接目标源。连接失败只影响该源。配置了未知 `engine` 时，`list_sources` 会标出对应数据源。调用该源会返回 `UNSUPPORTED_DRIVER` 和配置位置，例如 `$.sources[1].engine`。其他配置有效的数据源仍可使用。若只有未知驱动的源声明了 `writes`，运行时以只读模式启动，不打开 `journal`。修正驱动后会在下次请求时重新检查写入条件。`--check` 仍会报告未知驱动的位置。旧字段 `required` 和 `maxSources` 可保留在原配置中。

多源会话首次连接或切换源前需要用户确认。目标不明确时，先用 `list_sources` 在对话中列出可选 ID，有 `nextCursor` 时继续翻页，再用 `select_source` 打开表单。确认后可通过 `list_sources.selectedSourceId` 核对当前会话的选择。表单未显示、被关闭或未交回有效 ID 时，错误消息也会列出候选；已有选择继续有效。本次数据库请求停在选源阶段。

## 默认库、切库和可读范围

| 配置项 | 默认值和作用 |
| --- | --- |
| `databaseScope` | MySQL、MariaDB、Redis、MongoDB 默认 `visible`，也可填 `default` 锁定默认库。其他关系型源固定到配置的数据库。 |
| `databases` | Redis 多库的可选限制名单。省略时用当前账号探测可选编号，范围为 0–15。默认库一直由 `database` 指定。 |
| `excludeDatabases` | 可选。MySQL、MariaDB 和 MongoDB 填库名，Redis 填数字编号。匹配的库不会出现在列表中，直接调用也会被拒绝。禁止排除默认库。 |
| `access.readScope` | 没有名单时默认 `database`，开放当前所选库内账号可读的范围。填写表、集合、字段或 key 前缀时可显式设为 `allowlist`。 |
| MySQL、MariaDB、SQLite `access.tables` / `access.columns` | 名单中的表省略对应的 `columns` 条目时，可读取全部列。启用 `writes.actions` 后，获准的单行写入也可使用该表中符合写入规则的列。显式列名单同时约束读写。 |
| SQL 数据源的 `access.rawSql` | 默认 `false`。设置为 `true` 可为符合下文权限要求的只读源启用 `mysql_select_raw_sql`。 |
| Elasticsearch `access.indices` / `access.fields` | 按具体索引和字段路径授权。省略某个索引的字段条目表示可以读取该索引所有字段。 |
| MongoDB `access.collections` / `access.fields` | 限制集合和字段。名单模式下每个集合都要填写字段。可用 `profile.name` 这样的点路径。 |
| Redis `access.keyPrefixes` / `access.allowKeyspaceScan` | 前者匹配字面 key 前缀。后者默认 `false`，需要调用 `redis_keys` 时才开启。 |
| `access.allowedTools` | 可选，进一步缩小工具范围。省略时使用该数据源符合权限条件的工具。MySQL、MariaDB、SQLite、PostgreSQL 可通过 `mysql_explain` 开放结构化查询预估计划，SQL、MongoDB 和 Elasticsearch 源可通过 `list_indexes` 开放索引读取。 |
| MongoDB `requireIndexedReads` | 默认 `false`。启用后，读取要通过索引计划检查。 |

开启多库后仍使用同一个 `sourceId`。例如在 `mysql_list_tables` 中传 `database: "reporting-archive"`，也可省略该参数使用默认库。切库仍受数据库账号、黑名单和表/字段等限制。分页及 Redis 分段续读沿用本次选择的库。

假设 `list_databases` 已返回 `reporting-archive`，用以下参数给 `mysql_list_tables` 取该库的第一项表元数据。

```json
{
  "sourceId": "reports-mysql",
  "database": "reporting-archive",
  "limit": 1
}
```

## SQLite、MariaDB 和 Elasticsearch

可直接复制 [README 中的只读连接示例](../README.md#sqlitemariadb-和-elasticsearch)。三种源都支持按需连接、[数据源热更新](../README.md#数据源热更新)、`access.allowedTools` 和实例及数据源两层预算。启用写入前请看[受控写入指南](WRITES.md)。

### SQLite

使用 `engine: "sqlite"` 和 `filename` 指定可信目录内已有普通文件的绝对路径。文件本身不能是符号链接。只开放 `main`，无需主机、端口、账号、TLS 或 SSH。初始化、选源和 `--check` 都不会打开数据库文件。使用当前 OS 用户的文件权限，建议给只读实例单独分配只读文件权限。

使用 Node.js 22.16+、23.11+ 或 24 及以上版本。每个操作在独立子进程内使用内置 `node:sqlite`，遵守数据源并发和连接数上限。每个子进程的 SQLite 堆上限为 64 MiB，临时排序使用内存。表和列没有原生注释。索引结果中 `ROWID` 表示整数主键的行号别名，`partial` 标记部分索引，表达式索引省略。外键名称按 SQLite 编号生成，例如 `fk_0`。

### MariaDB

使用 `engine: "mariadb"`，默认端口 3306。沿用 MySQL 的账号、选库、表列名单、`mysql_*` 工具和连接配置。TLS 身份校验需要与证书匹配的 DNS 主机名。每个连接设置以秒计的 `max_statement_time`，保留账号本身更短的上限。工具使用的 `queryTimeoutMs` 仍以毫秒计。

### Elasticsearch

使用 `engine: "elasticsearch"`，默认端口 9200。连接启用身份验证的 Elasticsearch HTTP(S) 端点，填写 `username` 和 `passwordRef` 或 `password`。可配置 TLS 和 SSH。工具直接指定索引，不传库名或 schema。源列表中的 `default` 只是固定占位值。

- 给查询账号授予目标索引的 `read` 和 `view_index_metadata`。仅开放活动的普通具体索引，不开放别名、数据流、隐藏或系统索引。工具不接受通配符、脚本或任意 DSL。
- `access.indices` 指定索引，`access.fields` 的键为索引名。父字段包含所有子字段，只需要子字段时填写完整路径。投影、匹配、过滤、排序和分桶都受字段范围约束。
- `list_indexes` 只传 `sourceId` 和分页参数。`es_describe_index` 另传 `index`，分页读取设置摘要与映射。`es_cluster_health` 需要 `database` 范围及 `monitor` 集群权限。
- `es_search`、`es_count` 和 `es_aggregate` 共用 `index`、等值 `filter`、全文 `match` 和区间 `range`。例如 `"range":{"field":"@timestamp","gte":"2026-01-01","lt":"2026-02-01"}`。`filter` 中的 `null` 表示没有已索引的值。`es_aggregate` 按指定 `field` 返回前 `limit` 个 terms 分桶，多分片计数可能有误差。
- `es_search` 支持 `fields`、`orderBy` 和 `limit`。`es_get_document` 用 `index`、`id` 和可选的 `fields` 读取。两者返回 `_id`、`_index`、`_source`、`_seq_no` 和 `_primary_term`。索引刷新前，搜索结果可能尚未反映刚提交的修改。

## 关系型数据源

PostgreSQL、Oracle、ClickHouse 使用固定 `database`，用户名最多 63 个字符。ClickHouse 的库名同时用作 schema，须遵循下述标识符规则。`access.schemas` 可列出允许的 schema，省略时使用下表的默认值。省略工具参数 `schema` 时采用配置中的第一项。对象名区分拼写并按方言引用，首版结构化工具的 schema、表和列标识符支持 1–63 个 ASCII 字符，以字母或下划线开始，后续可含数字、下划线或 `$`。MySQL 沿用原来的库名、表名规则。

| `engine` | 端口默认值 | `database` 与默认 schema |
| --- | --- | --- |
| `postgres` | 5432 | PostgreSQL 数据库，默认 `public` |
| `oracle` | 1521 | Oracle 服务名，例如 `reports.example.com`。默认使用大写用户名作为 owner。使用 Thin 驱动及支持 `OFFSET … FETCH` 的数据库 |
| `clickhouse` | 8123 | ClickHouse 的 HTTP(S) 端点，一个源固定一个 database，schema 同名。HTTPS 端口按部署填写 |

以下对象可以直接加入 v4 配置的 `sources`。名单按完整 `schema.table` 匹配。示例允许查看订单注释和两个列，索引及外键也受相同范围约束。

```json
{
  "id": "orders-pg",
  "engine": "postgres",
  "host": "pg.internal.example",
  "database": "reporting",
  "username": "mcp_reader",
  "passwordRef": "env:DB_MCP_PG_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": {
    "schemas": ["sales"],
    "tables": ["sales.orders"],
    "columns": { "sales.orders": ["id", "status"] },
    "allowedTools": ["list_schemas", "list_tables", "describe_table", "list_indexes", "list_foreign_keys", "select_rows"]
  }
}
```

用 `list_tables` 查看表注释，再调用 `describe_table`（例如 `{"sourceId":"orders-pg","schema":"sales","table":"orders"}`）查看每个授权列的类型、可空性和注释。共用列表只列出名称符合结构化工具规则的表和视图。使用 `nextCursor` 续页，当前页为空时也要检查是否有下一页。

外键仅在关联两端的表和所有关联列可公开时返回。PostgreSQL 引用分区表时只列逻辑外键，查询来源分区时仍能看到该分区继承的外键。MySQL 共用外键工具读取同库关系，要求来源表具有直接表级或更大范围的 SELECT 授权。额外的列授权不影响已有表级授权。共用列表会省略 MySQL 的视图占位注释。MySQL 专有工具保留原有名称和输出，`allowedTools` 按实际调用的工具名匹配。

要从一个入口读取该表获准公开的结构，给 `describe_table` 传入所需的元数据项。

```json
{ "sourceId": "orders-pg", "schema": "sales", "table": "orders", "include": ["table_comment", "indexes", "foreign_keys"] }
```

传入 `include` 时，每行用 `kind` 标明内容，依次返回所选的 `table`、授权的 `column`、所选的 `index` 和 `foreign_key`。三项附加信息分别需要 `list_tables`、`list_indexes`、`list_foreign_keys` 权限。整页共用行数、字节数和超时额度，续页传回相同的 `include` 和返回的 `nextCursor`。ClickHouse 请求外键时会得到 `{"kind":"unsupported","section":"foreign_keys"}`。省略 `include` 时仍按原格式返回列。

PostgreSQL 的列可空性包含 DOMAIN 的 `NOT NULL` 约束。`list_indexes` 和 `describe_table` 的索引行用 `columns` 返回有序键列。有 `INCLUDE` 时，附带列单独列在 `includedColumns`。部分索引带有 `partial: true`，此时唯一性仅针对符合索引条件的行。键列和附带列都符合读取权限时才返回该索引。

MongoDB 调用同一个 `list_indexes`，例如 `{"sourceId":"orders-mongo","collection":"orders"}`。账号需要目标集合的 `listIndexes` 权限。部分索引带 `partial: true`，稀疏索引带 `sparse: true`，只在纳入索引的文档范围内判断唯一性。工具不返回过滤表达式。配置字段名单时，复合索引的所有字段都须获准读取，同时过滤部分索引、文本索引和通配索引。

Oracle 的 `describe_table` 返回字符长度单位、RAW 长度和数值精度，例如 `VARCHAR2(10 BYTE)`、`VARCHAR2(10 CHAR)`、`RAW(16)` 和 `NUMBER(*,2)`。查询原生 JSON 列时，`select_rows` 返回保留数值精度的 JSON 文本。JSON 空值返回字符串 `"null"`，SQL 空值返回 `null`。

Oracle 的 `select_rows` 和 `mysql_select_raw_sql` 保留 `DATE` 和 `TIMESTAMP` 的本地日期和时间。时间戳用 9 位小数表示秒的小数部分，`WITH TIME ZONE` 带时区偏移，`WITH LOCAL TIME ZONE` 转为 UTC 并带 `Z`。可将时间值原样传入 `select_rows.where`，工具按列类型显式转换。服务在结果外层格式化时间或序列化 JSON，原生 SQL 的审批内容仍为查询及绑定值。

ClickHouse 对 Decimal 列执行等值过滤时保留参数精度。对于 `Decimal(10,2)` 的值 `1.23`，传 `"1.2300"` 可以命中，传 `"1.239"` 不会命中。高精度参数请用字符串。ClickHouse 和 Oracle 的非有限浮点列值返回字符串 `NaN`、`Infinity` 或 `-Infinity`，数据库空值仍返回 `null`。

### 共用原生只读查询

六种 SQL 数据库均使用已有的 `mysql_select_raw_sql`。给专用只读源设置 `access.rawSql: true` 和 `access.readScope: "database"`。若配置了 `access.allowedTools`，加入 `mysql_select_raw_sql`。工具仅接受受限的单条 SELECT，支持 JOIN、分组和指定的内置聚合。每次执行前由客户端确认 SQL、绑定值和实际行数上限。

| 数据源 | 查询条件示例 | 原生查询的授权要求 |
| --- | --- | --- |
| MySQL | `WHERE status = ?` | 使用直接 SELECT 授权的专用账号。库范围与现有配置一致，授权细节见下节 |
| MariaDB | `WHERE status = ?` | 使用直接 SELECT 授权的独立只读账号，不能有额外角色或写权限 |
| SQLite | `WHERE status = ?` | 只读打开固定文件，执行受限单层 SELECT，使用反引号引用标识符 |
| PostgreSQL | `WHERE status = $1` | 具有表级 SELECT 的普通基表。服务在只读事务中验证账号、锁定来源表，检查写权限、角色和表类型。存在继承子表的父表请使用 `select_rows`，原生 SQL 返回 `SCOPE_DENIED` 和 `postgres_inheritance_parent`，避免只返回父表自己的行 |
| Oracle | `WHERE status = :1` | 使用专用用户、CREATE SESSION 和直接表级 SELECT。服务在只读事务中检查账号授权、表类型和行安全策略，锁定所引用的表。服务名可为 `reports.example.com`，业务 schema 由 `access.schemas` 指定 |
| ClickHouse | `WHERE status = {p1:String}` | 账号使用直接 SELECT 授权，按表核对可见性。支持经过核验的本地表，检查引擎、列定义及行策略。需能读取 `system.row_policies` 的 `database` 和 `table` 列 |

六个示例都传 `params: ["paid"]`。SQLite、Oracle 和 ClickHouse 的确认表单显示将执行的语句和单独的参数列表。Oracle 按出现顺序绑定，重复使用占位符时会在确认表单中显示展开后的绑定顺序。Oracle 布尔参数按 `1` 和 `0` 绑定，表单展示相同的值。

ClickHouse 的只读账号须允许请求设置 `readonly=2` 和查询预算。ClickHouse 在查询前检查对象，部署时应由管理员控制这些对象的 DDL。其索引元数据包括主键与数据跳过索引，主键允许重复值。

### Oracle 双向 TLS

Oracle 的 TCPS 连接使用直连和数据库管理员提供的 TCPS 端口。单向认证通过启动环境里的 `NODE_EXTRA_CA_CERTS` 加载私有 CA。双向认证使用 [Oracle Thin 的内存钱包](https://node-oracledb.readthedocs.io/en/latest/api_manual/oracledb.html#getconnectiondbattrswalletcontent)，必须显式指定 `caFile`。

- `caFile` 只放用于验证数据库服务器的可信 CA，保持普通 PEM 格式。db-mcp 在内存中将它们标记为信任证书，避免把无关的服务端 CA 当成客户端中间证书发送。
- `certFile` 依次放客户端叶证书和必要的中间证书。根证书、无关证书或自签名客户端证书会导致校验失败。服务端须独立信任客户端的签发机构。
- 当链末端证书的签发者名称与 `caFile` 里的某个 CA 主体名称相同时，`--check` 和首次访问会验证实际签名。轮换期间允许多个同名 CA，其中至少一个必须能验签，否则返回 `DATABASE_TLS_INVALID`。两个独立机构使用相同名称、却没有匹配的签发密钥时也会拒绝。请向管理员确认签发者和证书链，不要为消除报错而扩大对服务端的信任范围。

## MySQL 原生只读查询

为 `mysql_select_raw_sql` 配置专用 MySQL 账号和数据源。设置 `access.readScope: "database"` 和 `access.rawSql: true`，并省略 `writes`。若配置了 `access.allowedTools`，将 `mysql_select_raw_sql` 和其他需要的工具加入名单。

`databaseScope: "visible"` 是默认值，允许查询账号有权读取且未被 `excludeDatabases` 排除的库。可通过工具参数 `database` 选择连接的库，也可在 SQL 中用 `库名.表名` 引用多个授权库。`databaseScope: "default"` 将两种方式都限定在配置的默认库。

优先为账号按表、视图或列直接授予所需的 `SELECT`。以下示例为两个库的报表查询授权，假设账号已创建。将授权中的账号和主机替换为数据库实际识别的身份。

```sql
GRANT SELECT ON `reporting`.`orders` TO 'mcp_report_reader'@'10.0.10.15';
GRANT SELECT ON `crm`.`customers` TO 'mcp_report_reader'@'10.0.10.15';
```

每次执行原生查询前，服务会通过 `SHOW GRANTS` 检查该连接的账号授权。账号可持有跨库或全局的直接 `SELECT` 授权。分配了角色、`GRANT OPTION`、写权限、`FILE` 或其他权限的账号会被拒绝。为视图授权前，管理员需核对其底表依赖与执行安全上下文。

```json
{
  "id": "reports-sql",
  "engine": "mysql",
  "host": "mysql.example.com",
  "database": "reporting",
  "databaseScope": "visible",
  "excludeDatabases": ["audit"],
  "username": "mcp_report_reader",
  "passwordRef": "env:DB_MCP_REPORT_READER_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": {
    "readScope": "database",
    "rawSql": true,
    "allowedTools": ["mysql_list_tables", "mysql_describe_table", "mysql_select_raw_sql"]
  }
}
```

把数据源放进 `sources`，运行 `--check` 验证配置，然后刷新客户端工具列表。调用 `list_sources` 确认该源的 `enabledTools` 包含 `mysql_select_raw_sql`，然后试跑一次查询核对实际授权。 [查询示例](../README.md#工具契约)

当前 MCP 客户端须支持表单。每次 `mysql_select_raw_sql` 执行前，服务都会发起独立表单，展示 `sourceId`、目标库和完整 SQL 预览。预览中的参数值显示在占位符原来的位置，且包含生效的 `LIMIT`。只有在 60 秒内勾选同意并提交，才会用带 `?` 的 SQL 和绑定参数执行查询。取消、拒绝、超时或客户端无法显示表单都会停止本次调用。逐次确认是固定执行条件，每次重试都需要确认。此流程与多数据源选择独立，`mysql_select` 仍走普通读取流程。

## 写入权限和黑名单

每个数据源省略 `writes` 时只读。开发或测试实例提前准备 `instance.journal.directory` 后，可用下面的字段控制写入。完整单连接示例见[只开启新增和更新的配置](../examples/config.write.example.json)。

| 配置项 | 默认值和作用 |
| --- | --- |
| `writes.actions` | 设了 `writes` 就必填。允许填 `insert`、`update`、`delete`，每项只出现一次。Redis 工具中的 `create` 对应 `insert`，`replace` 对应 `update`。 |
| `writes.approvalMode` | 默认 `require_approval`，每笔提交都需要用户在 MCP 客户端确认。显式配置 `full_access` 可免人工批准，写入仍受 `writes.actions`、数据范围和原生授权约束。 |
| `writes.excludeDatabases` | MySQL、MariaDB、MongoDB 和 Redis 可选。此处列出的库仍可读，但禁止新增、更新和删除。Redis 填数字编号。 |
| `writes.excludeIndices` | Elasticsearch 可选。列出可读但禁止写入的具体索引。 |
| `writes.excludeTables` | MySQL、MariaDB、SQLite 和 MongoDB 可选。SQLite 使用 `main` 作为库名。按库填表或集合数组，例如 `{"dev_app":["users"]}`。命中的表或集合禁止所有写入。 |
| `writes.excludeKeyPrefixes` | Redis 可选。匹配字面前缀的 key 禁止所有写入。 |
| `writes.versionColumn` | MySQL、MariaDB、SQLite 和 MongoDB 可选，默认 `version`。目标必须满足对应引擎的版本字段和精确定位要求。 |
| `writes.metadataGuard` | MySQL、MariaDB 可选，默认 `mcp_write_metadata`。管理员须在每个要写入的库安装固定例程，并向 MCP 账号授予该例程的 `EXECUTE`。 |
| `writes.maxTtlSeconds` | Redis 可选，默认 `86400`，控制写入设置的 TTL 上限。写入必须使用专用 ACL 账号。 |

工具用相同的 `sourceId` 和可选 `database` 定位库。写入还要通过原生权限、黑名单和引擎安全检查。源级 `excludeDatabases` 同时屏蔽读取和写入。准备和提交的要求见[受控写入指南](WRITES.md)。

### 从 v2 或 v3 配置迁移

1. 在私有目录备份旧配置。把配置版本改为 `"version": 4`，删除 `instance.transport`、`instance.tier` 和源中的 `access.tier`。保留各源的 `id`、连接地址、凭据、TLS、SSH、`database`、`excludeDatabases` 和读取限制。MongoDB URI 的库路径应与 `database` 一致，另有认证库时用 `authSource` 指定。
2. 核对多库范围。v4 省略 `databaseScope` 时默认为 `visible`。原先固定单库的源，包括省略了该字段的 v2 数据源，请显式设置 `"databaseScope": "default"`。如果 v2 的 Redis 源显式使用 `visible` 且省略了 `databases`，填 `"databases": []` 可保留库发现工具和仅默认库的范围。已有额外库编号的源可保留 `databases`。
3. 删除旧 `access.writes`。只读源省略新 `writes`，纯只读实例也省略 `instance.journal`。开发或测试中的写入源使用 `writes.actions`。`allowInsert` 或 Redis 的 `allowCreate` 对应 `insert`，`allowUpdate` 或 `allowReplace` 对应 `update`，`allowDelete` 对应 `delete`。新动作对该源符合条件的目标生效。旧写策略按不同表、集合、字段配置时，先用账号原生授权、已有读取限制和写入黑名单还原边界，再启用动作。保留原实例名和 journal 目录。
4. 构建后运行 `node dist/index.js --config /absolute/path/config.json --check`，重启当前使用的 stdio 或共享 HTTP 服务进程，再连接客户端。调用 `list_sources` 检查 `status`、`defaultDatabase` 和 `enabledTools`。有 `access.allowedTools` 的 MySQL 源按需把 `mysql_explain`、`mysql_list_indexes` 加入原名单。

## 多会话共享本机只读服务

使用同一个 Streamable HTTP 端点可让多个 Codex 会话共享一个 `db-mcp` 进程。服务只监听 `127.0.0.1`，每次请求验证 Bearer 令牌。将 `instance.budgets.maxConnections` 设为 `8` 即可把接入该进程的会话合计限制在 8 条数据库连接内。

```bash
umask 077
node -p "require('node:crypto').randomBytes(32).toString('base64url')" > /absolute/private/db-mcp.token
node dist/index.js --config /absolute/private/config.json \
  --http-port 8765 --http-token-ref file:/absolute/private/db-mcp.token
```

令牌文件须为当前用户拥有、权限为 `0600` 的普通文件。也可通过 `--http-token-ref env:NAME` 从服务进程环境读取。Codex 可使用以下配置，其中 `DB_MCP_HTTP_TOKEN` 需由 Codex App Server 继承，值与服务端令牌一致。

```toml
[mcp_servers.db-mcp]
url = "http://127.0.0.1:8765/mcp"
bearer_token_env_var = "DB_MCP_HTTP_TOKEN"
```

桌面端也支持用私有的 `config.toml` 保存 `http_headers.Authorization`。轮换 Bearer 令牌时，更新服务端令牌，重启 HTTP 服务进程，再让客户端使用新令牌连接。可用 macOS `launchd` 等本机服务管理器运行单实例。切换接入方式后，重新接入 Codex，并结束旧的 stdio 进程，以便所有数据库请求都经过共享额度。

首次数据库工具调用才连接数据库和 SSH。各 MCP 会话独立初始化和处理取消，关闭一个会话后服务继续为其他会话工作。任一会话的下一次调用会加载只读源的增删改和凭据文件变更，撤权对所有会话生效。写入只在 stdio 入口开放。HTTP 会话关闭后会清理会话状态，空闲一小时的会话也会回收。

## 热更新与撤权

更新以同一个配置文件中的数据源 `id` 为单位。工具调用、刷新工具、交互确认返回后和实际写入前会检查配置。第一次使用某个源后，还检查该源明确引用的文件，包括 `passwordRef`、`connectionStringRef`、SSH 密码或私钥及口令、数据库 CA、客户端证书、私钥和口令。外部进程修改的环境变量、系统 OpenSSH 配置和进程级信任库需要重启。轮换一组相关文件时，建议先准备好新文件，再一次切换配置中的引用。

- 单独调整 `idleTimeoutMs` 只重算空闲期限，保留原选源、查询游标和写入预览。即使超时设为 `0`，仍会记录已空闲时长。重新启用时，已超时的空闲源立即释放。
- 使用同一 ID 改地址、权限、其他预算或凭据会断开旧连接，未发送的旧写入失效。多源会话需要重新选源，旧游标要从首页重新开始。其他源保留原连接。可将 `sources` 设为 `[]` 撤掉全部源。
- stdio 开发和测试实例第一次启用写入需准备有效的 `instance.journal`。停用全部写源后保留此配置也不会授权写入。已经打开的日志锁保留到进程退出，不能在运行时换用另一份日志。
- `INVALID_CONFIG` 表示配置不可读或未通过校验，`RESTART_REQUIRED` 表示修改了需要重启的实例参数或已打开日志的选项，`HTTP_READ_ONLY` 表示共享服务拒绝了可写配置，`JOURNAL_UNAVAILABLE` 表示首次启用写入时日志打开失败。以上情况保留旧配置。修正后再次调用并核实权限，紧急撤权时也应在数据库侧终止旧会话。
- 配置有效但证书或密码不可用时，仅该源在首次访问时报错。不会回退到旧凭据。修复引用文件后再次访问即可。

## 预算和故障提示

一般先用默认预算。实例预算放在 `instance.budgets`，单个数据源预算放在该 source 的 `budgets`。

| 配置项 | 实例默认值 | 数据源默认值 | 用途 |
| --- | --- | --- | --- |
| `maxConnections` | `8` | `2` | 进程内总连接额度和源连接额度 |
| `idleTimeoutMs` | `600000` | 继承实例值 | 空闲自动释放时间，单位毫秒。允许 `0` 到 `2147483647`，`0` 关闭定时释放 |
| `maxConcurrent` | `4` | `2` | 同时执行的工具调用 |
| `maxQueued` | `40` | `20` | 等候执行的调用数 |
| `maxRequestBytes` | `65536` | `32768` | 单次请求的 UTF-8 字节上限 |
| `maxRows` / `maxResponseBytes` / `maxItemBytes` | — | `200` / `65536` / `16384` | 行数、总响应和单项字节上限 |
| `connectTimeoutMs` / `queueTimeoutMs` / `queryTimeoutMs` | — | `10000` / `2000` / `5000` | 连接、排队和查询超时 |
| `maxScanPages` | — | `50` | 单次 Redis 扫描的页数上限 |

空闲计时与 HTTP 会话期限、数据库操作超时独立。一个源在所有会话中都没有使用中的请求、清理任务、有效写入预览或执行中的写入时，才开始空闲计时。到期关闭数据库连接和 SSH 隧道，完成清理后释放额度。下一次获准访问才会重新连接。用 `ping` 检查实际连通性会重置计时，用 `list_sources` 和 `server_runtime_status` 查看状态则不会。已有白名单的源需在 `access.allowedTools` 加入 `"ping"` 才允许探测。

默认每个 SQL 或 Elasticsearch 源计 2 条连接，MongoDB 源计 2 条连接加 2 条监控连接。Redis 保留一条默认库连接。启用 Redis 写入或开放多个索引时，再为按需会话预留并发额度，默认共 3 条。更多计算规则见 [README 预算说明](../README.md#预算与运行边界)。

- `CONNECTION_BUDGET_EXCEEDED` 表示单个源所需额度超过实例上限。`connection_capacity` 表示运行时等待连接额度超时。
- `CONFIG_SECRET_FILE_UNSAFE` 时检查含凭据的配置文件权限和所有者。
- `SSH_HOST_KEY_MISMATCH` 时检查跳板机的已知主机记录或已配置的指纹。
- `DATABASE_TLS_INVALID` 时检查服务端端口、CA、主机名、客户端证书链、私钥匹配和解密口令。`SECRET_UNAVAILABLE` 时检查变量、文件所有者和权限。
- 客户端证书缺失或签发机构不受信时，部分服务端会拒绝账号认证或直接断开连接。若返回 `DATABASE_AUTH_FAILED` 或 `SOURCE_UNAVAILABLE`，请同时核对服务端 TLS 策略和日志。例如 MongoDB 可能只向客户端报告断连，具体的证书校验失败原因记录在 `mongod` 日志中。

保存后运行 `node dist/index.js --config "$PWD/config.json" --check` 做离线检查。启动 MCP 客户端后调用 `list_sources`，选取数据源并执行一次只读查询验证。运行期间可在同一配置中增删改数据源。保存后调用 `list_sources` 或 `server_runtime_status`，确认没有 `configReloadError`，再核对授权和实际连接。`server_runtime_status.connections` 显示预留额度、等待建连的数据源数和连接上限。
