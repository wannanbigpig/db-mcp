<h1 align="center">db-mcp</h1>

<p align="center">
  <strong>Ask questions about your data, tables and indexes in plain language</strong><br>
  Connect Codex, Claude Code, Cursor and other AI apps to nine databases through MCP.<br>
  Read-only by default. Connections open on demand.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@wannanbigpig/db-mcp/v/4.8.0"><img alt="npm 4.8.0" src="https://img.shields.io/badge/npm-4.8.0-CB3837?style=flat-square"></a>
  <a href="https://nodejs.org/"><img alt="Node.js 22+" src="https://img.shields.io/badge/node-%3E%3D22-417E38?style=flat-square"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-1F6F8B?style=flat-square"></a>
</p>

<p align="center">
  <a href="README.md">中文</a> ·
  <a href="#supported-databases">Databases</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="docs/CONFIGURATION.en.md">Configuration</a> ·
  <a href="docs/TOOLS.en.md">Tool reference</a>
</p>

> Show me the columns and indexes on `orders`. Then list the five most recent orders, newest first, with just the order ID and amount.

## Supported databases

**All nine databases are read-only by default.** Select a database for setup examples.

| Database | Native reads | Single writes | Batch writes | `engine` | Default port |
| --- | --- | --- | :---: | --- | --- |
| [MySQL](docs/CONFIGURATION.en.md#mysql) | SELECT | Insert, update, delete | ✅ 1–100 items | `mysql` | 3306 |
| [MariaDB](docs/CONFIGURATION.en.md#mariadb) | SELECT | Insert, update, delete | ✅ 1–100 items | `mariadb` | 3306 |
| [PostgreSQL](docs/CONFIGURATION.en.md#postgresql) | SELECT | Insert, update, delete | ✅ 1–100 items | `postgres` | 5432 |
| [Oracle](docs/CONFIGURATION.en.md#oracle) | SELECT | Insert, update, delete | ✅ 1–100 items | `oracle` | 1521 |
| [ClickHouse](docs/CONFIGURATION.en.md#clickhouse) | SELECT | Insert only | ✅ Insert only | `clickhouse` | 8123 |
| [SQLite](docs/CONFIGURATION.en.md#sqlite) | SELECT | Insert, update, delete | ✅ 1–100 items | `sqlite` | Local file |
| [Redis](docs/CONFIGURATION.en.md#redis) | Commands | Create, replace, delete | ✅ 1–100 items | `redis` | 6379 |
| [MongoDB](docs/CONFIGURATION.en.md#mongodb) | MQL | Insert, update, delete | ✅ 1–100 items | `mongodb` | From URI |
| [Elasticsearch](docs/CONFIGURATION.en.md#elasticsearch) | SQL / DSL | Insert, update, delete | ✅ 1–100 items | `elasticsearch` | 9200 |

- **Connections** — All eight network drivers support [TLS, mutual TLS](docs/CONFIGURATION.en.md#mutual-tls-mtls) and [SSH tunnels](docs/SSH.md#english). Oracle also supports [TCPS over SSH](docs/SSH.md#oracle-tcps).
- **Writes** — Production and shared HTTP are always read-only. In development or test, [grant specific actions](docs/CONFIGURATION.en.md#controlled-writes) on a dedicated stdio instance. Preview changes and approve each commit by default.
- **[Batch writes](docs/TOOLS.en.md#batch-writes)** — All nine databases support **1–100 items** per batch. Keep the original arguments for single writes or pass `items` to the same preview tool for a batch. Existing write grants apply. Each item targets one row, key or document. Updates and deletes require a target and a concurrency check for each item.
- **Interrupted batches** — Items run in order. If an item fails or permission is revoked, the batch stops. Earlier successes remain committed.

## Quick start

You need Node.js 22+ and npm. We recommend Node.js 24+ for SQLite. If you already have a v4 configuration, start at step 2.

### 1. Create a read-only configuration

Run the wizard in a macOS or Linux terminal. Choose a database, provide connection details and select what the app can read.

```bash
npx --yes @wannanbigpig/db-mcp@4.8.0 --setup
```

The wizard prints two absolute paths. `config.json` holds the data source settings and `client.json` contains the launch command. For Windows, multiple sources or an alternative to the Chinese prompts, use [manual configuration](docs/CONFIGURATION.en.md#manual-configuration).

<details>
<summary>Getting <code>ETARGET</code> for 4.8.0?</summary>

If your npm mirror has not synced this version, use the public npm registry for this command.

```bash
npx --yes --registry=https://registry.npmjs.org @wannanbigpig/db-mcp@4.8.0 --setup
```

If your AI app uses the same mirror, add `"--registry=https://registry.npmjs.org"` after `"--yes"` in the `args` array in step 2. This leaves your global npm settings unchanged.

</details>

### 2. Connect your AI app

**Codex** — Add this entry to `~/.codex/config.toml`. Replace the last argument with the absolute path to `config.json` from step 1.

```toml
[mcp_servers.db-mcp]
command = "npx"
args = ["--yes", "@wannanbigpig/db-mcp@4.8.0", "--config", "/absolute/path/db-mcp/config.json"]
```

**Claude Desktop, Cursor and other apps that use `mcpServers`** — Copy the `db-mcp` entry from `client.json` into your existing `mcpServers` object. Keep your other servers. You can also use the [full JSON example](docs/CONFIGURATION.en.md#json-clients).

### 3. Verify the connection

Restart the app or reload the MCP server and try this prompt.

> Use db-mcp to test the connection and show me which tools I can use. Reuse the source and database chosen in this conversation. Ask me to choose only if the target is unclear.

`list_sources` shows configuration and status. `ping` contacts the database. A row containing `{"ok":true}` confirms connectivity. If you use `access.allowedTools`, include `ping` in the list. Read one permitted record to check data access.

## Features

- **On-demand connections** — Startup opens no database connections or SSH tunnels. By default, [idle connections and tunnels close after 10 minutes](docs/CONFIGURATION.en.md#connectivity-checks-and-idle-connections) and reopen on the next request.
- **Multiple sources** — Set [read scopes and tool allowlists](docs/CONFIGURATION.en.md#databases-and-allowlists) per source. [Reload sources, grants, password files or certificates](docs/CONFIGURATION.en.md#reload-data-sources) while other sources remain available.
- **Shared SQL tools** — Use `list_tables`, `describe_table`, `list_indexes` and `select_rows` across six SQL engines to inspect tables, comments and indexes and read rows. [Existing MySQL tools](docs/TOOLS.en.md#structured-queries-and-compatibility) still work.
- **Engine-specific tools** — Check [Redis key types, value fragments and memory usage](docs/TOOLS.en.md#redis), explore [MongoDB collections, documents and indexes](docs/TOOLS.en.md#mongodb), or inspect mappings, search documents and count matches in [Elasticsearch](docs/TOOLS.en.md#elasticsearch).
- **Native reads** — Six SQL engines share `mysql_select_raw_sql`. Five engines support [native plans](docs/TOOLS.en.md#native-sql-estimated-plans) with `mysql_explain`. Data queries default to at most 100 results. The server also supports [restricted Redis commands, MongoDB queries and Elasticsearch SQL / DSL](docs/TOOLS.en.md#native-reads-for-redis-mongodb-and-elasticsearch). Native reads are off by default. Authorized reads, including cross-database SQL and execution plans, run without confirmation. MySQL [`EXPLAIN ANALYZE`](docs/TOOLS.en.md#mysql-actual-execution-plans) executes the read-only query and may consume significant resources.

### Common tasks

| Task | How it works |
| --- | --- |
| Check a partial write | Call `operation_status` with the original `operationId`. [Check how many items completed and how many changed data](docs/CONFIGURATION.en.md#controlled-writes). An `unknown_outcome` blocks further writes to that source. Never resubmit the whole batch. |
| Handle concurrent writes and timeouts | Single and batch writes check the deadline before each send. While Redis replaces a key, a conflicting delete or recreation returns `VERSION_CONFLICT`. |
| Use SQLite | Table details, indexes and foreign keys on one page share a worker. Batch progress is synced after each item. The default timeout remains 5 seconds. |
| Upgrade and recover | Stop the server and [back up the entire journal directory](docs/CONFIGURATION.en.md#controlled-writes). If the initialization marker or write details remain but `operations.json` is missing, the journal refuses to open. Restore a complete backup. |
| Explore relationships | [Inspect up to 32 tables at once](docs/TOOLS.en.md#batch-descriptions-and-relationship-inference), including columns, comments, indexes and foreign keys. Inferred relationships are labeled separately. |
| Reuse metadata | [Set a cache lifetime per source](docs/CONFIGURATION.en.md#schema-cache). Cache hits still require MCP permission checks. Revoking access only in the database can leave metadata visible until expiry. |
| Discover schemas | PostgreSQL and Oracle can [list readable schemas live](docs/CONFIGURATION.en.md#schema-discovery). Enabling discovery bypasses that source’s metadata cache. |
| Protect sensitive data | [Mask results by field or content](docs/CONFIGURATION.en.md#result-masking) on all nine engines. |
| Check connection health | [Background checks](docs/CONFIGURATION.en.md#idle-health-checks) are off by default. Foreground requests take priority. Checks leave the idle deadline unchanged. |

## Documentation

- **Setup** — [Configuration guide](docs/CONFIGURATION.en.md) · [Annotated example](docs/config.full.example.jsonc) · [Offline validation](docs/CONFIGURATION.en.md#validate-the-configuration) · [Shared local HTTP](docs/CONFIGURATION.en.md#shared-local-http)
- **Operations** — [Tool reference](docs/TOOLS.en.md) · [Resource limits](docs/CONFIGURATION.en.md#budgets-and-limits) · [Troubleshooting](docs/CONFIGURATION.en.md#troubleshooting) · [Writes and recovery](docs/WRITES.md) · [Deployment security](docs/SECURITY.md)
- **Project** — [Development and migration](docs/DEVELOPMENT.md#development-and-migration) · [Validation](docs/VALIDATION.md) · [Support the project](docs/SPONSOR.en.md) · [MIT](LICENSE)
