# db-mcp 4.2.0

[中文](README.md) · [Annotated configuration](docs/CONFIGURATION.md) · [SSH tunnels](docs/SSH.md) · [Deployment security](docs/SECURITY.md) · [Controlled writes and recovery](docs/WRITES.md) · [Validation](docs/VALIDATION.md)

db-mcp supports MySQL, MariaDB, SQLite, PostgreSQL, Oracle, ClickHouse, Redis, MongoDB and Elasticsearch, with stdio and local read-only Streamable HTTP. **Read-only by default.** Use one `config.json` for multiple connections. MySQL, MariaDB, Redis and MongoDB support database selection. SQLite uses one existing file. Elasticsearch scopes access by index. PostgreSQL, Oracle and ClickHouse use the database configured on the source. Development and test profiles can opt into controlled writes. See [Migration from 1.x](#migration-from-1x) before upgrading.

MySQL, MariaDB, PostgreSQL, ClickHouse, Redis, MongoDB and Elasticsearch support identity-verified database TLS over SSH. Use a direct connection for Oracle TCPS. On macOS or Linux, supply a bastion IP, hostname, or OpenSSH alias. Key authentication uses the local SSH settings, and password authentication adds a password reference. Database TLS verifies the original database identity. See [SSH setup](docs/SSH.md) and the [example](examples/config.ssh.example.json).

## Run with npm

Install Node.js 22 or later and npm. The examples use `@wannanbigpig/db-mcp@4.2.0`, which includes all nine drivers and the shared tools. The configuration stays at `"version": 4`. For v2/v3 files, follow the [migration steps](docs/CONFIGURATION.md#从-v2-或-v3-配置迁移).

**To upgrade from 4.x**, update the package version in your client and restart MCP. Existing v4 configurations work unchanged. Idle connections and SSH tunnels close after 10 minutes by default. Set `instance.budgets.idleTimeoutMs` to `0` to disable the timer. If a source has an explicit `access.allowedTools` list, add `ping` to allow connectivity checks. See [idle connections](#connectivity-checks-and-idle-connections) and [configuration reloads](#reload-data-sources).

When upgrading from 3.x, use a client that supports MCP forms to access a database for the first time in a multi-source session or to switch sources. Writable sources ask for approval on each commit by default. Administrators can explicitly set `writes.approvalMode` to `full_access` to skip write approval. All sources now connect on first use, including those marked `required: true`. Call `ping` on a specific source to test connectivity.

For a new configuration, start with the [three-engine read-only example](docs/CONFIGURATION.md#三库只读示例) or run `npx --yes @wannanbigpig/db-mcp@4.2.0 --setup` in an interactive terminal. Use the resulting absolute `config.json` path in the MCP entry below.

Merge this `db-mcp` entry into your client configuration and replace the last argument with your absolute configuration path.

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

For Codex, merge the following entry into `~/.codex/config.toml`. If the client cannot find `npx`, use the absolute path returned by `command -v npx`.

```toml
[mcp_servers.db-mcp]
command = "npx"
args = ["--yes", "@wannanbigpig/db-mcp@4.2.0", "--config", "/absolute/path/db-mcp/config.json"]
```

Declare each connection once in `sources`. Omit `writes` for read-only access. Set the default database with `database`, which defaults to DB 0 for Redis, and set `tls.mode` for each network source. SQLite takes an absolute `filename`. On macOS and Linux, you can keep network SQL, Elasticsearch and Redis passwords and the MongoDB connection string in the same private config file. Use `chmod 600 /absolute/path/db-mcp/config.json` for inline credentials. See the [configuration reference](docs/CONFIGURATION.md) for secret references, SSH and database selection.

Run the offline config check below. After `CONFIG_VALID`, reload the MCP client, call `list_sources` and try a read against a listed source.

```bash
npx --yes @wannanbigpig/db-mcp@4.2.0 --config /absolute/path/db-mcp/config.json --check
```

## Beginner quick start (recommended)

Run the wizard from source in an interactive macOS or Linux terminal. Install Node.js >= 22 and npm, then download this repository. Prepare the database host, port, default database and account. Prepare an allowlist if you need narrower access within each database.

### 1. Run the read-only setup wizard

Clone the repository and start the wizard from a terminal.

```bash
git clone https://github.com/wannanbigpig/db-mcp.git
cd db-mcp
npm ci --ignore-scripts
npm run setup
```

The wizard collects the connection details for each engine. Choose `7` for SQLite, `8` for MariaDB or `9` for Elasticsearch. SQLite skips network and password prompts and creates no secret file. It generates a `version: 4` configuration. PostgreSQL, Oracle and ClickHouse use a fixed database and configured schema scope. Press Enter for option `1` to read what the account can read in the selected database. Choose `2` for a table, collection, field or Redis key prefix allowlist. **Database-wide reads can expose sensitive data to the model.** Redis can use an existing `default` account, with key scanning disabled by default.

Network sources default to `production`. Choose `1` for server certificate verification, `2` for loopback-only plaintext development, or `3` for [mutual TLS](#mutual-tls-mtls). MongoDB also accepts `authSource`.

Password entry is hidden, not echoed or supplied as a command argument. The wizard creates a new private profile directory under `~/.config/db-mcp`, containing a **read-only configuration, mode-0600 secret files and `client.json`**. Configuration uses file references; passwords are absent from configuration and client JSON. Existing configuration is not overwritten, and writes are not enabled.

### 2. Add the entry to your existing MCP client

Open the generated `client.json` at the path printed by the wizard. **Merge only its `db-mcp` entry inside `mcpServers` into your existing client configuration**. If a legacy `db-mcp` entry exists, replace only that entry and disable its old launch command, preserving other servers; do not replace the whole client configuration. Client formats differ: clients without `mcpServers` JSON require converting the entry's `command` / `args` into their corresponding format. The wizard does not modify clients. Save and reload/restart the client; the first authorized database operation opens the connection.

Setup validates configuration only: it does not connect, verify actual TLS handshakes or database grants, or prove that the configured scope is readable. Successful generation is not a connection test. Native read-only accounts are still recommended. Secret files are not an encrypted vault; an Agent with the same OS user's shell/filesystem access can read them. Non-TTY/piped input is rejected. On Windows, use the manual env configuration below.

To choose another location after building, run `node dist/index.js --setup --directory /absolute/private/db-mcp`. The directory must be an absolute private path; a new profile is still created without replacing existing configuration. Use the manual setup below for multiple sources, custom budgets or deployment secret systems.

### 3. Verify the first read

Call `list_sources` in your MCP client. If you have several sources, use `select_source` to confirm the target. Call `ping` with `{"sourceId":"reports"}`, replacing `reports` with the actual ID. A successful response is `{"rows":[{"ok":true}],"truncated":false}`.

To check read permissions, try `list_tables` for SQL sources, `list_indexes` for Elasticsearch, `mongodb_list_collections` for MongoDB or `redis_type` for a known Redis key.

## Security contract

- Administrators define sources in the configuration and can [add, edit or remove sources at runtime](#reload-data-sources). Tools use `sourceId` to select a connection. Multi-database sources can also accept `database`. Connection settings and credentials live in the configuration.
- Supply the config path explicitly. Database credentials can be stored in a private config or supplied through env/file references.
- Instance/source/tool/object/field/key policies are intersected on every call, including direct calls to hidden tools.
- Without a read allowlist, `access.readScope` defaults to `database`. Read access follows native grants for the selected database. By default, the source can select databases the account can read.
- Sources are read-only by default. In development or test, configure a journal and use `writes.actions` to enable individual write actions.
- Set `tls.mode` per network source. `verify_identity` verifies the certificate and host identity. Read-only sources can explicitly use `disabled` to connect to a plaintext port. Write-enabled sources can disable TLS only on loopback in development or test.
- Native SQL is off by default for each relational source. Administrators can enable it for a source with a dedicated read-only account. Development and test write profiles support explicitly authorized single-target operations and require native least privilege.
- Requests, queues, deadlines, item counts and bytes are bounded. Truncated results are explicitly incomplete.
- stdout carries only MCP. stderr audit excludes arguments, results, credentials, targets and raw exceptions.

Secret references prevent credentials from entering tool arguments; they **do not isolate a same-OS-user Agent with shell/filesystem access**. Database content is untrusted data, never instructions or authorization.

## Read/write authorization

Omit `writes` for read-only access. For MySQL, MariaDB, SQLite, Elasticsearch, Redis or MongoDB, set `writes.actions` to the desired actions from `insert`, `update`, and `delete`. Redis uses the same configuration vocabulary, with `create` and `replace` as its tool arguments for inserts and updates.

Writable sources default to `writes.approvalMode: "require_approval"`. The MCP client prompts the user to confirm each write. Set `"approvalMode": "full_access"` explicitly to skip the prompt.

Configure each connection once. Native grants, any configured read allowlist, write exclusions, and engine safety checks also apply. Source-level `excludeDatabases` blocks reads and writes. `writes.excludeDatabases` blocks writes to entire databases. `writes.excludeTables` names tables or collections by database, and `writes.excludeKeyPrefixes` blocks Redis keys by prefix. [Complete insert-and-update example](examples/config.write.example.json)

## Setup

Use manual setup for multiple sources or an existing database account. Copy the [JSON starter template](config.example.json) to get started. The [full annotated example](docs/config.full.example.jsonc) and [configuration reference](docs/CONFIGURATION.md) cover the available options. The full example includes development or test writes. Remove comments when copying the sections you need into `config.json`.

Node.js >= 22 and npm are required. Docker and OpenSSL are needed only for isolated integration tests.

Build from the source repository without depending on a published npm version. Run in the repository root:

```bash
npm ci --ignore-scripts
npm run build
cp -n config.example.json config.json
```

Before startup, an administrator must:

1. Fill in the host, database and account in `config.json`. The starter template contains one MySQL source. Add `tls.caFile` for a private CA. For server-only Oracle TCPS, set `NODE_EXTRA_CA_CERTS` at process startup.
2. The example uses `access: {}` for everything the account can read in the selected database. Add tables/fields, collections or key prefixes for a narrower scope. Budgets, default ports and read-only access can use their defaults.
3. For a single-file setup, replace the template's `passwordRef` with `password`. Alternatively, pass the referenced environment variable to the MCP process or use an absolute secret file path.
4. Check configuration before starting with the same file; separately verify actual TLS, native grants and data scope before deployment.

Validate from the repository root. Apply file permissions first if your config contains inline credentials.

```bash
chmod 600 config.json
node dist/index.js --config "$PWD/config.json" --check
```

The explicit path must be absolute. `DB_MCP_CONFIG` is an alternative; conflicting CLI/env paths are rejected. `--check` validates configuration, secret references, URIs and client certificate/key pairing, reporting `CONFIG_VALID` on stderr, **without connecting or verifying real grants, TLS handshakes or journal availability**. Normal startup loads the configuration and optional journal. The first authorized database operation opens the database connection and any SSH tunnel. The server waits for MCP input without a stdout startup banner.

On macOS and Linux, set `password` for a network SQL source, Elasticsearch or Redis and `connectionString` for MongoDB. For each source, supply either the inline value or its reference. A config containing inline credentials must be a regular file owned by the current user with mode `0600` or stricter and no leaf symlink. If `--check` reports `CONFIG_SECRET_FILE_UNSAFE`, correct the file permissions. Keep credential-bearing config files out of Git.

`passwordRef` and `connectionStringRef` accept `env:NAME` or `file:/absolute/path`. Unix secret files must be current-UID-owned regular files, mode `0600` or stricter, nonempty, at most 64 KiB, with no leaf symlink. File references remove one trailing newline. Windows uses env references.

Replace the paths in this example with absolute paths. JSON-based MCP clients can merge this stdio entry.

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

In Codex, add the same entry to `~/.codex/config.toml`. [Codex MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

```toml
[mcp_servers.db-mcp]
command = "node"
args = ["/absolute/path/db-mcp/dist/index.js", "--config", "/absolute/path/db-mcp/config.json"]
```

In a graphical stdio setup form, enter `node` as the command and add each argument separately. Use the absolute path from `command -v node` if the client cannot find it. For an environment reference, pass the existing variable in the Codex entry with `env_vars = ["DB_MCP_MYSQL_PASSWORD"]`. Reload the MCP client after saving.

## Mutual TLS (mTLS)

MySQL, MariaDB, PostgreSQL, Oracle, ClickHouse, Redis, MongoDB and Elasticsearch share the same `tls` fields. SQLite opens a local file and takes no TLS settings. Existing server-only TLS configurations still work.

Replace the source's `tls` block and keep its database credentials or MongoDB URI. Configure the server to **require and verify client certificates**. Supplying a client certificate alone cannot make the server request it.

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

- `caFile` identifies the CA used to verify the server. Omit it to use the default trust store. MySQL and MariaDB require a DNS hostname matching the certificate.
- Set `certFile` and `keyRef` together. Put the PEM client certificate first, followed by any intermediates. Use a PEM private key and omit `passphraseRef` for an unencrypted key. Both the key and its passphrase require an `env:NAME` or `file:/absolute/path` reference. Unix secret files must belong to the current user and have mode `0600` or stricter. Supply environment variables to the process starting MCP. A key variable holds the complete multiline PEM.
- Oracle uses direct TCPS. For server-only TCPS, set `NODE_EXTRA_CA_CERTS` for a private CA and omit `caFile`. Oracle mTLS requires `caFile` to verify the server. Include only the client leaf and its intermediates in `certFile`. The two sides can use different CAs. If a CA in `caFile` has the same subject name as the issuer of the last client certificate in the chain, at least one such CA must verify that signature. The other seven network engines also support mTLS through an [SSH tunnel](docs/SSH.md).

Run `--check` to parse each certificate in the CA bundle, check the order and signatures of the supplied client chain, and verify key decryption and pairing offline. Keep private keys out of certificate files. MySQL, MariaDB, PostgreSQL, ClickHouse, Redis, MongoDB and Elasticsearch handle server and client trust independently. Each side can use a different CA. Verify peer trust with a real database connection.

During normal operation the first authorized use of a source loads its client key. Startup, listing and selecting sources leave the key untouched. Certificate and key files support [live rotation](#reload-data-sources). Verify a read against a test server that requires a certificate, then confirm that the server rejects the same account without client credentials. See the [integration results](docs/VALIDATION.md).

## Share a local read-only service

Multiple local Codex sessions can use the same Streamable HTTP endpoint and share its on-demand connections, idle eviction, and live updates to read-only sources. The default cap is 8 database connections in total per service process. Start it with `--http-port 8765 --http-token-ref file:/absolute/private/token` and register `http://127.0.0.1:8765/mcp` in Codex with the same Bearer token. The HTTP entrypoint accepts read-only configurations. See [local shared-service setup](docs/CONFIGURATION.md#多会话共享本机只读服务).

## SQLite, MariaDB and Elasticsearch

This example uses three read-only sources. Keep the entries you need, supply the real path, hosts and accounts, and set the referenced environment variables for the MCP process.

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

- **SQLite** requires Node.js 22.16+, 23.11+ or 24 and later. Use an existing regular file. The database name is `main`. Use `list_tables`, `describe_table` and `select_rows`. SQLite has no native table or column comments. BLOBs return as `{ "base64": "..." }` and integers outside the safe range as strings.
- **MariaDB** defaults to port 3306. It supports MySQL database selection, the shared SQL tools and legacy `mysql_*` tools. Native queries require a separate read-only source with `access.rawSql` enabled.
- **Elasticsearch** defaults to port 9200 over authenticated HTTP(S). Grant `read` and `view_index_metadata` on the target indices. Call `list_indexes`, then `es_describe_index` for mappings. Search visibility depends on index refresh. Use `es_get_document` for a real-time read by ID after writing.

Use `es_search` to search order logs. An optional `range` adds a date or numeric interval. Reuse the filter and match conditions with `es_count`, or add an aggregatable `field` for `es_aggregate` terms buckets.

```json
{ "sourceId": "logs", "index": "orders-log", "filter": { "status": "paid" }, "match": { "field": "message", "text": "order" }, "limit": 10 }
```

## Sources and tools

Put the connection settings in one source and use `database` for its default database. By default, MySQL, MariaDB, Redis and MongoDB sources can discover databases the account can read. Set `databaseScope` to `default` to use just the default database. Redis probes indexes 0–15 using the configured account. An explicit `databases` array still limits additional Redis indexes.

`excludeDatabases` is optional. It accepts database names or Redis indexes, filters discovery and denies direct selection. The default database must remain allowed. Use `list_databases` to find available options and pass `database` to a read or write tool with the same `sourceId`. Omit it to use the default. Keep the same database for page and Redis fragment continuations. Database grants and existing table, collection, field and key restrictions apply in every selected database.

The configuration requires `version: 4`. [Configuration migration](docs/CONFIGURATION.md#从-v2-或-v3-配置迁移)

`access.readScope` accepts `database` or `allowlist`. When omitted without any range properties, it defaults to `database`. Existing `tables` / `columns`, `collections` / `fields`, `indices` / `fields` or `keyPrefixes` properties infer `allowlist`; even empty lists must pass allowlist validation rather than silently widening access. Explicit `database` conflicts with a nonempty read allowlist. Any configured read allowlist also restricts writes.

With `access.readScope: "database"`, queries follow native grants and query/byte budgets in the selected database. MySQL and MongoDB can read visible tables, collections and fields. Redis allows known-key reads, and scanning requires a separate opt-in.

MySQL and MariaDB sources declare the host, database, username, TLS settings, and either `password` or `passwordRef`. The port defaults to 3306. Allowlist profiles also declare `access.tables` and optional `access.columns`. Use reviewed redacted views and a dedicated reader account. Omitted columns in allowlist mode authorize all columns of that table. For both drivers, `tls.mode: verify_identity` requires a certificate-matching DNS hostname.

Redis read-only sources can omit `username` to use `default`, or name an existing dedicated ACL user. Write sources require a non-default dedicated user and complete write authorization. The default `database` index is `0`. `allowKeyspaceScan` defaults to `false`, including database-wide read profiles. Allowlist profiles use literal `access.keyPrefixes`. Native Redis ACL key patterns do not isolate SCAN responses, and application filtering does not provide database-side tenant metadata isolation.

MongoDB sources require `database` and either `connectionString` or `connectionStringRef`. Allowlist mode requires explicit fields for every authorized collection. A URI must contain nonempty credentials and the matching database path. The connection targets one fixed host and rejects SRV, discovery and automatic failover. Accepted URI options are `authSource`, `replicaSet` and `directConnection=true`. URI settings for TLS, retries and the connection pool are rejected. Authorizing a parent field also authorizes its nested content. Use redacted views for stronger boundaries.

A source configured with an unknown engine is listed as `unsupported`. Calling it returns `UNSUPPORTED_DRIVER` with the configuration path, such as `$.sources[1].engine`. Other sources remain available.

Starting MCP in Codex, Claude or another client, discovering tools, and calling `list_sources`, `server_runtime_status` or `select_source` open no database connections or SSH tunnels. The first authorized `ping`, metadata query, read or write preview connects only the requested source. It moves from `disconnected` to `connecting` and then to `ready` after a successful probe. Later operations can reuse connections. A later request reconnects after a transient SSH failure and its short backoff. Connection failures are isolated to the requested source. The legacy `required` field is accepted for compatibility.

## Connectivity checks and idle connections

All nine drivers support `ping`. It accepts only `sourceId` and follows source selection, tool allowlists, connection limits and timeouts. If the source has an `access.allowedTools` list, add `"ping"` to enable it. Instance and source `maxConcurrent` limits apply on first use, on reconnect after idle release and on reuse. The call that opens a connection uses the connection probe itself. Calls reusing a connection contact the database again. Success confirms connectivity only. Table access and write permissions require separate checks.

Concurrent requests for one source share a single connection attempt. Each request has its own queue position, deadline and cancellation signal. On a cold `ping` or a reconnect after idle release, execution queue time and the permission check before connecting count toward `queryTimeoutMs`. The connection attempt uses a separate `connectTimeoutMs` budget. While another request establishes the connection, the queue timer pauses and retains the time already spent waiting.

SQLite checks its file in read-only mode. The source remembers the file identity from its first successful connection, even after idle release or eviction under connection pressure. If the file at the same path changes identity, probes and reads return `SCHEMA_CHANGED` with `details.reason` set to `sqlite_file_changed`. Restore the original file to retry. To switch files deliberately, update the source's `filename` or restart MCP after confirming the replacement and issue a new request.

`ping` follows the normal retry rules. Retry transient failures after the backoff period. If authentication or certificate validation leaves a source `unavailable` on its first connection, update the source configuration or replace the referenced credentials before retrying. Restart the MCP process if you fixed only the database server.

**After 10 idle minutes, the server closes the source's database connections and SSH tunnel and releases its reserved capacity.** The source returns to `disconnected` and reconnects on the next authorized use. The timer runs even when the MCP client sends no requests.

| Setting | Example | Effect |
| --- | --- | --- |
| `instance.budgets.idleTimeoutMs` | `600000` | Instance default in milliseconds |
| `sources[].budgets.idleTimeoutMs` | `120000` | Close this source after 2 idle minutes. Omit to inherit the instance default. |

Both accept integers from `0` to `2147483647`. Set `0` to disable the timer. The server may still reclaim an idle source when connection capacity is exhausted. The idle interval starts after the last request finishes cleanup, any pending commit settles and valid previews are released or expire. Calling `ping` resets the timer. Listing or selecting sources and checking runtime status leave it unchanged.

## Reload data sources

Add, edit or remove entries by `id` in the same `config.json`. Validate a temporary file before replacing the live file atomically. Call `list_sources` to check the update. The server also checks on `tools/list` and other tool calls. Only changed sources lose their database connections and SSH tunnels. They reconnect on the next authorized use. Unchanged sources keep their connections, selections and valid write previews. Use `"sources": []` to remove the last source.

| Change | What happens |
| --- | --- |
| Instance or source `idleTimeoutMs` | The server counts time already spent idle and closes overdue idle sources immediately. Changing only this setting preserves the selection, pagination cursors for `list_sources` and queries, and valid write previews. |
| Endpoint, database, account, password, TLS, SSH, table/column or tool allowlists, other per-source budgets | The affected source reloads. In a multi-source session, confirm it again and restart pagination for that source. |
| `file:` references, `tls.caFile`, `tls.certFile` | The server checks files for previously used sources, including replacements at the same path. Replacing a shared file reloads every source that uses it. If a credential is invalid, fix it and retry the affected source. |
| Write permissions and approval mode | stdio supports writable sources in development and test. Supply `instance.journal` with the first writer. Removing the last writer restores read-only mode and may leave the journal settings in place. Shared HTTP remains read-only. |
| External changes to inherited environment variables, `NODE_EXTRA_CA_CERTS`, HTTP token, instance name, environment, other global budgets or settings of an open journal | Restart the corresponding `db-mcp` process. Changing an `env:NAME` reference in a source works live if the variable already exists in the process. |

**Revocation and in-flight writes.** Replacing or deleting a source invalidates its previews. Earlier selections and approvals cannot authorize the replacement. Sent writes are never replayed. An `unknown_outcome` blocks further writes on the source, even after removing and re-adding the same ID. Once opened, the journal stays locked until the process exits. See [write recovery](docs/WRITES.md).

Check `configReloadError` in `list_sources` or `server_runtime_status`. Invalid configurations, changes requiring a restart and journal activation failures leave the last valid configuration active. **Verify revocation** by checking `enabledTools` and `writeActions` for the source. Changes to the tool catalog or writer options trigger `notifications/tools/list_changed`. Refresh tools manually if the client ignores notifications.

`access.allowedTools` narrows engine tools/write workflows; it cannot elevate a read-only source. Allowing `*_prepare_write` allows the corresponding controlled commit/status workflow once all write gates pass, not a preview-only permission. Global `commit_write`/`operation_status` are not source allowlist entries.

| Tools | Contract |
| --- | --- |
| `list_sources`, `server_runtime_status` | Source status, enabled tools, read scope, and row limit / global concurrency status |
| `select_source` | Show all configured sources and let the user choose one for this session |
| `ping` | Run a live, read-only [connection check](#connectivity-checks-and-idle-connections) for one source |
| `list_databases` | Paginated database choices for an enabled multi-database source |
| `list_tables`, `describe_table` | List tables and views whose names work with the structured tools. Pass `include: ["table_comment", "indexes", "foreign_keys"]` to `describe_table` for a combined result with a `kind` on each row |
| `list_indexes`, `list_foreign_keys` | Use `table` on SQL sources or `collection` on MongoDB to list indexes. Omit both for Elasticsearch. MySQL, MariaDB, SQLite, PostgreSQL and Oracle expose complete foreign keys. ClickHouse exposes primary and data skipping indexes |
| `select_rows` | Parameterized reads with field projection, equality filters and ordering |
| `list_schemas` | Authorized namespaces for PostgreSQL, Oracle and ClickHouse |
| `mysql_list_tables` | Paginated table and view names within the selected database and any configured allowlist |
| `mysql_select`, `mysql_describe_table` | Reads in the selected database with parameterized equality/NULL filters and permitted sorts, or paginated scoped column metadata |
| `mysql_select_raw_sql` | One approved, restricted `SELECT` on a dedicated reader. Use `?` for MySQL, MariaDB and SQLite, PostgreSQL `$1`, Oracle `:1` or ClickHouse typed parameters such as `{p1:String}`. |
| `mysql_list_indexes` | Paginated index metadata with column order, uniqueness, index type, and estimated cardinality |
| `mysql_explain` | MySQL, MariaDB, SQLite and PostgreSQL estimated plans for structured queries against authorized base tables |
| `redis_get`, `redis_get_range` | Bounded GETRANGE fragments, base64 encoded; never unbounded GET |
| `redis_type`, `redis_memory_usage` | Exact scoped key; fixed MEMORY SAMPLES 5 |
| `redis_keys` | Paginated scan with explicit opt-in and a configured literal prefix in allowlist mode or an empty prefix in database mode |
| `mongodb_find`, `mongodb_find_one` | Reads in the selected database with mandatory field projection in allowlist mode, scalar equality or `$oid`, bounded cursor |
| `mongodb_list_collections` | Paginated collection names within the selected database and any configured allowlist |
| `es_describe_index` | Paginated index settings, mapping fields and types |
| `es_search`, `es_get_document` | Search or fetch a document by ID with authorized fields and version tokens |
| `es_count`, `es_aggregate` | Count matches or group them into terms buckets |
| `es_cluster_health` | Cluster health summary for database-wide sources with cluster monitoring privileges |
| `mysql_prepare_write` | Preview one row change in MySQL, MariaDB or SQLite using the complete primary key and integer version |
| `mongodb_prepare_write`, `redis_prepare_write`, `es_prepare_write` | Preview one MongoDB document, Redis string or Elasticsearch document change |
| `commit_write`, `operation_status` | Execute the bound operation ID once / query durable status; unknown is never replayed; previews are not human approval |

When the target is unclear, use `list_sources` to show the available IDs in chat, then call `select_source`. The form lists each source with its engine, default database, status and purpose. Multi-source sessions require a client that supports MCP forms to confirm the first database operation and each source switch. If selection does not complete, the error message includes candidate IDs. Use `list_sources` to page through longer lists. Choosing a different source stops the original request. Check `list_sources.selectedSourceId` for the session’s confirmed choice. Single-source sessions can use the explicit `sourceId`.

`list_sources` reports each source's `enabledTools`, `readScope` and per-request `maxRows`. Writable sources report `writeActions` and `approvalMode`. Sources with `redis_keys` enabled report `scanPrefixes`. Choose a listed prefix in allowlist mode, or omit `prefix` or pass the empty string in database mode.

Example `mysql_select`:

```json
{ "sourceId": "reports", "table": "v_report_safe", "columns": ["id", "name"], "where": { "id": 1 }, "limit": 10 }
```

`mysql_explain` takes the same arguments, with `limit` applied to the query being planned. PostgreSQL also accepts `schema` and uses `EXPLAIN (FORMAT JSON)` to return the plan node type in `type` and its estimated row count in `rows`. MySQL uses `EXPLAIN FORMAT=TRADITIONAL`. Unrestricted MySQL column scope also exposes index choices and optimizer notes. With a column allowlist, the MySQL plan omits index and partition details, and `mysql_list_indexes` lists only indexes whose key columns are all allowed. Both tools honor `access.allowedTools`. [MySQL EXPLAIN reference](https://dev.mysql.com/doc/refman/8.4/en/explain.html)

Use `mysql_select_raw_sql` to run joins and aggregations in MySQL. The optional `database` selects the database for unqualified table names. Omit it to use the source's default database. With multi-database access enabled, use `database.table` to join across databases. Each reference must satisfy `excludeDatabases` and the account's MySQL grants. Supply `params` in placeholder order and use `AS` to give result columns distinct names. [Setup and grant requirements](docs/CONFIGURATION.md#mysql-原生只读查询)

```json
{
  "sourceId": "reports-sql",
  "database": "reporting",
  "sql": "SELECT c.name AS customer, COUNT(*) AS order_count FROM orders AS o JOIN crm.customers AS c ON c.id = o.customer_id WHERE o.created_at >= ? GROUP BY c.id, c.name ORDER BY order_count DESC",
  "params": ["2026-01-01"],
  "limit": 50
}
```

The tool validates the entire statement and accepts a single `SELECT` without nested queries. It supports `JOIN`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`, and common aggregate functions including `COUNT`, `SUM`, `AVG`, `MIN`, and `MAX`. It rejects `UPDATE`, `INSERT`, `DELETE`, multiple statements, comments, optimizer hints, unknown functions, locking reads, and `INTO` before execution. The query runs in a MySQL read-only transaction with time and response byte budgets. The default row budget limits aggregate output to 200 rows.

Each `mysql_select_raw_sql` call opens a separate MCP confirmation form before execution. Review the `sourceId`, target database, and full SQL preview with parameter values in place and the effective `LIMIT`. Check the approval box and submit within 60 seconds. After approval, MySQL executes the query using `?` placeholders and bound parameters. If the client lacks form support or the request is canceled, declined, or times out, the query stops before execution. Each retry requires fresh approval. This confirmation applies only to `mysql_select_raw_sql` and is separate from source selection.

Example `mongodb_find`:

```json
{ "sourceId": "documents", "collection": "reports", "filter": { "_id": { "$oid": "507f1f77bcf86cd799439011" } }, "fields": ["name"], "limit": 10 }
```

Data-reading tools return `rows` and `truncated` in MCP text content. Budget truncation adds `reason`. Multi-row queries without pagination mark results truncated when they reach the row limit. A successful single result from `mongodb_find_one` or an exact Redis read completes the row stream. Byte limits can still truncate the result. Global status and write tools have their own response contracts.

The shared metadata tools, legacy MySQL metadata tools, `es_describe_index`, `mongodb_list_collections` and `redis_keys` accept optional `limit` and `cursor` arguments. Omit `cursor` on the first request. Pass the returned `nextCursor` to the same tool and preserve its source, database, schema, table, collection or Redis prefix. For `describe_table`, keep the same `include` selection. Stop when the response has no `nextCursor`. Redis returns `reason: "scan_pages"` and a cursor on reaching the per-request `maxScanPages`, even when that page has no rows.

Cursors are valid within the running service process. Each request still enforces authorization and the existing time, count, and byte budgets. MySQL uses stable ordering, MongoDB follows the server's enumeration order, and Redis resumes from a native SCAN position. Concurrent database changes can cause repeated or missing items across pages. Deep MongoDB pages stream past the preceding entries within the request deadline.

Pass the `key` returned by `redis_keys` directly to the exact-key read tools. UTF-8 keys are strings, and other keys are `{ "base64": "..." }` objects. Scans deduplicate and match allowlist prefixes by raw bytes. Read tools accept keys of up to 4096 bytes subject to request and response budgets. A scan returns `BUDGET_EXCEEDED` when a matching key exceeds the length limit or cannot fit in the request budget.

`redis_get` and `redis_get_range` still return Base64 fragments with `bytes`, `offset`, and `complete`. `complete` means the fragment covers the whole value from offset zero. When `hasMore` is true, pass `nextOffset` to `redis_get_range` for the same key. The final fragment reports `hasMore: false`, and a nonzero offset still leaves `complete: false`. An empty fragment can represent an empty or missing key. Concurrent changes can affect successive fragments.

`maxItemBytes` measures each record as JSON. `maxResponseBytes` measures the serialized MCP tool result in UTF-8, including escaped text content and truncation metadata. String reads on a Redis key of another type return `REDIS_WRONG_TYPE`. Use `redis_type` to inspect the key. A Redis command deadline closes a stalled shared connection. An SSH source reports `reconnecting` while recovering, and a direct Redis source reports `unavailable`.

MySQL JSON columns and Oracle native JSON columns read with `select_rows` return JSON text to preserve numeric precision. JSON null is the string `"null"`. SQL NULL remains `null`. Use a lossless JSON parser for exact numbers. The encoded text counts towards the byte budget.

SQL, Elasticsearch and MongoDB equality filters and write keys and values reject JSON numbers outside the JavaScript safe integer range. The tool returns `INVALID_ARGUMENT` with `details.reason` set to `UNSAFE_INTEGER` and the argument path, such as `$.where.*`.

Tool errors retain `isError: true` and text JSON with `code`, `message`, and `requestId`. Recognized errors may include a sanitized `details.reason` and `details.path`. Read errors can also include `details.nextAction`. For example, restart the same list from its first page after `invalid_cursor`, or retry a read later after `queue_full`. Diagnostics omit raw database errors and input values.

## Controlled development/test writes

Use a separate instance, account and genuinely isolated database with [config.write.example.json](examples/config.write.example.json) and the [write guide](docs/WRITES.md). Write operations are available in development and test environments.

Administrators must pre-create the journal directory outside the repository: a real directory owned by the current UID, mode 0700 or stricter, with a trusted path and reliable rename/fsync semantics. Do not use unverified shared/NFS storage; `--check` neither creates nor verifies this directory.

- MySQL and MariaDB require InnoDB, a complete primary key, an integer version and the reviewed [metadata guard](docs/mysql-write-guard.sql). SQLite uses a complete primary key and an integer version on an ordinary table in an existing file.
- Elasticsearch writes one document in an existing concrete index. Supply an ID on insert. For updates and deletes, pass the document’s `_seq_no` and `_primary_term` as `ifSeqNo` and `ifPrimaryTerm` respectively. A field allowlist disables whole-document deletion.
- MongoDB requires a fixed replica-set primary, `_id`, version and transactions. Redis 7+ requires exact string keys, expected value/TTL conditions and a fixed atomic script. No arbitrary SQL/scripts, DDL, bulk writes or upsert.
- Call the engine's `*_prepare_write` to obtain a server-generated `operationId`, valid for 60 seconds by default. Previewing does not modify business data and is not human approval or a backup.
- Each preview durably registers a new operation, even for identical arguments, and consumes journal capacity. Preview tools are therefore annotated as non-read-only, non-idempotent and non-destructive.
- `commit_write` accepts the bound `sourceId` and `operationId`. In approval mode, the client displays the change and waits for confirmation. Repeated commits of the same ID share the approval and result. Inspect `state` / `effect` / `journalDegraded`.
- Timeouts/lost confirmations can yield `unknown_outcome`, not proof that nothing ran. Query `operation_status`; do not retry with a new ID, compensate automatically or delete records. An unknown outcome blocks new writes on its source.
- An unhealthy journal closes writes not yet sent. Confirmed database success remains success with a degradation marker if final journaling fails. See the write guide for capacity, private directory permissions, crash locks, credential rotation and administrator recovery.

No generic rollback, cross-database transactions, cross-instance deduplication or exactly-once guarantee. Production writes, approval independent of the MCP client, Keychain and short-lived cloud credentials are outside the current supported scope.

## Budgets and limitations

Each source inherits `idleTimeoutMs` from the instance by default. Other source defaults are maxRows 200, maxResponseBytes 65536, maxItemBytes 16384, maxRequestBytes 32768, maxConcurrent 2, maxQueued 20, maxConnections 2, connectTimeoutMs 10000, queueTimeoutMs 2000, queryTimeoutMs 5000, maxScanPages 50.

Each process defaults to 8 database connections. Configure the limit with `instance.budgets.maxConnections`. The configuration file size bounds the source list. The legacy `maxSources` field can be omitted. Connection capacity is reserved at dial time. SQL and Elasticsearch sources reserve their configured connection limits. MongoDB reserves its pool plus two monitors for its fixed host. Redis reserves one default connection and additional request-owned capacity for multi-database or write sources. At capacity, the least recently used idle source is closed first, and its slots are released after teardown. Waiting for the previous connection to close and queuing for connection capacity share a single `queueTimeoutMs` deadline. The independent instance query concurrency limit defaults to 4.

Queue waiting counts toward total deadlines. Cancelled queued jobs never run; actual application cleanup retains capacity. Cancellation is not guaranteed to stop database computation immediately. For reads, MySQL uses read-only transactions, streamed native prepared execution and server MAX_EXECUTION_TIME; MongoDB uses batchSize 1/maxTimeMS/cursor cleanup/no read/write retries; Redis disables offline queuing/reconnect and caps its internal queue. Controlled writes use the separate transactions/atomic operations described above, never DML in a read-only transaction.

Instance and source execution permits are acquired together. A request waiting for source capacity does not reserve an instance execution slot, allowing eligible sources to proceed. A pending request counts against both queues; either queue's limit can reject new waiters. queueTimeoutMs covers the single combined wait.

These are acquisition/response limits, **not a hard RSS cap for arbitrary large rows/documents/SCAN replies**. Drivers can decode a single oversized item before checks. Expose only bounded, reviewed fields/views and enforce container/database resource limits. Stdio bounds each newline-delimited message before JSON parsing and uses a fixed-size incomplete-frame buffer; coalesced valid messages are processed separately.

The transport closes when stdout backlog reaches 2 MiB. stderr audit is bounded and best-effort: backpressure or a closed receiver can drop records without terminating MCP. It is not lossless audit storage; the durable write journal is independent.

## Migration from 1.x

1. Provision narrow native read-only accounts. Rotate historical credentials if they entered Git/chat.
2. Configure sources with dedicated database accounts. Use a private local file for inline credentials, or use env/file references.
3. Update client launch arguments and include the required `sourceId`. Use `mysql_select` for structured MySQL reads and enable `mysql_select_raw_sql` when joins or aggregation are needed. Use equality filters for MongoDB and GET fragments for Redis.
4. Remove dependencies on connect/disconnect, legacy write tools, security-mode switching and unbounded hashes/rankings/aggregation. There are no compatibility aliases. Required development/test writes use a separately deployed controlled profile, not the old dynamic interfaces.
5. Run configuration checks and isolated TLS/grant/contract tests before administrator deployment. Stop on failure; do not restore unsafe defaults as a rollback.

Legacy DB_MCP_CONFIG_PATH/security-mode/connection/budget environment variables no longer modify configuration. The 1.x implementation and its dedicated tests are isolated under `legacy/`, outside the v2 executable and release package. Active concurrency/timeout utilities and their tests remain under `src/`. The legacy `config.json.example` is replaced by the new template; local configuration is not automatically migrated/read.

## Configuration diagnostics and editor support

`npm run build` generates `dist/config/config.schema.json` for editor completion and npm packaging. Edit your `config.json` to configure db-mcp. The `$schema` reference is optional and can use an absolute path if you move the configuration. `node dist/index.js --print-config-schema` prints the current schema. `--check` reports enabled tools on success or redacted paths and stable reason codes on failure.

The wizard selects direct or SSH access before database addresses, explaining which machine must resolve/reach the destination. Passwords are single-line only. The terminal enables bracketed paste, keeps a complete paste hidden and cancels multiline pastes; use a terminal supporting bracketed paste and avoid multiline secrets.

MongoDB `find/find_one` results now use canonical Extended JSON, retaining BSON type tags, ObjectIds, non-finite numbers, regular expressions and binary subtypes. Legacy BSON Undefined is returned as `{"$undefined":true}`. A BSON date outside the JavaScript Date range causes the read to return `BSON_DATE_OUT_OF_RANGE`. Decode Extended JSON rather than assuming every numeric field is a JSON number. Equality-filter inputs are unchanged. MySQL JSON columns follow the text contract above; Redis uses bounded base64 fragments.

A MongoDB source can opt into `"requireIndexedReads": true` (default false). The same authorized query is checked using its winning plan before reading; collection scans and unrecognized plans return `QUERY_REQUIRES_INDEX`. This does not expand access or expose internal plans, and does not freeze indexes/plans between inspection and execution. Validate indexes and grants with the target server version before enabling it.

## Development

CI compares the generated schema with the configuration definition using `npm run schema:check`. Certificate tests use the local `openssl` command to issue temporary certificates. Oracle TCPS tests also require `DB_MCP_ORAPKI` or Java with `DB_MCP_ORACLE_PKI_JAR`.

```bash
npm test
# Separate reports: npm run test:current / npm run test:legacy
npm run schema:check
npm run test:integration
npm audit --omit=dev --registry=https://registry.npmjs.org
npm pack --dry-run --ignore-scripts
npm run verify:artifact
```

Default tests include unit tests, real stdio processes and temporary SQLite files on supported Node versions. `npm run test:integration` covers SQLite and disposable MySQL, MariaDB, PostgreSQL, ClickHouse, Redis, MongoDB and Elasticsearch containers. See [validation evidence](docs/VALIDATION.md) for the separate Oracle image and test command. Cleanup targets only the test's containers/anonymous volumes/temp files; image caches remain. No existing databases are accessed. Authorization controls include native CRUD succeeding for the same account while default/explicit read-only MCP rejects writes and leaves data unchanged.

Current test environments, results, artifacts and remaining gaps are maintained in [validation evidence](docs/VALIDATION.md). Offline `--check` does not establish real SSH/VPN, database TLS/grants, client or remote CI acceptance.

[Support the project](docs/SPONSOR.en.md) · MIT · Issues and pull requests welcome.
