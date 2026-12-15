# 从源码运行与迁移

[返回首页](../README.md) · [完整配置](CONFIGURATION.md) · [English](#development-and-migration)

## 从源码运行

需要 Node.js 22 或更高版本和 npm。使用 SQLite 时优先选 Node.js 24 或更高版本。

```bash
git clone https://github.com/wannanbigpig/db-mcp.git
cd db-mcp
npm ci --ignore-scripts
npm run build
```

在 macOS 或 Linux 的交互终端执行 `node dist/index.js --setup` 生成只读配置。已有配置时可直接进行离线检查。

```bash
node dist/index.js --config /absolute/path/config.json --check
```

[接入客户端](CONFIGURATION.md#接入客户端)时，使用 `node` 和 `dist/index.js` 的绝对路径。检查成功后，在客户端用 `ping` 测试连接，再用一次范围明确的查询验证实际读取权限。

## 从 1.x 迁移

1. 为每个数据源准备专用只读账号，限制账号可见的库、表、集合和键。若历史凭据曾进入仓库或聊天记录，请先轮换。
2. 按[配置指南](CONFIGURATION.md#配置文件)创建 v4 配置，给每个数据源分配唯一的 `id`。程序不会自动迁移旧的 `config.json.example` 或读取旧版连接和预算环境变量。使用 `--config` 或 `DB_MCP_CONFIG` 指定配置路径。
3. 更新客户端工具调用，显式指定 `sourceId`。SQL 使用 `select_rows`，MySQL 仍支持 `mysql_select`。关联与聚合查询可按需开启 `mysql_select_raw_sql`。MongoDB 使用等值筛选，Redis 通过片段读取值。参见[工具参考](TOOLS.md)。
4. 移除对 `*_connect`、`*_disconnect`、`mysql_query`、`set_security_mode`、旧写入工具和无界查询的依赖。开发或测试需要写入时，单独配置[受控写入](WRITES.md)。
5. 先离线检查，再用测试库核对 TLS、原生账号授权、返回格式和取消行为。旧模块和专用测试保留在 `legacy/`，不随 npm 包发布。

v2 和 v3 用户可直接查看[配置迁移步骤](CONFIGURATION.md#从-v2-或-v3-配置迁移)。

## 回归与打包

在仓库根目录按需运行以下命令。

| 目的 | 命令 |
| --- | --- |
| 现役和旧版回归 | `npm test` |
| 单独运行回归 | `npm run test:current` 或 `npm run test:legacy` |
| 核对配置 Schema | `npm run schema:check` |
| SQLite 与七种隔离容器 | `npm run test:integration` |
| 独立 Oracle 测试 | 配好镜像和制证工具后运行 `npm run test:oracle` |
| 生产依赖审计 | `npm audit --omit=dev --registry=https://registry.npmjs.org` |
| 查看打包文件 | `npm pack --dry-run --ignore-scripts` |
| 隔离安装并核对产物 | `npm run verify:artifact` |

容器集成测试需要 Docker，制证使用 OpenSSL。Oracle TCPS 测试还需要 `DB_MCP_ORAPKI`，或 Java 与 `DB_MCP_ORACLE_PKI_JAR`。镜像设置、实测环境和覆盖范围见[验证记录](VALIDATION.md)。

## Development and migration

[Home](../README.en.md) · [Configuration guide](CONFIGURATION.en.md) · [Tool reference](TOOLS.en.md)

### Run from source

Use Node.js 22 or later and npm. We recommend Node.js 24 or later for SQLite. Run the [build commands](#从源码运行) at the top of this page. On macOS or Linux, run `node dist/index.js --setup` in an interactive terminal. For an existing configuration, run `node dist/index.js --config /absolute/path/config.json --check`.

Use absolute paths for the Node executable and the built entry point in your [client settings](CONFIGURATION.en.md#connect-an-mcp-client). After the offline check, call `ping` and run a narrowly scoped read against a test source to verify connectivity and grants.

### Upgrade from 1.x

1. Create dedicated read-only accounts with narrow grants. Rotate credentials previously shared in Git or chat.
2. Create a [v4 configuration](CONFIGURATION.en.md#manual-configuration) with a unique ID per source. Pass the path using `--config` or `DB_MCP_CONFIG`. The old template, connection variables, security mode and budget variables are no longer loaded.
3. Pass `sourceId` to database tools. Use `select_rows` for structured SQL reads or keep `mysql_select` on MySQL. Enable `mysql_select_raw_sql` for approved joins and aggregates. Use equality filters on MongoDB and bounded reads on Redis.
4. Replace dynamic connect and disconnect calls, `mysql_query`, `set_security_mode`, legacy writes and unbounded reads. For development or test, configure [controlled writes](CONFIGURATION.en.md#controlled-writes) separately.
5. Check TLS, native grants, result formats and cancellation on a test database. The old implementation and its tests stay in `legacy/` outside the npm package.

For v2 and v3 files, see [Upgrading](CONFIGURATION.en.md#upgrading).

### Test and package

Run `npm test` for the current and legacy suites, or run `npm run test:current` and `npm run test:legacy` separately. Use `npm run schema:check` after building.

With Docker and OpenSSL installed, run `npm run test:integration` for SQLite and seven containerized databases. For Oracle, configure the test image and either `DB_MCP_ORAPKI` or Java with `DB_MCP_ORACLE_PKI_JAR` before running `npm run test:oracle`. See [validation records](VALIDATION.md) for the tested environments.

Inspect the archive with `npm pack --dry-run --ignore-scripts` and run `npm run verify:artifact` to test an isolated install.
