# 安全部署、能力边界与运维

db-mcp 4.2 使用 v4 配置，默认只读。开发和测试环境可在独立 stdio 实例上启用受控写入，见 [写入与恢复指南](WRITES.md)。生产写入、可信审批 token、远程网关仍不支持。部署前以 [验证记录](VALIDATION.md) 核对已测范围。

内网数据源可配置 [SSH 通道](SSH.md)。按配置固定跳板机和数据库目标，首次建连时校验 SSH 主机密钥。数据库连接使用该数据源配置的 TLS 模式，数据库操作仍受读取范围和写入权限约束。

## 信任边界

管理员配置与可信数据库对象定义属于可信控制面；MCP 工具参数、数据库文档/值/名称属于数据面。数据不能更改配置、连接目标、秘密引用或权限。

服务支持本机 stdio 子进程和[本机只读 Streamable HTTP](CONFIGURATION.md#多会话共享本机只读服务)。HTTP 服务监听 `127.0.0.1`，使用 Bearer 令牌，同一用户的多个会话共享数据源权限。服务不提供多用户权限隔离、远程认证或 OAuth。不要将服务暴露到公网。同用户 Agent 若有 shell/文件读取权限，可以访问进程环境/秘密文件，这不在 MCP 工具隔离所能保证的范围内。需要真正隔离时使用专用 OS 用户/容器、只向 MCP 进程挂载秘密、网络 egress 白名单及独立数据库账号；还须核对 Agent 是否具有相同容器、进程、主机或密钥管理权限。

数据库凭据及连接信息由管理员配置，MCP 工具只接收数据源 ID。日志不得记录完整配置、URI、参数、结果或 raw exception；关闭 Node/驱动 debug、生产 core dump 和不受控进程环境收集。应用 audit 记录不等同于不可篡改安全日志，也不证明数据库执行完成。

## 秘密与配置

- 配置由管理员维护，禁止 Agent 改写。给每个数据源分配稳定 ID 和用途。服务在请求时[复查配置和已使用的凭据文件](CONFIGURATION.md#热更新与撤权)。变更未能加载时，原配置继续生效。撤权后应核对 `configReloadError` 和目标源权限。
- 本机单文件配置可使用数据库 `password` 或 `connectionString`。含凭据的配置按私有文件读取，要求当前 UID 拥有、权限为 0600 或更严、无末级符号链接。
- env：启动器从秘密管理系统注入父环境；不要把实际密码写到 shell 历史、MCP JSON、源码或日志。
- file：绝对路径、常规文件、当前 UID、0600 或更严、最大 64 KiB；拒绝末级符号链接。**不保证祖先目录无符号链接**，部署必须控制整条路径、目录 ownership 和 mount。容器/平台的符号链接型 projected secret 需管理员安全复制到私有 regular-file mount，不能为了兼容关闭检查。
- file resolver 去除一个尾随换行，不 trim 空格。env 不作 newline 修剪。不支持空值、NUL 或无效 UTF-8 文件内容。
- 不提供秘密枚举接口，也不自动请求 Keychain/云凭证。JS 字符串无法保证安全擦除，内存驻留仍是进程权限边界。
- `--check` 离线核对配置、引用、URI、客户端私钥解密和证书配对。真实握手和账号权限需连接测试库验证。

### 轮换流程

1. 管理员按数据库/秘密系统策略生成新独立身份/凭证；不把新值发给模型。
2. 更新受控秘密文件或配置，调用 `list_sources` 触发重载，核实受影响的源已断开、没有 `configReloadError`。进程继承的环境变量变化时重启对应实例。Redis `ACL SETUSER ... off` 不能被视为已撤销所有既有会话；必要时由管理员在服务端撤销/终止会话。
3. 以无敏感参数的受限读取核对新身份与范围；撤销旧凭证，检查数据库审计及残留会话。
4. 若新配置失败，停止服务修复；仅可回到已满足同等安全边界的构建/凭证，不恢复动态全权连接。

运行账号不得具有修改其他用户、查看所有秘密或变更自身权限的管理能力。历史提交如果曾保存真实凭证，删除/ignore 不能撤销泄露，必须轮换并另行处理 Git 历史。

## 应用权限先于数据库权限

每个数据源默认只读。配置中的 `writes.actions` 决定源开放的写动作。写权限支持热更新。变更或移除数据源时，该源的旧预览失效。已发出的写入仍需核对最终结果。直接调用未开放的动作或指向黑名单目标会在数据库操作前被拒绝。数据库账号的原生授权仍独立生效。启用写入要求开发或测试环境、有效 journal 以及引擎的定位和并发条件。

### 默认读取范围

没有读取名单时，`access.readScope` 默认是 `database`。MySQL、MariaDB、Redis 和 MongoDB 默认开放账号可读且未被排除的库，设置 `databaseScope: "default"` 可只开放配置的默认库。其他 SQL 源使用配置的数据库，Elasticsearch 按索引授权。视图和函数可能间接访问其他数据库，需由管理员审查。

有 `tables` / `columns`、`collections` / `fields`、`indices` / `fields` 或 `keyPrefixes` 时，省略 `readScope` 会推导为 `allowlist`。空名单或读取模式冲突会拒绝启动。MySQL 未为指定表配置列名单时允许读取该表的全部列，MongoDB 要求为每个集合声明字段。

`allowKeyspaceScan` 默认关闭。启用后，`redis_keys` 可在所选库按读取范围执行有界扫描。MySQL 和 MongoDB 的列表工具会应用配置的读取名单。

| 配置情况 | 应用行为 |
| --- | --- |
| 数据源省略 `writes` | 该源只读，即使账号有写权限 |
| `writes.tables` | PostgreSQL、Oracle 和 ClickHouse 必须逐表明确授权，并匹配静态读取范围。ClickHouse 只允许追加一行 |
| `writes.approvalMode: "require_approval"` | 默认值。服务端等待客户端确认本次写入，再进入数据库提交 |
| `writes.approvalMode: "full_access"` | 免人工批准，仍须满足写入范围和引擎条件 |
| `writes.actions: ["update"]` | 开放受控更新 |
| `writes.actions: ["insert", "update"]` | 开放受控新增和更新 |
| 源级 `excludeDatabases` 命中 | 库从发现结果隐藏，直接读写也被拒绝 |
| `writes.excludeDatabases`、`writes.excludeTables` 或 `writes.excludeKeyPrefixes` 命中 | 拒绝该目标的所有写动作 |
| 生产实例启用写入，或写入源缺少 journal | 拒绝启动 |

`allowedTools` 是 engine 工具/写流程的收窄，不是提权开关。允许 `*_prepare_write` 时，对其登记操作可调用 commit/status；不能用它表达“允许准备但永远禁止提交”。全局 commit/status 不作为 source 白名单项；记录绑定的 source 与 prepare 工具在操作时重新授权。

三库隔离回归先证明同一 named 身份的原生 CRUD 确实成功，再证明缺省/显式只读 MCP 正常读取、拒绝所有直接写入口且原生读回未变。该测试证明本工具的应用边界，不建议生产复用高权限账号；最小原生权限仍作为第二道防线，防护代码漏洞、进程被攻破或通过其他渠道使用凭证。应用只读也不能隔离具有同用户 shell/文件权限的 Agent，或证明受信数据库视图/函数不存在间接副作用。

## 原生只读权限（第二道防线）

原生账号权限由数据库独立管理和验证。MCP 的只读限制对有写权限的账号同样生效。原生查询和预估计划按[会话授权规则](CONFIGURATION.md#共用原生只读查询)确认，每次仍检查工具、语法及对象范围。以下最小授权建议用于降低账号在 MCP 之外的使用风险。连接阶段只执行非破坏性的连通性和能力探测。管理员必须维护下列验证证据，并在权限/视图/函数定义变化后重新检查。

### MySQL

通过管理员的秘密工作流创建专用 `mcp_reader`，非 root，不复用业务写账号。对经审查的视图授权，例如：

```sql
GRANT SELECT ON reporting.v_report_safe TO 'mcp_reader'@'approved-host-pattern';
SHOW GRANTS FOR 'mcp_reader'@'approved-host-pattern';
```

核对没有 global SELECT、写入/DDL、FILE、EXECUTE、GRANT OPTION 或可激活的高权限角色；逐项核对 role membership/effective grants。禁止 MCP 运行身份因“自动验证”而获得管理权限。视图应明确列/行脱敏，审查 DEFINER/SQL SECURITY、函数和跨 schema 依赖；不要授权未知副作用例程。

读取值使用原生 prepared statement，不依赖反斜杠转义/SQL 关键词检查。表和列必须通过标识符校验，在 allowlist 模式还须匹配固定名单；等值查询不接收 SQL 片段。连接使用只读 transaction，完成/取消/提前截断后销毁，不把残留结果或会话放回池。`MAX_EXECUTION_TIME` 的支持范围取决于实际数据库版本，不能仅靠 hint 保证服务端停止；客户端超时和销毁连接是补充。

MySQL JSON 列保留为数据库返回的 JSON 文本字符串，避免高精度小数在驱动解析为 JavaScript number 时静默舍入；JSON null 与 SQL NULL 仍可区分。应用按编码后的文本计算字节预算，调用方需要解析时须自行采用无损数字表示。

在一次性测试库，用同等级账号证明 INSERT/UPDATE/DELETE/ALTER 及越界表读取被原生拒绝，不能在生产试写做探测。数据库生产账号及真实负载尚需管理员实测。

### Redis

设置 `access.rawQuery` 后，首次调用 `redis_read_command` 需要用户批准。同一 MCP 会话在同源同库内复用授权，切源、换库或配置变化后重新确认。按实际需要仅向读取账号增加 `+ttl`、`+pttl`、`+exists`、`+strlen`、`+llen`、`+hlen`、`+scard` 或 `+zcard`。此开关不开放扫描和任意命令。MongoDB 与 Elasticsearch 的同名开关也只开放[限定的查询语法](TOOLS.md#原生只读查询)，不接受写入管道或脚本。三个引擎都要求单独的数据库范围只读源，账号本身的可读范围由管理员限制。

推荐专用 ACL user，不授 `+@all` 再减危险命令。为兼容旧密码认证，只读 source 可省略 username（默认为 `default`，发送旧式密码认证）；这不证明原生账号只读，更不授予 MCP 写能力。启用写入时须使用非 `default` 的专用 ACL 用户。固定读取命令允许表：

```text
user mcp_reader on #<strong-password-sha256> ~reports:* -@all +ping +getrange +type +memory|usage
```

以上为 ACL 文件格式的管理员模板，不要把 placeholder 当作实际配置；原始密码由受控秘密流程生成并注入。扫描默认关闭，确需扫描且接受 keyspace 风险时另加 `+scan` 并设置 `allowKeyspaceScan:true`；database 非 0 时认证后 SELECT 需要相应 `+select` 权限。只读账号不授 SET/DEL/FLUSH/CONFIG/SWAPDB/EVAL/FUNCTION 等。

`~reports:*` 限制显式 key 参数，**不自动过滤 SCAN 返回的其他租户 key**。allowlist 模式只接受配置的字面量前缀并过滤每个返回 key；database 模式显式开启扫描后允许固定逻辑 DB 内全部 key 名称。两种模式都去重，并限制页数、时间和数量。Redis COUNT 只是提示，服务端一页仍可能很大；共享租户环境建议禁用扫描，严要求元数据隔离时使用独立实例，逻辑 DB 不是完整 ACL 租户隔离。

GETRANGE 请求片段最大值受 maxItemBytes 预算进一步压缩，base64 避免多字节切片破坏 JSON。`complete` 为片段信号，不是快照；空值与不存在不可区分。不开无界 GET、HGETALL、自动前缀发现或整库内存排行。MEMORY USAGE 固定 SAMPLES 5，不接受遍历型参数。

一次性库验证 SET/FLUSH 与越界 key 原生拒绝，并单独证明 SCAN ACL 的元数据边界。不得把应用过滤结果当成原生 ACL 隔离证明。

### MongoDB

按固定集合授予自定义 find 角色，例如管理员在 reporting 数据库创建以下 role 后将其授给专用 reader：

```json
{
  "createRole": "mcp_read_reports",
  "privileges": [{ "resource": { "db": "reporting", "collection": "reports" }, "actions": ["find"] }],
  "roles": []
}
```

如授权全库读取可用 read 角色，但部分集合要求自定义角色；不要授 readWrite/root/dbOwner。字段隔离使用服务端投影和经审查的脱敏视图，原生 collection 授权不能保证字段隔离。父对象投影会返回子字段，需要管理员明确授权范围。

filter 只接受等值标量和 `$oid`，不接受 `$where`、任意聚合/operator/JavaScript。database 模式可有界列出原生授权可见的集合；allowlist 模式仅返回配置名称。batchSize 1、cursor close、maxTimeMS、固定 pool 和禁用 retries 控制资源与重试。首版固定单主机 directConnection，不支持 SRV 或拓扑自动发现；额外监控连接纳入预算。不应把生产副本集故障转移能力假定为已支持。

## TLS 与版本能力

每个网络数据源显式选择 `tls.mode`。只读源可将其设为 `disabled` 使用明文端口。写入源使用明文时，目标必须是开发或测试环境的回环地址。

| 组件 | 锁定版本 | 当前实现 |
| --- | --- | --- |
| MCP TypeScript SDK | 1.32.2 | stdio 逐帧有界传输、本机只读 Streamable HTTP、请求取消 |
| Zod | 4.6.7 | 配置/工具/journal 校验均使用 v4，JSON Schema 使用原生转换 |
| mysql2 | 3.24.5 | `verify_identity` 使用可信 CA 和匹配证书的 DNS 主机名，使用 prepared stream |
| node-redis | 4.7.1 | CA + checkServerIdentity(source.host)，DNS/IP；离线队列/重连关闭，内部队列有上限 |
| MongoDB Node driver | 6.21.0 | CA + DNS/IP 验证，不接受 URI 安全覆盖；单主机固定 pool + 监控保留 |

持续校验服务端证书和身份（Oracle TCPS 隧道核对完整 `sslServerCertDN`，直连以主机名核验），禁止使用 `rejectUnauthorized: false` 或 `tlsInsecure`。管理员在数据源中维护 CA、客户端证书和私钥引用，MCP 工具不接受这些参数。私有 CA 使用 `tls.caFile`，Oracle 单向 TCPS 使用 `NODE_EXTRA_CA_CERTS`。Oracle 双向 TCPS 必须提供 `tls.caFile`。

需要[双向 TLS](CONFIGURATION.md#双向-tlsmtls)时，同时设置 `tls.certFile` 与 `tls.keyRef`，在服务端强制验证客户端证书。加密私钥使用独立的 `tls.passphraseRef`。建议将私钥和口令放入独立的私有文件，避免将原文写入配置、日志或聊天。明确引用的证书和私钥文件支持[热更新](CONFIGURATION.md#热更新与撤权)。

MySQL 驱动 IP SAN 路径无法按 DNS 验证逻辑推定，当前 fail closed；使用真实 DNS/受控解析与证书 SAN，不通过临时关闭证书校验绕过。证书过期、错误 DNS、错误 IP SAN、不可信 CA 的验收以实际驱动和隔离数据库为准，见验证记录。

## 资源、取消与日志

source 的 maxConcurrent 还受 maxConnections 限制，实例总并发/队列在数据库执行前生效。排队取消会移出队列。首次建连有独立超时，查询时限覆盖执行排队、操作内建连、执行和读取结果。超时及时返回，但底层实际 cleanup 未结束不释放应用槽位。驱动取消或 socket close 不保证远端立即结束计算，也不证明执行结果。

读取、写预览与提交都需要实例和数据源的执行名额。等待数据源的请求不预占实例名额。普通等待项计入两级队列，取消或 `queueTimeoutMs` 到期后从两级队列移除。`queued` 统计普通排队数，`active` 统计该层已占用的名额。

[接替退出中的非 Oracle 探测](CONFIGURATION.md#空闲健康检查)时，请求可同时预留实例和数据源名额，不占普通队列。`active` 包括预留名额，同一名额在探测清理与交接期间只计算一次。实际执行仍需两层都有可用容量。接替者沿用原排队期限，取消或超时会归还预留名额，不能迟到执行。

MySQL 按源连接上限预留额度。Redis 保留一个默认库连接，多库或可写源另计专用连接。MongoDB 单主机按 maxPoolSize 加两个监控连接计。进程在首次建连前预留全部额度，适配器确认关闭后才归还。空闲源默认 10 分钟后释放连接和 SSH 隧道，连接额度不足时优先回收未执行 Oracle 后台探测的空闲源，再回收正在探测的 Oracle 源。各组内先回收最久未使用的源。请求清理完成、写入预览过期或释放、提交结束后才计空闲时间。显式调用 `ping` 要求该源允许此工具，并遵守选源、连接数及并发限制。

MongoDB 读取在类型提升前保留 BSON，再转换为 canonical Extended JSON；编码后再计算单项/响应字节预算。可选 requireIndexedReads 只检查读取前的 winning plan，拒绝集合扫描/未知计划；不锁定预检后的索引或计划变化。

单项/响应预算是在解码后检测；JSON 转换可能暂时放大内存。Redis SCAN 一页、MySQL 大行、MongoDB 大文档不是硬 RSS 有界路径。生产只暴露小字段/视图，搭配 container memory/CPU/pids、数据库超时、索引与并发限制。当前没有任意大数据硬内存上限或生产容量压测结论。

node-redis 4.7.1 的 AbortSignal 经失败路径验证会污染已完成命令的队列，本适配器不使用它。取消会停止下一次获取，但已发出的有界命令等待真实结束，期间不释放应用额度；单条共享读命令到期后关闭连接，由驱动清空队列，随后释放实际额度。SSH 数据源通过重建隧道和数据库连接恢复，只接收新的工具请求。MySQL 取消明确销毁结果 stream 与连接；connect/control-command 等待也有应用取消边界，不依赖 driver destroy 一定完成 promise。

stdout backlog 达到 2 MiB 关闭 stdio；stderr 超过背压阈值停止写新审计，不承诺无损记录。并发/队列限制不等于累计读取配额或速率限制；没有多用户计费/租户配额功能。模型对已授权读取结果的后续处理，以及客户端其他工具可能的外发/文件访问，不在此数据库只读边界内。

读取审计固定白名单，无参数/结果日志。不记录未知用户输入 sourceId/工具名。日志接收方须设置配额、轮换和留存，避免 stderr 堆积；只读审计不提供 exactly-once、完整操作记录或崩溃恢复证明。`list_sources` 报告本进程观察到的状态，首次探测和恢复成功后为 `ready`。SSH 数据源的临时连接故障显示为 `reconnecting`，直连 Redis 的持久连接关闭和需要人工处理的错误显示为 `unavailable`。

## 发布与安全回滚

部署前核对 schema、单元测试、MCP 冒烟、原生权限、TLS、[隔离数据库验证](VALIDATION.md)及打包文件审查结果。`npm audit` 只表示已知公开依赖漏洞扫描，不代表无漏洞；固定版本和 lockfile 不代替安全更新流程。发布前需要补足验证记录中的未测项。

发布 whitelist 不包含 1.x handler/connector/security/config-loader、测试、`.env`、本地配置或秘密。旧模块仍在仓库供回归测试，不属于当前 API。写入默认关闭，生产实例拒绝启用写入。开发及测试环境的验收结果不构成生产批准。
