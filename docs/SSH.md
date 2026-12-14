# SSH 通道 / SSH tunnels

## 使用方式

网络 SQL 数据库、Redis、MongoDB 和 Elasticsearch 可按数据源配置 `ssh`。SQLite 仅使用本地文件。Oracle 的 TCPS 模式使用直连。路径为 `db-mcp → SSH 服务器 → 固定数据库`。本机必须能连接 SSH 服务器，该服务器必须能解析和访问数据库地址，并允许 TCP 转发；如果 SSH 服务器本身也只能从 VPN 访问，仍需先连接 VPN。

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

SSH 保护本机至 SSH 服务器的链路。数据源选用 `tls.mode: verify_identity` 时，会额外校验原数据库地址的证书及主机身份。需要双向 TLS 时，在同一数据源设置 `tls.certFile`、`tls.keyRef` 和按需提供的 `tls.passphraseRef`。这些凭据用于数据库认证，跳板机认证仍使用独立的 SSH 配置。只读数据源选用 `disabled` 时，SSH 服务器至数据库这段链路使用明文。MongoDB 使用单主机 `directConnection`。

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

Network SQL, Redis, MongoDB and Elasticsearch sources accept an optional `ssh` object. SQLite uses only a local file. Use a direct connection for Oracle TCPS. The SSH server must be able to reach the fixed database and allow TCP forwarding. On macOS and Linux, set `ssh.host` to an IP, hostname or OpenSSH alias. Add `ssh.passwordRef` for SSH password authentication. The wizard prompts for the password only when requested and saves it as a private file. Setup and `--check` remain offline. See the [read-only example](../examples/config.ssh.example.json).

The short form uses OpenSSH settings for the remote user, port, identity files, SSH agent and known hosts. Verify the SSH host key before first use. Existing explicit configurations continue to use `username`, `hostKeySha256` and `auth`. Windows can use this form with env references.

Keep the original database endpoint in its source or secret URI. With `verify_identity`, database TLS verifies the original identity and CA across the tunnel. For mTLS, configure `tls.certFile`, `tls.keyRef` and, for encrypted keys, `tls.passphraseRef` on the database source. The bastion uses separate SSH credentials. With `disabled`, the link from the SSH server to the database is plaintext. MongoDB remains a single fixed direct connection.

Each source owns one SSH session and a bounded, random, loopback-only listener to its fixed database target. In the pinned-key form, pending and closing channels retain capacity, and a bounded local wait absorbs delayed closure.

An SSH source connects on its first authorized database operation. A subsequent operation reconnects after a transient failure and an exponential backoff of up to 30 seconds. The source reports `reconnecting` until the database probe passes. SSH keepalives run every five seconds. Authentication, host-key, certificate and configuration failures report `unavailable` with a sanitized error code. While the source is unchanged, reconnection reuses its target and first-use credentials. Changing the target or replacing a referenced credential or CA file retires that tunnel on the next tool request. The next authorized operation opens a new tunnel. Restart the service for changes to inherited environment variables or system OpenSSH settings.

Connection loss cancels old queued requests and expires old previews. When registering a new preview, the journal records the expired previews as `not_started / PREVIEW_EXPIRED` and frees their preview slots in the same snapshot. Sent writes without a reliable acknowledgement remain `unknown_outcome`. A repeated operation ID only returns the recorded status, and an unresolved outcome still prevents new writes to that source.

In the pinned-key form, an open timeout or observable local close before completion invalidates the SSH session because ssh2 cannot cancel an individual pending open.
