# SSH 通道 / SSH tunnels

## 使用方式

网络 SQL 数据库、Redis、MongoDB 和 Elasticsearch 可按数据源配置 `ssh`。SQLite 仅使用本地文件。Oracle TCP 和 [TCPS](#oracle-tcps) 均可通过隧道连接。路径为 `db-mcp → SSH 服务器 → 固定数据库`。本机必须能连接 SSH 服务器，该服务器必须能解析和访问数据库地址，并允许 TCP 转发；如果 SSH 服务器本身也只能从 VPN 访问，仍需先连接 VPN。

`npm run setup` 的生产 TLS 流程提供「SSH 通道」。密钥方式只需要一个地址。密码方式额外隐藏输入密码，保存在权限为 0600 的文件中。向导和 `--check` 在离线状态下校验配置、应用管理的秘密引用、CA 文件和客户端证书与私钥的配对。

手工配置时，把 `ssh` 添加到需要走跳板机的数据源。密钥方式可填写 IP、域名或 `~/.ssh/config` 里的 `Host` 别名。见 [只读示例](../examples/config.ssh.example.json)。

```json
{ "ssh": { "host": "reporting-bastion" } }
```

需要密码登录时添加 `passwordRef`。该引用可以用 `file:/absolute/path` 或 `env:NAME`，引用的文件需由当前用户拥有、权限为 0600 或更严。

```json
{ "ssh": { "host": "reporting-bastion", "passwordRef": "file:/absolute/path/ssh-password" } }
```

简化方式依赖 macOS/Linux 的系统 OpenSSH，沿用本机 SSH 配置里的 `HostName`、`User`、`Port`、`IdentityFile` 和可用的 SSH agent。带口令的密钥可先交给 agent，MCP 客户端启动的进程需要能访问该 agent。密码方式使用 SSH password 认证。需要键盘交互或 MFA 的登录流程无法在后台完成。

## 跳板机信任与数据库 TLS

简化方式要求跳板机已在本机 SSH 的已知主机配置中受到信任。第一次使用时，可以在终端运行 `ssh reporting-bastion`，核对管理员提供的主机密钥后再确认。未知或不匹配的主机密钥会返回 `SSH_HOST_KEY_MISMATCH`。

已有的显式 SSH 配置继续使用 `host`、`username`、`hostKeySha256` 和 `auth`，`port` 缺省为 22。显式方式也适用于 Windows，使用环境变量引用。密码用 `auth.method: "password"` 和 `auth.passwordRef`，私钥用 `auth.method: "private_key"` 和 `auth.privateKeyRef`，可另加 `auth.passphraseRef`。

### Oracle TCPS

向导选择 Oracle 后，选 `4` 使用 SSH + 单向 TCPS，选 `5` 使用 SSH + 双向 TCPS。原直连选项保持不变。手写配置时在 Oracle 数据源顶层添加以下字段，端口以实际 TCPS 监听器为准。

```json
{
  "host": "db.internal.example",
  "port": 2484,
  "ssh": { "host": "reporting-bastion" },
  "tls": { "mode": "verify_identity" },
  "sslServerCertDN": "CN=db.internal.example,O=Example,C=CN"
}
```

转发端点是回环地址。请向管理员取得监听器和服务端证书的完整主题 DN，驱动按其核验身份，同时验证 CA 信任链。各属性名只能出现一次，须包含 `CN`，暂不支持逗号转义或重复 `OU`。省略 DN 时配置检查失败，DN 不匹配时连接失败。直连 TCPS 继续按数据库主机名验证，省略 `sslServerCertDN`。证书和 CA 按[Oracle 双向 TLS](CONFIGURATION.md#oracle-双向-tls)配置。

### 链路与认证

SSH 保护本机至 SSH 服务器的链路。数据源选用 `tls.mode: verify_identity` 时，会额外校验数据库证书及身份。需要双向 TLS 时，在同一数据源设置 `tls.certFile`、`tls.keyRef` 和按需提供的 `tls.passphraseRef`。这些凭据用于数据库认证，跳板机认证仍使用独立的 SSH 配置。只读数据源选用 `disabled` 时，SSH 服务器至数据库这段链路使用明文。MongoDB 使用单主机 `directConnection`。

标准构建与 npm 安装包提供 `dist/runtime/ssh-askpass.sh`，供本机 OpenSSH 密码登录使用。脚本不含凭据。每条隧道都有独立的临时套接字，核对主进程后只提供一次密码。密钥登录无需此脚本。

macOS 构建时会用空环境运行辅助脚本的 `--check`。服务在启动或热更新时首次加载本机密码配置（`ssh.host` 和 `ssh.passwordRef`），也会在后台尝试一次离线检查。它不读取密码、不开套接字、不启动 SSH。源码运行、仅使用 `tsc` 或打包脚本不可执行时，macOS 会尝试在进程私有的临时目录中复用一份脚本，并在进程正常退出时清理。准备失败时仍可使用每条隧道的临时脚本。

服务启动无需等待检查完成。若首次密码登录与检查重叠，且连接额度充足，请求可在原有 `queueTimeoutMs` 内等待检查完成，不占连接或执行名额。连接额度紧张时优先排队和回收空闲连接。等待预算用完时，只有能立即取得连接额度才会继续建连。实际拨号仍使用原 `connectTimeoutMs`，主机密钥校验不变。系统首次执行耗时和网络延迟仍可能导致超时。

## 生命周期与权限

- 每 source 一条独立 SSH 会话，建立通道后再初始化数据库。注册初始化总期限仍为 `budgets.connectTimeoutMs`，SSH 本身也有同值期限。
- 内部监听只绑定 `127.0.0.1` 随机端口，固定转发到该数据库，模型不能指定目标。转发连接数沿用数据库连接预算；SSH 会话另占一个网络连接。
- 转发连接达到额度时会拒绝或限时等待。使用显式指纹配置时，开通超时或本地连接提前关闭会使整个 ssh2 会话失效，防止累积未完成的申请。
- 已连接的 SSH 数据源临时断线后显示 `reconnecting`。后续请求在退避时间后发起重连，同一个源同时只建连一次。退避从半秒逐步增加到 30 秒，旧连接关闭后再开新会话。探测成功后恢复 `ready`。
- 保活每 5 秒发起一次探测。本机环回实测，空闲会话在双向静默丢包时约 20 秒发现断线。查询、新通道建立各自仍有单独的超时。
- 认证、主机密钥、证书校验或配置错误会停在 `unavailable`，`list_sources` 提供脱敏错误码。重连沿用首次连接解析的数据库目标、秘密引用值和 CA。简化方式在建立新 SSH 会话时重新读取本机 SSH 配置。
- 首次授权的数据库操作打开 SSH 通道和数据库连接。启动和 `list_sources` 只读取配置和内存状态。其他源的连接独立进行。
- `ping` 会经该源的 SSH 隧道访问数据库。空闲 10 分钟后自动关闭数据库连接与隧道，下次使用时重新建立。SSH 保活不重置这个计时。超时可在实例或数据源 `budgets.idleTimeoutMs` 中调整，详见[预算和故障提示](CONFIGURATION.md#预算和故障提示)。
- 断线会取消旧连接上的排队请求并使旧预览失效。登记新预览时，同一 journal 快照将旧预览标记为 `not_started / PREVIEW_EXPIRED` 并释放预览额度。已发送且未得到明确结果的写入仍标记 `unknown_outcome`，同一操作 ID 只返回已有结果。可以用 `operation_status` 查状态，未知结果未解决前该数据源仍阻断新增写入。
- 退出、初始化失败、超时及迟到回调均清理本次监听、socket 和 SSH 会话。`sourceId`、范围、写入授权和审计脱敏规则保持原契约。
- SSH 不是本机进程间的隔离边界，仍需数据库原生最小权限账号。SSH 账号宜仅允许到所需数据库的转发。

## English

Standard builds and npm packages include `dist/runtime/ssh-askpass.sh` for local OpenSSH password authentication. The script holds no credentials. Each tunnel uses its own private socket and supplies the password once after checking the parent process. Key authentication does not use the script.

On macOS, the build runs the helper with `--check` and an empty environment. The server also attempts this offline check once per process when startup or reload first supplies a local password configuration (`ssh.host` and `ssh.passwordRef`). It reads no password, opens no socket and starts no SSH client. When running from source, building with plain `tsc` or using a package without an executable script, macOS tries to reuse a private temporary copy until normal process exit. A per-tunnel temporary script remains available if preparation fails.

Startup does not wait for the check. If the first password login overlaps the check and capacity is available, it can wait within the existing `queueTimeoutMs` without reserving a connection or an execution slot. Under pressure, normal queuing and idle eviction take priority. Once the wait budget expires, the login can proceed only if capacity is immediately available. The dial still uses the original `connectTimeoutMs` and host key checks. First-run costs and network delays can still cause timeouts.

Network SQL, Redis, MongoDB and Elasticsearch sources accept an optional `ssh` object. SQLite uses only a local file. Oracle TCPS works directly or over a tunnel. The SSH server must be able to reach the fixed database and allow TCP forwarding. On macOS and Linux, set `ssh.host` to an IP, hostname or OpenSSH alias. Add `ssh.passwordRef` for SSH password authentication. The wizard prompts for the password only when requested and saves it as a private file. Setup and `--check` remain offline. See the [read-only example](../examples/config.ssh.example.json).

The short form uses OpenSSH settings for the remote user, port, identity files, SSH agent and known hosts. Verify the SSH host key before first use. Existing explicit configurations continue to use `username`, `hostKeySha256` and `auth`. Windows can use this form with env references.

Keep the original database endpoint in its source or secret URI. For Oracle TCPS choose wizard option `4` (server authentication) or `5` (mutual TLS). On the source, provide `sslServerCertDN` with the full certificate subject, for example `"CN=db.internal.example,O=Example,C=CN"`. Use a unique CN and no repeated attributes or escaped commas. Both the listener and the database must match the trusted subject. Direct TCPS keeps hostname verification and omits this field. See the [configuration fragment](#oracle-tcps).

With `verify_identity`, database TLS verifies the original identity and CA across the tunnel. For mTLS, configure `tls.certFile`, `tls.keyRef` and, for encrypted keys, `tls.passphraseRef` on the database source. The bastion uses separate SSH credentials. With `disabled`, the link from the SSH server to the database is plaintext. MongoDB remains a single fixed direct connection.

Each source owns one SSH session and a bounded, random, loopback-only listener to its fixed database target. In the pinned-key form, pending and closing channels retain capacity, and a bounded local wait absorbs delayed closure.

An SSH source connects on its first authorized database operation. A subsequent operation reconnects after a transient failure and an exponential backoff of up to 30 seconds. The source reports `reconnecting` until the database probe passes. SSH keepalives run every five seconds. Authentication, host-key, certificate and configuration failures report `unavailable` with a sanitized error code. While the source is unchanged, reconnection reuses its target and first-use credentials. Changing the target or replacing a referenced credential or CA file retires that tunnel on the next tool request. The next authorized operation opens a new tunnel. Restart the service for changes to inherited environment variables or system OpenSSH settings.

Connection loss cancels old queued requests and expires old previews. When registering a new preview, the journal records the expired previews as `not_started / PREVIEW_EXPIRED` and frees their preview slots in the same snapshot. Sent writes without a reliable acknowledgement remain `unknown_outcome`. A repeated operation ID only returns the recorded status, and an unresolved outcome still prevents new writes to that source.

In the pinned-key form, an open timeout or observable local close before completion invalidates the SSH session because ssh2 cannot cancel an individual pending open.
