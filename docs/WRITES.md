# 开发/测试受控写入与恢复

仅用于管理员明确隔离的 development/test 数据库、独立 stdio 实例和独立写账号。生产 `read_write`、`admin`、原生 SQL 写入、DDL、动态连接和模型提交脚本均不支持。不要把生产库标成 test 来绕过限制。默认按操作 ID 在发起提交的 MCP 客户端中审批。单笔与批量使用相同的写入权限。

## 配置与上线前准备

在同一个数据源的 `writes.actions` 中列出所需动作。`insert` 开启新增，`update` 开启更新，`delete` 开启删除。省略 `writes` 时只读。写入要求 development/test 环境和有效 journal。[单连接配置示例](../examples/config.write.example.json)

`writes.approvalMode` 默认为 `require_approval`，已配置 `writes` 的旧配置也采用该默认值。客户端须支持 MCP 表单确认。管理员可显式配置 `full_access` 免除人工批准，提交仍受动作、目标范围、原生授权和版本条件约束。

多库数据源可通过 `database` 写入其他已开放的库。SQLite 固定为 `main`，Elasticsearch 使用 `index`。源级 `excludeDatabases` 拒绝读和写。`writes.excludeDatabases` 只禁止写入，`writes.excludeTables` 按库禁止指定表或集合的写入。Redis 用 `writes.excludeKeyPrefixes` 屏蔽指定前缀。允许的动作仍要满足账号原生权限、已配置的读取名单、精确定位和版本或值条件。Redis 写入须使用非 `default` 的专用 ACL 用户。

journal 目录必须由管理员提前建立，位于仓库和发布目录之外，是当前 UID 所有的真实目录、0700 或更严；整个路径由可信运维控制。仅支持提供 `getuid`/Unix 文件语义的环境，Windows 不开放 write profile。不要放在不能提供可靠 rename/fsync 的共享/NFS 文件系统。本次验证的是本机 macOS 文件系统，不证明所有容器/磁盘故障下的 durability。

`--check` 只做配置/秘密引用/URI 检查，不连接数据库，不证明 journal 可写或原生权限合规。启动时打开 journal，首次调用目标源的读取或预览工具时才连接该源。既有 journal 的 instance name 必须匹配，变更名称需管理员管理已有记录，不能覆盖记录重新开始。

### MySQL 8.4、MariaDB 11.4 / mysql2 3.24.5

名单模式下，`access.tables` 中的表省略对应的 `access.columns` 条目时，已启用的写动作可使用表中符合以下规则的列。填写列名单时，定位主键、版本列和所有赋值列均须在名单内。每次写入仍只定位一行。

只支持有 **完整 PRIMARY KEY** 的 InnoDB 表。服务端从真实表结构核验主键，键不可 NULL，只支持整数（JS 安全整数）或 char/varchar 字符串类型；不支持部分、可空、表达式、前缀或其他唯一索引定位。手动传入完整键，新建不使用 auto_increment/隐式生成键。`versionColumn` 必须为非空整数，服务端从 0 开始并按协议 +1；上限为 JS 安全整数和数据库列范围的交集。

管理员须在每个开放写入的库审查并安装 [mysql-write-guard.sql](mysql-write-guard.sql)，由可信、能完整观察触发器及跨 schema 外键的 **DEFINER** 持有；MCP 账号只获得该例程的 EXECUTE 和指定表所需 SELECT/INSERT/UPDATE/DELETE。不授全库写、TRIGGER、DDL、FILE、管理权限或其他 EXECUTE。这个固定例程仅用于元数据读取；安装脚本不会自动执行，也不会自动创建账号。`READS SQL DATA` 不能替代管理员审查例程源码/DEFINER。元数据可见性不足、修改该例程或账号授权均需重新审核，不能用直接查 information_schema 的不完整结果证明没有触发器。

预览与提交各使用独立连接和事务。固定 guard 先核验目标主键，再在目标取得 metadata lock 后复查表结构、索引、外键和触发器。更新和删除还锁定目标行。返回集合数量/规模异常失败关闭。提交重新计算 schema 指纹并比较预览，拒绝这些元数据的漂移。指纹只覆盖 guard 返回的指定字段，不涵盖全部 DDL，例如 CHECK 定义、分区及其他未返回的表选项；原生 CHECK 仍在 DML 时执行。管理员修改未覆盖的结构或业务约束后，应停止实例并废弃既有预览，再重新审核配置。触发器、自动 ON UPDATE 列、可写/版本字段的外键，以及涉及这些字段的 CASCADE/SET NULL 更新不支持；CASCADE/SET NULL 父记录删除不支持。只报告直接影响数量，不宣称总影响。正常外键约束由服务器检查；未经支持的业务副作用交给专用工具，不放宽 guard。

