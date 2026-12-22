<h1 align="center">db-mcp</h1>

<p align="center">
  <strong>用自然语言查数据、看表结构、分析索引</strong><br>
  通过 MCP 将 Codex、Claude Code、Cursor 接入 9 种数据库。默认只读，按需连接。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@wannanbigpig/db-mcp/v/4.7.0"><img alt="npm 4.7.0" src="https://img.shields.io/badge/npm-4.7.0-CB3837?style=flat-square"></a>
  <a href="https://nodejs.org/"><img alt="Node.js 22+" src="https://img.shields.io/badge/node-%3E%3D22-417E38?style=flat-square"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-1F6F8B?style=flat-square"></a>
</p>

<p align="center">
  <a href="README.en.md">English</a> ·
  <a href="#支持的数据库">数据库</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#功能特性">特性</a> ·
  <a href="docs/CONFIGURATION.md">配置</a> ·
  <a href="docs/TOOLS.md">工具</a>
</p>

> 帮我看看 `orders` 表有哪些字段和索引，再按下单时间倒序列出最近 5 笔订单，只显示订单号和金额。

## 支持的数据库

**支持九种数据库，默认只读。** 点击数据库名称查看配置示例。

| 数据库 | 原生只读 | 单笔写入 | 批量写入 | `engine` | 默认端口 |
| --- | --- | --- | :---: | --- | --- |
| [MySQL](docs/CONFIGURATION.md#mysql) | SELECT | 增删改 | ✅ 1–100 项 | `mysql` | 3306 |
| [MariaDB](docs/CONFIGURATION.md#mariadb) | SELECT | 增删改 | ✅ 1–100 项 | `mariadb` | 3306 |
| [PostgreSQL](docs/CONFIGURATION.md#postgresql) | SELECT | 增删改 | ✅ 1–100 项 | `postgres` | 5432 |
| [Oracle](docs/CONFIGURATION.md#oracle) | SELECT | 增删改 | ✅ 1–100 项 | `oracle` | 1521 |
| [ClickHouse](docs/CONFIGURATION.md#clickhouse) | SELECT | 仅新增 | ✅ 仅新增 | `clickhouse` | 8123 |
| [SQLite](docs/CONFIGURATION.md#sqlite) | SELECT | 增删改 | ✅ 1–100 项 | `sqlite` | 本地文件 |
| [Redis](docs/CONFIGURATION.md#redis) | 单键命令 | 新增、替换、删除 | ✅ 1–100 项 | `redis` | 6379 |
| [MongoDB](docs/CONFIGURATION.md#mongodb) | MQL | 增删改 | ✅ 1–100 项 | `mongodb` | 由 URI 指定 |
| [Elasticsearch](docs/CONFIGURATION.md#elasticsearch) | SQL&nbsp;/&nbsp;DSL | 增删改 | ✅ 1–100 项 | `elasticsearch` | 9200 |

- **连接**　八种网络数据库均支持 [TLS、双向 TLS](docs/CONFIGURATION.md#双向-tlsmtls) 和 [SSH 隧道](docs/SSH.md)。Oracle 可通过 SSH 使用 [TCPS](docs/SSH.md#oracle-tcps)。
- **写入**　生产和共享 HTTP 服务始终只读。开发或测试环境可在独立 stdio 实例中[授权增改删](docs/WRITES.md)，默认先预览再确认。
- **[批量写入](docs/TOOLS.md#批量写入)**　九种数据库均支持每批 **1–100 项**。单笔参数不变，批量时向同一预览工具传入 `items`，沿用已有写入权限。每项只操作一行、一个键或一个文档。更新和删除须逐项指定目标和并发条件。
- **批次中断**　每批按顺序执行，失败或撤权时停止。已成功的操作不会回滚。

## 快速开始

准备 Node.js 22+ 和 npm，SQLite 推荐 Node.js 24+。已有 v4 配置可直接从第 2 步开始。

### 1. 生成只读配置

在 macOS 或 Linux 终端运行向导，选择数据库，填写连接信息，指定可读取的范围。

```bash
npx --yes @wannanbigpig/db-mcp@4.7.0 --setup
```

向导会显示两个文件的绝对路径。`config.json` 存放数据源配置，`client.json` 提供启动参数。使用 Windows 或配置多个数据源时，请参照[手动配置](docs/CONFIGURATION.md#配置文件)。

<details>
<summary>遇到 <code>ETARGET</code>，找不到 4.7.0？</summary>

如果所用的 npm 镜像尚未同步，可为本次命令指定 npm 官方源。

```bash
npx --yes --registry=https://registry.npmjs.org @wannanbigpig/db-mcp@4.7.0 --setup
```

如果 AI 应用也使用该镜像，在第 2 步的 `args` 数组中把 `"--registry=https://registry.npmjs.org"` 加到 `"--yes"` 后面。无需修改全局 npm 配置。

</details>

### 2. 接入 AI 应用

**Codex**　将以下内容加入 `~/.codex/config.toml`，把最后一个参数换成上一步的 `config.json` 绝对路径。

```toml
[mcp_servers.db-mcp]
command = "npx"
args = ["--yes", "@wannanbigpig/db-mcp@4.7.0", "--config", "/absolute/path/db-mcp/config.json"]
```

**Claude Desktop、Cursor 等支持 `mcpServers` 的应用**　将 `client.json` 中的 `db-mcp` 条目合并到已有的 `mcpServers`，保留其他服务。也可以复制[完整 JSON 示例](docs/CONFIGURATION.md#接入客户端)。

### 3. 验证连接

重启应用或重新加载 MCP 服务，试试这条指令。

> 用 db-mcp 列出数据源。如果有多个，先让我选择。然后调用 `ping` 测试连接，告诉我可以使用哪些工具。

`list_sources` 只列出配置和状态。`ping` 会实际访问数据库，返回 `{"ok":true}` 表示连通。若已设置 `access.allowedTools`，记得加入 `ping`。再读取一条获授权的数据，验证读取权限。

## 功能特性

- **按需连接**　启动时不连接数据库或打开隧道。默认空闲 10 分钟后[释放连接和 SSH 隧道](docs/CONFIGURATION.md#空闲释放和连接额度)，下次访问时重连。
- **多源与权限**　一份配置管理多个数据源，可按源设置[读取范围和工具白名单](docs/CONFIGURATION.md#默认库切库和可读范围)。[热更新](docs/CONFIGURATION.md#热更新与撤权)数据源、权限、密码或证书文件时，其他源可继续使用。
- **共用查询工具**　六种 SQL 数据库通过 `list_tables` 找表、`describe_table` 查结构和注释、`list_indexes` 看索引、`select_rows` 查数据。保留[原有 MySQL 工具](docs/TOOLS.md#结构化查询与兼容工具)。
- **专用查询工具**　查看 [Redis 键类型、值片段和内存占用](docs/TOOLS.md#redis)，查询 [MongoDB 集合、文档和索引](docs/TOOLS.md#mongodb)，或在 [Elasticsearch](docs/TOOLS.md#elasticsearch) 中查看映射、搜索文档和计数。
- **原生只读查询**　六种 SQL 数据库共用 `mysql_select_raw_sql`。五种引擎支持通过 [`mysql_explain`](docs/TOOLS.md#原生-sql-预估计划) 查看原生查询的预估计划。数据查询默认返回最多 100 条。还支持[受限 Redis 命令、MongoDB 查询和 Elasticsearch SQL / DSL](docs/TOOLS.md#原生只读查询)。原生查询默认关闭。启用后，同一 MCP 会话内对同一数据源和库只需首次确认，跨库 SQL 另行确认。MySQL 的 [`EXPLAIN ANALYZE`](docs/TOOLS.md#mysql-实际执行计划) 会执行只读查询，每次都要用户单独确认。

### 常用场景

| 用途 | 如何使用 |
| --- | --- |
| 核对部分写入 | 用原 `operationId` 调用 `operation_status`。[核对已完成项和实际变更数](docs/WRITES.md#批量写入与中断恢复)。`unknown_outcome` 会阻止该源继续写入，切勿重提整批。 |
| 处理并发与超时 | 单笔和批量在每次发送前都复核时限，超时后停止发送。Redis 同键替换期间，冲突的删除或重建会返回 `VERSION_CONFLICT`。 |
| 使用 SQLite | 同一页的表结构、索引和外键共用一个子进程。批量写入逐项同步进度，默认时限仍为 5 秒。 |
| 升级与恢复 | 停服后[备份整个日志目录](docs/WRITES.md#journal-故障容量和恢复)。有初始化标记或写入明细却缺少 `operations.json` 时，服务拒绝打开日志。请恢复完整备份。 |
| 理解表关系 | [一次读取最多 32 张表](docs/TOOLS.md#批量查表与关系推断)的字段、注释、索引和外键。推断关系单独标注。 |
| 减少重复查表 | [按源设置元数据缓存过期时间](docs/CONFIGURATION.md#元数据缓存)。命中缓存仍检查 MCP 权限。仅在数据库端撤权时，缓存可能保留到过期。 |
| 查找可用 Schema | PostgreSQL 和 Oracle 可[实时发现可读 Schema](docs/CONFIGURATION.md#自动发现-schema)。开启后跳过该源的元数据缓存。 |
| 保护敏感信息 | 九库均可[按字段名或内容脱敏](docs/CONFIGURATION.md#结果脱敏)。 |
| 检查连接健康 | [后台探测](docs/CONFIGURATION.md#空闲健康检查)默认关闭。启用后优先处理前台请求，不推迟空闲释放。 |

## 文档

- **配置与接入**　[完整配置指南](docs/CONFIGURATION.md) · [带注释的配置样例](docs/config.full.example.jsonc) · [离线检查](docs/CONFIGURATION.md#离线检查) · [本机多会话共享](docs/CONFIGURATION.md#多会话共享本机只读服务)
- **使用与排错**　[工具参数与示例](docs/TOOLS.md) · [资源限制与常见故障](docs/CONFIGURATION.md#预算和故障提示) · [写入与恢复](docs/WRITES.md) · [安全部署](docs/SECURITY.md)
- **项目**　[开发与迁移](docs/DEVELOPMENT.md) · [验证记录](docs/VALIDATION.md) · [支持项目](docs/SPONSOR.md) · [MIT](LICENSE)
