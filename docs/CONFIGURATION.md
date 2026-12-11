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
| MySQL / Redis 的 `password` 或 `passwordRef` | 在私有配置里直接填密码，或使用 `env:变量名`、`file:/绝对路径`。每项选一种。MySQL 的 `username` 不能用 `root`。 |
| MongoDB 的 `connectionString` 或 `connectionStringRef` | 直接填 URI，或引用存放完整 URI 的环境变量或文件。URI 包含一个主机、有效账号密码及默认库路径。账号建在其他认证库时，通过 URI 的 `authSource` 指定。对账号密码中的 URI 保留字符做百分号编码。 |
| `tls.mode` | `verify_identity` 验证数据库证书和主机身份。`disabled` 用于只读源连接明文端口，开发或测试的可写回环源也可使用。 |
| `tls.caFile` | 仅在 `verify_identity` 模式用到。填写私有 CA 的绝对路径，省略时使用 Node.js 的默认信任库。 |
| `ssh.host` | 仅在通过跳板机时填写。支持 IP、DNS 名称及 `~/.ssh/config` 中的别名。系统 OpenSSH 使用本机的用户、端口、密钥和已知主机配置。 |
| `ssh.passwordRef` | 密码方式登录跳板机时填写。支持环境变量或私有文件引用。数据库密码仍填在数据源对应的密码字段。 |

把直接填写凭据的配置保存为当前用户拥有的普通文件，权限设为 `0600` 或更严。用 `chmod 600 config.json` 设置权限。文件引用采用相同的所有者和权限规则。Windows 可以用环境变量引用凭据。通过 SSH 时，数据库地址填写跳板机侧可访问的地址。见 [SSH 通道说明](SSH.md)。

首次授权请求会打开该源的数据库连接及所需 SSH 通道。连接失败只影响该源。旧字段 `required` 和 `maxSources` 可保留在原配置中。

多源会话首次连接或切换源前需要用户确认。目标不明确时，先用 `list_sources` 在对话中列出可选 ID，有 `nextCursor` 时继续翻页，再用 `select_source` 打开表单。确认后可通过 `list_sources.selectedSourceId` 核对当前会话的选择。表单未显示、被关闭或未交回有效 ID 时，错误消息也会列出候选；已有选择继续有效。本次数据库请求停在选源阶段。

## 默认库、切库和可读范围

| 配置项 | 默认值和作用 |
| --- | --- |
| `databaseScope` | 可省略，默认 `visible`，开放账号有权读取的库。填 `default` 可锁定默认库。 |
| `databases` | Redis 多库的可选限制名单。省略时用当前账号探测可选编号，范围为 0–15。默认库一直由 `database` 指定。 |
| `excludeDatabases` | 可选。MySQL/MongoDB 填库名，Redis 填数字编号。匹配的库不会出现在列表中，直接调用也会被拒绝。禁止排除默认库。 |
| `access.readScope` | 没有名单时默认 `database`，开放当前所选库内账号可读的范围。填写表、集合、字段或 key 前缀时可显式设为 `allowlist`。 |
| MySQL `access.tables` / `access.columns` | 名单中的表省略对应的 `columns` 条目时，可读取全部列。启用 `writes.actions` 后，获准的单行写入也可使用该表中符合写入规则的列。显式列名单同时约束读写。 |
| MySQL `access.rawSql` | 默认 `false`。设置为 `true` 可为符合下文权限要求的只读源启用 `mysql_select_raw_sql`。 |
| MongoDB `access.collections` / `access.fields` | 限制集合和字段。名单模式下每个集合都要填写字段。可用 `profile.name` 这样的点路径。 |
| Redis `access.keyPrefixes` / `access.allowKeyspaceScan` | 前者匹配字面 key 前缀。后者默认 `false`，需要调用 `redis_keys` 时才开启。 |
| `access.allowedTools` | 可选，进一步缩小工具范围。省略时使用该数据源符合权限条件的工具。MySQL 源设置此名单后，可把 `mysql_explain` 或 `mysql_list_indexes` 加入名单来开放对应诊断。 |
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