读取与 DML 使用参数化值。事务启用严格 sql_mode、REPEATABLE READ、有界锁等待；版本及无变化检查、DML、COMMIT 使用同一连接，不复用污染会话的池。目标缺失/版本冲突不提交；无变化不推进版本。最多直接修改 1 行，失败回滚，所有连接最终销毁。COMMIT 确认丢失保持未知，不能因后续 ROLLBACK 返回成功就推断原 COMMIT 未执行。没有应用层断线重试。

更新使用**单条单表 UPDATE**，业务字段赋值在前、条件版本赋值在最后，比较数据库赋值/转换后的实际值，而不是用 `_ci` 排序规则把大小写或重音变化误当无变化。这样业务字段和版本一起接受原生 `CHECK` 检查，不产生拆成两次 UPDATE 的中间态。专用提交连接关闭 `CLIENT_FOUND_ROWS`；无变化回滚且不推进版本，真实变化还须读回版本确实 +1 才提交。数据库列版本上限只拒绝真实变化，不因相同赋值而溢出。[MySQL UPDATE 语义](https://dev.mysql.com/doc/refman/8.4/en/update.html)

提交在既有行锁内先检查**本次更新涉及字段**的原值二进制表示总长度，不超过 source `maxItemBytes` 才用固定会话变量保存；超限为 DML 前 `not_started / BUDGET_EXCEEDED`，即使新值很小也不绕过。原字段内容不返回 Node、不做摘要落盘、不进入日志或 journal，连接销毁后释放变量；这不是整行大小或服务器 RSS 的保证。变量只在独立 SELECT 中写入，UPDATE 中只读。数值/字符串/二进制/时间/JSON 类型按存储表示比较：FLOAT/DOUBLE 先提升 DOUBLE，ENUM/SET 比较序号/位集，TIMESTAMP 使用原生 UNIX_TIMESTAMP 而非受时区影响的显示文本；geometry 和未知类型的 update 失败关闭，不宣称支持全部字段类型或物理存储字节等价。代表性原生测试范围见 [VALIDATION.md](VALIDATION.md)。会话变量不构成数据库管理员或持有 Performance Schema 观察权限者的秘密隔离，仍须限制管理/诊断权限。[会话变量](https://dev.mysql.com/doc/refman/8.4/en/user-variables.html)、[UNIX_TIMESTAMP](https://dev.mysql.com/doc/refman/8.4/en/date-and-time-functions.html#function_unix-timestamp)

MariaDB 同样调用 `mysql_prepare_write`。安装 [mysql-write-guard.sql](mysql-write-guard.sql) 时请保留带版本号的条件注释，它们按数据库提供索引表达式元数据。只读原生 SQL 要用独立账号，授权检查支持可识别的直接 SELECT 授权和常规 `mysql_native_password` 认证信息。带额外角色或无法识别的授权会被拒绝。

### PostgreSQL 和 Oracle

写源按 `writes.tables` 限定到明确的 `schema.table`，名称区分大小写。需要静态可读范围，不启用 `access.discoverSchemas` 或 `access.rawSql`。配置列名单时，须包含完整主键、版本列和所有赋值列。

以下为 PostgreSQL 数据源的权限片段。只对明确列入名单的目标授权。Oracle 通常将名称写为大写，例如 `SALES.ORDERS`，默认版本列为 `VERSION`。

```json
{
  "access": {"schemas": ["sales"], "tables": ["sales.orders"]},
  "writes": {"tables": ["sales.orders"], "actions": ["insert", "update", "delete"], "versionColumn": "version"}
}
```

调用 `sql_prepare_write` 更新一行，核对后再以返回的 `operationId` 调用 `commit_write`。

```json
{"sourceId":"orders-dev","schema":"sales","table":"orders","action":"update","key":{"id":12},"expectedVersion":3,"values":{"label":"edited"}}
```

- 仅支持普通表和立即生效的完整主键，最多 8 个键列、32 个赋值列和 256 个表列。版本列为非空整数。禁止给主键和版本列直接赋值。新增时手工指定主键，省略 `expectedVersion`，版本从 0 开始。更新和删除使用版本条件，更新值相同返回 `no_change`，值变化时版本加一。版本达到数据库列上限或 JavaScript 安全整数上限后，仍可同值更新和删除，修改值则返回 `VERSION_LIMIT_REACHED`。
- PostgreSQL 支持整数、`text` 和 `varchar`，非键值还可用布尔类型。Oracle 支持零小数位的 `NUMBER` 和非空字符串 `VARCHAR2`。整数须在 JavaScript 安全范围内。可空列可显式传 `null`。
- 预览只读。提交在新事务内核对表身份、列、主键及当前版本，锁定目标行，只允许一行生效。拒绝触发器、删除级联或置空、标识列和生成列。PostgreSQL 也拒绝行安全、重写规则和分区表。管理员须审核默认值、约束和其他数据库对象，预览至提交期间禁止变更 DDL、替换表或复用同一主键。元数据指纹未覆盖全部数据库定义。

**Oracle 初始化**　请 DBA 在隔离的目标 PDB 创建无登录权限的 `DB_MCP_GUARD`，仅向该所有者直接授予 `SYS.DBA_TRIGGERS` 和 `SYS.DBA_CONSTRAINTS` 的 `SELECT`，审查并安装 [oracle-write-guard.sql](oracle-write-guard.sql)。写账号只需要会话、目标表读取和相应 DML 权限，以及 `DB_MCP_GUARD.WRITE_ALLOWED` 的 `EXECUTE` 权限。此函数检查其他用户持有的触发器及跨 schema 删除影响。安装和授权均由管理员执行，服务不会自动执行初始化 SQL。

### ClickHouse

仅支持 Atomic 数据库中普通本地 MergeTree 表的逐行追加。示例权限片段为 `"writes":{"actions":["insert"],"tables":["analytics.events"]}`。账号须有目标表的整表 SELECT、完整 INSERT 和读取 `system.tables`、`system.columns`、`system.databases` 的权限，允许设置查询限制及在写入时使用可写模式。

```json
{"sourceId":"analytics-dev","table":"events","action":"insert","values":{"id":12,"label":"created"}}
```

将上述参数传给 `clickhouse_prepare_write`。全部列须显式提供，最多 32 列，支持 `String`、`Bool` 及 8、16、32、64 位有符号或无符号整数，数值须精确可表示。不支持表达式列或已知的下游依赖。管理员须保证元数据完整可见，在预览和提交期间冻结 DDL。提交时复查结构指纹，发送一条同步 INSERT。主键可重复，单个 `operationId` 只发送一次，不同预览可产生重复行。断线后结果不明时先核对数据库和日志，禁止另建预览重试。

### SQLite

SQLite 没有网络账号。使用独立的开发或测试文件，运行进程需要写入文件及其所在目录的权限。读取和预览只读打开已有文件，提交以读写方式重新打开同一个文件，使用 `BEGIN IMMEDIATE` 核对文件身份、结构版本、主键和预期行版本。不要在预览期间替换文件或重建同一主键的行。

- 使用 `mysql_prepare_write`，传完整非空的整数或文本主键和业务字段。版本列默认为 `version`，必须声明为非空整数且不能属于主键。新增时版本从 0 开始，更新和删除传 `expectedVersion`。更新实际值不变时回滚并返回 `no_change`。
- 只写普通表。带触发器、可能造成级联修改、向生成列或外键列赋值的操作会被拒绝。服务自动检查 SQLite 元数据，无需安装存储过程。`writes.excludeTables` 用 `{"main":["audit"]}` 排除表。

### Elasticsearch

配置现有普通索引，使用独立账号和最小索引权限。读取和预览需要 `read` 和 `view_index_metadata`。按动作授予 `create_doc`、`index` 或 `delete`，不要授予创建索引或更改映射的权限。保持索引、路由和映射稳定，变更前停止写入并丢弃预览。服务在提交前复查索引 UUID 和映射，复查与远端写入之间没有跨请求事务。

- `es_prepare_write` 只接受具体索引上的单个文档 ID。插入要求该 ID 不存在，更新和删除必须提供从 `es_get_document` 或 `es_search` 获得的 `_seq_no`、`_primary_term`，参数名为 `ifSeqNo`、`ifPrimaryTerm`。版本变化时重新读取、复核并预览。
- 只为已映射的顶层标量字段赋值。需要自定义路由、有摄取流水线或禁用完整 `_source` 的索引不支持写入。出现字段名单时不能删除整份文档。`writes.excludeIndices` 可以进一步禁止向指定索引写入。
- 表单确认、过期、重复提交和未知结果处理与其他数据库共用。提交后查询最新文档使用 `es_get_document`，搜索依赖索引刷新。

下面是已有测试实例中一个数据源的配置片段。实例还需要私有 journal 目录。

```json
{
  "id": "dev-search", "engine": "elasticsearch", "host": "localhost",
  "username": "mcp_writer", "passwordRef": "env:DB_MCP_ES_PASSWORD",
  "tls": { "mode": "disabled" },
  "access": { "indices": ["orders"] },
  "writes": { "actions": ["insert", "update", "delete"] }
}
```

以单次更新为例，调用 `es_prepare_write` 时替换为刚读到的版本值。

```json
{ "sourceId": "dev-search", "index": "orders", "id": "42", "action": "update", "ifSeqNo": 12, "ifPrimaryTerm": 1, "values": { "status": "paid" } }
```

### MongoDB 7.0 / driver 6.21.0

仅固定单主机、可写主节点的副本集支持写入；standalone/mongos/view/time-series/clustered collection 不支持。仍不提供自动发现和故障转移。只接受 `_id` 精确定位，不把声明唯一的其他字段或 partial/sparse 唯一索引当作唯一证明。

普通 `mongodb_find` / `mongodb_find_one` 的读取结果使用 canonical Extended JSON，整数为 `{"$numberInt":"42"}`，ObjectId 为 `{"$oid":"0123456789abcdef01234567"}`，旧版 BSON Undefined 为 `{"$undefined":true}`。驱动可表示的 BSON 日期保留精确毫秒。日期超出 JavaScript Date 范围时，读取返回 `BSON_DATE_OUT_OF_RANGE`。字节预算按转换后的结果计算。写入的 `expectedVersion` 仍使用 JSON 安全整数，业务值使用标量，定位 `_id` 额外接受 `$oid`。

MongoDB 数据源的写入字段示例

```json
{"writes":{"actions":["insert","update"],"excludeTables":{"reporting":["payments"]}}}
```

在固定 collection 授予必要 find/insert/update/remove/listIndexes，数据库授予 listCollections 用于真实 UUID/对象元数据；不授 dbOwner/root/dropCollection 等管理能力。元数据仅内部使用，不通过普通列表工具枚举其他集合。数据库账号的集合权限独立生效。

MySQL、MariaDB、SQLite、PostgreSQL、Oracle 和 MongoDB 的整数版本依赖所有写入方共同维护。删除重建后，主键、版本号可能再次相同（ABA）。服务在单笔和批量预览存续期间跟踪同一进程、同一数据源的定位键，包括 Redis 字符串键。若本实例已删除或重新创建目标，旧的更新和删除会在提交时遇到 `VERSION_CONFLICT`。重新读取后再预览。不同进程、数据源别名、外部写入及数据库判定相等的不同键值可能超出检查范围。无法避免复用时，应采用含不可复用标识的业务接口。默认示例关闭 delete。

MongoDB 的版本字段须存为 BSON Int32、Int64，或值为整数的 Double，且在 0 至 `Number.MAX_SAFE_INTEGER` 之间。预览和提交均检查实际存储类型，非法类型或超限返回 `SCHEMA_UNSAFE`。

校验真实 `_id` 索引、collection UUID/options/indexes。提交开启 snapshot 事务，在目标开始快照后再次校验元数据指纹；drop/recreate 或索引漂移拒绝，不把同名新 collection 当作预览目标。无变化通过服务端 `$expr` 标量比较，只返回版本/定位标识，不拉回待覆盖的大字段。顶层标量字段 `$set` 和服务端版本 `$inc`，单文档 insert/delete；无 upsert、pipeline、数组、任意操作符或嵌套字段覆盖。

write concern 为 majority + journal，提交和 socket 时间有限。不使用 withTransaction 或业务/DML 重试，`retryReads=false`、`retryWrites=false`。**官方 session.commitTransaction 仍可能对同一事务的 commit 重试一次**，这属于确认相同事务而非重新执行 DML；deadline/确认仍失败则未知。清理时可能再次发送 abort，不重放 DML；不能把 driver abortTransaction 的忽略错误语义当作确认回滚。支持范围以锁定驱动及真实副本集测试为准。[官方事务规范](https://github.com/mongodb/specifications/blob/master/source/transactions/transactions.md)

### Redis 7+ / node-redis 4.7.1

定位使用精确的字符串 key。值及 expectedValue 最大 min(4096, maxItemBytes) UTF-8 字节。配置中的 `insert`、`update`、`delete` 对应 Redis 工具的 `create`、`replace`、`delete`。覆盖和删除强制 expectedValue + expectedTtl，禁止“先 GET 后单独写”的比较竞态。创建必须选择 clear/expire，覆盖明确 keep/clear/expire，删除不接受 value/ttl；expire 秒数不超管理员 maxTtlSeconds（默认 86400）。

`ttl.mode: "expire"` 设置新的过期时间，`maxTtlSeconds` 最高可配置为 604800 秒（7 天）。`expectedTtl.mode: "expiring"` 只检查已有 key 的剩余毫秒数。`minMs` 和 `maxMs` 接受 JavaScript 安全整数，满足 `0 ≤ minMs ≤ maxMs ≤ 9007199254740991` 且 `maxMs ≥ 1`。因此，已有 30 天 TTL 的 key 也可以在满足预期条件时保留到期时间更新，或删除。

Redis 数据源的写入字段示例

```json
{"writes":{"actions":["insert","update"],"excludeDatabases":[2],"excludeKeyPrefixes":["protected:"]}}
```

读 client 预览仅观察现状，取值本身也用有界 GETRANGE，避免 STRLEN 与读取间的扩容竞态；真正提交用 **固定的服务端 Lua** 原子检查类型、长度、预期字节值和执行时 PTTL，并 SET/DEL。脚本是程序常量，所有参数通过 ARGV，不接受模型脚本。TTL 条件 persistent 要求 PTTL=-1；expiring 要求执行瞬间 minMs≤PTTL≤maxMs，区间会随自然倒计时失效。replace + 相同值 + keep 返回 no_change，否则 TTL 调整也算修改。过期/并发覆盖返回 VERSION_CONFLICT。`keep` 使用 KEEPTTL，不隐式清除原 TTL。[Redis 脚本/ACL 语义](https://redis.io/docs/latest/develop/programmability/lua-api/)

专用 ACL：除实际需要的读取外，内部需要 ping、info|server、type、eval。replace/delete 的预览及比较还需要 strlen、getrange、get、pttl；create/replace 需要 set，delete 需要 del，全部限定 `~dev:*`；选择逻辑库另需 select。不授 flush/config/acl/function 等。Redis 7+ 在脚本内部检查调用者的命令与 key 权限，不能扩大账号 ACL。授予 EVAL 后，该数据库身份通过其他渠道可以提交脚本，因此 OS 凭证隔离和原生精确 ACL 仍重要。

以下为三个动作全部开放时的完整权限模板，在管理员的 Redis 交互终端执行。`db_mcp_writer` 应事先通过管理员秘密管理流程创建、启用并设置强密码；这里仅收紧权限，不包含密码或修改身份认证。只开放部分动作时按上段删去不需要的命令；同时在 MCP 配置中关闭相应动作。

```text
ACL SETUSER db_mcp_writer resetkeys resetchannels -@all ~dev:* +ping +info|server +type +strlen +getrange +get +pttl +eval +set +del
```

显式选择其他逻辑库或默认库为非 0 时，在同一规则后追加 `+select`。普通读取工具若另需 `scan` 或 `memory|usage`，单独审查并授权；模板默认不授予它们，`redis_get` / `redis_get_range` 使用已有的 `getrange`。

启动 INFO server 验证 Redis>=7，已确认执行的级别是 Redis 回复，不承诺持久化/跨节点 majority，备份/AOF/副本由管理员配置。每次提交使用独立 socket，默认库之外的读取和写入共享按需连接预算；禁用 offline queue、自动重连和 driver AbortSignal。明确的 `EVAL` 或脚本内部 ACL 拒绝返回 `failed / WRITE_REJECTED`。取消/退出销毁写 socket，命令送入驱动后无法确认结果即未知，不自动重放。

## 操作协议

1. 调用[对应的写入预览工具](TOOLS.md#受控写入)。多库源可传 `database` 选库，省略时使用默认库。SQLite 使用 `main`，Elasticsearch 传 `index`。只有条件匹配才产生服务端 UUID `operationId`，默认 60 秒有效；返回目标数量及状态摘要，不保存参数正文到磁盘。
2. 调用 `commit_write`，参数为 `{sourceId,operationId}`。在 `require_approval` 模式，客户端展示目标和变更。短请求展示参数化 SQL 及绑定值，或非 SQL 引擎的动作与条件。长请求省略原生语句，按执行顺序展示每项动作、主键或 ID、版本条件和写入值。Redis 展示键、原值和新值及各自的 TTL 条件，Elasticsearch 展示并发控制参数。MongoDB 新增版本设为 0，更新有字段值变化时加一。放不下一页时分多页核对，前几页仅继续查看，末页批准整笔操作。所有页面共用原预览有效期，核对时间不足时可拆小批次。只读授权不适用于写入。任何一页未勾选、拒绝、取消、过期或客户端不支持确认时，返回 `not_started`。批准后才启动写入计时并重新校验条件和元数据。并发提交同一 ID 共用核对流程和提交结果。
3. 检查返回 `state`，不能只看 MCP isError。目标不存在为 `TARGET_NOT_FOUND`，条件冲突为 `VERSION_CONFLICT`，数据库明确拒绝且确认未生效为 `WRITE_REJECTED`。排队超时返回 `not_started / REQUEST_CANCELLED`，队列满返回 `not_started / BUDGET_EXCEEDED`。提交可能为 `not_started`、`success`、`failed` 或 `unknown_outcome`，单笔写入的直接影响数量为 0 或 1。单笔无变化返回 `success` 和 `effect: no_change`。
4. 查询 `operation_status`。超时先保守报告 unknown；同一进程晚到的明确确认可以修正为 success/failed，并清除过时错误码；最终持久化已故障时也在内存中如实报告确认结果并标注 journalDegraded，重启只信任磁盘记录。重复 commit 只返回已有状态。重启后不会靠读回猜测修正未知，更不会恢复执行。**存在 unknown 的 source 拒绝新的预览/提交**，不能换 ID 盲目重试；读取/状态查询保留，`server_runtime_status.writeBlockedSources` 给出受阻 ID。晚到确认若持久成功可解除该 source 的阻断，磁盘未知仍需管理员核查。

预览不修改业务数据，但会持久登记新操作；相同参数再次预览也会产生新 ID、消耗 journal 容量。其 MCP annotations 为 `readOnlyHint:false`、`destructiveHint:false`、`idempotentHint:false`。读取与状态查询仍标注只读；这些提示不改变服务端写授权，也不把预览变成人工审批。

MySQL、MariaDB、SQLite 和 MongoDB 的 `expectedVersion` 接受到 `Number.MAX_SAFE_INTEGER`。达到该版本后，无变化更新仍返回 `no_change`，已授权删除仍可执行。需要继续递增的更新返回 `VERSION_LIMIT_REACHED`，数据库内容不变。

MySQL 示例：

```json
{"sourceId":"dev-mysql","table":"items","action":"update","key":{"id":1},"expectedVersion":0,"values":{"name":"next"}}
```

Redis 示例：

```json
{"sourceId":"dev-cache","key":"dev:item:1","action":"replace","expectedValue":"old",
 "expectedTtl":{"mode":"expiring","minMs":1000,"maxMs":60000},"value":"next","ttl":{"mode":"keep"}}
```

操作记录仅保存 UUID、已知 source/tool、状态、时间、随机启动代次、稳定结果码、直接数量、版本及批量进度。无原始 key、表过滤、值、SQL、URI或参数 hash；低熵值不会因简单摘要落盘。精确参数和 schema 指纹仅保存在当前进程的限额预览上下文中。记录目录/文件权限不能隔离同用户 Agent，也不提供独立防篡改审计。保护范围是该实例/source，不是跨实例的业务全局去重；不要用不同 source 别名或 journal 同时写同一目标来绕开未知阻断，管理员须协调目标归属。

## 批量写入与中断恢复

原有 `*_prepare_write` 工具可接收 [1–100 个 items](TOOLS.md#批量写入)。每一项都须具备对应动作的权限。更新和删除逐项检查完整键及版本、Redis 旧值和 TTL 或 Elasticsearch 并发标记。权限不足、缺少条件或预览时条件不匹配会拒绝整批。预览阶段不修改业务数据。

整批占一个预览和一个操作日志名额，默认末页审批覆盖整批变更。预览逐项检查权限，返回条件冲突前也会复查配置。过期的未提交预览会释放内存中的参数。提交按顺序独立执行，共用提交时限和并发名额。每项发送前复查权限和条件，**已经成功的项不会随下一项失败而回滚**。运行中撤权会停止后续发送，已发出的请求仍按实际结果记录。只修改空闲和探测时间会保留当前预览和提交。SQLite 的预览和提交各复用一个子进程，每项单独打开文件和事务。100 项是数量上限，慢库或高延迟连接可分成更小的批次。

| 字段 | 核对方法 |
| --- | --- |
| `batchSize` | 本次预览中的总项数 |
| `completed` | 从第一项起连续确认成功的数量，包含无变化的项 |
| `directAffected` | 已确认成功且实际发生变化的数量，不含未确认项 |

每项成功后，先持久化进度再发送下一项。若 `completed` 为 2 且结果为 `failed`，前两项已成功，从第三项起没有成功写入。若结果为 `unknown_outcome`，先核查第三项，后续项没有发送。使用原 ID 调用 `operation_status`，已成功的项不要重提。服务重启不会继续执行剩余项。日志故障时结合 `journalDegraded` 和数据库记录核查，磁盘进度可能落后于内存。

同一进程、同一 Redis 数据源和逻辑库中，如果 `replace` 已发出且仍在等待结果，尝试删除或重建该键会遇到 `VERSION_CONFLICT`。请等前一笔结束后重新读取并预览。其他键仍可按并发额度执行。单笔和批量共用这项保护。

单笔和批量提交都在进入 `pending` 前开始计时，批量共用同一个 `queryTimeoutMs`，默认 5000 毫秒。每项发送前按已用时间复核截止点，即使事件循环延迟处理超时通知，过期项也不会发出。尚未发送任何项时返回 `not_started`，已有成功项时返回 `failed` 并保留进度。已经发出但无法确认的操作仍按 `unknown_outcome` 处理。日志同步和资源清理可能延长响应时间。

SQLite 收到每批的最终结果后立即开始保存。即使子进程还在退出，已知的失败也不会因清理超时变为未知。结果未知时立即阻断同源写入。预览和提交的时限都覆盖子进程退出，超时会终止滞留的子进程，确认退出后归还执行名额。

## journal 故障、容量和恢复

主索引上限 4 MiB。默认最多 1000 条、保留 7 天，最多 20 个有效预览。配置上限 10000 条、90 天、100 个预览。到期的已完成或未开始记录会在新建时清理。pending/unknown **永不被普通清理移除**。容量满停止新写入，不能删除未核查未知项腾空间。ID 由服务端生成，不接受未登记 ID 作为新操作，也不承诺无限保留去重。

4.3.0 保留 v1 的 `operations.json`，批量以及 PostgreSQL、Oracle、ClickHouse 的写入详情保存在同目录的 `write-v2-<operationId>.json`。进度只同步本操作的小文件，其他数据源无需等待该项进度落盘。登记、进入待确认状态和最终确认仍共享索引。取消与最终确认重叠时，共用同一次终态保存。日志需要可靠的本地存储，磁盘同步耗时可能使响应超过查询时限。

- 首次成功打开日志时自动创建 `journal.initialized`，已有完整日志无需手工迁移。发现标记或 v2 明细却找不到主索引时，返回 `JOURNAL_UNAVAILABLE`，防止丢失仅保存在索引中的单笔未决状态。若旧目录在首次升级前已丢失全部日志文件，程序无法将其与新目录区分。
- PostgreSQL、Oracle 和 ClickHouse 的新预览在索引保存成功后才发布明细。索引保存失败不会留下占用名额的未发放预览。
- SQLite 批量提交期间，明细首行为已同步的 `pending` 快照，后续各行为带校验值的进度。每项成功后追加进度并执行 `fsync`，同步完成才允许下一项。最终结果和恢复结果仍用原子替换保存为单个 JSON 对象。重启时只接受连续、校验正确的进度。末行若是合法下一条记录的未写完前缀，保留前面完整的进度并阻断该源，其他损坏拒绝打开。切换到较早的版本前，先用 4.3.0恢复并核查未决操作。

使用 v2 明细的操作在发送前先同步索引，再同步 `pending` 明细。两者都成功后才允许执行。若停机时明细仍为 `prepared`，重启后按 `not_started` 处理。若明细已是 `pending`，重启后按 `unknown_outcome` 处理并阻断同源写入。只有 v1 记录的单笔操作仍按索引恢复。

旧版可能在看不到部分 v2 记录时用完日志名额。再升级时会保留两边的有效记录，即使合计超过 `maxOperations`，也能按当前授权查询状态。清理到期记录后仍无空位时，新建预览返回 `BUDGET_EXCEEDED`。可等待已完成记录到期，或停服后在配置上限内提高容量。切勿删除未决记录。

**升级和回退都要停服备份整个目录。** 升级自动读取原有日志。回退到 4.2.0 时须使用该版支持的配置，旧版能读取其原有写入工具的状态摘要，无法显示批量进度。保留 v2 文件，再升级时可恢复明细。先用新版核查未决写入，旧版不支持的写入工具若仍有 pending 或 unknown 记录，旧版会拒绝打开日志。不可只恢复索引或混用不同时间的文件。

每次 snapshot 使用 0600 临时文件、fsync、原子 rename、目录 fsync；读回验证 ownership、权限、大小、schema，损坏文件拒绝启动，不静默清空。进入驱动前必须持久 pending；该步骤失败不发写入。两层队列获准后以及首条 DML 发送前都再次同步检查 journal 健康、取消和 source 未知状态；连接/元数据等待期间发生降级，也不能迟到发送尚未执行的写入。最终记录失败但数据库已确认成功：如实返回 success + journalDegraded，关闭尚未发送的写入，不把成功伪装成未执行；已发送的操作仍等待真实确认，磁盘旧 pending 重启仍视为未知。

状态查询在快照保存完成后才显示新的持久状态。确认结果处于未知时立即阻断该 source 的后续写入，即使记录仍在等待保存。晚到确认只有在成功持久化后才解除阻断。

单目录单实例，通过 O_EXCL writer.lock 防重复 writer，不共享多个进程。正常退出时停止新提交、取消排队、关闭连接。如果预览正在落盘，服务会等未发放的预览清理完成，再关闭日志并释放锁。等待选源的请求没有占用日志容量，不会拖延退出。超过 5 秒退出上限仍可能留下 pending 或锁。崩溃锁不按 PID 猜测自动删除。

恢复步骤（管理员执行，MCP 没有解锁/重放工具）：

1. 停止并确认该 journal 的 **所有**实例已经退出。备份整个目录，包含 `journal.initialized`、`operations.json` 和所有 `write-v2-*.json`。检查磁盘和权限。若主索引缺失，保留现场并恢复同一时间点的完整备份，切勿删除标记或明细来重新初始化。
2. 只移除该私有目录的 `writer.lock`；不要删除整个目录、operations.json 或 unknown 记录。不能在旧实例仍运行时解锁。
3. 使用同名实例、当前受控配置/新秘密启动；prepared 因丢失内存上下文成为 not_started，pending 成为 unknown_outcome。没有自动重放。
4. 经授权查询 operation_status 及数据库/业务审计。仅值相同、目标不存在或版本变更不能证明此操作执行了；没有可靠操作标识时保留未知。不要自动补偿、自动重试或创建新的幂等表。
5. 将已核查结果及备份交给受控运维流程管理；本版不提供修改未知状态或强制删记录的模型工具。容量不足时换目录前先停旧实例并保留未知记录、核查清单；新实例不能继承“旧操作未执行”的假设。

### 热更新期间的写入

- 若预览在日志落盘或配置复查期间过期，工具返回 `PREVIEW_EXPIRED` 并清理未发放的预览。审批和审批后的配置复查期间连接会保留，但不会延长预览有效期。提交进入 `pending` 前已过期时，结果为 `not_started` 和 `PREVIEW_EXPIRED`，需要重新预览。
- 修改或删除写源、收紧授权、替换凭据文件都会使该源的旧预览过期。审批返回、排队结束和每一项发送变更前复查权限。尚未开始的批次或单笔操作记录为 `not_started`。恢复权限后须重新预览。
- 已发送的操作按实际确认结果记录。无法确认时标记 `unknown_outcome`，同 ID 删除重加也不能绕过写入阻断。仅当前仍有相应写入工具权限的源可以查询操作状态。未变化的源可继续提交自己的有效预览。
- 开发或测试环境可在同一次配置更新中加入第一个写源和 `instance.journal`。最后一个写源停用后服务回到只读，写入工具消失，已打开的日志锁保留至 MCP 退出。

凭据轮换前先核对未决写入，保存后核实重载状态和旧会话。账号改密/off 不证明旧数据库会话已撤销。不得重放旧 journal。应用没有通用自动回滚、exactly once 或跨库事务承诺。
