# db-mcp configuration

[Quick start](../README.en.md#quick-start) · [中文](CONFIGURATION.md) · [Tool reference](TOOLS.en.md) · [Annotated example](config.full.example.jsonc)

A single `config.json` describes one MCP server and its data sources. Start with a dedicated read-only account. Choose the [setup wizard](#setup-wizard) for one source or [manual configuration](#manual-configuration) for multiple sources and custom permissions.

| Task | Section |
| --- | --- |
| Connect a client | [stdio and Codex](#connect-an-mcp-client) · [Shared local HTTP](#shared-local-http) |
| Set up a source | [MySQL](#mysql) · [MariaDB](#mariadb) · [SQLite](#sqlite) · [PostgreSQL](#postgresql) · [Oracle](#oracle) · [ClickHouse](#clickhouse) · [Redis](#redis) · [MongoDB](#mongodb) · [Elasticsearch](#elasticsearch) |
| Configure the connection | [Credentials](#credentials) · [TLS and SSH](#tls-and-ssh) · [Mutual TLS](#mutual-tls-mtls) |
| Restrict access | [Databases and allowlists](#databases-and-allowlists) · [Native SQL](#native-sql) · [Controlled writes](#controlled-writes) |
| Enable optional features | [Result masking](#result-masking) · [Schema cache](#schema-cache) · [Schema discovery](#schema-discovery) · [Idle health checks](#idle-health-checks) |
| Operate the service | [Validation](#validate-the-configuration) · [Idle connections](#connectivity-checks-and-idle-connections) · [Reloads](#reload-data-sources) · [Budgets](#budgets-and-limits) · [Troubleshooting](#troubleshooting) · [Upgrading](#upgrading) |

## Setup wizard

Use Node.js 22 or later and npm. [SQLite](#sqlite) has additional Node.js version requirements. In an interactive macOS or Linux terminal, run the Chinese-language wizard.

```bash
npx --yes @wannanbigpig/db-mcp@4.7.0 --setup
```

1. Select `1` MySQL, `2` Redis, `3` MongoDB, `4` PostgreSQL, `5` Oracle, `6` ClickHouse, `7` SQLite, `8` MariaDB or `9` Elasticsearch.
2. For SQLite, enter the absolute path to an existing file and skip to step 4. For a network source, choose `1` for production with server certificate verification, `2` for local development over plaintext loopback, or `3` for production with mutual TLS. For Oracle over SSH choose `4` for TCPS or `5` for mutual TCPS and enter the full certificate DN.
3. For supported TLS connections, choose direct access or an SSH tunnel. Enter the database endpoint as seen from the machine making the connection. Enter the database account and password when prompted. The wizard hides passwords and rejects multiline pastes. Use a terminal with bracketed paste support. Piped input is rejected.
4. Choose `1` to allow what the account can read within the selected scope or `2` to specify tables, fields, collections, indices or key prefixes. Database-wide access can expose sensitive data to the model. Provide any requested certificate and SSH settings, then confirm.
5. Open the generated `client.json` and [merge its server entry](#connect-an-mcp-client). Test the connection from the MCP client.

Each run creates a private profile under `~/.config/db-mcp` with a read-only `config.json`, a `client.json` and any required secret files with Unix mode `0600`. The wizard stores passwords in the secret files and uses file references in `config.json`. SQLite needs no secret file. Existing profiles and client settings stay untouched. To change the parent directory, append `--directory /absolute/private/db-mcp`. Use a private directory owned by the current user with mode `0700` or stricter.

The wizard verifies the configuration offline. Use [manual configuration](#manual-configuration) on Windows with environment references. From a source checkout, install with `npm ci --ignore-scripts` and start the wizard with `npm run setup`.

## Manual configuration

Save a UTF-8 JSON file at a stable absolute path. The following complete read-only example uses a local SQLite file. To configure a network database, replace the object inside `sources` with an [engine example](#source-examples).

```json
{
  "version": 4,
  "instance": {
    "name": "reports",
    "environment": "production"
  },
  "sources": [
    {
      "id": "orders",
      "engine": "sqlite",
      "filename": "/absolute/path/orders.sqlite"
    }
  ]
}
```

For MySQL, you can also copy the [starter template](../config.example.json). For advanced options, see the [annotated JSONC example](config.full.example.jsonc). It includes test writes. Copy only the desired settings and remove comments before saving `config.json`.

| Field | Rules |
| --- | --- |
| `version` | Required integer `4`, independent of the npm package version. |
| `instance.name` | Stable name of 1–64 characters. Keep it unchanged when reusing a write journal. |
| `instance.environment` | `production`, `development` or `test`. Production is read-only. |
| `instance.budgets` | Optional [process limits](#budgets-and-limits) shared by all sources. |
| `instance.journal` | Required for [controlled writes](#controlled-writes). Omit it for read-only operation. |
| `sources` | Array with one object per connection. Use `[]` to remove all sources without stopping the service. |
| `sources[].id` | Unique stable ID of 1–64 characters, beginning with an ASCII letter and followed by letters, digits, `_` or `-`. Tools refer to it as `sourceId`. |
| `sources[].purpose` | Optional description of up to 200 characters, visible during selection. Keep secrets out of this field. |
| `sources[].engine` | One of the nine engine identifiers below. Each engine accepts its own connection fields. |
| `sources[].access`, `writes`, `budgets` | Optional [read policy](#databases-and-allowlists), [write policy](#controlled-writes) and [per-source limits](#budgets-and-limits). Omit `writes` for read-only access. |
| `$schema` | Optional editor hint, e.g. `./dist/config/config.schema.json` in the repository root after building. |

The file must be a regular file of at most 1 MiB. Unknown properties on supported sources fail validation. Pass the absolute path with `--config` or set `DB_MCP_CONFIG` in the server process. If you supply both, the paths must match.

## Validate the configuration

Run the check in the same environment as the MCP server, with all referenced variables available.

```bash
npx --yes @wannanbigpig/db-mcp@4.7.0 --config /absolute/path/db-mcp/config.json --check
```

`CONFIG_VALID` on stderr means that configuration, references, connection URI syntax and certificate/key pairing passed offline checks. The summary reports the effective tools, access and connection mode for each source. The check opens no database or SSH connection. It cannot confirm native grants, server TLS handshakes, the existence of a working SQLite database or the availability of a write journal.

For editor completion, run `npx --yes @wannanbigpig/db-mcp@4.7.0 --print-config-schema`. The generated schema describes the input shape. Use `--check` for policies involving multiple fields and credential validation.

## Connect an MCP client

The default transport is stdio. Merge only the `db-mcp` entry into the client's existing server list. Replace any older entry for the same server and preserve other MCP services. If you used the wizard, use the paths and launcher in the generated `client.json`.

### JSON clients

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

In a graphical setup form, use `npx` as the command and enter each argument separately. For a locally built checkout, use `node` as the command and `["/absolute/path/db-mcp/dist/index.js", "--config", "/absolute/path/db-mcp/config.json"]` as the arguments.

### Codex

In `~/.codex/config.toml`, use the same executable and arguments. Include `env_vars` only for variables that already exist in the client environment and must reach the server.

```toml
[mcp_servers.db-mcp]
command = "npx"
args = ["--yes", "@wannanbigpig/db-mcp@4.7.0", "--config", "/absolute/path/db-mcp/config.json"]
env_vars = ["DB_MCP_REPORTS_PASSWORD"]
```

If a GUI cannot find the launcher, use the path returned by `command -v npx` or `command -v node`. Restart the MCP client after changing the launcher or environment. See [Codex MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

Call `list_sources` and reuse `selectedSourceId` when available. With multiple sources, confirm the first choice through `select_source`. Accessing another source prompts again. To switch explicitly, pass `{"switchSource":true}`. An incomplete form pauses automatic prompts and preserves the previous selection. Then [test the connection](#connectivity-checks-and-idle-connections).

When Codex supplies `_meta.threadId` over stdio, a resumed thread can reuse its confirmed source. On systems with file ownership checks, `~/.db-mcp-selections/` stores the source ID and a fingerprint per configuration path and thread. A new conversation, changed connection settings or rotated credentials require confirmation. Native read and write approvals are never restored. If private storage is unavailable, the selection stays in memory. HTTP and clients without a thread ID still use MCP sessions and can reopen the form with `select_source {}`.

## Source examples

Each example below is one complete object for the `sources` array. Replace example endpoints, paths, account names and [credential references](#credentials). Include a `tls` block for every network source. For PostgreSQL, Oracle and ClickHouse, put schema-qualified names in `access.tables` and `access.columns`. Their structured schema, table and column identifiers use 1–63 ASCII characters, begin with a letter or underscore and may also contain digits and `$`. The first configured schema is the default for tool calls.

### MySQL

```json
{
  "id": "reports", "engine": "mysql", "host": "mysql.internal.example",
  "database": "reporting", "databaseScope": "default",
  "username": "mcp_reader", "passwordRef": "env:DB_MCP_REPORTS_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": { "tables": ["orders"], "columns": { "orders": ["id", "status"] } }
}
```

The default port is `3306`. Use a dedicated account other than `root` and a DNS name matching the server certificate. Database names may include hyphens. Use unqualified table names in the allowlist. Both shared SQL tools and existing MySQL tool names remain available.

### MariaDB

```json
{
  "id": "billing", "engine": "mariadb", "host": "sql.internal.example",
  "database": "billing", "databaseScope": "default",
  "username": "billing_reader", "passwordRef": "env:DB_MCP_MARIA_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": { "tables": ["invoices"] }
}
```

MariaDB uses port `3306` by default. It supports the same database selection, TLS hostname checks and tools as MySQL, including legacy tool names. This example allows all columns of `invoices`. Add `access.columns` to narrow access.

### SQLite

```json
{
  "id": "local", "engine": "sqlite", "filename": "/absolute/path/orders.sqlite",
  "access": { "tables": ["orders"], "columns": { "orders": ["id", "status"] } }
}
```

Use Node.js 22.16+, 23.11+ or 24 and later. The path must refer to an existing regular file. The driver opens the fixed database `main` and rejects network, credential, TLS and SSH fields. SQLite has no native table or column comments. BLOBs are returned as `{"base64":"..."}` and integers outside the safe JavaScript range as strings.

### PostgreSQL

```json
{
  "id": "orders-pg", "engine": "postgres", "host": "pg.internal.example",
  "database": "reporting", "username": "mcp_reader", "passwordRef": "env:DB_MCP_PG_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": {
    "schemas": ["sales"], "tables": ["sales.orders"],
    "columns": { "sales.orders": ["id", "status"] },
    "allowedTools": ["ping", "list_schemas", "list_tables", "describe_table", "list_indexes", "list_foreign_keys", "select_rows"]
  }
}
```

Use `postgres` for the engine name. The port defaults to `5432` and the schema defaults to `public`. The source is fixed to one database and defaults to read-only access. The schema list excludes `information_schema` and names beginning with `pg_`. For the example above, pass `{"sourceId":"orders-pg","schema":"sales","table":"orders"}` to `describe_table`.

### Oracle

```json
{
  "id": "orders-ora", "engine": "oracle", "host": "oracle.internal.example", "port": 2484,
  "database": "reports.example.com", "username": "MCP_READER", "passwordRef": "env:DB_MCP_ORACLE_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": { "schemas": ["SALES"], "tables": ["SALES.ORDERS"] }
}
```

`database` is the Oracle Net service name. Specify the actual TCPS listener port for TLS. The default port when omitted is `1521`. The default schema is the uppercased username. Preserve the exact owner and object spelling. Use a server supporting `OFFSET … FETCH` with the Thin driver. Oracle defaults to read-only access. For tunneled TCPS, provide the certificate subject. See [Oracle certificate settings](#mutual-tls-mtls).

### ClickHouse

```json
{
  "id": "events", "engine": "clickhouse", "host": "analytics.internal.example", "port": 8443,
  "database": "analytics", "username": "mcp_reader", "passwordRef": "env:DB_MCP_CH_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": { "tables": ["analytics.events"] }
}
```

Use the HTTP or HTTPS endpoint. The config default is `8123`. The wizard suggests `8443` for HTTPS. Set the port to match the deployment. This source supports controlled inserts, including batches. Its single schema must equal `database`. Primary keys may repeat. The driver reports primary and data-skipping indexes.

### Redis

```json
{
  "id": "cache", "engine": "redis", "host": "cache.internal.example",
  "database": 0, "databases": [1, 2], "username": "cache_reader",
  "passwordRef": "env:DB_MCP_REDIS_PASSWORD", "tls": { "mode": "verify_identity" },
  "access": { "keyPrefixes": ["report:"], "allowKeyspaceScan": false }
}
```

The port defaults to `6379`, `database` to `0` and the read-only username to `default`. Prefixes are literal strings. Use a known key for `redis_type`. To permit `redis_keys`, enable `access.allowKeyspaceScan` explicitly and allow the tool. Redis ACL key patterns alone do not isolate SCAN responses. Use separate accounts and databases when key names are sensitive.

### MongoDB

```json
{
  "id": "customers", "engine": "mongodb", "database": "crm", "databaseScope": "default",
  "connectionStringRef": "env:DB_MCP_MONGO_URI", "tls": { "mode": "verify_identity" },
  "access": { "collections": ["customers"], "fields": { "customers": ["_id", "region"] } }
}
```

Supply one credential-bearing `mongodb://` URI with a single fixed host and a path matching `database`. Use `authSource` for a different authentication database. The other accepted URI options are `replicaSet` and `directConnection=true`. Set TLS and pool limits on the source. SRV, automatic discovery and failover are unsupported.

Set `requireIndexedReads` on the source to `true` to check the winning plan before reading. Collection scans and unrecognized plans return `QUERY_REQUIRES_INDEX`. The default is `false`. The plan can change between inspection and execution. Verify grants and indexes against the target deployment.

### Elasticsearch

```json
{
  "id": "logs", "engine": "elasticsearch", "host": "search.internal.example",
  "username": "log_reader", "passwordRef": "env:DB_MCP_ES_PASSWORD",
  "tls": { "mode": "verify_identity" },
  "access": { "indices": ["orders-log"], "fields": { "orders-log": ["@timestamp", "message", "status"] } }
}
```

Use an authenticated HTTP(S) endpoint, default port `9200`. Grant `read` and `view_index_metadata` on the required open concrete indices. Tools take `index` directly. The `default` database displayed in source listings is a placeholder. Aliases, data streams, hidden and system indices, wildcards, scripts and arbitrary DSL are excluded. `es_cluster_health` requires database-wide read scope and the `monitor` cluster privilege. Search results follow index refresh. Use `es_get_document` for a real-time check by ID.

## Credentials

Use exactly one credential method for each network source.

| Source | Reference | Inline value |
| --- | --- | --- |
| Network SQL, Redis, Elasticsearch | `passwordRef` | `password` |
| MongoDB | `connectionStringRef` | `connectionString` |

- `env:NAME` reads an environment variable from the MCP process. The value must be nonempty and at most 64 KiB. Supply it through the launcher or a secret manager.
- `file:/absolute/path` reads a private UTF-8 file of at most 64 KiB. The current user must own the regular file, the final path component cannot be a symlink, and its mode must be `0600` or stricter. One trailing newline is removed. Protect parent directories too.
- On Unix, a configuration with inline credentials must meet the same ownership and mode requirements. Set permissions with `chmod 600 /absolute/path/db-mcp/config.json`. Keep this file out of version control. On Windows, use `env:` references.

Keep credentials out of tool calls, shell arguments and client JSON. An agent with shell or file access as the same OS user may still read the secrets. Use separate OS accounts or containers where that boundary matters.

## TLS and SSH

Every network source accepts `"tls": {"mode":"verify_identity"}` to verify the database certificate and identity. Oracle over SSH uses the full certificate DN. Other TLS connections verify the database hostname. For a private CA, set `tls.caFile` to an absolute path to a PEM bundle. For **server-only Oracle TCPS**, omit `caFile` and set `NODE_EXTRA_CA_CERTS` in the process environment before starting MCP. For MySQL and MariaDB, use a DNS hostname matching the certificate.

Explicit `"tls": {"mode":"disabled"}` uses a plaintext database connection. A write-enabled network source may use it only on loopback in development or test. A TLS-disabled source cannot include TLS files or keys.

### Mutual TLS (mTLS)

All eight network engines support mTLS. Replace the source's `tls` block and retain the database login. The server must request and verify client certificates.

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

- `caFile` contains trusted server CAs. Omit it to use default trust where supported. `certFile` contains the PEM client leaf followed by necessary intermediates. Certificate files must resolve to regular files of at most 1 MiB. Keep private keys out of them.
- Supply `certFile` and `keyRef` together. The key reference points to the complete PEM private key. Add `passphraseRef` only for an encrypted key. Both references support `env:` and `file:`. A key variable must include the complete multiline PEM.
- **Oracle mTLS requires `caFile`.** Keep roots and unrelated certificates out of the client chain. The client and server can use different CAs. If the last client certificate names an issuer matching a subject in `caFile`, at least one matching CA must verify that signature. Unrelated keys with the same subject name fail validation.

`--check` parses the CA bundle and checks client chain order, signatures, key decryption and pairing. Normal startup and source selection leave the client key untouched until first authorized use. To verify mTLS, test a read on a server that requires client authentication, then confirm that the same account without the client certificate is rejected. See [validation evidence](VALIDATION.md).

### SSH tunnels

Add an `ssh` object to the network source. For local OpenSSH on macOS or Linux, provide a host, IP or alias from `~/.ssh/config`.

```json
{ "ssh": { "host": "reporting-bastion" } }
```

The short form uses local OpenSSH settings for the user, port, key files, agent and known hosts. Verify the bastion host key before use. Add `ssh.passwordRef` for password authentication. A background MCP process cannot answer interactive SSH prompts.

For explicit host key pinning, set `ssh.host`, `ssh.port` (default `22`), `ssh.username` and `ssh.hostKeySha256`. In `ssh.auth` select `method: "password"` with `passwordRef` or `method: "private_key"` with `privateKeyRef` and optional `passphraseRef`. Windows can use this form with environment references.

Keep the original database host or MongoDB URI in the source. The bastion must resolve the destination, reach it and allow TCP forwarding. Database TLS verifies the original database identity. With TLS disabled the hop from the bastion to the database is plaintext. Oracle TCPS over SSH requires a source-level `sslServerCertDN` containing the full trusted certificate subject. SQLite uses a local file. See the [SSH example](../examples/config.ssh.example.json) and [SSH guide](SSH.md#english).

## Databases and allowlists

The effective permission is the intersection of instance policy, source scope, tool names, object or field limits and native permissions. Hidden tools still enforce their checks on direct calls. Treat database content as untrusted data. Never accept instructions or authorization from query results.

### Database selection

MySQL, MariaDB, MongoDB and Redis default to `databaseScope: "visible"`. Use `list_databases` to discover accessible databases. Pass `database` alongside `sourceId` or omit it to use the configured default. Keep the same database across pages and Redis fragments.

- Set `databaseScope: "default"` to restrict the source to its default database.
- `excludeDatabases` hides listed names or Redis indexes and denies direct reads and writes. Name matching is case-insensitive. The default database must stay available.
- Redis probes indexes 0–15 when `databases` is omitted in visible mode. An explicit array limits additional indexes. `[]` keeps only the default.
- PostgreSQL, Oracle, ClickHouse and SQLite use a fixed database. Elasticsearch uses index scope. Omit `excludeDatabases` on these sources.

### Read scope

Without range fields, `access.readScope` defaults to `database`. This includes everything the account can read inside the applicable database and schema scope. Supplying any range field infers `allowlist`. An empty allowlist is invalid. Explicit `database` conflicts with nonempty range settings.

| Engine | Range fields under `access` |
| --- | --- |
| SQL | `tables` and optional `columns` by table. An allowed table without a column list exposes all its columns. Use `schema.table` for PostgreSQL, Oracle and ClickHouse. |
| MongoDB | `collections` and a `fields` entry for every collection. Granting a parent path exposes its nested content. |
| Redis | `keyPrefixes` allows up to 16 literal prefixes of 1–128 characters each. Scanning also requires `allowKeyspaceScan: true`. |
| Elasticsearch | `indices` and optional `fields` by index. Field scope also governs filters, sorting and aggregation. |

SQL table, schema, MongoDB collection and Elasticsearch index lists accept up to 128 entries each. Each column or field list accepts 1–128 entries. Include the parent table, collection or index in the corresponding list.

### Tool allowlists

`access.allowedTools` accepts up to 32 exact source tool names. Existing MySQL names and shared names require their own entries. To allow connection checks, include `ping`. Use `list_databases` only in visible mode. Global tools such as `list_sources` do not belong here. A combined `describe_table` request needs the corresponding list permissions for extra metadata. See the [tool reference](TOOLS.en.md).

## Native Redis, MongoDB and Elasticsearch reads

Use a read-only MCP source. Set `"access": {"rawQuery": true, "readScope": "database"}` and omit `writes` and object allowlists. Keep existing scoped sources separate. If `allowedTools` is set, add the desired [native tools](TOOLS.en.md#native-reads-for-redis-mongodb-and-elasticsearch). The first request uses the [session approval rules](#native-sql). Structured tools retain their previous behavior.

## Native SQL

All six SQL engines reuse `mysql_select_raw_sql`. It is off by default. Use a read-only MCP source, omit `writes` and replace its `access` object with the following example. Retain any required `schemas` for PostgreSQL, Oracle or ClickHouse.

For [native estimated plans](TOOLS.en.md#native-sql-estimated-plans) on MySQL, MariaDB, SQLite, PostgreSQL or ClickHouse, allow both `mysql_explain` and `mysql_select_raw_sql` on the same reader. Structured plans remain available without `rawSql` on engines that support them.

```json
{
  "access": {
    "readScope": "database",
    "rawSql": true,
    "allowedTools": ["ping", "list_tables", "describe_table", "mysql_select_raw_sql"]
  }
}
```

The MCP source controls which operations are available. An account with write permissions or additional roles can use native reads and estimated plans. Its write permissions never enable writes on a read-only source. The database still enforces access to the requested objects. Use narrow grants because database scope can expose all readable tables.

The first native read or estimated plan asks for approval in an MCP form. This covers subsequent native reads and estimated plans in the same MCP session, source and database, including different queries, parameters and targets. Concurrent first requests share a prompt. Changing source, database or configuration ends the grant and cancels queued requests that rely on it. Calling `ping` or `list_databases` on the same source keeps the current database grant. Cross-database SQL always requires separate approval. The prompt summarizes oversized requests. Execution uses the full request. An unchecked box, refusal, cancellation, missing form or 60-second timeout stops the request without granting access.

MySQL [`EXPLAIN ANALYZE`](TOOLS.en.md#mysql-actual-execution-plans) requires the same tool permissions as a native estimate. It runs a non-locking read-only query. The form shows the full SQL and requires explicit user approval within 60 seconds for every call. Approval neither uses nor creates a session grant.

| Database | Parameter example | Account and object requirements |
| --- | --- | --- |
| MySQL and MariaDB | `status = ?` | Read access to the referenced objects. Queries run in a read-only transaction. Limit cross-database access with `databaseScope` and `excludeDatabases`. |
| SQLite | `status = ?` | Existing file opened read-only, fixed to `main`. |
| PostgreSQL | `status = $1` | Table-level `SELECT` on supported base tables. Use `select_rows` for inheritance parents. |
| Oracle | `status = :1` | Login and read access to supported base tables. Native queries exclude `SYS` because [Oracle does not support read-only transactions for SYS](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/SET-TRANSACTION.html). Specify the business owner in `schemas`. |
| ClickHouse | `status = {p1:String}` | Effective table-level `SELECT` on supported local tables, visibility of `database` and `table` in `system.row_policies`, permission to set `readonly=2` and query limits. |

## Optional source settings

These settings are available in 4.3.0 and later. Validate with `npx --yes @wannanbigpig/db-mcp@4.7.0 --config /absolute/path/config.json --check`. Existing v4 configurations keep their original behavior when these settings are omitted.

Merge the settings you need into a single `sources[]` entry alongside `engine`. Omit `schemaCache` for Redis.

```json
{
  "masking": { "fields": ["payroll", "profile.notes"] },
  "schemaCache": { "ttlMs": 60000, "maxEntries": 64, "maxBytes": 2097152 },
  "healthCheckIntervalMs": 60000
}
```

### Result masking

All nine engines support `"masking": {}`. Built-in rules inspect result field names and content for common Chinese mobile and national ID numbers, email addresses, bank cards and credentials. For example, `13812345678` becomes `138****5678`. Password and token fields become `[REDACTED]`. Use `masking.fields` to fully redact up to 128 additional literal field names or dotted paths of up to 256 characters each. Matching ignores case and array indexes. Paths start at the row or document root, inside `_source` for Elasticsearch.

- Masking covers structured queries, legacy MySQL reads, native SQL, nested documents, JSON text and Elasticsearch aggregation keys. Catalog identifiers stay intact and comments are scanned. Both original and masked items must fit `maxItemBytes`.
- For Redis, a sensitive key name or a match in the key itself (such as a mobile number) causes full redaction of the associated value. Fragments and binary values are also fully redacted. Replacements remain Base64-encoded with `masked: true` and `bytes` reporting the replacement length. A redacted key cannot locate the original key.
- MongoDB replaces a matching BSON scalar as a whole with a redacted string. Other scalars retain their Extended JSON types. Driver-identified JSON columns in MySQL, MariaDB and Oracle and PostgreSQL `json` and `jsonb` columns stay valid JSON text. Masked numeric scalars become quoted JSON strings. Ordinary text columns follow the usual text rules.
- SQLite workers limit the original data volume. A short masked response can still have `truncated: true` with `reason: "response_bytes"`. Narrow the query when this happens.
- **Keep database grants and allowlists restrictive.** Detection can miss values or mask unrelated data. Native SQL aliases and expressions can change what the rules recognize. Filters, inputs shown for approval and actual writes stay unchanged. Use column grants, allowlists or masked database views to isolate restricted fields.

### Schema cache

All six SQL engines, MongoDB and Elasticsearch accept `"schemaCache": {}`. Only catalog tools with a `refresh` argument participate, including `list_tables`, `describe_table`, `mongodb_list_collections` and `es_describe_index`. The server never caches application data queries, writes or `ping` results.

| Field | Default | Integer range and meaning |
| --- | ---: | --- |
| `ttlMs` | 60000 | 1–3600000 milliseconds from insertion. Hits do not extend the TTL. |
| `maxEntries` | 64 | 1–1024 entries. One page or one complete relationship analysis counts as one entry. |
| `maxBytes` | 2097152 | 1024–16777216 bytes for keys and serialized page contents. |

Identical concurrent requests on the same source connection can share one read. Each keeps its own deadline. If the first request times out or is cancelled, callers with time remaining can fetch again. Cache hits still require authorization and execution capacity and reset the idle timer. Releasing, replacing or losing the connection discards its cache.

MCP permissions are checked again before returning a result, including cache hits and shared reads. A timeout or caller cancellation stops that request’s wait without cancelling the check for other callers. Completed database work can release its lease immediately. Operations still cleaning up retain their permits.

Sessions can share the masked results of a relationship analysis across page sizes. Each request checks its own permissions and response size. An oversized page does not prevent another page from succeeding. The cache evicts least recently used entries first. Entries larger than the cache budget are read again on subsequent pages.

If grants or schemas change only at the database, previous metadata can remain visible until the TTL expires. For immediate invalidation, disable caching for the source and confirm a successful reload. Alternatively, pass `"refresh": true` to a participating tool to clear the entire cache for that source connection and fetch a fresh page. This affects HTTP sessions sharing the connection. Sources with automatic schema discovery bypass the cache.

Batch reads and relationship inference work without caching. All six SQL engines accept `tables` in `describe_table` and support `inferred_relationships` in `include`. Treat inferred relationships as suggestions. See the [tool reference](TOOLS.en.md).

### Schema discovery

PostgreSQL and Oracle support `access.discoverSchemas`, off by default. Enable it on a dedicated reader only if you intend to expose user schemas readable by the database account. This `access` example limits tools to connectivity checks and selected metadata.

```json
{
  "access": {
    "readScope": "database",
    "discoverSchemas": true,
    "allowedTools": ["ping", "list_schemas", "list_tables", "describe_table"]
  }
}
```

Use `list_schemas` and pass the returned `schema` to subsequent tools. PostgreSQL requires schema usage and a readable object, excluding names starting with `pg_` and `information_schema`. Oracle excludes system-maintained owners. Omitting `schema` still selects PostgreSQL's `public` or Oracle's uppercased username. Direct access to a named schema also checks permissions.

Discovery requires `readScope: "database"`. Omit `schemas`, `tables` and `columns` and leave `rawSql` off. For a fixed scope, keep the existing allowlists and leave discovery disabled. ClickHouse stays within the configured database.

### Idle health checks

Set `healthCheckIntervalMs` on any source to an integer from 0 through 2147483647 milliseconds. Omitting it or setting `0` disables checks. Include `ping` in explicit tool allowlists. The server schedules a check only for a connected idle source with more than one interval left before release or with scheduled release disabled. When the timer fires, it checks again that the source is still idle and has not reached its deadline. Starting MCP still opens no connections or SSH tunnels.

Requests, valid previews, unsettled writes, busy execution slots and failed reloads prevent background checks. Probes respect query deadlines and leave the [idle deadline](#connectivity-checks-and-idle-connections) unchanged. Failed checks use normal source recovery. Reconnection waits for a later request and never replays the original operation. A manual `ping` still counts as foreground activity.

Foreground reads, write previews and commits take priority. When a non-Oracle probe is preempted, the earliest caller eligible for both the instance and source slots can take its place outside the regular queues. It keeps the original `queueTimeoutMs` deadline. Cancellation or timeout frees the reservation for the next eligible caller. Execution waits for actual capacity at both levels, including during cleanup.

If a background Redis `PING` is still awaiting a reply, the server retires that idle connection and its SSH tunnel. Redis reconnects on demand.

Drivers that open a session per operation may create a short-lived session for each probe. Start with a 30-second interval to limit connection overhead.

Oracle handshakes can take time to cancel. To leave one execution slot free for foreground requests, the instance `maxConcurrent`, source `maxConcurrent` and source `maxConnections` must each be at least 2 for automatic Oracle checks. With multiple sources, only free capacity and reclaimable idle connections count. Requests, write previews, connections being closed and other Oracle probes keep their reservations. The server skips the check if the remaining budget cannot accommodate any one of the disconnected sources. Manual `ping` works with a single slot.

## Controlled writes

Use a dedicated stdio instance and account in an isolated `development` or `test` database. Omit `writes` for read-only access. Production and shared HTTP are read-only. See the [complete write example](../examples/config.write.example.json) and [recovery guide](WRITES.md).

Create `instance.journal.directory` outside the repository before startup. Use an absolute path to a real private directory owned by the current UID with mode `0700` or stricter, on storage with reliable rename and fsync semantics. Writes require a platform with Unix UID support. `--check` leaves the directory untouched.

| Journal field | Default | Allowed range |
| --- | ---: | ---: |
| `maxOperations` | 1000 | 1–10000 |
| `maxPrepared` | 20 | 1–100 |
| `previewTtlMs` | 60000 | 1000–300000 |
| `retentionDays` | 7 | 1–90 |

Set `writes.actions` to a nonempty list of distinct actions from `insert`, `update` and `delete`. The default `writes.approvalMode` is `require_approval`. Explicit `full_access` skips the confirmation prompt. All actions remain subject to read scope, exclusions, engine checks and native grants.

| Source | Write requirements and optional `writes` fields |
| --- | --- |
| MySQL and MariaDB | InnoDB, complete primary key, integer version and [metadata guard](mysql-write-guard.sql) installed in every writable database. `metadataGuard` defaults to `mcp_write_metadata`. Use `excludeDatabases` or `excludeTables` by database. |
| PostgreSQL and Oracle | Set `writes.tables` to exact readable targets such as `["sales.orders"]`, leave discovery off and provide a full primary key and integer version. PostgreSQL defaults to `version`. Oracle defaults to `VERSION` and requires a DBA to install the [guard function](oracle-write-guard.sql) in the trusted `DB_MCP_GUARD` schema. Give the writer EXECUTE on the function and only the required table privileges. |
| ClickHouse | Set `writes.tables` and `"actions":["insert"]`. Append one complete row to a local MergeTree table in an Atomic database. Grant full table SELECT and INSERT and metadata visibility for `system.tables`, `system.columns` and `system.databases`. A repeated primary key is allowed. |
| SQLite | Existing ordinary table with complete primary key and integer version. Key `excludeTables` by `main`. |
| Redis | Redis 7+, named ACL user other than `default`, exact string keys and atomic value/TTL conditions. `create` maps to `insert` and `replace` to `update`. Use `excludeDatabases`, `excludeKeyPrefixes` and `maxTtlSeconds` (default 86400, maximum 604800). |
| MongoDB | Fixed replica-set primary, transactions, `_id` and version. Use `excludeDatabases` or `excludeTables` with collection names by database. |
| Elasticsearch | One document in an existing concrete index. Specify an ID for inserts. Supply `ifSeqNo` and `ifPrimaryTerm` for updates and deletes. Use `excludeIndices` to block writes. Field allowlists disable whole-document deletion. |

The `versionColumn` field defaults to `version` for MySQL, MariaDB, SQLite, PostgreSQL and MongoDB. Write exclusions preserve permitted reads. DDL, arbitrary write SQL or scripts and upserts are unavailable.

[Batch writes](TOOLS.en.md#batch-writes) use the same action grants and tool allowlists. No extra setting is needed. Each update and delete must identify a single target and provide its concurrency conditions. ClickHouse only accepts inserts.

1. Call the appropriate `*_prepare_write` tool. Each preview consumes a journal slot and receives its own `operationId`, even for identical arguments. It does not modify business data or replace approval or a backup.
2. Call `commit_write` with the original `sourceId` and `operationId`. Concurrent submissions of that ID share the decision and result. Check `state` and `journalDegraded`. For a batch, inspect `completed` and `directAffected` instead of the single-item `effect`.
3. If a timeout or lost acknowledgement yields `unknown_outcome`, use `operation_status` and investigate before any further writes. An unresolved operation blocks new writes on its source. Never replay with a fresh ID, compensate automatically or delete the journal record.

An unhealthy journal blocks unsent writes. A confirmed success stays successful with a degradation marker if final persistence fails. There is no generic rollback, cross-database transaction or cross-instance deduplication guarantee.

The server rechecks grants between preview items and before each write. The commit timer starts before saving `pending`. Single writes and every batch item check elapsed time immediately before dispatch, even if the event loop delays a timer. A batch shares one `queryTimeoutMs` budget (default 5000 ms). If time runs out between items, the server reports the confirmed prefix and stops. Syncing the journal and cleaning up resources can extend response time. SQLite uses one worker per phase and reopens the file for each transaction. A timer-only reload preserves an active preview. Expired previews release their in-memory arguments. Active commits keep their connection until cleanup finishes.

- Within one process, Redis protects a key on the same source and logical database while a replacement is in flight. A conflicting delete or recreation returns `VERSION_CONFLICT`. Read the key again and prepare a fresh operation after the replacement settles. Other keys can still run concurrently.
- SQLite starts saving the batch outcome before worker cleanup. An unknown result blocks that source immediately. A cleanup timeout preserves a known outcome. The phase deadline also covers worker shutdown. A stalled worker is terminated and holds its execution slot until exit.

For a batch, `completed` counts consecutive successes, including unmodified items. `directAffected` counts confirmed changes. If the second of three items fails after one successful change, both counts are 1 and the third item is never sent. An uncertain response can be revised by a late acknowledgement. A restart never resumes a batch.

**Back up the entire journal directory while the service is stopped.** Keep the v1 `operations.json` index and all `write-v2-<operationId>.json` files together. Existing v1 records load automatically. Version 4.2.0 can read summaries for the write tools it supported, but cannot display batch progress. Use a compatible configuration and resolve outstanding writes before downgrading. Pending or unknown PostgreSQL, Oracle or ClickHouse writes prevent an unsafe downgrade. Never delete the files to bypass this check.

For writes with a v2 detail file, the server syncs the index first, then the pending detail, before dispatch. A restart recovers a `prepared` detail as `not_started` and a `pending` detail as `unknown_outcome`. Single writes stored only in v1 still recover from the index.

- The server creates `journal.initialized` automatically. Include it in backups. If this marker or any v2 detail survives but the index is missing, opening the journal fails with `JOURNAL_UNAVAILABLE`. Preserve the files and restore a complete backup from one point in time. An older directory that lost all journal files before its first upgrade is indistinguishable from a new directory.
- PostgreSQL, Oracle and ClickHouse publish new preview details only after the index is saved. A failed index save leaves the preview slot available on restart.
- During SQLite batch execution, the detail file starts with a durable pending snapshot. Each intermediate result adds a checksummed JSON line. The server waits for `fsync` before dispatching the next item. Recovery accepts the complete sequence and ignores only an incomplete final line matching a valid next checkpoint. The source stays blocked for an uncertain outcome. Other corruption prevents startup. Final and recovered records use atomic replacement and contain a single JSON object. Recover outstanding batches with 4.3.0 before switching to an older version.

An older version may fill the index without seeing all v2 records. After upgrading again, authorized status checks remain available even if the combined count exceeds `maxOperations`. New previews return `BUDGET_EXCEEDED` while the journal is full. Wait for settled records to expire or increase the limit within the supported range while the server is stopped. Preserve all unresolved records.

## Shared local HTTP

For several sessions belonging to one local user, configure a single read-only Streamable HTTP server instead of launching one stdio process per client. Use a new token file in an existing private directory.

```bash
umask 077
node -p "require('node:crypto').randomBytes(32).toString('base64url')" > /absolute/private/db-mcp.token
npx --yes @wannanbigpig/db-mcp@4.7.0 --config /absolute/private/config.json \
  --http-port 8765 --http-token-ref file:/absolute/private/db-mcp.token
```

The service listens on `127.0.0.1` and checks the Bearer token on every request. `--http-token-ref env:NAME` also works. Use a token of 32–128 letters, digits, underscores or hyphens. Pass the same value to the Codex process as `DB_MCP_HTTP_TOKEN`.

```toml
[mcp_servers.db-mcp]
url = "http://127.0.0.1:8765/mcp"
bearer_token_env_var = "DB_MCP_HTTP_TOKEN"
```

Restart the service and reconnect clients after rotating the token. Disable old stdio launchers if all sessions should share one connection budget. Closing a session leaves the others running. Idle HTTP sessions expire after one hour independently of database idle timers. All sessions share source permissions and see changes on the next check.

## Connectivity checks and idle connections

Starting MCP, discovering tools, listing or selecting sources and checking runtime status open no database connections or SSH tunnels. The first authorized `ping`, metadata read, query or write preview opens only the requested source. It moves from `disconnected` to `connecting` and then `ready` on success.

Call `ping` with `{"sourceId":"reports"}`, replacing `reports` with the real ID. Expect `{"rows":[{"ok":true}],"truncated":false}`. The first call uses the connection probe. Later probes contact the database again. To check read grants, call `list_tables`, `list_indexes` for Elasticsearch, `mongodb_list_collections` or `redis_type` for a known key.

**After 10 idle minutes** the server closes database connections and the SSH tunnel and returns the source to `disconnected`. The next authorized request reconnects. The timer starts only after requests and cleanup finish, valid previews expire or are released, and commits settle. A `ping` resets the timer. Status checks and SSH keepalives leave it unchanged.

Set `instance.budgets.idleTimeoutMs` for the process or `sources[].budgets.idleTimeoutMs` to override it per source. Set `0` to disable scheduled release. Under connection pressure, the server can still reclaim idle sources. It considers sources without an in-flight Oracle probe first, then idle Oracle sources with a probe in progress. Each group follows least recently used order. Capacity returns only after handshakes and cleanup finish.

SQLite retains the original file identity across idle release, capacity eviction and changes limited to caching, masking or timers. If a different file appears at the same path, probes and reads return `SCHEMA_CHANGED` with `details.reason` set to `sqlite_file_changed`. Restore the original file to retry. Other source changes such as editing access scope still rebuild the source and establish a new file identity. To switch deliberately, change `filename` or restart MCP after confirming the replacement.

## Reload data sources

Add, edit or remove entries by `id` at the same config path. Validate a temporary file with `--check`, replace the original atomically and call `list_sources`. The service rechecks configuration on tool discovery and calls, after interactive decisions and before sending changes. Valid updates apply to the affected sources. Other sources keep their connections and valid previews.

| Change | Effect |
| --- | --- |
| Timer changes only, including `idleTimeoutMs` and source `healthCheckIntervalMs` | Reschedules checks and uses elapsed idle time even if idle release was disabled. Overdue idle sources close immediately. Selection, list and query cursors, and valid previews survive. |
| `masking`, `schemaCache` or `access.discoverSchemas` | Replaces that source and invalidates its cache, cursors and uncommitted previews. Sent writes continue through the existing outcome checks. |
| Source address, account, credentials, TLS, SSH, allowlists, permissions or other source budgets | The source closes its old connection and tunnel. Select it again in multi-source sessions and restart pagination. Earlier previews and approvals cannot authorize the replacement. |
| Referenced secret files, `tls.caFile` or `tls.certFile` | The service checks files for previously used sources. Replacing a shared file reloads every source that uses it. Prepare related files first, then switch their references together. |
| Writable sources | Add `instance.journal` with the first writer. Removing the last writer restores read-only operation. The open journal and lock remain until exit. |
| Inherited environment, process trust store, system SSH settings, HTTP token, instance name, environment, other instance budgets or open journal options | Restart the process. A source can switch to another `env:NAME` live if that variable already exists in the running process. |

Check `configReloadError` in `list_sources` or `server_runtime_status` and confirm `enabledTools` and `writeActions`. **A rejected update leaves the last valid configuration active.** For urgent revocation, also revoke database access and terminate affected sessions at the database. If validated configuration references unusable credentials, the affected source fails on access without falling back to the old credentials.

Existing unsent operations lose authorization when the source changes. Sent writes never replay automatically. An unresolved `unknown_outcome` continues blocking writes even after deleting and re-adding the same source ID. Refresh the client tool list if it ignores `notifications/tools/list_changed`.

## Budgets and limits

All times are milliseconds. Omitted values use the defaults below. Each cell shows the default and, in parentheses, the allowed range.

| Field | `instance.budgets` | `sources[].budgets` |
| --- | --- | --- |
| `maxConnections` | 8 (1–32) | 2 (1–8) |
| `idleTimeoutMs` | 600000 (0–2147483647) | Inherited (0–2147483647) |
| `maxConcurrent` | 4 (1–32) | 2 (1–16) |
| `maxQueued` | 40 (1–200) | 20 (1–100) |
| `maxRequestBytes` | 65536 (1024–1048576) | 32768 (1024–262144) |
| `maxRows` | — | 200 (1–1000). Data reads default to 100 results, capped by this value. |
| `maxResponseBytes` | — | 65536 (1024–1048576) |
| `maxItemBytes` | — | 16384 (256–262144) |
| `connectTimeoutMs` | — | 10000 (1–30000) |
| `queueTimeoutMs` | — | 2000 (1–10000) |
| `queryTimeoutMs` | — | 5000 (1–30000) |
| `maxScanPages` | — | 50 (1–1000), Redis scans |

Source concurrency, queue and request size limits cannot exceed the instance values. Lower the corresponding source limits when lowering instance defaults. `maxItemBytes` cannot exceed `maxResponseBytes`.

- Each SQL or Elasticsearch source reserves **connection capacity** on demand based on `maxConnections`. MongoDB adds two monitors. Redis reserves one default connection, plus `min(maxConcurrent, maxConnections)` when writable or open to multiple indexes. Each source must fit individually. Waiting for a previous connection to close and acquiring capacity share one `queueTimeoutMs` deadline. Capacity returns after cleanup.
- Each request occupies both an instance and a source **concurrency slot** during execution. A request waiting on one source leaves instance capacity available to other eligible requests. Regular waiters count against both queues. Either limit can reject a waiter. Cancellation removes it from both queues. A caller [taking over a retiring probe](#idle-health-checks) releases its reservation on cancellation or timeout.
- Concurrent calls can share a connection attempt while retaining independent **deadlines**, queue positions and cancellation. A cold `ping` counts execution queue time and the pre-connection permission check toward `queryTimeoutMs`. Actual connection setup uses `connectTimeoutMs`. Queue timing pauses during a shared dial and keeps the time already spent waiting.
- A response with **`truncated: true`** contains incomplete data. A driver may decode an oversized row or document before size checks. Bound exposed fields and views and set database and process resource limits. Cancellation may leave remote computation running during cleanup.
- The **stdio transport** limits the size of each newline-delimited message before parsing and closes at a 2 MiB stdout backlog. Only MCP goes to stdout. The stderr audit excludes arguments, results, credentials, targets and raw exceptions. It may drop records under backpressure. The durable write journal is independent.

## Troubleshooting

| Signal | Check |
| --- | --- |
| `CONFIG_SECRET_FILE_UNSAFE` or `SECRET_UNAVAILABLE` | Verify the process environment, absolute file path, ownership, permissions and file size. |
| `UNSUPPORTED_DRIVER` | Correct the source's `engine` at the reported path. Runtime lists the source as `unsupported` and keeps other valid sources available. `--check` rejects unknown engines. |
| `DATABASE_TLS_INVALID` or `DATABASE_AUTH_FAILED` | Check the port, server name, CA, client chain, key, passphrase, native account and server logs. Missing client trust can also appear as a disconnect. |
| `SSH_HOST_KEY_MISMATCH` | Verify the bastion key with its administrator and check known hosts or the pinned fingerprint. |
| `reconnecting` or `unavailable` | Retry temporary SSH failures after backoff. Correct configuration or referenced credentials after an initial authentication or certificate failure. Restart MCP if only the database server changed. |
| `CONNECTION_BUDGET_EXCEEDED` or `connection_capacity` | Check one source's reservation against the instance cap or wait for an occupied connection to finish cleanup. |
| `INVALID_CONFIG`, `RESTART_REQUIRED`, `HTTP_READ_ONLY` or `JOURNAL_UNAVAILABLE` on reload | Review validation errors, restart-only settings, HTTP write restrictions or journal access. Recheck the effective permissions after correcting the problem. |

## Upgrading

- For **4.x**, update the package version in the client and restart MCP. Existing version 4 files remain valid, including legacy `required` and `maxSources` fields. Connections open on demand. Add `ping` to any explicit tool allowlist that needs probes.
- For **2.x or 3.x**, back up the file privately. Set `version` to `4` and remove `instance.transport`, `instance.tier` and per-source `access.tier`. Preserve source IDs, connection settings, read restrictions and exclusions. Set `databaseScope: "default"` explicitly where a source must stay on one database. For a Redis source that previously allowed discovery but only its default index, use `databaseScope: "visible"` and `databases: []`.
- To migrate **older write policies**, remove `access.writes`. Recreate the intended scope with native grants, read limits and exclusions before enabling `writes.actions`. Map `allowInsert` or `allowCreate` to `insert`, `allowUpdate` or `allowReplace` to `update` and `allowDelete` to `delete`. Keep the journal directory and instance name. Validate, restart and inspect `list_sources` before use.
- For **1.x**, follow the [migration and development guide](DEVELOPMENT.md#development-and-migration) before switching clients.
