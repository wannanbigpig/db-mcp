# db-mcp 配置参考

[快速开始](../README.md#快速开始) · [English](CONFIGURATION.en.md) · [工具参考](TOOLS.md) · [带注释的配置样例](config.full.example.jsonc)

一个 `config.json` 管理多个数据源。首次使用可从[交互向导](#交互向导)或[手写配置](#配置文件)开始，已有 v4 配置可直接沿用。所有数据源默认只读，客户端启动和列出工具时不会建立数据库连接。

| 我要做什么 | 直接查看 |
| --- | --- |
| 连接数据库 | [九种数据库示例](#按数据库选配置) · [三库只读配置](#三库只读示例) |
| 启动和验证 | [离线检查](#离线检查) · [接入客户端](#接入客户端) · [选源和连接检查](#选源和连接检查) · [共享 HTTP](#多会话共享本机只读服务) |
| 配置认证 | [凭据、TLS 和 SSH](#凭据tls-和-ssh) · [双向 TLS](#双向-tlsmtls) · [Oracle TCPS](#oracle-双向-tls) |
| 管理权限 | [选库、读取范围和工具白名单](#默认库切库和可读范围) · [原生 SELECT](#共用原生只读查询) · [写入权限和黑名单](#写入权限和黑名单) |
| 启用可选功能 | [结果脱敏](#结果脱敏) · [元数据缓存](#元数据缓存) · [自动发现 Schema](#自动发现-schema) · [空闲健康检查](#空闲健康检查) |
| 调整运行行为 | [热更新与撤权](#热更新与撤权) · [预算和故障提示](#预算和故障提示) · [配置迁移](#从-v2-或-v3-配置迁移) |

## 交互向导

使用 Node.js 22 或更高版本及 npm。在 macOS 或 Linux 的交互终端运行以下命令。Windows 请使用[手写配置](#配置文件)和环境变量引用。

```bash
npx --yes @wannanbigpig/db-mcp@4.7.0 --setup
```

1. 选择[数据库类型](#按数据库选配置)。SQLite 只需提供已有文件的绝对路径和读取范围。网络数据库还需填写主机、端口、账号等信息。
2. 网络连接按用途选择 `1` 验证服务器证书、`2` 本机回环明文开发或 `3` 双向 TLS。需要跳板机时选择 SSH，数据库主机名应能在跳板机侧访问且与证书匹配。Oracle 还可选 `4` 或 `5`，通过 SSH 使用单向或双向 TCPS。
3. 读取范围选 `1` 使用账号获准读取的范围，选 `2` 限制表、集合、索引、字段或 Redis key 前缀。建议使用独立只读账号，仅开放必要数据。密码在终端隐藏输入，只接受单行。请使用支持 bracketed paste 的终端，粘贴多行密码会取消操作。
4. 按提示打开新建的配置目录。默认位置为 `~/.config/db-mcp/profile-…/`，可在命令末尾添加 `--directory /absolute/private/db-mcp` 指定私有父目录。向导会新建目录，不覆盖既有配置，也不会自动修改客户端。

目录中包含数据库配置 `config.json` 和用于[接入客户端](#接入客户端)的 `client.json`。网络账号密码或 MongoDB URI 保存在独立的 `0600` 文件中，SQLite 不生成凭据文件。向导仅做离线检查，不开放写入。请注意，同一系统用户下的其他进程也能读取凭据文件。

## 配置文件

手写配置时，可复制[最小 MySQL 模板](../config.example.json)或将下面的标准 JSON 示例保存为 `config.json`。将路径换成本机已有的 SQLite 文件绝对路径即可使用，SQLite 需要 Node.js 22.16+、23.11+ 或 24 及以上版本。接入其他数据库时，保留顶层结构，将 `sources` 中的对象换成相应的[数据库示例](#按数据库选配置)。

```json
{
  "version": 4,
  "instance": { "name": "reports", "environment": "production" },
  "sources": [
    {
      "id": "orders",
      "engine": "sqlite",
      "filename": "/absolute/path/orders.sqlite"
    }
  ]
}
```

配置文件使用标准 JSON，最大 1 MiB。不要保留注释或尾随逗号。配置对象只接受已定义的字段。以下路径中的 `sources[]` 代表单个数据源。

| 路径 | 说明 |
| --- | --- |
| `version` | 必填，固定为数字 `4`，与 npm 包版本分开管理 |
| `$schema` | 可选，供编辑器补全。可指向构建后的 `dist/config/config.schema.json` |
| `instance.name` | 必填，1–64 个字符。启用写入时应与已有日志的实例名一致 |
| `instance.environment` | 必填，`production`、`development` 或 `test`。生产实例只读 |
| `instance.budgets`、`sources[].budgets` | 可选，控制[并发、连接、空闲时间和结果大小](#预算和故障提示) |
| `instance.journal` | 启用[受控写入](#写入权限和黑名单)时必填。生产只读配置省略 |
| `sources` | 必填数组，每个连接一个对象。可以使用 `[]` 暂停提供全部数据源 |
| `sources[].id` | 必填且全局唯一。以英文字母开头，后续可含英文字母、数字、下划线和连字符，最多 64 个字符。工具调用时传入 `sourceId` |
| `sources[].engine` | 必填，使用[下表](#按数据库选配置)中的驱动名 |
| `sources[].purpose` | 可选，最多 200 个字符。会显示在源列表和选源表单中，不要填写密码等敏感信息 |
| `sources[].access`、`sources[].writes` | 可选，设置读取范围、工具白名单和写入动作。省略 `writes` 时只读 |

旧字段 `sources[].required` 和 `instance.budgets.maxSources` 仍可读取。所有源均按需连接，数据源数量受配置文件大小限制。

## 离线检查

在保存 `config.json` 的目录运行以下命令。macOS/Linux 上若配置内含密码或完整 URI，先执行 `chmod 600 config.json`。

```bash
npx --yes @wannanbigpig/db-mcp@4.7.0 --config "$PWD/config.json" --check
```

配置路径必须是绝对路径。也可用 `DB_MCP_CONFIG` 指定，同时设置时两者必须一致。使用 `env:` 引用时，检查命令和客户端启动的 MCP 进程都需要能读取对应变量。

- 成功时，stderr 输出 `CONFIG_VALID` 及各源的有效工具、读写模式、读取范围和连接方式。失败时，按脱敏字段路径、数据源下标或原因码[定位问题](#预算和故障提示)。
- `--check` 校验配置、凭据引用、MongoDB URI 和证书材料，不创建 SSH 或数据库连接，也不验证 SQLite 文件可用性、实际握手、数据库权限或日志目录可写性。请继续执行[连接检查](#选源和连接检查)。
- 运行 `npx --yes @wannanbigpig/db-mcp@4.7.0 --print-config-schema` 可导出 JSON Schema。编辑器提示不能覆盖所有跨字段条件，保存后仍需检查。

## 接入客户端

使用向导时，将 `client.json` 中的 `mcpServers.db-mcp` 合并到客户端。若已有旧版入口，只替换这一项，保留其他服务。使用 TOML 的客户端可参照下方 Codex 示例填写同一组 `command` 和 `args`。手写配置时选择下面一种方式，替换 `config.json` 路径，保存后重启对应 MCP 服务。

**支持 `mcpServers` 的客户端**

```json
{
  "mcpServers": {
    "db-mcp": {
      "command": "npx",
      "args": ["--yes", "@wannanbigpig/db-mcp@4.7.0", "--config", "/absolute/path/db-mcp/config.json"]
    }
  }
}
```

**Codex** 使用 `~/.codex/config.toml`。源引用环境变量时，可在下方条目中添加 `env_vars = ["DB_MCP_MYSQL_PASSWORD"]`，传递已在启动环境中设置的变量。

```toml
[mcp_servers.db-mcp]
command = "npx"
args = ["--yes", "@wannanbigpig/db-mcp@4.7.0", "--config", "/absolute/path/db-mcp/config.json"]
```

在图形界面配置 stdio 时，命令填 `npx`，四个参数逐项添加。找不到命令时使用 `command -v npx` 返回的绝对路径。[从源码运行](DEVELOPMENT.md)时，命令改为 `node`，参数改为 `["/absolute/path/db-mcp/dist/index.js", "--config", "/absolute/path/db-mcp/config.json"]`。从 npm 升级时更新客户端固定的包版本并重启 MCP。

## 选源和连接检查

1. 调用 `list_sources` 查看可用 ID、用途、默认库和 `enabledTools`。若有 `nextCursor`，继续翻页。目标不明确时，先在对话中列出候选 ID。
2. 多源首次访问时调用 `select_source`，后续复用 `list_sources` 返回的 `selectedSourceId`。访问其他源会重新确认，也可传 `{"switchSource":true}` 主动切换。表单未完成时保留之前的选择，暂停自动弹窗，等用户要求重试后再打开表单。单源会话直接进入下一步。
3. 对[手写配置](#配置文件)示例，调用 `ping` 并传入 `{"sourceId":"orders"}`。其他源换成实际 ID。九种驱动都只接受这一个参数。成功结果为 `{"rows":[{"ok":true}],"truncated":false}`，说明连接可用。再运行一次[只读查询](TOOLS.md)验证目标数据的访问权限。SQL 数据库可用 `list_tables`，MongoDB 可用 `mongodb_list_collections`，Elasticsearch 可用 `list_indexes`，Redis 可对已知键调用 `redis_type`。

Codex 通过 stdio 提供 `_meta.threadId` 时，同一对话恢复后可沿用已确认的源。在支持属主权限检查的系统上，`~/.db-mcp-selections/` 按配置路径和对话 ID 分开保存源 ID 与校验摘要。换对话、修改所选源的连接配置或轮换凭据后需重新确认。原生查询和写入审批不会随选择恢复。无法使用私有目录时仅保留内存中的选择。HTTP 和没有对话标识的客户端仍按 MCP 会话选源，显式调用 `select_source {}` 仍打开表单。

加载 MCP、刷新工具、列出或选择源、调用 `server_runtime_status` 都不会建连。首次获准探测、查询元数据、读数据或预览写入时才打开目标源及其 SSH 通道。`ping` 首次使用建连探测结果，复用连接时会再次访问数据库。若设置了工具白名单，须显式加入 `"ping"`。

| `status` | 含义和处理 |
| --- | --- |
| `disconnected` | 尚未使用或已空闲释放，下一次获准访问时重连 |
| `connecting` / `ready` | 正在连接 / 已通过建连探测，可以复用 |
| `reconnecting` | SSH 等临时故障，退避结束后用下一次请求触发重连 |
| `unavailable` | 检查认证或证书错误，更新该源配置或凭据文件后重试。若只在数据库端修复，重启对应的 MCP 进程 |

连接失败只影响该源。配置了未知 `engine` 时，`list_sources` 会标出对应数据源。调用该源返回 `UNSUPPORTED_DRIVER` 和配置位置，例如 `$.sources[1].engine`。其他有效源仍可使用。若只有未知驱动的源声明了 `writes`，运行时以只读模式启动，不打开 `journal`。修正驱动后会在下次请求时重新检查写入条件。`--check` 仍会报告未知驱动的位置。

## 默认库、切库和可读范围

`databaseScope` 决定可选哪些库，`access.readScope` 决定库内的可读范围，`access.allowedTools` 控制允许的工具。这三层限制与账号原生权限同时生效。直接调用未授权的工具仍会被拒绝。

省略 `readScope` 时，只要出现 `tables`、`columns`、`collections`、`indices`、`fields` 或 `keyPrefixes` 等范围字段，就按 `allowlist` 校验，包括显式的空名单。都没有时使用 `database`。显式设置 `database` 时不能同时填写非空读取名单。

| 配置项 | 默认值和作用 |
| --- | --- |
| `databaseScope` | MySQL、MariaDB、Redis、MongoDB 默认 `visible`，也可填 `default` 锁定默认库。其他关系型源固定到配置的数据库。 |
| `databases` | Redis 多库的可选限制名单。省略时用当前账号探测可选编号，范围为 0–15。默认库由 `database` 指定。`databases` 仅用于 `visible`，设为 `[]` 只保留默认库。 |
| `excludeDatabases` | 可选。MySQL、MariaDB 和 MongoDB 填库名，Redis 填数字编号。匹配的库不会出现在列表中，直接调用也会被拒绝。禁止排除默认库。 |
| `access.readScope` | 没有名单时默认 `database`，开放当前所选库内账号可读的范围。填写表、集合、字段或 key 前缀时可显式设为 `allowlist`。 |
| MySQL、MariaDB、SQLite `access.tables` / `access.columns` | 名单中的表省略对应的 `columns` 条目时，可读取全部列。启用 `writes.actions` 后，获准的单行写入也可使用该表中符合写入规则的列。显式列名单同时约束读写。 |
| PostgreSQL、Oracle、ClickHouse 的 `access.schemas` / `access.tables` / `access.columns` | 限制 schema、表和列。表名与列名单的键均使用 `schema.table`，见[关系型数据源](#关系型数据源)。 |
| SQL 数据源的 `access.rawSql` | 默认 `false`。设置为 `true` 可为符合下文权限要求的只读源启用 `mysql_select_raw_sql`。`mysql_explain` 原生 SQL 模式也需要此开关。 |
| Elasticsearch `access.indices` / `access.fields` | 按具体索引和字段路径授权。省略某个索引的字段条目表示可以读取该索引所有字段。 |
| MongoDB `access.collections` / `access.fields` | 限制集合和字段。名单模式下每个集合都要填写字段。可用 `profile.name` 这样的点路径。 |
| Redis `access.keyPrefixes` / `access.allowKeyspaceScan` | 前者匹配字面 key 前缀。后者默认 `false`，需要调用 `redis_keys` 时才开启。 |
| `access.allowedTools` | 可选，进一步缩小工具范围。省略时使用该数据源符合权限条件的工具。MySQL、MariaDB、SQLite、PostgreSQL 可通过 `mysql_explain` 开放结构化查询预估计划，SQL、MongoDB 和 Elasticsearch 源可通过 `list_indexes` 开放索引读取。 |
| MongoDB `requireIndexedReads` | 默认 `false`。启用后，读取要通过索引计划检查。 |

`access.allowedTools` 最多 32 项，按[实际工具名](TOOLS.md)逐项匹配。例如 `list_tables` 与 `mysql_list_tables` 需分别授权。`list_databases` 需要 `visible` 范围，`redis_keys` 还要开启扫描。写入源需允许对应的准备工具并设置 `writes.actions`。不要在源级名单里填写 `list_sources`、`select_source`、`commit_write` 等全局工具。

开启多库后仍使用同一个 `sourceId`。例如 MySQL 设 `"excludeDatabases": ["internal", "audit"]` 后，`list_databases` 将隐藏这两个库，直接指定它们读写也会返回 `SCOPE_DENIED`。Redis 可用 `"databases": [1, 2]` 只额外开放 1 和 2 两个编号。

调用工具时，省略 `database` 使用默认库。切库仍受数据库账号、黑名单和表、字段等限制。分页及 Redis 分段续读需沿用本次选择的库。

以[三库只读示例](#三库只读示例)中的 MySQL 源为例，假设 `list_databases` 已返回 `reporting-archive`，用以下参数给 `mysql_list_tables` 取该库的第一项表元数据。

```json
{
  "sourceId": "reports-mysql",
  "database": "reporting-archive",
  "limit": 1
}
```

## 可选的数据源设置

本节设置从 4.3.0 开始支持。使用 `npx --yes @wannanbigpig/db-mcp@4.7.0 --config /absolute/path/config.json --check` 校验配置。现有 v4 配置无需改动，省略以下选项时保持原行为。

下面的片段可以合并到单个 `sources[]` 对象中，与 `engine` 同级。按需保留选项。Redis 请去掉 `schemaCache`。

```json
{
  "masking": { "fields": ["payroll", "profile.notes"] },
  "schemaCache": { "ttlMs": 60000, "maxEntries": 64, "maxBytes": 2097152 },
  "healthCheckIntervalMs": 60000
}
```

### 结果脱敏

九种数据库均可用 `"masking": {}` 启用内置规则。服务根据结果字段名及内容识别常见手机号、邮箱、身份证号、银行卡号和凭据。例如 `13812345678` 返回 `138****5678`，密码和令牌字段返回 `[REDACTED]`。`masking.fields` 指定要完全遮盖的额外字段名或点分路径，最多 128 项，每项最长 256 个字符。匹配忽略大小写，穿过数组时省略下标。路径相对于结果行或文档，Elasticsearch 从 `_source` 内部开始匹配。

- 对结构化查询、旧 MySQL 查询、原生 SQL、嵌套文档和 Elasticsearch 分桶值生效。JSON 文本中的字段也会检查。元数据保留对象名，并检查注释内容。脱敏前后的单项大小均受 `maxItemBytes` 限制。
- Redis 键名匹配敏感字段，或键内容命中手机号等规则时，对应的值会被整体遮盖。分段值和二进制值也会整体遮盖。替换后的值仍以 Base64 返回，并带 `masked: true`，`bytes` 表示替换后的字节数。已遮盖的键不能用于定位原键。
- MongoDB 中命中规则的 BSON 标量整体替换为脱敏字符串，其他标量保留可解析的 Extended JSON 类型。MySQL、MariaDB、Oracle 驱动识别出的 JSON 列和 PostgreSQL 的 `json`、`jsonb` 列仍返回合法 JSON 文本。数字标量脱敏后会变成带引号的 JSON 字符串。普通文本列沿用文本规则。
- SQLite 工作进程按原始数据量限制返回内容。脱敏后响应即使很短，仍可能有 `truncated: true` 和 `reason: "response_bytes"`。遇到这种情况请缩小查询范围。
- **权限仍由数据库和白名单控制。** 规则可能误判或漏判，尤其是原生 SQL 的别名和表达式。脱敏不改变查询条件、审批时展示的输入或实际写入值。禁止访问的字段应通过列权限、白名单或数据库脱敏视图隔离。

### 元数据缓存

六种 SQL 数据库、MongoDB 和 Elasticsearch 支持 `"schemaCache": {}`。缓存仅用于接受 `refresh` 参数的元数据工具，例如 `list_tables`、`describe_table`、`mongodb_list_collections` 和 `es_describe_index`。业务查询结果、写入和 `ping` 均不缓存。

| 字段 | 默认值 | 整数范围与含义 |
| --- | ---: | --- |
| `ttlMs` | 60000 | 1–3600000 毫秒，从写入缓存起算，命中不续期 |
| `maxEntries` | 64 | 1–1024 个缓存项，每页或每批完整关系分析各计一项 |
| `maxBytes` | 2097152 | 1024–16777216 字节，按键和序列化分页内容计算 |

同一源连接上的相同请求可以共用一次读取，各请求独立计时。发起读取的请求取消或超时后，仍在时限内的请求可以重新读取。缓存命中仍检查权限、占用执行额度并重置空闲计时。连接释放、替换或断开后，新连接不会复用旧缓存。

读取结果返回前会复查 MCP 权限，包括缓存命中和并发共享的结果。等待复查时，查询超时或调用方取消会终止当前请求。其他请求仍可继续复查。已结束数据库工作的请求不再占用连接，仍在清理的数据库操作继续占用相应额度。

同一批关系推断可跨页、跨会话复用脱敏后的分析结果。每个请求分别检查权限和响应大小。一页超出响应预算时，其他符合预算的页仍可返回。超出缓存总容量时优先淘汰最久未使用的缓存项。单项过大时跳过缓存，后续翻页会重新读取。

仅在数据库端修改结构或撤销权限时，已缓存的元数据在 TTL 内可能仍可见。需要立即生效时关闭该源缓存并确认热更新成功。也可在支持的工具中传 `"refresh": true` 清空当前源连接的全部缓存并重新读取，影响共享该连接的 HTTP 会话。开启自动发现时，该源跳过缓存。

批量读取和关系推断无需开启缓存。六种 SQL 源可给 `describe_table` 传 `tables`，通过 `include` 选择 `inferred_relationships`。推断关系仅供参考，详见[工具参考](TOOLS.md)。

### 自动发现 Schema

仅 PostgreSQL 和 Oracle 支持 `access.discoverSchemas`，默认关闭。希望将范围扩大到数据库账号可读的用户 Schema 时，可为专用只读源设置以下 `access`。示例仅开放探测和部分元数据工具。

```json
{
  "access": {
    "readScope": "database",
    "discoverSchemas": true,
    "allowedTools": ["ping", "list_schemas", "list_tables", "describe_table"]
  }
}
```

使用 `list_schemas` 查看可读范围，再将返回的 `schema` 传给工具。PostgreSQL 要求 Schema 使用权限及可读对象，排除 `pg_` 开头的名称和 `information_schema`。Oracle 排除系统维护的 owner。省略 `schema` 时仍使用 PostgreSQL 的 `public` 或 Oracle 的大写用户名。直接指定 Schema 也会检查权限。

开启发现需要 `readScope: "database"`。请省略 `schemas`、`tables` 和 `columns`，并保持 `rawSql` 关闭。需要固定范围时保留原名单，关闭发现。ClickHouse 仍限定当前数据库。

### 空闲健康检查

九种数据库均支持源级 `healthCheckIntervalMs`，取值为 0–2147483647 毫秒的整数，省略或填 `0` 表示关闭。显式工具白名单须包含 `ping`。服务只为已连接且空闲的源安排探测。安排时，距离空闲释放必须长于一个检查间隔，或已关闭定时释放。执行时会复查连接是否仍空闲且未到释放期限。加载 MCP 不会因此建连或打开 SSH 隧道。

有请求、有效写入预览、未完成写入、执行额度不足或配置重载失败时，后台检查会让过当前轮次。探测受查询超时限制，不延长[空闲期限](#空闲释放和连接额度)。探测失败后按现有恢复策略处理，后续访问才尝试重连，不自动重放业务请求。手动 `ping` 仍计作前台访问。

前台查询、写入预览和提交优先。除 Oracle 外，后台探测被抢占时，最早能同时取得实例和数据源名额的前台请求可以接替，不占普通排队名额。它保留原有 `queueTimeoutMs` 期限，取消或超时后名额交给下一条符合条件的请求。只有两层都有实际空闲名额时才会执行，清理期间仍遵守并发上限。

如果此时 Redis 后台 `PING` 尚未收到回复，服务会回收该空闲连接及其 SSH 隧道。下次访问 Redis 时按需重连。

每次操作都新开会话的驱动可能为探测新建短连接。建议从 30 秒开始设置，避免过于频繁的连接开销。

Oracle 建连握手可能无法立即取消。自动探测须为前台保留一个执行名额，因此实例 `maxConcurrent`、源 `maxConcurrent` 和源 `maxConnections` 均需至少为 2。多源实例还会检查连接额度，只计入未分配的额度和可回收的空闲连接。请求、写入预览、正在清理的连接及其他 Oracle 探测占用的额度均不计入。如果余量不足以单独打开其他任一未连接的源，就跳过本轮。单并发时可手动调用 `ping`。

## 按数据库选配置

点击数据库名查看对应配置。网络数据源必须填写 `tls.mode`，端口可以按实际部署覆盖。主机和端口分别填写，MongoDB 的地址由 URI 指定。表中的编号对应交互向导。端口列为手写配置的默认值，ClickHouse 的向导在 TLS 模式下会建议使用 `8443`。

| 编号 | 数据库 | `engine` | 默认端口 | 连接目标 |
| --- | --- | --- | --- | --- |
| 1 | [MySQL](#mysql) | `mysql` | 3306 | `database` 指定默认库 |
| 2 | [Redis](#redis) | `redis` | 6379 | `database` 为 0–15，默认 0 |
| 3 | [MongoDB](#mongodb) | `mongodb` | 由 URI 指定 | URI 路径须与 `database` 一致 |
| 4 | [PostgreSQL](#postgresql) | `postgres` | 5432 | 固定数据库，默认 schema 为 `public` |
| 5 | [Oracle](#oracle) | `oracle` | 1521 | `database` 为服务名，TCPS 端口按部署填写 |
| 6 | [ClickHouse](#clickhouse) | `clickhouse` | 8123 | HTTP(S) 端点，固定数据库 |
| 7 | [SQLite](#sqlite) | `sqlite` | — | `filename` 为已有数据库文件绝对路径 |
| 8 | [MariaDB](#mariadb) | `mariadb` | 3306 | `database` 指定默认库 |
| 9 | [Elasticsearch](#elasticsearch) | `elasticsearch` | 9200 | HTTP(S) 端点，按具体索引授权 |

以下示例通过 `env:` 引用凭据。需要使用私有 CA、客户端证书或跳板机时，另见[连接认证](#凭据tls-和-ssh)。[带注释的完整配置](config.full.example.jsonc)在 `test` 环境演示了实例预算、三种 SSH 认证、白名单和写入日志。只读实例应省略写入和日志配置。

## 三库只读示例

以下 JSONC 同时配置 MySQL、Redis 和 MongoDB，使用环境变量引用和 TLS 身份校验。实际保存到 `config.json` 前先去掉注释。默认可在账号权限范围内切库，只开放默认库时，给每个源添加 `"databaseScope": "default"`。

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
      "username": "mcp_reader",   // 必填。建议使用最小权限的 MySQL 账号。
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

下列单个数据源示例都可放入 `sources` 数组，复制时只保留需要的对象。表、列和字段名单请按实际数据调整。

### MySQL

将 `databaseScope` 设为 `default` 锁定 `reporting` 库。这个示例只开放 `v_report_safe` 的 `id` 与 `name` 两列。开启原生 SELECT 另见[原生查询配置](#mysql-原生只读查询)。

```json
{
  "id": "reports-mysql", "engine": "mysql", "host": "mysql.example.com",
  "database": "reporting", "databaseScope": "default",
  "username": "mcp_reader", "passwordRef": "env:DB_MCP_MYSQL_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": { "tables": ["v_report_safe"], "columns": { "v_report_safe": ["id", "name"] } }
}
```

### Redis

只读源可省略 `username`，默认使用 `default`。写入须使用专用的非 `default` ACL 用户。此例只允许按已知 key 读取 DB 0 中以 `reports:` 开头的数据。前缀按字面匹配，最多 16 项，不使用通配符。

```json
{
  "id": "cache", "engine": "redis", "host": "redis.example.com",
  "database": 0, "databaseScope": "default",
  "username": "mcp_reader", "passwordRef": "env:DB_MCP_REDIS_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": { "keyPrefixes": ["reports:"], "allowKeyspaceScan": false }
}
```

### MongoDB

将含用户名、密码和 `/reporting` 库路径的完整 URI 存入 `DB_MCP_MONGO_URI`。仅支持单主机直连，不支持 SRV、自动发现或故障转移。URI 选项只接受 `authSource`、`replicaSet` 和 `directConnection=true`。TLS 通过 `tls` 配置，不能在 URI 中改写连接池或重试参数。

```json
{
  "id": "documents", "engine": "mongodb",
  "database": "reporting", "databaseScope": "default",
  "connectionStringRef": "env:DB_MCP_MONGO_URI",
  "tls": { "mode": "verify_identity" },
  "access": { "collections": ["reports"], "fields": { "reports": ["_id", "name"] } }
}
```

名单中的每个集合都要列出允许的字段。父对象授权会覆盖子字段，只开放部分子字段时填写完整点路径，例如 `profile.name`。可在数据源顶层设置 `requireIndexedReads: true`，读取前先检查同一授权查询的执行计划。集合扫描或无法确认的计划会返回 `QUERY_REQUIRES_INDEX`。预检不会扩大权限，也不能锁定后续使用的计划。

## SQLite、MariaDB 和 Elasticsearch

下面三个示例分别放入 `sources` 数组。三种源都支持按需连接、[热更新](#热更新与撤权)、工具白名单和两层预算。启用写入前请看[受控写入指南](WRITES.md)。

### SQLite

```json
{
  "id": "local", "engine": "sqlite", "filename": "/absolute/path/orders.sqlite",
  "access": { "tables": ["orders"], "columns": { "orders": ["id", "status"] } }
}
```

使用 `engine: "sqlite"` 和 `filename` 指定可信目录内已有普通文件的绝对路径。文件本身不能是符号链接。只开放 `main`，无需主机、端口、账号、TLS 或 SSH。初始化、选源和 `--check` 都不会打开数据库文件。使用当前 OS 用户的文件权限，建议给只读实例单独分配只读文件权限。

使用 Node.js 22.16+、23.11+ 或 24 及以上版本。单笔操作在独立子进程内使用内置 `node:sqlite`。批量预览和提交各用一个独立子进程，每项重新打开文件、检查文件身份并使用独立事务。并发、连接数和超时上限不变。每个子进程的 SQLite 堆上限为 64 MiB，临时排序使用内存。表和列没有原生注释。索引结果中 `ROWID` 表示整数主键的行号别名，`partial` 标记部分索引，表达式索引省略。外键名称按 SQLite 编号生成，例如 `fk_0`。

### MariaDB

```json
{
  "id": "billing", "engine": "mariadb", "host": "sql.example.com",
  "database": "billing", "databaseScope": "default", "username": "report_reader",
  "passwordRef": "env:DB_MCP_MARIA_PASSWORD", "tls": { "mode": "verify_identity" },
  "access": { "tables": ["invoices"] }
}
```

使用 `engine: "mariadb"`，默认端口 3306。沿用 MySQL 的账号、选库、表列名单、`mysql_*` 工具和连接配置。TLS 身份校验需要与证书匹配的 DNS 主机名。每个连接设置以秒计的 `max_statement_time`，保留账号本身更短的上限。工具使用的 `queryTimeoutMs` 仍以毫秒计。

### Elasticsearch

```json
{
  "id": "logs", "engine": "elasticsearch", "host": "search.example.com",
  "username": "log_reader", "passwordRef": "env:DB_MCP_ES_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": { "indices": ["orders-log"], "fields": { "orders-log": ["@timestamp", "message", "status"] } }
}
```

使用 `engine: "elasticsearch"`，默认端口 9200。连接启用身份验证的 Elasticsearch HTTP(S) 端点，填写 `username` 和 `passwordRef` 或 `password`。可配置 TLS 和 SSH。工具直接指定索引，不传库名或 schema。源列表中的 `default` 只是固定占位值。

- 给查询账号授予目标索引的 `read` 和 `view_index_metadata`。仅开放活动的普通具体索引，不开放别名、数据流、隐藏或系统索引。工具不接受通配符、脚本或任意 DSL。
- `access.indices` 指定索引，`access.fields` 的键为索引名。父字段包含所有子字段，只需要子字段时填写完整路径。投影、匹配、过滤、排序和分桶都受字段范围约束。
- `list_indexes` 只传 `sourceId` 和分页参数。`es_describe_index` 另传 `index`，分页读取设置摘要与映射。`es_cluster_health` 需要 `database` 范围及 `monitor` 集群权限。
- `es_search`、`es_count` 和 `es_aggregate` 共用 `index`、等值 `filter`、全文 `match` 和区间 `range`。例如 `"range":{"field":"@timestamp","gte":"2026-01-01","lt":"2026-02-01"}`。`filter` 中的 `null` 表示没有已索引的值。`es_aggregate` 按指定 `field` 返回前 `limit` 个 terms 分桶，多分片计数可能有误差。
- `es_search` 支持 `fields`、`orderBy` 和 `limit`。`es_get_document` 用 `index`、`id` 和可选的 `fields` 读取。两者返回 `_id`、`_index`、`_source`、`_seq_no` 和 `_primary_term`。索引刷新前，搜索结果可能尚未反映刚提交的修改。

## 关系型数据源

PostgreSQL、Oracle、ClickHouse 使用固定 `database`，用户名最多 63 个字符。ClickHouse 的库名同时用作 schema，须遵循下述标识符规则。`access.schemas` 可列出允许的 schema，省略时使用下表的默认值。省略工具参数 `schema` 时采用配置中的第一项。对象名区分拼写并按方言引用，结构化工具的 schema、表和列标识符支持 1–63 个 ASCII 字符，以字母或下划线开始，后续可含数字、下划线或 `$`。MySQL 沿用原来的库名、表名规则。

| `engine` | 端口默认值 | `database` 与默认 schema |
| --- | --- | --- |
| `postgres` | 5432 | PostgreSQL 数据库，默认 `public` |
| `oracle` | 1521 | Oracle 服务名，例如 `reports.example.com`。默认使用大写用户名作为 owner。使用 Thin 驱动及支持 `OFFSET … FETCH` 的数据库 |
| `clickhouse` | 8123 | ClickHouse 的 HTTP(S) 端点，一个源固定一个 database，schema 同名。HTTPS 端口按部署填写 |

### PostgreSQL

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
    "allowedTools": ["ping", "list_schemas", "list_tables", "describe_table", "list_indexes", "list_foreign_keys", "select_rows"]
  }
}
```

### Oracle

`database` 填 Oracle 服务名，`access.schemas` 填业务 owner。以下示例使用单向 TCPS。将 `2484` 替换为管理员给出的端口。需要客户端证书时，参见 [Oracle 双向 TLS](#oracle-双向-tls)。

```json
{
  "id": "orders-oracle", "engine": "oracle", "host": "oracle.example.com", "port": 2484,
  "database": "reports.example.com",
  "username": "MCP_READER", "passwordRef": "env:DB_MCP_ORACLE_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": {
    "schemas": ["SALES"], "tables": ["SALES.ORDERS"],
    "columns": { "SALES.ORDERS": ["ID", "STATUS"] }
  }
}
```

### ClickHouse

请填写 HTTP(S) 端口，以下示例使用 HTTPS 端口 `8443`。`access.schemas` 只能指定与 `database` 同名的库。

```json
{
  "id": "orders-ch", "engine": "clickhouse", "host": "ch.example.com", "port": 8443,
  "database": "sales",
  "username": "mcp_reader", "passwordRef": "env:DB_MCP_CH_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": {
    "schemas": ["sales"], "tables": ["sales.orders"],
    "columns": { "sales.orders": ["id", "status"] }
  }
}
```

### 元数据和类型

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

### Redis、MongoDB 和 Elasticsearch 原生查询

在 MCP 只读数据源上设置 `"access": {"rawQuery": true, "readScope": "database"}`，同时省略 `writes` 和读取名单。保留原有受限源，按需另建只读源。首次调用须确认，适用下方的会话授权规则。若配置 `allowedTools`，还需加入相应的[原生查询工具](TOOLS.md#原生只读查询)。已有结构化查询不受该开关影响。

### 共用原生只读查询

六种 SQL 数据库均使用已有的 `mysql_select_raw_sql`。给未配置 `writes` 的 MCP 只读源设置 `access.rawSql: true` 和 `access.readScope: "database"`。若配置了 `access.allowedTools`，加入 `mysql_select_raw_sql`。工具仅接受受限的单条 SELECT，支持 JOIN、分组和指定的内置聚合。

**会话授权**适用于原生 SQL、原生预估计划以及 Redis、MongoDB 和 Elasticsearch 原生只读工具。首次确认后，同一 MCP 会话中同一数据源、同一库的不同查询、参数和目标共用授权。并发首次请求共用一次确认。切换数据源、切换库、配置变更或会话结束后授权失效。依赖旧授权且仍在排队的请求会取消。同源的 `ping` 和 `list_databases` 不算换库。SQL 显式引用其他库时每次单独确认。结构化查询、选源和写入的规则不变。

普通读取确认时展示查询和参数。内容过长时只展示操作摘要，实际执行仍使用完整请求。未勾选、拒绝、取消、超时或客户端不支持表单时不会建立授权，也不会执行该请求。

MCP 的只读限制与数据库账号的权限独立生效。即使账号有增删改权限，未配置 `writes` 的数据源也只开放读取操作。原生查询和预估计划不会因账号另有写权限或角色而被拒绝。数据库仍会检查实际读取权限。建议使用最小权限账号，因为 `readScope: "database"` 可能开放账号可读的全部业务表。

MySQL [`EXPLAIN ANALYZE`](TOOLS.md#mysql-实际执行计划) 使用与原生预估计划相同的工具权限。它会实际执行非锁定只读查询，表单会展示完整 SQL。每次都需用户在 60 秒内单独勾选确认，不复用或创建会话授权。

MySQL、MariaDB、SQLite、PostgreSQL 和 ClickHouse 的[原生预估计划](TOOLS.md#原生-sql-预估计划)需要同一源同时允许 `mysql_explain` 和 `mysql_select_raw_sql`。仅用结构化参数时无需启用 `rawSql`。

| 数据源 | 查询条件示例 | 原生查询的授权要求 |
| --- | --- | --- |
| MySQL | `WHERE status = ?` | 目标对象需有读取权限。库范围由 `databaseScope` 和 `excludeDatabases` 限制 |
| MariaDB | `WHERE status = ?` | 目标对象需有读取权限。查询在只读事务中执行 |
| SQLite | `WHERE status = ?` | 只读打开固定文件，执行受限单条 SELECT，使用反引号引用标识符 |
| PostgreSQL | `WHERE status = $1` | 具有表级 SELECT 的普通基表。服务在只读事务中锁定来源表并检查表类型和读取权限。存在继承子表的父表请使用 `select_rows`，原生 SQL 返回 `SCOPE_DENIED` 和 `postgres_inheritance_parent`，避免只返回父表自己的行 |
| Oracle | `WHERE status = :1` | 需要登录及读取权限。服务在只读事务中检查表类型和行安全策略，锁定所引用的表。[Oracle 不支持 SYS 的只读事务](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/SET-TRANSACTION.html)，原生查询拒绝 SYS 会话。服务名可为 `reports.example.com`，业务 schema 由 `access.schemas` 指定 |
| ClickHouse | `WHERE status = {p1:String}` | 按表核对有效的表级 SELECT 权限。支持经过核验的本地表，检查引擎、列定义及行策略。需能读取 `system.row_policies` 的 `database` 和 `table` 列 |

六个示例都传 `params: ["paid"]`。SQLite、Oracle 和 ClickHouse 的确认表单显示将执行的语句和单独的参数列表。Oracle 按出现顺序绑定，重复使用占位符时会在确认表单中显示展开后的绑定顺序。Oracle 布尔参数按 `1` 和 `0` 绑定，表单展示相同的值。

ClickHouse 账号须允许请求设置 `readonly=2` 和查询预算。ClickHouse 在查询前检查对象，部署时应由管理员控制这些对象的 DDL。其索引元数据包括主键与数据跳过索引，主键允许重复值。

### Oracle 双向 TLS

Oracle TCPS 使用管理员提供的监听端口。通过 SSH 时须配置证书完整 DN，见 [Oracle TCPS 隧道](SSH.md#oracle-tcps)。单向认证通过启动环境里的 `NODE_EXTRA_CA_CERTS` 加载私有 CA。双向认证使用 [Oracle Thin 的内存钱包](https://node-oracledb.readthedocs.io/en/latest/api_manual/oracledb.html#getconnectiondbattrswalletcontent)，必须显式指定 `caFile`。

- `caFile` 只放用于验证数据库服务器的可信 CA，保持普通 PEM 格式。db-mcp 在内存中将它们标记为信任证书，避免把无关的服务端 CA 当成客户端中间证书发送。
- `certFile` 依次放客户端叶证书和必要的中间证书。根证书、无关证书或自签名客户端证书会导致校验失败。服务端须独立信任客户端的签发机构。
- 当链末端证书的签发者名称与 `caFile` 里的某个 CA 主体名称相同时，`--check` 和首次访问会验证实际签名。轮换期间允许多个同名 CA，其中至少一个必须能验签，否则返回 `DATABASE_TLS_INVALID`。两个独立机构使用相同名称、却没有匹配的签发密钥时也会拒绝。请向管理员确认签发者和证书链，不要为消除报错而扩大对服务端的信任范围。

## MySQL 原生只读查询

为 `mysql_select_raw_sql` 配置 MCP 只读数据源。设置 `access.readScope: "database"` 和 `access.rawSql: true`，并省略 `writes`。若配置了 `access.allowedTools`，将 `mysql_select_raw_sql` 和其他需要的工具加入名单。

`databaseScope: "visible"` 是默认值，允许查询账号有权读取且未被 `excludeDatabases` 排除的库。可通过工具参数 `database` 选择连接的库，也可在 SQL 中用 `库名.表名` 引用多个授权库。`databaseScope: "default"` 将两种方式都限定在配置的默认库。

优先为账号按表、视图或列直接授予所需的 `SELECT`。以下示例为两个库的报表查询授权，假设账号已创建。将授权中的账号和主机替换为数据库实际识别的身份。

```sql
GRANT SELECT ON `reporting`.`orders` TO 'mcp_report_reader'@'10.0.10.15';
GRANT SELECT ON `crm`.`customers` TO 'mcp_report_reader'@'10.0.10.15';
```

MySQL 和 MariaDB 在独立的只读事务中执行校验后的单条查询或计划。仅预估计划允许锁定读语法。为视图授权前，管理员需核对其底表依赖与执行安全上下文。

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

把数据源放进 `sources`，运行 `--check` 验证配置，然后刷新客户端工具列表。调用 `list_sources` 确认该源的 `enabledTools` 包含 `mysql_select_raw_sql`，然后试跑一次查询核对实际授权。 [查询示例](TOOLS.md)

MySQL 的原生查询和预估计划遵循[会话授权规则](#共用原生只读查询)。首次确认需在 60 秒内勾选并提交。完整预览会将参数显示在占位符位置并包含生效的 `LIMIT`，执行仍使用 `?` 绑定。选源确认与只读授权相互独立，`mysql_select` 仍走普通读取流程。

## 凭据、TLS 和 SSH

| 配置项 | 怎么填 |
| --- | --- |
| 网络 SQL 数据源、Elasticsearch 和 Redis 的 `password` 或 `passwordRef` | 在私有配置里直接填密码，或使用 `env:变量名`、`file:/绝对路径`。每项选一种。MySQL 和 MariaDB 的 `username` 不能用 `root`。 |
| MongoDB 的 `connectionString` 或 `connectionStringRef` | 直接填 URI，或引用存放完整 URI 的环境变量或文件。URI 包含一个主机、有效账号密码及默认库路径。账号建在其他认证库时，通过 URI 的 `authSource` 指定。对账号密码中的 URI 保留字符做百分号编码。 |
| `tls.mode` | `verify_identity` 验证数据库证书和主机身份。`disabled` 用于只读源连接明文端口，开发或测试的可写回环源也可使用。 |
| `tls.caFile` | 验证服务器证书的 PEM CA 文件绝对路径，最大 1 MiB。默认使用进程信任库。Oracle 单向 TCPS 省略此项，双向 TCPS 必填此项。 |
| `tls.certFile` | 双向 TLS 的客户端 PEM 证书链绝对路径，最大 1 MiB。按叶证书、中间证书的顺序排列，不要包含私钥或根证书。 |
| `tls.keyRef` | 客户端 PEM 私钥，使用 `file:/绝对路径` 或 `env:变量名` 引用。必须与 `certFile` 同时出现，且仅用于 `verify_identity`。 |
| `tls.passphraseRef` | 私钥解密口令，引用方式同 `keyRef`。未加密私钥省略此项。 |
| `ssh.host` | 仅在通过跳板机时填写。支持 IP、DNS 名称及 `~/.ssh/config` 中的别名。系统 OpenSSH 使用本机的用户、端口、密钥和已知主机配置。 |
| `ssh.passwordRef` | 密码方式登录跳板机时填写。支持环境变量或私有文件引用。数据库密码仍填在数据源对应的密码字段。 |

直接填写凭据的配置和 `file:` 引用的凭据文件须为当前用户拥有的普通文件，权限 `0600` 或更严，不能使用符号链接。环境变量和凭据文件的内容最多 64 KiB，文件使用非空 UTF-8 文本，末尾一组换行会去掉。Windows 请使用 `env:` 引用。MySQL 和 MariaDB 启用 TLS 时，`host` 必须使用与证书匹配的 DNS 名称。

使用本机 SSH 配置时，向数据源添加 `"ssh": { "host": "reporting-bastion" }`，数据库地址填写跳板机侧可访问的地址。也可显式设置 `ssh.port`、`ssh.username`、`ssh.hostKeySha256` 和 `ssh.auth`，详见 [SSH 三种配置](SSH.md)。Oracle TCPS 经 SSH 时在数据源顶层设置 `sslServerCertDN`。

## 双向 TLS（mTLS）

八种网络数据库都支持 mTLS，SQLite 只打开本地文件。向导选择用途 `3`，手写配置则替换对应数据源的 `tls` 字段。保留原账号凭据或 MongoDB URI。数据库服务端也必须**要求并验证客户端证书**。

```json
{
  "tls": {
    "mode": "verify_identity",
    "caFile": "/etc/db-mcp/server-ca.pem",
    "certFile": "/etc/db-mcp/client-chain.pem",
    "keyRef": "file:/run/secrets/db-client.key",
    "passphraseRef": "env:DB_CLIENT_KEY_PASSPHRASE"
  }
}
```

未加密私钥请删除 `passphraseRef`。通过环境变量提供私钥时，变量保存完整多行 PEM。除 [Oracle 双向 TCPS](#oracle-双向-tls) 外，信任库已包含服务端 CA 时可省略 `caFile`。SSH 私钥用于登录跳板机，`tls.keyRef` 用于数据库认证。正常启动、列出和选择数据源都不会加载数据库客户端私钥。

`--check` 和首次授权连接都逐张解析 CA 包和客户端链。证书文件中混入私钥、PEM 证书不完整、客户端链中后一张证书未签发前一张，或私钥与叶证书不匹配时，会返回 `DATABASE_TLS_INVALID`。单向 TLS 也会检查提供的 CA 文件。首次获准使用后，MCP 会在工具请求时检查引用文件的变化。轮换私钥、CA 或证书文件后调用 `list_sources`，再对目标源执行一次受限读取。

除 [Oracle 钱包](#oracle-双向-tls) 外，各驱动分别读取 `caFile` 和 `certFile`。前者用于验证数据库服务端，后者用于向服务端出示客户端身份。两端可以使用不同的签发机构。只提供客户端叶证书时，本地可以验证私钥配对，服务端能否补全和信任签发链需通过真实握手确认。`--check` 不连接数据库，证书有效期、对端信任和账号授权需另行验证。可在要求客户端证书的测试库上，对比带证书和不带证书的读取结果，参考[真库验证记录](VALIDATION.md)。

## 写入权限和黑名单

省略 `writes` 时只读。九种引擎共用现有的写权限，支持[批量写入](TOOLS.md#批量写入)，无需新增配置。每项更新和删除都必须精确定位并携带并发条件。ClickHouse 仅允许新增。请先看[只开启新增和更新的配置](../examples/config.write.example.json)和[各引擎写入前提](WRITES.md)。

1. 使用 stdio 入口，将 `instance.environment` 设为 `development` 或 `test`。生产环境和共享 HTTP 服务只读。
2. 准备 `instance.journal.directory`。必须是当前用户拥有的真实本地目录，路径为绝对路径，权限 `0700` 或更严。放在仓库和发布目录之外，使用支持 Unix 文件语义的系统。Windows 不开放写入。
3. 在目标数据源设置 `writes.actions`。单笔或整批操作各生成一个预览，检查预览后以 `operationId` 调用 `commit_write`。超时或断线时先用 `operation_status` 核对结果，避免重复写入。

### 写入日志

| `instance.journal` 字段 | 默认值 | 取值和作用 |
| --- | --- | --- |
| `directory` | 必填 | 上一步准备的私有目录。已有日志绑定实例名 |
| `maxOperations` | 1000 | 1–10000，最多保留的操作记录数 |
| `retentionDays` | 7 | 1–90，记录保留天数。待确认或结果未知的记录不会自动清理 |
| `previewTtlMs` | 60000 | 1000–300000，预览有效时间，单位毫秒 |
| `maxPrepared` | 20 | 1–100，同时有效的预览数 |

### 数据源写入策略

| 配置项 | 默认值和作用 |
| --- | --- |
| `writes.actions` | 设了 `writes` 就必填。允许填 `insert`、`update`、`delete`，每项只出现一次。ClickHouse 仅允许 `insert`。Redis 工具中的 `create` 对应 `insert`，`replace` 对应 `update`。 |
| `writes.tables` | PostgreSQL、Oracle、ClickHouse 必填，例如 `["sales.orders"]`。每个目标都必须位于可读范围内，不可同时启用自动发现。ClickHouse 的动作仅可为 `["insert"]`。 |
| `writes.approvalMode` | 默认 `require_approval`，每笔提交都需要用户在 MCP 客户端确认。显式配置 `full_access` 可免人工批准，写入仍受 `writes.actions`、数据范围和原生授权约束。 |
| `writes.excludeDatabases` | MySQL、MariaDB、MongoDB 和 Redis 可选。此处列出的库仍可读，但禁止新增、更新和删除。Redis 填数字编号。 |
| `writes.excludeIndices` | Elasticsearch 可选。列出可读但禁止写入的具体索引。 |
| `writes.excludeTables` | MySQL、MariaDB、SQLite 和 MongoDB 可选。SQLite 使用 `main` 作为库名。按库填表或集合数组，例如 `{"dev_app":["users"]}`。命中的表或集合禁止所有写入。 |
| `writes.excludeKeyPrefixes` | Redis 可选。匹配字面前缀的 key 禁止所有写入。 |
| `writes.versionColumn` | MySQL、MariaDB、SQLite、PostgreSQL 和 MongoDB 默认 `version`，Oracle 默认 `VERSION`。目标必须满足对应引擎的版本字段和精确定位要求。 |
| `writes.metadataGuard` | MySQL、MariaDB 可选，默认 `mcp_write_metadata`。管理员须在每个要写入的库安装固定例程，并向 MCP 账号授予该例程的 `EXECUTE`。 |
| `writes.maxTtlSeconds` | Redis 可选，默认 `86400`，取值 1–604800 秒，控制写入设置的 TTL 上限。写入必须使用专用 ACL 账号。 |

工具用相同的 `sourceId` 和可选 `database` 定位库。写入还要通过读取范围、原生权限、黑名单和引擎安全检查。源级 `excludeDatabases` 同时屏蔽读取和写入。准备和提交的要求见[受控写入指南](WRITES.md)。

## 多会话共享本机只读服务

使用同一个 Streamable HTTP 端点可让多个 Codex 会话共享一个 `db-mcp` 进程。服务只监听 `127.0.0.1`，每次请求验证 Bearer 令牌。将 `instance.budgets.maxConnections` 设为 `8` 即可把接入该进程的会话合计限制在 8 条数据库连接内。

```bash
umask 077
node -p "require('node:crypto').randomBytes(32).toString('base64url')" > /absolute/private/db-mcp.token
npx --yes @wannanbigpig/db-mcp@4.7.0 --config /absolute/private/config.json \
  --http-port 8765 --http-token-ref file:/absolute/private/db-mcp.token
```

令牌长度为 32–128 个字符，只能使用英文字母、数字、`_` 或 `-`。令牌文件须为当前用户拥有、权限为 `0600` 的普通文件。也可通过 `--http-token-ref env:NAME` 从服务进程环境读取。Codex 可使用以下配置，其中 `DB_MCP_HTTP_TOKEN` 需由 Codex App Server 继承，值与服务端令牌一致。

```toml
[mcp_servers.db-mcp]
url = "http://127.0.0.1:8765/mcp"
bearer_token_env_var = "DB_MCP_HTTP_TOKEN"
```

桌面端也支持用私有的 `config.toml` 保存 `http_headers.Authorization`。轮换 Bearer 令牌时，更新服务端令牌，重启 HTTP 服务进程，再让客户端使用新令牌连接。可用 macOS `launchd` 等本机服务管理器运行单实例。切换接入方式后，重新接入 Codex，并结束旧的 stdio 进程，以便所有数据库请求都经过共享额度。

首次数据库工具调用才连接数据库和 SSH。各 MCP 会话独立初始化和处理取消，关闭一个会话后服务继续为其他会话工作。任一会话的下一次调用会加载只读源的增删改和凭据文件变更，撤权对所有会话生效。写入只在 stdio 入口开放。HTTP 会话关闭后会清理会话状态，空闲一小时的会话也会回收。

## 热更新与撤权

在同一个 `config.json` 中按 `id` 新增、修改或删除数据源。先对临时配置做[离线检查](#离线检查)，通过后再原子替换。调用 `list_sources` 或 `server_runtime_status`，确认没有 `configReloadError`，再核对 `enabledTools` 和 `writeActions`。若客户端未处理 `notifications/tools/list_changed` 通知，手动刷新工具列表。

工具调用、刷新工具、交互确认返回后和实际写入前会检查配置。第一次使用某个源后，还检查该源明确引用的文件，包括 `passwordRef`、`connectionStringRef`、SSH 密码或私钥及口令、数据库 CA、客户端证书、私钥和口令。外部进程修改的环境变量、系统 OpenSSH 配置和进程级信任库需要重启。轮换一组相关文件时，建议先准备好新文件，再一次切换配置中的引用。

- 只调整 `idleTimeoutMs` 或 `healthCheckIntervalMs` 时，服务重算定时计划，保留原选源、查询游标和写入预览。即使空闲超时设为 `0`，仍会记录已空闲时长。重新启用时，已超时的空闲源立即释放。
- 改动 `masking`、`schemaCache` 或 `access.discoverSchemas` 会替换该源并使原缓存、旧游标和未提交的写入预览失效。已发出的写入按原流程确认结果。
- 同一 ID 改地址、库名、权限、其他单源预算或凭据会关闭原连接和 SSH 通道，旧预览与审批结果失效。多源会话需重新确认变更源，旧游标要从首页重新开始。未变源保留连接、选源状态和有效写入预览。可将 `sources` 设为 `[]` 撤掉全部源。
- stdio 开发和测试实例第一次启用写入需准备有效的 `instance.journal`。停用全部写源后保留此配置也不会授权写入。已经打开的日志锁保留到进程退出，不能在运行时换用另一份日志。
- `INVALID_CONFIG` 表示配置不可读或未通过校验，`RESTART_REQUIRED` 表示修改了需要重启的实例参数或已打开日志的选项，`HTTP_READ_ONLY` 表示共享服务拒绝了可写配置，`JOURNAL_UNAVAILABLE` 表示首次启用写入时日志打开失败。以上情况保留旧配置。修正后再次调用并核实权限，紧急撤权时也应在数据库侧终止旧会话。
- 已使用的源会检测同路径文件替换，共用该文件的源一起更新。配置有效但新证书或密码不可用时，仅受影响的源在访问时报错。不会回退到旧凭据。修复引用文件后再次访问即可。
- 修改 `env:NAME` 引用可直接生效，变量需已在进程环境中。更改实例名、运行环境、除 `idleTimeoutMs` 外的实例预算、已打开的日志参数或 HTTP 令牌需要重启。

**撤权后请核实实际状态。** 加载失败时上一份有效配置继续生效。更新成功后，已发出的写入不会重放。结果不确定时记录 `unknown_outcome` 并阻止该源继续写入，删除后重新添加同一 ID 也不会清除阻断。详见[写入恢复说明](WRITES.md)。

## 预算和故障提示

实例预算放在 `instance.budgets`，数据源预算放在 `sources[].budgets`。下表使用“默认值（允许范围）”，所有数值都是整数。时间单位为毫秒，大小单位为字节。

| 配置项 | 实例 | 单个数据源 | 用途 |
| --- | --- | --- | --- |
| `maxConnections` | 8（1–32） | 2（1–8） | 连接额度 |
| `idleTimeoutMs` | 600000（0–2147483647） | 继承实例（0–2147483647） | 空闲释放，默认 10 分钟。`0` 关闭定时释放 |
| `maxConcurrent` | 4（1–32） | 2（1–16） | 同时执行的工具调用数 |
| `maxQueued` | 40（1–200） | 20（1–100） | 等候执行的调用数 |
| `maxRequestBytes` | 65536（1024–1048576） | 32768（1024–262144） | 单次请求 UTF-8 字节上限 |
| `maxRows` | — | 200（1–1000） | 返回行数上限。数据查询省略 `limit` 时默认 100 条，按此上限取较小值 |
| `maxResponseBytes` | — | 65536（1024–1048576） | 总响应大小上限 |
| `maxItemBytes` | — | 16384（256–262144） | 单项大小上限，不得超过 `maxResponseBytes` |
| `connectTimeoutMs` | — | 10000（1–30000） | 建连超时 |
| `queueTimeoutMs` | — | 2000（1–10000） | 排队超时 |
| `queryTimeoutMs` | — | 5000（1–30000） | 查询超时 |
| `maxScanPages` | — | 50（1–1000） | 单次 Redis 扫描页数上限 |

只有 `idleTimeoutMs` 从实例继承。`maxConcurrent`、`maxQueued` 和 `maxRequestBytes` 的单源值（包括默认值）不能超过实例值。下调实例预算时，请同时检查每个源的预算。

### 空闲释放和连接额度

空闲计时与 HTTP 会话期限、数据库操作超时独立。一个源在所有会话中都没有使用中的请求、清理任务、有效写入预览或执行中的写入时，才开始空闲计时。到期关闭数据库连接和 SSH 隧道，完成清理后释放额度。下一次获准访问才会重新连接。用 `ping` 检查实际连通性会重置计时，用 `list_sources` 和 `server_runtime_status` 查看状态则不会。已有白名单的源需在 `access.allowedTools` 加入 `"ping"` 才允许探测。

建连前按源预留连接额度，`server_runtime_status.connections` 显示已预留额度、等待建连的数据源数和连接上限。

| 驱动 | 预留额度 | 使用默认预算 |
| --- | --- | --- |
| SQL 数据库、Elasticsearch | `maxConnections` | 2 |
| MongoDB | `maxConnections + 2`，额外两条用于监控 | 4 |
| Redis 单库只读 | 1 | 1 |
| Redis 多库或启用写入 | `1 + min(maxConcurrent, maxConnections)` | 3 |

即使 `idleTimeoutMs` 为 `0`，连接额度不足时仍可回收空闲源。优先回收未在执行 Oracle 后台探测的空闲源，再考虑正在探测的 Oracle 源。每组内先回收最久未使用的源。握手和清理完成后才归还额度。等待同一源的旧连接关闭和等待连接额度共用一次 `queueTimeoutMs`。

### 并发和超时

- 同一源的并发请求共用一次建连。每个请求独立排队、计时和取消。实例与单源执行额度同时取得，等待单源额度的请求不占实例执行额度。普通排队时同时计入两层队列，任一队列满都会拒绝新增等待。[接替退出中探测的请求](#空闲健康检查)取消或超时后归还预留名额。
- 执行排队计入查询期限。首次 `ping` 或空闲后重连时，排队和拨号前的权限复查计入 `queryTimeoutMs`，实际建连单独使用 `connectTimeoutMs`。等待其他请求建连时暂停排队计时，保留已消耗的排队时间。
- 已取消的排队任务不会执行。运行任务清理结束前仍占额度。取消请求后，数据库服务端可能仍在处理。
- 返回大小限制无法保证进程的峰值内存。驱动可能先解码完整的行、文档或扫描回复。建议只开放必要字段，配合数据库端超时及资源限额。读取结果的 `truncated` 为 `true` 时，先查看 `reason` 或 `nextCursor`。
- stdio 在解析前逐条限制消息大小。stdout 只用于 MCP，积压达到 2 MiB 会关闭传输。stderr 审计不记录参数、结果、URI、账号或原始异常，管道拥塞或关闭时可能丢失记录。持久写入日志独立于 stderr。详见[安全部署](SECURITY.md)。

### 常见故障

- `INVALID_JSON` 时先检查注释、尾随逗号及引号。`--check` 输出的 `$.sources[0]` 从第一个源开始计数，`check_failure` 的 `sourceIndex` 也从 0 开始。
- `EMPTY_ALLOWLIST` 时为对应源填写非空的表、集合、索引或 key 前缀。`DATABASE_SCOPE_CONFLICT` 表示显式的 `database` 范围和非空名单冲突。
- `CONNECTION_BUDGET_EXCEEDED` 表示单个源所需额度超过实例上限。`connection_capacity` 表示运行时等待连接额度超时。
- `CONFIG_SECRET_FILE_UNSAFE` 时检查含凭据的配置文件权限和所有者。
- `SSH_HOST_KEY_MISMATCH` 时检查跳板机的已知主机记录或已配置的指纹。
- `DATABASE_TLS_INVALID` 时检查服务端端口、CA、主机名、客户端证书链、私钥匹配和解密口令。`SECRET_UNAVAILABLE` 时检查变量、文件所有者和权限。
- 客户端证书缺失或签发机构不受信时，部分服务端会拒绝账号认证或直接断开连接。若返回 `DATABASE_AUTH_FAILED` 或 `SOURCE_UNAVAILABLE`，请同时核对服务端 TLS 策略和日志。例如 MongoDB 可能只向客户端报告断连，具体的证书校验失败原因记录在 `mongod` 日志中。
- SQLite 的 `SCHEMA_CHANGED` 带 `details.reason: "sqlite_file_changed"` 时，表示原路径指向了另一个文件。空闲释放、额度回收或仅调整缓存、脱敏和定时参数都保留首次连接的文件身份。放回原文件可重试。其他源设置变更（如修改访问范围）仍会重建源并重新识别文件。正式切换文件时请修改 `filename`，或确认替换后重启 MCP。

## 从 v2 或 v3 配置迁移

更早的版本请参见[从 1.x 迁移](DEVELOPMENT.md)。

1. 在私有目录备份旧配置。把配置版本改为 `"version": 4`，删除 `instance.transport`、`instance.tier` 和源中的 `access.tier`。保留各源的 `id`、连接地址、凭据、TLS、SSH、`database`、`excludeDatabases` 和读取限制。MongoDB URI 的库路径应与 `database` 一致，另有认证库时用 `authSource` 指定。
2. 核对多库范围。v4 省略 `databaseScope` 时默认为 `visible`。原先固定单库的源，包括省略了该字段的 v2 数据源，请显式设置 `"databaseScope": "default"`。如果 v2 的 Redis 源显式使用 `visible` 且省略了 `databases`，填 `"databases": []` 可保留库发现工具和仅默认库的范围。已有额外库编号的源可保留 `databases`。
3. 删除旧 `access.writes`。只读源省略新 `writes`，纯只读实例也省略 `instance.journal`。开发或测试中的写入源使用 `writes.actions`。`allowInsert` 或 Redis 的 `allowCreate` 对应 `insert`，`allowUpdate` 或 `allowReplace` 对应 `update`，`allowDelete` 对应 `delete`。新动作对该源符合条件的目标生效。旧写策略按不同表、集合、字段配置时，先用账号原生授权、已有读取限制和写入黑名单还原边界，再启用动作。保留原实例名和 journal 目录。
4. 运行[离线检查](#离线检查)，重启当前使用的 stdio 或共享 HTTP 服务进程，再连接客户端。调用 `list_sources` 检查 `status`、`defaultDatabase` 和 `enabledTools`。有 `access.allowedTools` 的 MySQL 源按需把 `mysql_explain`、`mysql_list_indexes` 加入原名单。