把数据源放进 `sources`，运行 `--check` 验证配置，重启 `db-mcp` 并重新连接客户端以刷新工具列表。调用 `list_sources` 确认该源的 `enabledTools` 包含 `mysql_select_raw_sql`，然后试跑一次查询核对实际授权。 [查询示例](../README.md#工具契约)

当前 MCP 客户端须支持表单。每次 `mysql_select_raw_sql` 执行前，服务都会发起独立表单，展示 `sourceId`、目标库和完整 SQL 预览。预览中的参数值显示在占位符原来的位置，且包含生效的 `LIMIT`。只有在 60 秒内勾选同意并提交，才会用带 `?` 的 SQL 和绑定参数执行查询。取消、拒绝、超时或客户端无法显示表单都会停止本次调用。逐次确认是固定执行条件，每次重试都需要确认。此流程与多数据源选择独立，`mysql_select` 仍走普通读取流程。

## 写入权限和黑名单

每个数据源省略 `writes` 时只读。开发或测试实例提前准备 `instance.journal.directory` 后，可用下面的字段控制写入。完整单连接示例见[只开启新增和更新的配置](../examples/config.write.example.json)。

| 配置项 | 默认值和作用 |
| --- | --- |
| `writes.actions` | 设了 `writes` 就必填。允许填 `insert`、`update`、`delete`，每项只出现一次。Redis 工具中的 `create` 对应 `insert`，`replace` 对应 `update`。 |
| `writes.approvalMode` | 默认 `require_approval`，每笔提交都需要用户在 MCP 客户端确认。显式配置 `full_access` 可免人工批准，写入仍受 `writes.actions`、数据范围和原生授权约束。 |
| `writes.excludeDatabases` | 可省略。此处列出的库仍可读，但禁止新增、更新和删除。Redis 填数字编号。 |
| `writes.excludeTables` | MySQL 和 MongoDB 可选。按库填表或集合数组，例如 `{"dev_app":["users"]}`。命中的表或集合禁止所有写入。 |
| `writes.excludeKeyPrefixes` | Redis 可选。匹配字面前缀的 key 禁止所有写入。 |
| `writes.versionColumn` | MySQL 和 MongoDB 可选，默认 `version`。目标必须满足对应引擎的版本字段和精确定位要求。 |
| `writes.metadataGuard` | MySQL 可选，默认 `mcp_write_metadata`。管理员须在每个要写入的库安装固定例程，并向 MCP 账号授予该例程的 `EXECUTE`。 |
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

首次数据库工具调用才连接数据库和 SSH。各 MCP 会话独立初始化和处理取消，关闭一个会话后服务继续为其他会话工作。追加只读源只需保存同一份配置，任一会话的下一次调用会加载它。修改已有源、实例预算或轮换数据库凭据后，请重启共享 HTTP 服务进程，再重新接入各客户端。带写入或 journal 配置的实例请继续用 stdio 入口。HTTP 会话关闭后会清理会话状态，空闲一小时的会话也会回收。

## 预算和故障提示

一般先用默认预算。实例预算放在 `instance.budgets`，单个数据源预算放在该 source 的 `budgets`。

| 配置项 | 实例默认值 | 数据源默认值 | 用途 |
| --- | --- | --- | --- |
| `maxConnections` | `8` | `2` | 进程内总连接额度和源连接额度 |
| `maxConcurrent` | `4` | `2` | 同时执行的工具调用 |
| `maxQueued` | `40` | `20` | 等候执行的调用数 |
| `maxRequestBytes` | `65536` | `32768` | 单次请求的 UTF-8 字节上限 |
| `maxRows` / `maxResponseBytes` / `maxItemBytes` | — | `200` / `65536` / `16384` | 行数、总响应和单项字节上限 |
| `connectTimeoutMs` / `queueTimeoutMs` / `queryTimeoutMs` | — | `10000` / `2000` / `5000` | 连接、排队和查询超时 |
| `maxScanPages` | — | `50` | 单次 Redis 扫描的页数上限 |

默认每个 MySQL 源计 2 条连接，MongoDB 源计 2 条连接加 2 条监控连接。Redis 保留一条默认库连接。启用 Redis 写入或开放多个索引时，再为按需会话预留并发额度，默认共 3 条。更多计算规则见 [README 预算说明](../README.md#预算与运行边界)。

- `CONNECTION_BUDGET_EXCEEDED` 表示单个源所需额度超过实例上限。`connection_capacity` 表示运行时等待连接额度超时。
- `CONFIG_SECRET_FILE_UNSAFE` 时检查含凭据的配置文件权限和所有者。
- `SSH_HOST_KEY_MISMATCH` 时检查跳板机的已知主机记录或已配置的指纹。
- `DATABASE_TLS_INVALID` 时检查端口是否支持 TLS、CA 与证书主机名。

保存后运行 `node dist/index.js --config "$PWD/config.json" --check` 做离线检查。启动 MCP 客户端后调用 `list_sources`，选取数据源并执行一次只读查询验证。运行期间只追加只读源时，保存后下一次调用即可看到新源。`server_runtime_status.connections` 显示预留额度、等待建连的数据源数和连接上限。
