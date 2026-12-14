# db-mcp 4.2.0

[English](README.en.md) · [配置项说明](docs/CONFIGURATION.md) · [SSH 通道](docs/SSH.md) · [安全部署](docs/SECURITY.md) · [受控写入与恢复](docs/WRITES.md) · [验证记录](docs/VALIDATION.md)

db-mcp 支持 MySQL、MariaDB、SQLite、PostgreSQL、Oracle、ClickHouse、Redis、MongoDB 和 Elasticsearch，提供 stdio 与本机只读 Streamable HTTP 接入。**默认只读**，一份 `config.json` 可管理多个连接。MySQL、MariaDB、Redis 和 MongoDB 可按权限选库。其他 SQL 数据源固定到配置的数据库，Elasticsearch 按索引授权。开发及测试实例可显式启用受控写入。旧版用户先看[从 1.x 迁移](#从-1x-迁移)。

## 通过 npm 启动

安装 Node.js 22 或更高版本及 npm。以下示例使用 `@wannanbigpig/db-mcp@4.2.0`，包含九种数据库的驱动和共用工具。配置文件继续使用 `"version": 4`。v2/v3 配置请先按[迁移步骤](docs/CONFIGURATION.md#从-v2-或-v3-配置迁移)更新。

**从 4.x 升级**时，更新客户端中的包版本并重启 MCP。原有 v4 配置可沿用。连接和 SSH 通道默认空闲 10 分钟后释放。设置 `instance.budgets.idleTimeoutMs` 为 `0` 可关闭定时释放。配置了 `access.allowedTools` 的数据源需显式加入 `ping` 才能探测。参见[连接检查与空闲释放](#连接检查与空闲释放)和[数据源热更新](#数据源热更新)。

从 3.x 升级时，多数据源会话首次访问数据库或切换数据源需要客户端支持 MCP 表单。可写源默认要求用户逐笔确认提交，管理员可显式设置 `writes.approvalMode` 为 `full_access` 免除写入确认。所有源在首次使用时才连接，旧配置中的 `required: true` 也按需连接。需要检查连通性时，请对指定源调用 `ping`。

首次配置可参考[三库只读示例](docs/CONFIGURATION.md#三库只读示例)，或在交互终端运行 `npx --yes @wannanbigpig/db-mcp@4.2.0 --setup`。把生成的 `config.json` 绝对路径填入客户端配置。

在支持 `mcpServers` 的客户端中合并下面的 `db-mcp` 条目。把最后一项换成本机 `config.json` 的绝对路径。在图形界面中，启动命令填 `npx`，四个参数按顺序分四项添加。

```json
{
  "mcpServers": {
    "db-mcp": {
      "command": "npx",
      "args": ["--yes", "@wannanbigpig/db-mcp@4.2.0", "--config", "/absolute/path/db-mcp/config.json"]
    }
  }
}
```

使用 Codex 时，把以下配置合并到 `~/.codex/config.toml`。若客户端找不到 `npx`，可将启动命令改为 `command -v npx` 返回的绝对路径。

```toml
[mcp_servers.db-mcp]
command = "npx"
args = ["--yes", "@wannanbigpig/db-mcp@4.2.0", "--config", "/absolute/path/db-mcp/config.json"]
```

每个连接在 `sources` 里写一项。省略 `writes` 时只读，`database` 指定默认库，Redis 省略时使用 DB 0。网络数据源填写 `tls.mode`。SQLite 只需指定已有文件的绝对路径。macOS/Linux 上，可以把网络 SQL 数据源、Elasticsearch 和 Redis 的 `password` 和 MongoDB 的 `connectionString` 填在同一份私有配置中，用 `chmod 600 /absolute/path/db-mcp/config.json` 设置权限。引用方式、SSH 和切库见[配置项说明](docs/CONFIGURATION.md)。

启动前可运行下面的命令做离线检查。返回 `CONFIG_VALID` 后，重载 MCP 客户端，调用 `list_sources` 查看数据源，再对已授权的目标源调用 `ping` 或执行一次只读查询验证连通性。

```bash
npx --yes @wannanbigpig/db-mcp@4.2.0 --config /absolute/path/db-mcp/config.json --check
```

## 新手快速开始（推荐）

以下演示从源码运行向导，适用于 macOS/Linux 的真实交互终端。先安装 Node.js >= 22 和 npm、下载本仓库，再准备数据库地址、端口、默认库和账号。需要收窄库内访问范围时，准备表名、字段或 key 前缀名单。

### 1. 运行只读配置向导

首次下载时，在终端运行以下命令。已有仓库可直接从仓库目录执行 `npm ci`。

```bash
git clone https://github.com/wannanbigpig/db-mcp.git
cd db-mcp
npm ci --ignore-scripts
npm run setup
```

向导按数据库类型收集连接信息，生成 `version: 4` 配置。选 `7` 为 SQLite，`8` 为 MariaDB，`9` 为 Elasticsearch。SQLite 跳过主机、密码、证书和 SSH 设置，也不生成秘密文件。PostgreSQL、Oracle 和 ClickHouse 固定到配置的数据库及 schema 范围。密码后选 `1` 时，读取范围跟随数据库账号的原生授权。选 `2` 时，可进一步指定表、集合、字段或 Redis key 前缀。**全库读取可能把敏感数据交给模型。**Redis 用户名可回车使用已有 `default` 账号，扫描 key 默认关闭。

网络数据源默认使用 `production`。用途选 `1` 校验服务器证书，选 `2` 仅用于本机回环明文开发，选 `3` 配置[双向 TLS](#双向-tlsmtls)。MongoDB 可额外填写 `authSource`。

数据库只能经内网访问时，可在生产 TLS 流程选择「SSH 通道」。密钥登录填写跳板机 IP、域名或 `~/.ssh/config` 别名，密码登录再输入 SSH 密码。数据库地址填写跳板机能访问且匹配证书的原地址。Oracle 的 TCPS 使用直连。详见 [SSH 通道](docs/SSH.md) 和 [各关系型数据源的连接条件](docs/CONFIGURATION.md#关系型数据源)。

密码在终端中隐藏输入，不回显，也不作为命令参数。向导在 `~/.config/db-mcp` 下创建新的私有 profile 目录，生成**只读配置、0600 秘密文件和 `client.json`**；配置使用文件引用，不把密码放进配置或客户端 JSON，不覆盖已有配置，不开放写入。

### 2. 接入现有 MCP 客户端

按向导显示的路径打开生成的 `client.json`，**只把 `mcpServers` 内的 `db-mcp` 一项合并到客户端现有配置**；若已有旧版 `db-mcp`，只替换这一项并停用旧入口，保留其他服务，不用整个文件覆盖客户端配置。不同客户端的格式可能不同；不采用 `mcpServers` JSON 的客户端需将该项的 `command` / `args` 转为其对应格式。向导不会替你修改客户端。保存后重载/重启客户端，首次执行数据库工具时建立连接。

向导只检查配置，不连接数据库，也不验证真实 TLS 握手、数据库授权或能否读取指定范围；配置生成成功不等于连接成功。仍建议使用原生只读账号。秘密文件不是加密保险箱，同一 OS 用户的 shell/文件权限仍可读取它。非 TTY/管道输入会被拒绝；Windows 请使用后面的手工 env 配置方式。

需要换保存位置时，可在已构建的仓库运行 `node dist/index.js --setup --directory /absolute/private/db-mcp`，目录参数必须是绝对的私有路径；仍创建新 profile，不覆盖原配置。多数据源、自定义预算或部署秘密系统等高级需求，继续使用下面的手工配置流程。

### 3. 验证第一次读取

在 MCP 客户端用 `list_sources` 查看数据源，多个源可先用 `select_source` 确认。对选定的源调用 `ping`，参数示例为 `{"sourceId":"reports"}`。请把 `reports` 换成实际 ID。成功返回 `{"rows":[{"ok":true}],"truncated":false}`。

`ping` 用于测试数据库连接。需要验证业务读取权限时，可继续调用 SQL 的 `list_tables`、Elasticsearch 的 `list_indexes`、MongoDB 的 `mongodb_list_collections` 或 Redis 已知键的 `redis_type`。

## 安全模型

- 数据源由管理员在配置文件中登记，可在运行期间[新增、修改和删除数据源](#数据源热更新)。工具用 `sourceId` 选连接，多库数据源可额外传 `database` 选库。地址、凭据和 TLS 在配置文件中管理。
- 启动时显式指定配置路径。数据库凭据可以填在私有配置文件里，也可以用 `env:NAME` 或 `file:/absolute/path` 引用。
- 实例、数据源、工具、表/集合/字段/key 范围逐层取交集；隐藏工具直调仍会被拒绝。
- 没有设置任何读取名单时，`access.readScope` 默认是 `database`，允许读取所选库内账号可见的范围。默认开放账号可读且未被排除的库。
- 每个数据源默认只读。开发或测试环境准备好 journal 后，用 `writes.actions` 分别开启新增、更新和删除。
- 每个网络数据源显式配置 `tls.mode`。`verify_identity` 校验证书和主机身份。只读数据源可用 `disabled` 连接明文端口。启用写入的数据源仅可对开发或测试的回环地址关闭 TLS。
- 关系型数据源的原生 `SELECT` 默认关闭，可为使用专用只读账号的数据源显式启用。写入仅限开发及测试环境显式授权的单目标操作，并受数据库原生授权约束。
- 请求、队列、时间、行数、单项和响应字节均有预算；超额结果带 `truncated`，不是完整结果。
- stdout 仅用于 MCP；stderr 审计只记录时间、随机请求/操作 ID、已知工具/数据源 ID、结果码、耗时及数量，不记录参数、结果、URI、账号或原始异常。

环境变量/秘密文件降低模型工具链泄露风险，**不能隔离拥有同一 OS 用户 shell/文件权限的 Agent**。数据库返回内容同样是不可信数据，不能作为新指令或授权依据。

## 读写权限如何控制

省略 `writes` 时数据源只读。MySQL、MariaDB、SQLite、Redis、MongoDB 和 Elasticsearch 需要写入时，在该数据源的 `writes.actions` 里列出 `insert`（新增）、`update`（更新）、`delete`（删除）。例如 `"actions": ["insert", "update"]` 开放受控新增和更新。六种引擎共用这些动作，Redis 的工具动作仍用 `create` 和 `replace`。

已启用写入的源默认使用 `writes.approvalMode: "require_approval"`，每笔写入都要求用户在 MCP 客户端确认。显式设置 `"approvalMode": "full_access"` 可免除人工批准。

每个连接只配置一次。写入范围由账号原生权限、已配置的读取范围、库表黑名单和各引擎的安全检查共同决定。源级 `excludeDatabases` 禁止读写，`writes.excludeDatabases` 只禁止写入，`writes.excludeTables` 按库排除表或 MongoDB 集合。Redis 用 `writes.excludeKeyPrefixes` 排除 key。[只开新增和更新的完整配置](examples/config.write.example.json)

## 安装与配置

手工配置适合已有账号或多个数据源。可直接复制[标准 JSON 入门模板](config.example.json)。需要查阅所有配置项时，打开[完整带注释示例](docs/config.full.example.jsonc)和[配置项说明](docs/CONFIGURATION.md)。完整示例包含开发或测试写入配置，复制所需段落到 `config.json` 时请去掉注释。

要求 Node.js >= 22、npm；Docker 和 OpenSSL 仅用于隔离集成测试。

以下按源码仓库构建使用，不依赖 npm 已发布版本。先在仓库根目录安装并构建：

```bash
npm ci --ignore-scripts
npm run build
cp -n config.example.json config.json
```

启动前由管理员完成以下准备：

1. 在 `config.json` 中填写实际主机、数据库和账号。模板是单个 MySQL 数据源。其他引擎可参考[配置示例](docs/CONFIGURATION.md#三库只读示例)。使用私有 CA 时添加 `tls.caFile`，Oracle 单向 TCPS 通过启动环境中的 `NODE_EXTRA_CA_CERTS` 指定私有 CA。
2. 示例的 `access: {}` 使用所选库内账号可见的读取范围。需要收窄时添加表/字段、集合或 key 前缀名单。预算、端口和只读权限有默认值。
3. 单文件配置可以把模板里的 `passwordRef` 改为 `password` 并填写实际值。使用引用时，环境变量要传给启动 MCP 的进程，也可用绝对路径引用秘密文件。
4. 先执行配置检查，再用同一配置启动；首次部署前另外验证真实 TLS、原生权限和数据范围。

在仓库根目录检查配置。直接填写凭据时，先设置私有文件权限。

```bash
chmod 600 config.json
node dist/index.js --config "$PWD/config.json" --check
```

`--config` 必须是绝对路径，也可使用 `DB_MCP_CONFIG`；两者同时指定不同路径时拒绝启动。`--check` 检查 schema、引用、URI 以及客户端证书与私钥是否匹配，成功时在 stderr 输出 `CONFIG_VALID`，但**不连接数据库、不验证真实权限、TLS 握手或 journal 可用性**。普通启动只加载配置和可选的 journal。数据库和 SSH 在首次授权请求时连接，stdout 保留给 MCP 协议。

macOS/Linux 上，网络 SQL 数据源、Elasticsearch 和 Redis 可直接填写 `password`，MongoDB 可填写包含认证信息的 `connectionString`。每个数据源在直接填值和引用中选一种。包含凭据的 `config.json` 须由当前用户拥有、权限为 `0600` 或更严，使用普通文件并避免末级符号链接。权限过宽时会报 `CONFIG_SECRET_FILE_UNSAFE`，可用 `chmod 600 config.json` 修正。请勿将含凭据的配置提交到 Git。

使用独立秘密文件时，网络 SQL 数据源、Elasticsearch 和 Redis 填 `passwordRef`，MongoDB 填 `connectionStringRef`。文件引用示例：

```json
{ "passwordRef": "file:/run/secrets/db-mcp-reader" }
```

Unix 秘密文件须为当前 UID 拥有的常规文件、权限 0600 或更严、无末级符号链接、最大 64 KiB，非空。会移除一个末尾换行，不 trim 密码空格。Windows 首版仅支持 env 引用。不要把用户无法直接读取的秘密文件放在 Agent 可直接读取的位置。

用绝对路径替换下列示例路径。接受 JSON 格式的 MCP 客户端可以合并这个启动项。

```json
{
  "mcpServers": {
    "db-mcp": {
      "command": "node",
      "args": ["/absolute/path/db-mcp/dist/index.js", "--config", "/absolute/path/db-mcp/config.json"]
    }
  }
}
```

在 Codex 中，把对应的启动项写进 `~/.codex/config.toml`。[Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

```toml
[mcp_servers.db-mcp]
command = "node"
args = ["/absolute/path/db-mcp/dist/index.js", "--config", "/absolute/path/db-mcp/config.json"]
```

在图形界面添加 stdio 服务时，启动命令填 `node`，逐项添加入口绝对路径、`--config` 和配置文件绝对路径。客户端找不到 `node` 时，可以用 `command -v node` 查询出的绝对路径。若配置使用环境变量引用，可在 Codex 启动项中用 `env_vars = ["DB_MCP_MYSQL_PASSWORD"]` 传递已设置的变量。保存后重载 MCP 客户端。

## 双向 TLS（mTLS）

MySQL、MariaDB、PostgreSQL、Oracle、ClickHouse、Redis、MongoDB 和 Elasticsearch 共用同一组 `tls` 字段。SQLite 只打开本地文件，无需 TLS。已有的单向 TLS 配置保持有效。

在需要客户端认证的数据源中替换 `tls` 部分，保留原有账号和密码或 MongoDB URI。服务端也要配置为**要求并验证客户端证书**。仅在客户端填入证书，无法保证服务端会要求出示证书。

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

- `caFile` 指向验证服务器的 CA，使用默认信任库时可省略。MySQL 和 MariaDB 的 `host` 必须是证书匹配的 DNS 名称。
- `certFile` 和 `keyRef` 必须成对设置。证书文件按客户端叶证书、中间证书的顺序保存 PEM。私钥为 PEM，未加密时删掉 `passphraseRef`。私钥与解密口令只接受 `env:变量名` 或 `file:/绝对路径` 引用。Unix 私钥和口令文件须由当前用户持有，权限为 `0600` 或更严。使用环境变量时，请在启动 MCP 的进程中提供变量，私钥变量保存完整的多行 PEM。
- Oracle 使用直连 TCPS。单向认证通过 `NODE_EXTRA_CA_CERTS` 加载私有 CA，省略 `caFile`。双向认证必须提供验证服务端的 `caFile`，`certFile` 只放客户端叶证书和必要的中间证书。两端可使用不同 CA。如果 `caFile` 中有与客户端链末端签发者同名的证书，至少一张必须能验证该签名。详见 [Oracle 证书配置](docs/CONFIGURATION.md#oracle-双向-tls)。其他七种网络数据库也可经 [SSH 通道](docs/SSH.md) 使用 mTLS。

执行 `--check` 可离线检查 CA 包中的每张证书、客户端证书链的签发顺序和签名，以及私钥解密和配对。公开证书文件中不能包含私钥。MySQL、MariaDB、PostgreSQL、ClickHouse、Redis、MongoDB 和 Elasticsearch 分开处理两端的信任关系，客户端证书可以由另一家 CA 签发。实际信任关系仍需连接数据库验证。

正常启动、列出和选择数据源都不会读取数据库客户端私钥。首次获准使用该源时才加载。证书和私钥文件支持[热更新](#数据源热更新)。建议在要求客户端证书的测试库上执行一次只读查询，再移除客户端凭据确认服务端拒绝。详见[真库验证记录](docs/VALIDATION.md)。

## 数据源

### SQLite、MariaDB 和 Elasticsearch

下例是三个只读连接。替换文件路径、主机和账号后，为运行 MCP 的进程设置所引用的环境变量。可单独保留需要的数据源。

```json
{
  "version": 4,
  "instance": { "name": "reports", "environment": "production" },
  "sources": [
    {
      "id": "local", "engine": "sqlite", "filename": "/absolute/path/orders.sqlite",
      "access": { "tables": ["orders"], "columns": { "orders": ["id", "status"] } }
    },
    {
      "id": "billing", "engine": "mariadb", "host": "sql.example.com",
      "database": "billing", "databaseScope": "default", "username": "report_reader",
      "passwordRef": "env:DB_MCP_MARIA_PASSWORD", "tls": { "mode": "verify_identity" },
      "access": { "tables": ["invoices"] }
    },
    {
      "id": "logs", "engine": "elasticsearch", "host": "search.example.com",
      "username": "log_reader", "passwordRef": "env:DB_MCP_ES_PASSWORD",
      "tls": { "mode": "verify_identity" },
      "access": { "indices": ["orders-log"], "fields": { "orders-log": ["@timestamp", "message", "status"] } }
    }
  ]
}
```

- **SQLite** 需要 Node.js 22.16+、23.11+ 或 24 及以上版本。只打开已有普通文件，固定库名为 `main`。使用 `list_tables`、`describe_table` 和 `select_rows`。SQLite 没有原生表列注释，工具省略注释。BLOB 返回 `{ "base64": "..." }`，超出安全整数范围的值返回字符串。
- **MariaDB** 默认端口为 3306。复用 MySQL 的多库配置、共用 SQL 工具和原有 `mysql_*` 工具。原生查询需额外配置独立只读源，启用 `access.rawSql`。
- **Elasticsearch** 默认端口为 9200，使用启用身份验证的 HTTP(S) 接口。账号需要目标索引的 `read` 和 `view_index_metadata`。先调用 `list_indexes`，再用 `es_describe_index` 查看字段。搜索结果受索引刷新时间影响，写入后可用 `es_get_document` 按 ID 实时读取。

使用 `es_search` 搜索订单日志。可选 `range` 指定日期或数值区间。可向 `es_count` 传相同的过滤和匹配条件统计数量，或向 `es_aggregate` 增加 `field` 按可聚合字段分桶。

```json
{ "sourceId": "logs", "index": "orders-log", "filter": { "status": "paid" }, "match": { "field": "message", "text": "order" }, "limit": 10 }
```

### 同一连接访问多个库

每个数据源只填一份连接参数。工具调用省略 `database` 时使用配置的默认库。MySQL、MariaDB、Redis、MongoDB 默认开放账号可读的库。下面的黑名单可排除指定库的读写。

```json
{
  "excludeDatabases": ["internal", "audit"]
}
```

MySQL、MariaDB 和 MongoDB 的 `list_databases` 返回连接账号可见且未被排除的库。MySQL 库名可包含连字符，例如 `reporting-archive`。Redis 会验证账号可选择的逻辑库编号，范围为 0–15。可用 `"databases": [1, 2]` 限制额外开放的编号，`excludeDatabases` 也填数字。Redis 的默认库仍由 `database` 指定。

黑名单可省略。被排除的库会从 `list_databases` 隐藏，指定该库读写也会返回 `SCOPE_DENIED`。默认库不能加入黑名单。启用多库的源继续使用一个 `sourceId`，读写工具可传 `database` 选择目标库。每个库仍受原账号权限和此源配置的表、集合、字段或 key 前缀限制。分页和 Redis 分段续读须沿用目标库。MongoDB 连接串使用默认库路径和原账号认证库。

填 `databaseScope: "default"` 可锁定默认库。配置文件要求使用 `version: 4`。[旧配置迁移步骤](docs/CONFIGURATION.md#从-v2-或-v3-配置迁移)

### 读取范围

`access.readScope` 支持 `database` 与 `allowlist`。未指定它且没有任何范围属性时，默认为 `database`；存在 `tables` / `columns`、`collections` / `fields`、`indices` / `fields` 或 `keyPrefixes` 范围属性时，继续推断为 `allowlist`，空名单也必须通过名单校验，不会意外放宽。显式 `database` 与非空读取名单互斥。写入也受已配置的读取名单约束。

`access.readScope: "database"` 允许在所选库中执行已启用的读取工具，仍受账号原生权限、查询和字节预算约束。MySQL/MongoDB 可读该库内可见的表、集合与字段。Redis 可直接读取已知 key，扫描需要单独开启。

MySQL 和 MariaDB 名单模式可配置 `"access": {"tables":["v_report_safe"],"columns":{"v_report_safe":["id","name"]}}`。省略 `columns` 会授权该表的全部列。两者在 `tls.mode: verify_identity` 下要求使用匹配证书的数据库 DNS 主机名。

Redis source 示例（放入 `sources` 数组）：

```json
{
  "id": "cache", "engine": "redis", "host": "redis.internal.example", "port": 6379,
  "username": "mcp_reader", "passwordRef": "env:DB_MCP_REDIS_PASSWORD", "database": 0,
  "tls": { "mode": "verify_identity", "caFile": "/absolute/path/ca.pem" },
  "access": { "readScope": "allowlist", "keyPrefixes": ["reports:"], "allowKeyspaceScan": false }
}
```

MongoDB source 示例：

```json
{
  "id": "documents", "engine": "mongodb", "database": "reporting",
  "connectionStringRef": "env:DB_MCP_MONGO_URI",
  "tls": { "mode": "verify_identity", "caFile": "/absolute/path/ca.pem" },
  "access": { "readScope": "allowlist", "collections": ["reports"], "fields": { "reports": ["_id", "name"] } }
}
```

Redis 只读 source 的 `username` 省略时为 `default`，也可填写已有专用 ACL 用户。写 source 须专用非 `default` 用户及完整写授权。`database` 是默认库编号。多库模式可显式选择已开放的编号。扫描默认关闭。

MongoDB 秘密 URI 必须包含非空用户名/密码及匹配 `database` 的路径。首版仅支持单主机固定连接，不支持 SRV、自动拓扑发现/故障转移；URI 只允许 `authSource`、`replicaSet`、`directConnection=true`，不允许 URI 改写 TLS/重试/池配置。TLS 开关由配置决定。名单模式下每个集合必须显式声明字段；允许父对象字段意味着也允许其子字段。需要更强字段边界时使用脱敏视图。

Codex、Claude 等客户端启动 MCP、发现工具、调用 `list_sources`、`server_runtime_status` 或 `select_source` 时，均不会新建数据库连接或 SSH 通道。首次获准执行 `ping`、查询目标库的元数据、读取数据或预览写入时，只有目标源从 `disconnected` 进入 `connecting`，探测成功后显示 `ready`。已建立的连接可复用。SSH 临时断线显示 `reconnecting`，后续请求在退避时间后触发重连。首次建连失败只影响该源。旧配置的 `required` 仍可读取，启动行为统一为按需连接。

## 连接检查与空闲释放

九种驱动共用 `ping`，只接受 `sourceId`，沿用选源、工具白名单、连接额度和超时限制。设置了 `access.allowedTools` 时，需在该源的列表中加入 `"ping"`。首次连接、空闲后重连和复用连接的探测都受实例和单源 `maxConcurrent` 限制。发起建连的 `ping` 直接使用建连探测结果，复用连接时会再次访问数据库。成功只表示当前连接可用，不保证表权限或写入权限。

同一数据源的并发请求共用一次建连。每个请求独立排队、计时和取消。首次 `ping` 与空闲后重连时，执行排队和拨号前的权限复查计入 `queryTimeoutMs`。实际建连单独使用 `connectTimeoutMs`。等待其他请求建连时，已消耗的排队时间会保留，建连期间暂停排队计时。

SQLite 以只读方式探测文件。空闲释放或连接额度不足时回收连接，都会保留首次成功连接的文件身份。同一路径换成另一个文件时，探测或读取返回 `SCHEMA_CHANGED`，并通过 `details.reason` 标明 `sqlite_file_changed`。放回原文件即可重试。若要切换文件，请修改该源的 `filename`，或在确认更换后重启 MCP 并重新发起请求。

`ping` 遵守连接失败后的重试规则。临时故障需等退避期结束再试。首次连接因认证、证书等错误停在 `unavailable` 时，更新该源配置或替换其凭据文件后再试。若只在数据库端修复，请重启对应的 MCP 进程。

**默认空闲 10 分钟后自动释放该源的数据库连接、SSH 隧道和连接额度。** 状态回到 `disconnected`，下次获准访问时按需重连。空闲期间即使没有新请求，计时器也会运行。

| 配置路径 | 示例 | 作用 |
| --- | --- | --- |
| `instance.budgets.idleTimeoutMs` | `600000` | 实例默认值，单位毫秒 |
| `sources[].budgets.idleTimeoutMs` | `120000` | 仅这个源空闲 2 分钟后释放，省略则继承实例值 |

两处都接受 `0` 到 `2147483647` 的整数。设为 `0` 关闭定时释放，连接额度不足时仍可回收空闲源。正在执行或清理的请求、有效写入预览和仍在处理的提交会保留连接。最后一项结束或预览过期后才开始计时。调用 `ping` 会重新计时，查看状态、列源或选源不会。

## 数据源热更新

在同一个 `config.json` 的 `sources` 中按 `id` 新增、修改或删除数据源。建议先校验临时配置，再原子替换文件。保存后调用 `list_sources` 即可触发检查，`tools/list` 和其他工具请求也会检查。服务只关闭变更源的旧连接和 SSH 通道，下一次获准使用时才重新连接。未变源保留连接、选源状态和有效的写入预览。允许用 `"sources": []` 移除最后一个源。

| 变更 | 生效方式 |
| --- | --- |
| 实例或单源 `idleTimeoutMs` | 按已空闲时长重算，已超时的空闲源立即释放。只改这个值会保留选源、`list_sources` 和查询工具的分页游标，以及有效写入预览。 |
| 地址、库名、账号、密码、TLS、SSH、表列或工具白名单、其他单源预算 | 更新对应数据源。多源会话需重新确认变更源，旧分页游标失效。 |
| `file:` 引用、`tls.caFile`、`tls.certFile` | 已使用的源会检查文件变更，同路径替换也会生效。共用该文件的源一起更新。新凭据无效时，该源报错，修正后重新调用即可。 |
| 读写权限和审批模式 | stdio 支持开发和测试环境的可写源。首次启用写入须同时配置 `instance.journal`。移除最后一个写源后恢复只读，可保留日志配置。共享 HTTP 始终只读。 |
| 进程外修改的环境变量、`NODE_EXTRA_CA_CERTS`、HTTP 令牌、实例名、环境、其他全局预算或已打开的日志配置 | 重启对应的 `db-mcp` 进程。修改源中的 `env:NAME` 引用可直接生效，变量需在进程中已存在。 |

**撤权与未完成的操作。** 替换或删除数据源时，其旧预览失效，旧选源或审批结果不能用于新配置。已发出的写入不会重放。结果不确定时记录 `unknown_outcome` 并阻止该源继续写入，删除后重新添加同一 ID 也不能清除这个状态。首个写源激活后，进程会持有日志锁直到退出。详见[写入恢复说明](docs/WRITES.md)。

通过 `list_sources` 或 `server_runtime_status` 查看 `configReloadError`。若配置无效、变更需要重启或写入日志无法打开，上一份有效配置继续生效，**不要假定撤权已成功**。核对目标源的 `enabledTools` 和 `writeActions`。工具清单或可写源选项变化时，服务发送 `notifications/tools/list_changed`，忽略通知的客户端需手动刷新工具。

## 本机多会话共享

同一用户的多个 Codex 会话可连接一个本机只读 Streamable HTTP 服务，共用按需连接、空闲回收和配置热加载。每个服务进程默认合计最多 8 条数据库连接。见 [共享服务接入](docs/CONFIGURATION.md#多会话共享本机只读服务)。

## 工具契约

MySQL、MariaDB、SQLite、PostgreSQL、Oracle 和 ClickHouse 共用以下只读工具。连接示例、覆盖范围和数据库原生权限见[关系型数据源配置](docs/CONFIGURATION.md#关系型数据源)。

| 工具 | 用途 |
| --- | --- |
| `list_tables`、`describe_table` | 分页列出名称符合结构化工具规则的表和视图，查看授权列。给 `describe_table` 传 `include: ["table_comment", "indexes", "foreign_keys"]` 同时读取表注释、列结构、索引和外键，结果按 `kind` 区分 |
| `list_indexes`、`list_foreign_keys` | SQL 源按 `table` 查索引，MongoDB 按 `collection` 查索引。Elasticsearch 省略这两个参数，列出授权索引。MySQL、MariaDB、SQLite、PostgreSQL、Oracle 可查完整外键，ClickHouse 可查主键与数据跳过索引 |
| `select_rows` | 使用可选列、等值过滤、排序和行数限制读取授权表 |
| `list_schemas` | 发现 PostgreSQL、Oracle、ClickHouse 源开放的命名空间 |


| 工具 | 范围 |
| --- | --- |
| `list_sources` / `server_runtime_status` | 数据源的可用状态、启用工具、读取范围和行数上限 / 实例级并发队列 |
| `select_source` | 展示所有配置的数据源，等待用户选择当前会话要用的源 |
| `ping` | 对指定数据源做一次真实的只读连通性检查，详见[连接检查与空闲释放](#连接检查与空闲释放) |
| `list_databases` | 分页列出已启用多库读取的源可选择的数据库 |
| `mysql_list_tables` | 分页列出所选库的表和视图名称，名单模式限于允许范围 |
| `mysql_select` | 读取所选库的授权表和字段，支持参数化等值或 NULL 过滤以及字段排序。JSON 列返回数据库 JSON 文本以保留精度 |
| `mysql_select_raw_sql` | 六种 SQL 数据库共用，执行单条受限 `SELECT` 并逐次确认 SQL 和绑定值。MySQL、MariaDB 和 SQLite 用 `?`、PostgreSQL 用 `$1`、Oracle 用 `:1`、ClickHouse 用 `{p1:String}` 等类型参数 |
| `mysql_describe_table` | 分页读取所选库内的列名、类型和可空性，名单模式限于允许的表和字段 |
| `mysql_list_indexes` | 分页读取授权表的索引名、列顺序、唯一性、索引类型和估算基数 |
| `mysql_explain` | MySQL、MariaDB、SQLite、PostgreSQL 共用，查看授权基表上结构化查询的预估执行计划 |
| `redis_get` / `redis_get_range` | 有界 GETRANGE 字节片段，base64 编码；不是无界 GET |
| `redis_type` / `redis_memory_usage` | 精确授权 key，内存估算固定 SAMPLES 5 |
| `redis_keys` | 分页扫描 key。默认禁止扫描，启用后名单模式用配置字面量前缀，全库模式用空 prefix |
| `mongodb_find` / `mongodb_find_one` | 读取所选库，名单模式强制字段投影，支持等值标量或 `$oid` 和字段排序 |
| `mongodb_list_collections` | 分页列出所选库的集合名称，名单模式限于已配置的集合 |
| `es_describe_index` | 分页查看普通索引的基本设置、映射字段和类型 |
| `es_search` / `es_get_document` | 按条件搜索或按 ID 实时读取，返回授权字段和版本信息 |
| `es_count` / `es_aggregate` | 按相同条件统计数量或执行 terms 分桶 |
| `es_cluster_health` | 查看集群健康摘要，需要全库范围及集群监控权限 |
| `mysql_prepare_write` | MySQL、MariaDB 和 SQLite 的单行写入预览，使用完整主键和整数版本 |
| `mongodb_prepare_write` / `redis_prepare_write` / `es_prepare_write` | 预览单个 MongoDB 文档、Redis 字符串或 Elasticsearch 文档的变更 |
| `commit_write` / `operation_status` | 执行绑定操作 ID 一次 / 查询持久状态；未知不自动重放，预览不是人工审批 |

每个 source 可配置 `access.allowedTools` 进一步收窄 engine 工具/写流程，不能将只读 source 升为可写；同一工具对不同 source 的权限不同。允许 `*_prepare_write` 表示在完整写授权下允许该受控写流程及其 commit/status，不是「只预览禁止提交」；全局 `commit_write`/`operation_status` 不作为 source 白名单项。Redis ACL 的 key pattern **不隔离 SCAN 返回的 key 名称**，应用过滤是补充，不是数据库侧租户隔离。`SCAN COUNT` 不是严格回复大小上限，共享生产数据库默认关闭扫描。

目标不明确时，先用 `list_sources` 在对话中列出各个数据源，再调用 `select_source`。表单按行显示 ID、引擎、默认库、状态和用途。多源会话首次访问数据库或切换源时，需要在支持 MCP 表单的客户端确认。表单没有成功返回选择时，错误消息会列出候选 ID；列表较长时可通过 `list_sources` 分页查看。用户选了另一个源时，原请求停止，可从 `list_sources.selectedSourceId` 核对本会话已选的源。单源可直接传入 `sourceId`。

`list_sources` 的 `enabledTools`、`readScope` 和 `maxRows` 分别描述工具、读取范围和行数上限。可写数据源还会返回 `writeActions` 和 `approvalMode`。只读工具接受字符串 `sourceId`，调用时校验数据源及其权限。`status` 反映当前连接状态。若列表返回 `nextCursor`，传回 `cursor` 获取下一页。仅启用了 `redis_keys` 的 source 返回 `scanPrefixes`。白名单扫描须传其中一个前缀，全库扫描可省略 `prefix` 或传空字符串。

`mysql_select` 参数：

```json
{ "sourceId": "reports", "table": "v_report_safe", "columns": ["id", "name"], "where": { "id": 1 }, "limit": 10 }
```

`mysql_explain` 接受同样的查询参数，`limit` 对应被分析查询的行数上限。PostgreSQL 可另传 `schema`，通过 `EXPLAIN (FORMAT JSON)` 返回计划节点类型 `type` 和估算行数 `rows`。MySQL 开放全部列时还返回候选索引、选中索引和优化器备注。配置列名单后，MySQL 计划隐藏索引和分区细节，`mysql_list_indexes` 只显示所有索引列均已授权的索引。两项工具都遵循 `access.allowedTools`。

例如，要确认 MySQL 对 `orders.id` 的等值查询是否使用主键，可向 `mysql_explain` 传入以下参数。MySQL 的计划来自 `EXPLAIN FORMAT=TRADITIONAL`。[MySQL EXPLAIN 手册](https://dev.mysql.com/doc/refman/8.4/en/explain.html)

```json
{ "sourceId": "reports", "table": "orders", "columns": ["id"], "where": { "id": 1 }, "limit": 1 }
```

`mysql_select_raw_sql` 可在 MySQL 中先关联和汇总，再返回结果。`database` 指定未限定库名的表从哪个库读取，省略时使用默认库。启用多库后可用 `库名.表名` 关联账号有权读取、且未列入 `excludeDatabases` 的库。`params` 按顺序绑定 SQL 中的 `?`，结果列同名时用 `AS` 区分。 [启用与授权说明](docs/CONFIGURATION.md#mysql-原生只读查询)

```json
{
  "sourceId": "reports-sql",
  "database": "reporting",
  "sql": "SELECT c.name AS customer, COUNT(*) AS order_count FROM orders AS o JOIN crm.customers AS c ON c.id = o.customer_id WHERE o.created_at >= ? GROUP BY c.id, c.name ORDER BY order_count DESC",
  "params": ["2026-01-01"],
  "limit": 50
}
```

工具验证整条 SQL，只接受单层 `SELECT`。支持 `JOIN`、`WHERE`、`GROUP BY`、`HAVING`、`ORDER BY`、`LIMIT` 和常见聚合函数 `COUNT`、`SUM`、`AVG`、`MIN`、`MAX`。`UPDATE`、`INSERT`、`DELETE`、多语句、注释、优化器提示、未知函数、锁定读和 `INTO` 会在执行前被拒绝。查询在 MySQL 只读事务中执行，受时间和响应字节预算约束。行数预算默认最多返回 200 行，按聚合结果计数。

执行上述 MySQL 查询前，MCP 客户端会收到独立确认表单。核对 `sourceId`、目标库和完整 SQL 预览，勾选同意并提交。预览会将参数值显示在 SQL 的对应位置，并包含生效的 `LIMIT`。确认后，MySQL 仍通过 `?` 占位符绑定参数执行查询。表单无法显示、取消、拒绝或 60 秒内未提交同意时，本次查询不会执行。重试需要重新确认。逐次确认独立于多源切换，只适用于 `mysql_select_raw_sql`。

`mongodb_find` 参数：

```json
{ "sourceId": "documents", "collection": "reports", "filter": { "_id": { "$oid": "507f1f77bcf86cd799439011" } }, "fields": ["name"], "limit": 10 }
```

数据读取工具在 MCP text content 中返回 `rows` 和 `truncated`。触及行数或字节预算时，响应还会给出 `reason`。多行、非分页查询到达行数上限时保守标记截断。`mongodb_find_one` 和 Redis 单结果工具成功返回一条记录时无需继续读取其他行，字节超限仍会标记截断。全局状态及写入工具使用各自的返回结构。

共用元数据工具、旧 MySQL 元数据工具、`es_describe_index`、`mongodb_list_collections` 和 `redis_keys` 接受可选的 `limit` 和 `cursor`。第一页省略 `cursor`，续页将返回的 `nextCursor` 原样传回同一工具，沿用相同的数据源、库、schema、表、集合或 Redis 前缀。`describe_table` 还须沿用相同的 `include` 选项。没有 `nextCursor` 时即已读完。Redis 触及 `maxScanPages` 时返回 `reason: "scan_pages"` 和续页游标，这一页的 `rows` 可以为空。

游标只在当前服务进程内有效。每次续页受原有权限和时间、数量及字节预算约束。MySQL 使用稳定排序，MongoDB 原生列表按服务器枚举顺序续页，Redis 使用原生 SCAN 位置。并发增删或索引、目录和键空间变化可能导致跨页重复或遗漏。MongoDB 原生列表的深页需要重新流式跳过先前位置，仍受请求时间预算约束。

`redis_keys` 返回的 `key` 可原样传给精确读取工具。UTF-8 key 返回字符串，非 UTF-8 key 返回 `{ "base64": "..." }`，按原始字节去重和匹配白名单前缀。只读工具支持最多 4096 字节的 key，并受请求和响应预算限制。扫描遇到超过 key 长度或无法在请求预算内表达的匹配项时返回 `BUDGET_EXCEEDED`。

`redis_get` 和 `redis_get_range` 继续返回 Base64 片段及 `bytes`、`offset`、`complete`。`complete` 表示从偏移 0 返回了整值。若 `hasMore: true`，将 `nextOffset` 传给同一个 key 的 `redis_get_range`。读到末尾时返回 `hasMore: false`，尾片的 `complete` 在非零偏移仍为 false。空值和缺失 key 都可能返回空片段，分段读取不提供并发修改下的快照。

`maxItemBytes` 按单条记录的 JSON 编码计量，`maxResponseBytes` 按序列化后的 MCP 工具结果计量，包含 UTF-8 字节、text content 转义和截断元数据。Redis 字符串查询遇到其他 key 类型时返回 `REDIS_WRONG_TYPE`，可用 `redis_type` 查询实际类型。Redis 命令长时间无响应时会关闭共享读连接。SSH source 会转入 `reconnecting`，直连 Redis 会标为 `unavailable`。

MySQL 的 JSON 列和 Oracle `select_rows` 的原生 JSON 列以文本返回，保留高精度小数、大整数和 JSON 类型。JSON `null` 返回字符串 `"null"`，SQL NULL 返回 `null`。需要精确数值的调用方请使用无损 JSON 解析器。文本编码后的字节同样计入预算。

SQL 数据源、Elasticsearch 和 MongoDB 的等值过滤及写入键和值会拒绝超出 JavaScript 安全整数范围的 JSON 数值。工具返回 `INVALID_ARGUMENT`，`details.reason` 为 `UNSAFE_INTEGER`，并标明所属参数，例如 `$.where.*`。

工具错误继续使用 `isError: true` 和包含 `code`、`message`、`requestId` 的文本 JSON。已识别的场景可能附带脱敏的 `details.reason` 和 `details.path`。只读工具还可返回 `details.nextAction`，例如 `invalid_cursor` 提示重读同一列表的首页，`queue_full` 提示稍后再读。诊断不回显原始数据库错误或输入值。

## 开发/测试受控写入

使用独立实例、账号和真实隔离数据库，按 [config.write.example.json](examples/config.write.example.json) 及 [写入指南](docs/WRITES.md) 配置。写入只在开发或测试环境开放。

管理员须提前建立仓库之外的 journal 目录：当前 UID 所有、真实目录、权限 0700 或更严，整个路径受可信运维控制且支持可靠 rename/fsync。不要使用未经验证的共享/NFS 文件系统；`--check` 不会建立或验证该目录。

- MySQL 和 MariaDB 要求 InnoDB、完整主键、整数版本及管理员部署的 [metadata guard](docs/mysql-write-guard.sql)。SQLite 对已有文件中的普通表按完整主键和整数版本写入。
- Elasticsearch 只写已有普通索引中的单个文档。新增使用指定 ID，更新和删除时，用读取到的 `_seq_no` 和 `_primary_term` 分别填写 `ifSeqNo` 和 `ifPrimaryTerm`。有字段名单时禁止整文档删除。
- MongoDB：固定副本集主节点、`_id`、版本和事务；Redis 7+：精确字符串 key、预期值/TTL 条件及固定原子脚本。无任意 SQL/脚本、DDL、批量或 upsert。
- 调用对应 `*_prepare_write` 获取默认 60 秒有效的服务端 `operationId`；预览不修改业务数据，不是人工审批或备份。
- 每次预览会持久登记一个新操作，相同参数也产生新 ID 并占用 journal 容量；因此预览标注为非只读、非幂等、非破坏性工具。
- `commit_write` 接收绑定的 `sourceId` 和 `operationId`。要求批准时，客户端先展示具体变更并等待确认。重复提交同一 ID 共用确认和执行结果。检查返回 `state` / `effect` / `journalDegraded`。
- 超时/确认丢失可能是 `unknown_outcome`，不代表没执行。先查 `operation_status`，不要换 ID 重试、自动补偿或删除记录；存在未知结果的 source 会阻断新写入。
- journal 不健康时关闭尚未发送的写入；已确认成功而最终记录失败时仍报告真实成功并标记降级。journal 容量、私有目录权限、崩溃锁、凭证轮换和管理员恢复步骤见写入指南。

不承诺通用自动回滚、跨库事务、跨实例去重或 exactly once。生产写入、独立于 MCP 客户端的审批、Keychain、短期云凭证不在当前支持范围。

## 预算与运行边界

单源 `budgets` 的 `idleTimeoutMs` 默认继承实例设置。其他默认值为 maxRows 200、maxResponseBytes 65536、maxItemBytes 16384、maxRequestBytes 32768、maxConcurrent 2、maxQueued 20、maxConnections 2、connectTimeoutMs 10000、queueTimeoutMs 2000、queryTimeoutMs 5000、maxScanPages 50。

每个进程的 `instance.budgets.maxConnections` 默认 8，可配置。数据源的数量受配置文件大小约束，旧字段 `maxSources` 无需再设置。建连时按数据源预留上限，SQL 数据源和 Elasticsearch 按连接数计，MongoDB 加上单主机的 2 条监控连接，Redis 单库只读预留 1 条，多库或写入另计专用会话。额度不足时优先回收最久未使用的空闲源，等关闭完成后再建连。等待同一源的旧连接关闭和排队获取连接额度共用一次 `queueTimeoutMs`。查询并发由 `maxConcurrent` 独立控制，实例默认 4。

队列等待也计入查询总期限；取消等待任务不会随后执行，运行任务清理完成前仍占应用额度。驱动取消不保证服务器立即停算。读取路径中，MySQL 使用 read-only transaction、流式 prepared execute 和服务器 MAX_EXECUTION_TIME；MongoDB batchSize 1/maxTimeMS/cursor cleanup/禁用 retryReads/retryWrites；Redis 禁用离线队列和自动重连，并限制内部队列。受控写入使用前述独立事务/原子操作，不在只读事务内执行 DML。

实例与 source 的执行额度同时取得；等待 source 的请求不会预占实例执行额度，其他有额度的 source 可以继续运行。一个等待请求同时计入实例与 source 的 queued 数量，任一队列满均拒绝新增等待；queueTimeoutMs 覆盖这一次联合等待。

预算是响应和获取控制，**不是任意大行/文档/Redis SCAN 回复的硬 RSS 上限**。驱动可能先解码单项；只暴露经审查的小字段/视图，结合容器内存、数据库侧超时及资源限额。stdio 在 JSON 解析前逐条限制消息大小，未完成消息使用固定上限缓冲区；多条合法消息合并到达不会因合计大小被拒绝。stdout backlog 达到 2 MiB 关闭传输；stderr 背压或接收端关闭时会丢弃审计记录，不因日志管道断开终止正常 MCP，不能作为无损审计系统。持久写 journal 不依赖 stderr。

## 从 1.x 迁移

1. 管理员创建独立原生只读账号，审查并缩小表/集合/key 授权；历史凭证若曾进入仓库/对话须轮换。
2. 按配置参考填写目标、范围和专用账号凭据。可以填进私有配置文件，或使用环境变量和文件引用。
3. 更新客户端启动参数和工具调用，传入必填的 `sourceId`。MySQL 常规读取使用 `mysql_select`，需要关联或聚合时可按文档启用 `mysql_select_raw_sql`。MongoDB 改用等值过滤，Redis GET 改用片段契约。
4. 删除对 `*_connect`、`*_disconnect`、`mysql_query`、旧写入工具、`set_security_mode`、无界 HGETALL/排行/聚合的依赖；没有兼容别名。开发/测试确需写入时，单独部署上述受控写 profile，不复用旧动态写接口。
5. 执行配置检查，再在测试库验证权限/TLS/响应契约，最后由管理员部署；失败时停止服务，不能回退恢复不安全默认值。

旧 `DB_MCP_CONFIG_PATH`、`DB_MCP_SECURITY_MODE`、MYSQL/REDIS/MONGODB 连接环境变量及旧预算环境变量不再改变配置。1.x 模块与其专属测试已隔离到 `legacy/`，不被新入口加载，也不打包为发布模块；现役并发和超时工具及测试仍在 `src/`。`config.json.example` 已被新模板替换，旧本地配置不自动迁移或读取。

## 配置诊断与编辑器提示

`npm run build` 自动生成 `dist/config/config.schema.json`，供编辑器补全并随 npm 包发布。日常只编辑 `config.json`。其中的 `$schema` 可省略，复制到其他目录后也可改成 Schema 的绝对路径。需要查看 Schema 时运行 `node dist/index.js --print-config-schema`。

`--check` 成功后列出每个数据源启用的工具。失败时输出脱敏字段路径和稳定原因码，例如 `sources[0].ssh`。权限、预算及跨字段条件以运行时校验为准。

密码只支持单行。向导启用终端 bracketed paste 模式，在完整粘贴结束前保持隐藏，带换行的粘贴会取消；请使用支持该模式的终端，不粘贴多行秘密。

MongoDB 的 `find/find_one` 返回 canonical Extended JSON：ObjectId 为 `{"$oid":"..."}`，整数保留 BSON 类型标记，非有限数、正则、二进制 subtype 等不会静默丢失。旧版 BSON Undefined 为 `{"$undefined":true}`。读取到超出 JavaScript Date 范围的 BSON 日期时返回 `BSON_DATE_OUT_OF_RANGE`。调用方应按 Extended JSON 解码。等值过滤支持标量或 `{"$oid":"..."}`。MySQL JSON 列按上述文本契约返回；Redis 使用有界 base64 片段。

MongoDB source 可设置 `"requireIndexedReads": true`（默认关闭），读取前检查同一授权查询的 winning plan；集合扫描或无法确认的计划返回 `QUERY_REQUIRES_INDEX`。预检不会扩大字段/集合权限，也不返回内部执行计划；它不能锁住预检后的索引或计划变化。开启前先在目标版本和只读账号上验证所需索引与权限。

## 开发与验证

CI 在构建后用 `npm run schema:check` 核对生成的 Schema 与配置定义。证书测试使用本机 `openssl` 生成临时证书。Oracle TCPS 测试还需要指定 `DB_MCP_ORAPKI`，或安装 Java 并指定 `DB_MCP_ORACLE_PKI_JAR`。

```bash
npm test
# 单独查看现役或历史回归：npm run test:current / npm run test:legacy
npm run schema:check
npm run test:integration
npm audit --omit=dev --registry=https://registry.npmjs.org
npm pack --dry-run --ignore-scripts
npm run verify:artifact
```

普通测试包括单测、真实 MCP 子进程和支持版本上的 SQLite 文件测试。`npm run test:integration` 覆盖 SQLite 及隔离的 MySQL、MariaDB、PostgreSQL、ClickHouse、Redis、MongoDB、Elasticsearch 容器。Oracle 的镜像和独立验收命令见[验证记录](docs/VALIDATION.md)。这些测试使用随机 loopback 端口、独立账号、临时测试 CA 与证书；测试最后只清理本次容器及其匿名卷/临时文件，保留镜像缓存，不连接现有数据库。权限对照包含「同一数据库账号原生 CRUD 成功，但显式/缺省只读 MCP 拒写且数据不变」。

最新测试环境、通过数量、实际产物与未覆盖项目统一维护在 [验证记录](docs/VALIDATION.md)。`--check` 是离线校验，不能代替真实 SSH/VPN、数据库 TLS/权限、客户端或远程 CI 验收。

## 支持与许可

[支持项目](docs/SPONSOR.md) · MIT · 欢迎 Issue / Pull Request。
