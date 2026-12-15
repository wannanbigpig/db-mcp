# db-mcp 本地验证记录

以下按日期记录本地回归、隔离数据库及打包验收。每次验证的范围以对应记录为准。

## 2026-12-15 4.3.0 批量写入与恢复

在 Node.js 25.9.0 上，常规回归通过 404 项，默认跳过的 13 组集成测试另行执行。旧版回归通过 30 项。九库隔离验证首轮通过 112 项，Oracle 单独复测通过 6 项，合计 118 项。常规回归与真库测试的 SQLite 用例有重叠。

- SQLite 在 5000 毫秒默认时限下完成 100 项写入。99 次中间进度逐项同步。暂停第一次同步时第二项未发送，第二次同步失败后第三项未发送。强制退出后按日志恢复，未自动重放。
- SQLite 和 Redis 写入期间删除再加回数据源，未决写入继续阻断新写入。仅热更新空闲和探测间隔时，在途操作保留原连接，结束后释放。
- Oracle 首轮容器初始化遇到 `ORA-28000`，随后两次首次写入预览超时。在原时限下，带计时和不带计时的复测均通过。首次超时的具体原因未确认。

## 2026-12-14 三库写入、原生只读查询与 Oracle TCPS 隧道

Node.js 25.9.0 下，常规测试通过 373 项，默认跳过 13 组集成测试。旧版测试通过 30 项。九库隔离集成测试另行执行，112 项全部通过。最后调整版本列上限和 ClickHouse 整表读取权限检查后，复跑相关用例 27 项，全部通过。复测与前述套件有重叠。

- [写入用例](../src/tests/helpers/schema-writes.ts)覆盖 PostgreSQL 和 Oracle 的单行增删改、版本冲突、失败回滚和版本上限，以及 ClickHouse 的单行追加、重复提交和预览后撤销整表读取权限。
- Redis 只读命令、MongoDB 查询和聚合、Elasticsearch SQL 和 Query DSL 均在隔离实例执行。[原生查询用例](../src/tests/native-capabilities.test.ts)另行核对默认关闭、逐次确认和不支持的参数。
- [Oracle 连接用例](../src/tests/oracle-integration.test.ts)验证通过 SSH 建立单向及双向 TCPS 连接。Oracle 写入检查函数仅在测试容器中安装。

配置 Schema 检查和安装包隔离安装通过。中英文工具参考中的五组原生查询示例均通过工具参数校验。

## 2026-12-14 探测让位、权限复查与 OpenSSH 首连

macOS ARM64、Node.js 25.9.0。常规测试通过 367 项，旧版测试通过 30 项。Node.js 22.24.0 和 24.24.0 各通过 128 项专项测试。不同套件有重叠。

九库真库首轮通过 109 项，零跳过。最终构建复跑通过 78 项，另有一组在准备数据库时中断。MongoDB 容器内监听端口报 `Address already in use` 并以 48 退出。使用原配置和时限新建隔离容器后，该组 31 项全部通过。按用例名核对，两次合计覆盖首轮全部 109 项，包括常规测试默认跳过的 13 组。

| 场景 | 验证结果 |
| --- | --- |
| 九库交叉验证 | [公共用例](../src/tests/helpers/idle-ping.ts)检查后台探测、并发请求、热调计时器、撤权、恢复同名源和空闲回收。八种驱动检查元数据缓存，Redis 确认每次 `ping` 都访问真库。写入仅在 MySQL、MariaDB、SQLite、Redis、MongoDB 和 Elasticsearch 上按各自支持的操作验证。 |
| 配置兼容 | 对照 `681fbd0`，九种驱动的 66 组 v4 配置解析和 `list_sources` 结果一致，均未连接数据库。覆盖仓库示例、本地文件、明文直连及适用的 TLS、双向 TLS、本机 SSH 和固定主机密钥 SSH。 |
| 探测与排队 | [SQLite 真库用例](../src/tests/sqlite-integration.test.ts)控制探测退出时机。实例和数据源各限一个执行名额、一个排队名额。前两笔写入预览均成功，第三笔仍报 `queue_full`。前两笔分别只写入一次。另用[受控测试](../src/tests/health.test.ts)检查跨源竞争、取消和超时。 |
| 缓存与撤权 | 两个真实 SQLite 文件，给最后一次权限复查人为增加 720 毫秒等待。查询时限 300 毫秒时约 305 毫秒返回，20 毫秒时取消约 29 毫秒返回。撤权返回 `SCOPE_DENIED`，没有交付缓存内容。空闲后连接额度归零，另一源可正常连接。 |
| 并发写入与热更新 | 三个 SQLite 会话在审批期间调整探测和空闲时间。36 次重复提交产生 12 次审批和 12 行数据。另 12 次提交在审批期间撤权，均返回 `not_started` 和 `SCOPE_DENIED`，行数仍为 12。空闲后执行、排队和连接计数均归零。 |

**系统 OpenSSH 首连** 使用本机 OpenSSH、临时 SSH 服务和隔离 Redis 7.4.7。发起三次并发 `ping` 后共用一条隧道，空闲后释放，再次访问能重连，撤权后拒绝访问。密钥登录用时 99 毫秒。密码登录覆盖标准构建、纯 `tsc`、热新增和脚本缺少执行权限，每种三轮。从立即发起请求到全部返回共 193–332 毫秒，含离线检查等待。

另在测试目录人为延迟辅助脚本就绪 3250 毫秒。两版均使用 2 秒排队和 3 秒建连时限。旧版约 3007 毫秒返回 `SOURCE_UNAVAILABLE`，新版约 2018 毫秒开始 SSH 建连，约 3435 毫秒全部成功。排队和建连分别计时，请求总耗时可能超过建连时限。该实验验证了启动时的竞争，无法据此确定 macOS 偶发慢执行的系统层原因。

## 2026-12-14 后台探测与前台并发、跨页缓存和旧配置

macOS ARM64、Node.js 25.9.0。九库集成套件使用下文的镜像与 Oracle PKI 配置，108 项通过，零跳过。常规套件通过 361 项，默认跳过的 13 项在真库套件中执行。旧版套件通过 30 项。Node.js 22.24.0 和 24.24.0 各通过 118 项专项回归。各组有重叠。

| 场景 | 验证结果 |
| --- | --- |
| 旧配置与工具 | 对照 `681fbd0`，九种驱动的 66 组配置解析结果和 `list_sources` 返回一致，均未建连。包括仓库样例、本地文件、明文直连、TLS、双向 TLS 及适用的本机和固定主机密钥 SSH 配置。另验证 `mysql_select` 与 `select_rows` 的表权限拒绝和请求大小错误顺序。 |
| 探测、缓存与撤权 | [九库公共用例](../src/tests/helpers/idle-ping.ts)检查真实连接、后台探测、两会话并发、热调计时器、撤权、恢复同名源及空闲回收。八种驱动核对元数据缓存，Redis 核对每次 `ping` 都访问数据库。 |
| Redis 排队 | Redis 7.4.7 真库上用本地代理延后后台回包，并控制迭代器清理时机。双探测遇到忙源、单探测遇到首个请求取消，各跑三轮。发起顺序分别是 B、C、B 和 B、C。未提前执行或误报 `queue_full`。另用[受控时钟](../src/tests/health.test.ts)验证超时和队列上限。 |
| Oracle 连接额度 | Oracle 真库检查单槽跳过、双槽探测、动态授权和 TCPS。另用两个真实 SQLite 文件和受控的 Oracle 慢握手端点复现三源竞争。保留首个写预览时，另一源的预览由 2007 毫秒超时变为 96 毫秒成功。此耗时来自受控实验。 |
| 分页与脱敏 | SQLite、PostgreSQL 缓存过期后两会话共用一次关系分析。超出转义后响应上限的续页单独报错，首页正常返回，失败的加载没有写入缓存。PostgreSQL 的结构化查询和原生 SQL 另验证 JSON、JSONB、普通文本、嵌套字段和 23 位整数。 |
| 写入 | 六种可写驱动各按支持的操作验收。另在 SQLite 三个会话发出 48 次提交。前 36 次重复提交共审批 12 次、落库 12 行。审批期间热更新并撤权后，后 12 次均为 `not_started` 和 `SCOPE_DENIED`，没有新增行。每轮空闲后执行、排队和连接计数均归零。 |

**系统 OpenSSH 首次登录** 使用临时别名、测试 SSH 服务和隔离 Redis 7.4.7，保持 3 秒建连时限。密钥和密码两种方式均通过三次并发 `ping`、单隧道复用、空闲释放、重连和撤权检查。仅 macOS 本机密码配置触发后台辅助脚本检查。检查使用空环境，启动时未建立 SSH 或数据库连接。

两轮各五组交替对照，每组换用新生成的辅助脚本。从发起三个并发 `ping` 到全部返回，密码登录的中位耗时分别从 384 降至 89 毫秒、从 296 降至 184 毫秒。优化组在离线检查结束后开始计时。启动后立即请求的两次样本为 405 和 475 毫秒。新建的空脚本也观察到首次执行延迟，尚未确认系统层原因。这些本机测量不能保证消除所有首次超时。

## 2026-12-14 缓存发布、撤权、空闲回收与 OpenSSH

macOS ARM64、Node.js 25.9.0。构建后按下文的镜像和 Oracle PKI 配置运行九库集成套件，通过 106 项，零跳过。常规套件通过 354 项，默认跳过的 13 项已在真库套件执行。旧版套件通过 30 项。Node.js 22.24.0 和 24.24.0 各通过 61 项专项回归。不同套件有重叠。

| 检查项 | 覆盖范围 |
| --- | --- |
| 九库连接与撤权 | [公共用例](../src/tests/helpers/idle-ping.ts)通过两个会话检查并发访问、热调计时器、撤销工具权限、恢复同名源及空闲回收。八种支持缓存的驱动核对合并读取和主动刷新。Redis 的 `ping` 每次都访问数据库。 |
| 缓存与推断 | [缓存回归](../src/tests/schema-cache.test.ts)验证读取、迭代器清理或最终权限复查超时，以及响应转义后超过预算时都不会发布失败结果。关系推断跨页和跨会话复用同一批分析，游标仍按会话签名。SQLite 真库另检验无声明类型的列、文件替换和脱敏前的字节限制。 |
| 并发写入 | SQLite 和双向 TLS 下的 Redis 验证审批期间调整计时器、重复并发提交、撤权和空闲释放。可写库按各自支持的操作验证。PostgreSQL、Oracle、ClickHouse 只测读路径。 |
| Oracle | [定时器与慢握手测试](../src/tests/health.test.ts)模拟单个及多个阻塞探测、空闲热更新和其他源首次连接。真库验证单槽跳过、双槽探测、外键及动态授权。首次整套运行中 `list_foreign_keys` 超过默认 5 秒，保留时限和断言后复跑通过。 |
| 旧配置 | 对照 `681fbd0` 的配置解析结果，仓库的默认、SSH、写入三个样例保持一致。另对照九库文档示例，核对本地文件、非 TLS 直连、TLS 直连和适用的 SSH 别名配置。 |

**OpenSSH** 使用原有 3 秒连接时限。五组交替测试中，[系统 SSH 用例](../src/tests/local-ssh-tunnel.test.ts)的总耗时中位数从 876 毫秒降至 568 毫秒。六个新目录的独立跟踪显示，从启动密码连接到辅助程序连上本地套接字，首轮用时 347–548 毫秒，第二轮 46–49 毫秒。独立的新目录首次启动仍曾超时，系统层原因未确认。这些本机数字不代表远程网络延迟。

另用本机 OpenSSH、临时别名配置、测试 SSH 服务和隔离 Redis 7.4.7 实测。密钥和密码连接均在三个并发 `ping` 下只建立一个 SSH 会话，空闲释放后会话数归零。再次调用可以重连，移除工具权限后返回 `SCOPE_DENIED`。未使用生产账号或修改本机 SSH 配置。

## 2026-12-14 结果脱敏、批量元数据、Schema 发现与空闲探测

macOS ARM64、Node.js 25.9.0。使用下文的 Oracle PKI 和镜像环境变量，执行 `DB_MCP_DOCKER_TESTS=1 node --test --test-concurrency=1 dist/tests/*integration.test.js`。修正 Oracle 测试初始化后整套复跑通过 104 项，零跳过。Node.js 22.24.0、24.24.0 各通过 82 项专项回归，旧版套件通过 30 项。各组有重叠。

最终执行 `npm test`，常规套件通过 342 项，默认跳过的 13 项已在真库套件中单独运行。此前两轮并行回归中，本机 OpenSSH 别名用例均触发了 3 秒连接超时。保留原时限独立复跑三次、与相邻用例在临时副本中复跑四次，以及最终完整回归均通过，超时原因尚未确认。

- MySQL、MariaDB、PostgreSQL、Oracle、ClickHouse、SQLite、Redis、MongoDB、Elasticsearch 均使用隔离数据验证结果脱敏，并通过[公共连接用例](../src/tests/helpers/idle-ping.ts)检查前台并发、定时探测、热调空闲期限、释放后不主动重连。网络驱动另覆盖 TLS、双向 TLS 及适用的 SSH 路径。
- 六种 SQL 源核对批量列信息。SQLite 另验证单列唯一索引、显式外键去重、类型不兼容、跨页结果、缓存刷新、文件替换、权限收窄和重连。Redis 在双向 TLS 下核对空闲探测、审批中热调计时器和并发重复提交。写入套件覆盖回执丢失及未知结果不重放。
- PostgreSQL 和 Oracle 先后授予、撤销用户 Schema 中的对象权限。Oracle 初次在建表后立即读取遇到 [ORA-01466](https://docs.oracle.com/en/error-help/db/ora-01466/)。将建表提前至初始化，测试期间只改变授权，保留授权前拒绝、授权后可读、撤销后拒绝三项检查。没有修改事务隔离或引入自动重试。
- 使用[缓存回归](../src/tests/schema-cache.test.ts)单独验证并发合并、调用方取消、跨会话游标、超预算错误、撤权及恢复同名源。动态发现按次查询，静态元数据仅在明确启用缓存后允许 TTL 内复用。未测试生产环境或所有驱动与开关的排列组合。

本机 SQLite 样例在同一已连接实例上创建 32 张表，每表 4 列。三轮分别逐表刷新、整批刷新，再命中整批缓存。每轮对比全部 128 条列元数据，内容一致。三种方式的中位耗时分别约 1315、41.6、0.30 毫秒。SQLite 批量请求省去了反复启动工作进程的开销，这组时间仅适用于该样例。

## 2026-12-14 首次连接排队、超时和关停期间的写入

在 macOS ARM64、Node.js 25.9.0 上，九库集成测试第二轮完整通过 98 项，零跳过。常规回归复跑通过 317 项，默认跳过 13 项。旧版测试通过 30 项。Node.js 22.24.0 和 24.24.0 各通过 81 项专项测试。下述写入排队测试在三个版本均单独通过。重建后比对了测试目录外所有 JavaScript 文件的 SHA-256，和真库验证时一致。各组有重叠。

MySQL、MariaDB、PostgreSQL、Oracle、ClickHouse、SQLite、Redis、MongoDB 和 Elasticsearch 均执行了[并发探测和热更新回归](../src/tests/helpers/idle-ping.ts)。验证首次并发连接、排队期间缩短空闲期限、回收后重新排队、关闭自动释放并取消首个请求。其余三个调用各自保留排队位置，成功后执行中和排队中的计数均为零。

写入验证覆盖 MySQL、MariaDB、SQLite、Redis、MongoDB 和 Elasticsearch 各自支持的操作。PostgreSQL、Oracle 和 ClickHouse 沿用只读模式。MySQL、Redis 和 MongoDB 的直连及 SSH 用例还验证了服务端已执行但回执丢失时不会自动重放。

| 检查项 | 验证方式和结果 |
| --- | --- |
| 首次探测与同源读写 | [执行队列测试](../src/tests/cold-queue.test.ts)覆盖队满、跟随者等待、不同源之间的额度分配。SQLite 真实 stdio 下，首次连接和复用连接队满都返回 `queue_full`。两个请求错开进入队列，先到的 `ping` 超时，后到的写预览成功，行版本未变。 |
| 查询和建连时限 | SQLite 在执行排队后人为延迟配置复查，首次和再次探测均返回 `query_timeout`。Redis 实验中，配置复查用时 26–28 毫秒，超过 18 毫秒的连接时限，实际建连仍成功。查询时限改为 10 毫秒后，复查超时，驱动没有启动。 |
| SQLite 文件替换 | [真库测试](../src/tests/sqlite-integration.test.ts)覆盖连接复用、空闲释放、容量驱逐、分页和原生 SQL 审批。文件身份变化返回 `SCHEMA_CHANGED` 和 `sqlite_file_changed`，恢复原文件后可重试，旧预览不能写入替换文件。 |
| 停机时日志仍在写入 | [关停回归](../src/tests/operations-reload.test.ts)和真实 stdio 退出实验验证了发放前清理。人为延迟落盘 500 毫秒，关闭输入后正常退出。重启时日志容量仅为 1，也能立即预览。等待用户选源不会占用日志。 |
| 取消最后一个连接等待者 | [连接替换测试](../src/tests/source-replacement.test.ts)在取消的同一轮立即释放额度。另在真实 Redis 上将连接上限设为 1，交替修改空闲期限，连续 20 轮取消唯一等待者。服务端原连接 ID 不变，新增连接为零。保留另一名等待者时，只增加一条连接。 |
| 配置和连接兼容 | 读取 Git HEAD 的四份 v4 示例，均继承 600000 毫秒空闲期限，显式工具白名单没有自动增加 `ping`。覆盖直连、禁用 TLS、单向和双向 TLS、SSH 及 stdio。另用 Redis 验证本机 OpenSSH 空闲断开及重新认证、HTTP 双会话共享和期限热更新。 |

额外的 SQLite 真库实验使用独立临时文件。测试端控制审批、执行名额和回执时序。

- 5 轮并发提交共 45 次调用。15 个操作各审批一次，10 次成功，5 次版本冲突。30 次重复请求没有重复写入，两行版本各增加 5，连接预留和执行队列均归零。
- 占用唯一执行名额，同一操作并发提交三次，排队时将空闲期限从关闭改为 10 毫秒。分别让 300 毫秒的排队时限、1500 毫秒的查询时限先到期，均只审批一次，三次返回均为 `not_started` 和 `REQUEST_CANCELLED`。释放名额后再提交原操作，行和版本均未变。重新预览提交仅写入一次。
- 写入落盘后暂停回执 1200 毫秒，热改空闲期限、撤权、删除再添加同名源。待确认期间保持 `unknown_outcome`，迟到回执到达后重复提交未重放。另验证了过期预览释放容量、审批期间过期不发送写入、持锁期间热改空闲期限不打断读写。

首次常规回归中，已有的 30 毫秒队列取消测试在取得预览前超时。跟踪时预览日志落盘用时 50 毫秒。另一次测试虽通过，`pending` 落盘却用了 122 毫秒，提交在排队前就已超时。[修订后的测试](../src/tests/writes.test.ts)保留 30 毫秒限制，确认入队后才推进模拟时钟。即使每次落盘额外延迟 120 毫秒，第 29 毫秒仍有一个请求排队，第 30 毫秒后两个队列均清空，释放名额后写入次数为零。上文两组 SQLite 提交超时仍使用真实时钟。

首次九库回归中，SQLite 解锁后的 `SELECT 1` 超过 500 毫秒，按原时限单独复跑 11 项全部通过。另跟踪 5 次持锁超时，子进程均退出，解锁后查询用时 67–156 毫秒，剩余子进程和排队计数均为零。

```bash
node --test --test-concurrency=2 dist/tests/{cold-queue,idle,config-reload,config-diagnostics,adapter-outage,ping-admission,operations-reload,source-replacement,sqlite-integration}.test.js
```

## 2026-12-14 空闲、并发、写入和热更新交叉回归

macOS ARM64，Node.js 25.9.0。常规回归通过 305 项，默认跳过 13 项。启用 Docker 容器和 Oracle 制证配置后，同一份构建的九库集成测试通过 98 项，零跳过。旧版测试通过 30 项。Node.js 22.24.0 和 24.24.0 各通过 69 项专项测试，包含本地 SQLite。各组有重叠。

MySQL、MariaDB、PostgreSQL、Oracle、ClickHouse、SQLite、Redis、MongoDB、Elasticsearch 都执行了 [同一组并发与热更新测试](../src/tests/helpers/idle-ping.ts)。实例和源并发上限都设为 1，首次并发调用三次 `ping`。再让三个请求排队，把空闲期限从关闭改成 10 毫秒，等待 50 毫秒后确认原连接仍在。请求完成并释放连接额度后，关闭定时释放，验证列源不会连接，再次并发探测成功。

| 核对项 | 验证结果 |
| --- | --- |
| 冷连接和重连的执行额度 | Redis 双向 TLS 双源排队期间，服务端接收连接总数不变。放行后增加两条连接，空闲回收后重复验证。单测覆盖队满、等待超时、取消、撤权和慢清理。 |
| 首次失败诊断 | 在隔离 PostgreSQL 内取消临时角色的登录权限，已使用过的源首次及再次探测均返回 `DATABASE_AUTH_FAILED`。证书错误映射另用驱动替身验证。 |
| SQLite 文件更换 | 容量驱逐和空闲释放后，旧游标与审批中的 SQL 均不能切换到同路径新文件。恢复原文件可继续使用，明确替换源后旧游标失效。 |
| 列源分页 | 仅修改实例或单源空闲期限，`list_sources` 和表分页可继续。源重新排序或移除不支持的源后，旧列表游标失效。 |
| 旧配置和连接方式 | 从 Git HEAD 读取四份 v4 示例，均继承 600000 毫秒，明确的工具白名单不会自动放行 `ping`。覆盖直连、关闭 TLS、TLS、双向 TLS、SSH、stdio，以及真实 Redis 上的本机 OpenSSH 和双会话 HTTP 实验。 |

以下为额外的真实 SQLite 实验。为固定事件顺序，测试端人为延迟了关闭、配置复查或驱动回执。

- 连接等待预算设为 800 毫秒，旧连接延迟关闭 430 毫秒，另一个源先取得额度。原请求总计约 801 毫秒后返回 `BUDGET_EXCEEDED`，未重复获得排队时间。
- 预览期限 1000 毫秒，日志写入后的复查延迟 1100 毫秒。未发放的过期记录被清理，容量仅为 1 时可立即重新预览。审批在到期前约 200 毫秒通过，热改空闲期限为 15 毫秒并延迟复查 360 毫秒，提交返回 `not_started` 和 `PREVIEW_EXPIRED`，数据及版本不变。
- 持锁 400 毫秒期间把空闲期限从关闭改成 40 毫秒，查询和写入均在解锁后完成。重复提交只增加一次版本号。
- 写入落盘后暂停回执 1200 毫秒，把空闲期限改成 10 毫秒，预览到期后连接仍保留。删除数据源取消排队中的 `ping`，同一 ID 重新添加后保留 `unknown_outcome` 并阻止新写入。迟到的成功回执更新状态，重复提交未再次执行。

专项复跑命令如下，完整真库测试沿用下文的镜像与 Oracle 制证配置。

```bash
npm run test:current
node --test --test-concurrency=2 dist/tests/{idle,config-reload,config-diagnostics,adapter-outage,ping-admission,operations-reload,source-replacement,sqlite-integration}.test.js
DB_MCP_DOCKER_TESTS=1 node --test --test-concurrency=1 dist/tests/*integration.test.js
```

## 2026-12-14 空闲释放和九库 ping

在 macOS ARM64、Node.js 25.9.0 上，常规回归通过 293 项，默认跳过 13 项需要容器的用例。九库集成测试启用 Docker 和 Oracle 制证配置，通过 89 项，零跳过。所有数据库和 SSH 环境均为隔离测试实例。

Node.js 22.24.0 和 24.24.0 分别通过 35 项空闲计时、配置校验、热更新及驱动异常测试，均额外通过下述 SQLite 持锁实验。完整 JSONC 示例通过配置解析，三个示例源共用一个 `ping` 工具。

| 场景 | 实测结果 |
| --- | --- |
| 九库连通性 | MySQL、MariaDB、PostgreSQL、Oracle、ClickHouse、SQLite、Redis、MongoDB、Elasticsearch 均从 MCP 工具入口验证首次和再次 `ping`。对已连接的 Redis 临时撤销 `PING` 权限，探测返回 `DATABASE_AUTH_FAILED`，恢复授权后同一连接再次成功。移走 SQLite 文件后探测失败且未创建空库，恢复文件后成功。 |
| Redis 7.4.7、双向 TLS 和 SSH | 仅放行 `ping` 时，未授权读取不会触发 SSH。空闲 250 毫秒后，服务端 SSH 会话数和预留额度均归零，下一次探测重新认证。另用本机 OpenSSH 和 Redis 验证同样的关闭及重连流程。 |
| 写入保护与热更新 | 有效 Redis 写入预览和等待审批都超过新配置的 100 毫秒空闲期限。提交成功，未重复执行。停止请求后用 Redis `CLIENT LIST` 确认写源连接释放，覆盖值为 `0` 的读源连接 ID 保持不变，移除覆盖值后按原空闲时长释放。 |
| SQLite 文件锁，额外实测 | 分别持有 `BEGIN EXCLUSIVE` 和 `BEGIN IMMEDIATE`，在查询和提交等待期间把超时从 `0` 改为 40 毫秒。等待 400 毫秒后解锁，查询返回正确记录，更新只增加一个版本，操作完成后预留额度归零。 |
| 共享 HTTP，额外实测 | 两个会话共用一条 Redis 连接。另一个会话的 `ping` 延长空闲期限，持续列出数据源不会保活。热更新禁用和重新启用计时均按预期生效。 |

默认 600000 毫秒的边界使用可控时钟验证。真库用短超时观察实际断连和重连。适配器测试还模拟了 Redis 对 `PING` 返回 `OK` 的异常情况，修复后首次和后续探测均要求 `PONG`。本机 OpenSSH 的既有测试曾触发一次 3 秒连接超时，未调整限制，单独连续复跑 3 次及常规全量复跑均通过。

复跑计时与权限专项可使用以下命令。九库集成需要下文的 Oracle 制证、Docker 和 ClickHouse 镜像设置。

```bash
npm run build
node --test --test-concurrency=2 dist/tests/{idle,config-reload,config-diagnostics,adapter-outage}.test.js
DB_MCP_DOCKER_TESTS=1 node --test --test-concurrency=1 dist/tests/{classic-tls-integration,reload-integration}.test.js
```

## 2026-12-14 数据源热更新、撤权与未完成的写入

在 macOS ARM64、Node.js 25.9.0 上，`npm run test:current` 通过 284 项，默认跳过 13 项容器用例。开启 Docker 和 Oracle 制证配置后，九库集成套件通过 87 项，零失败、零跳过。热更新专项使用隔离 MySQL、Redis 和 SQLite，其余数据库通过各自的集成回归。`npm run schema:check` 和打包后的隔离安装、读写及 SSH 配置检查均通过。

| 验证场景 | 实测结果 |
| --- | --- |
| MySQL 8.4.8 关闭 TLS，真实 stdio 会话 | 用服务端 `Connections` 计数核实启动、列源、重写相同配置和刷新密码时未额外建连。原路径改密后 `mysql_select` 查询成功。白名单切换为仅允许 `select_rows` 和指定列后，旧工具及未获准列均被拒绝。配置文件损坏时报告 `INVALID_CONFIG`，继续执行刚收紧的权限。 |
| Redis 7.4.7 强制双向 TLS，真实 stdio 会话 | 新增写源、刷新工具和列出数据源均未增加数据库连接。原路径轮换密码、CA、客户端证书和私钥后，变更源按需重连。证书与私钥暂时不匹配时返回 `DATABASE_TLS_INVALID`，补齐后恢复。用 `CLIENT LIST` 核对未变源的连接 ID 全程不变。 |
| Redis 写入、工具和键前缀授权 | 收紧权限、移除写源或在审批期间撤权，原预览均未落库。重新授权后原预览仍失效。新增无关数据源不影响已有预览，重复提交成功操作未重复写入。 |
| SQLite 临时文件，补充实测 | 同一 stdio 会话从空配置新增源，按同一 ID 切换两个文件再切回。撤销列权限后被禁列无法查询，其余列可读，最后可移除全部源。另用 `BEGIN IMMEDIATE` 阻塞写入并在发送前撤权，原行未改变。 |
| 受控并发与 HTTP 会话 | 用延迟返回的适配器验证撤权后的读取结果不会交付，已发送且结果未明的操作阻止同 ID 后续写入，迟到的确认可更新状态。两个 HTTP 会话共享更新结果，变更源的旧授权失效。 |

早期并行测试中，本机 SSH 和写入预览分别出现过一次 3 秒和 30 毫秒超时。保留原超时和断言，单独复跑及完整回归均通过。

复跑热更新专项需要项目依赖、Docker 和 OpenSSL。MySQL 关闭 TLS 时的配置切换、SQLite 文件切换和锁等待为额外的本地验证。

```bash
npm run build
node --test --test-concurrency=2 dist/tests/{config-reload,operations-reload,source-replacement,http,on-demand}.test.js
DB_MCP_DOCKER_TESTS=1 node --test dist/tests/reload-integration.test.js
```

## 2026-12-14 七种网络数据库的 TLS 与客户端证书复核

本次使用隔离的 MySQL 8.4.8、MariaDB 11.4.14、PostgreSQL 17.9、ClickHouse 25.8、Redis 7.4.7、MongoDB 7.0.31 和 Elasticsearch 8.17.4。七种驱动分别传入服务端信任库和客户端证书链，未复现下文 Oracle 共用钱包的问题。SQLite 只读写本地文件。

| 验证项 | 实测结果 |
| --- | --- |
| 离线材料检查 | 修复前，七库均能加载无效 CA、末尾截断的 CA 包、混入私钥的 CA 文件、附带无关证书的客户端链。修复后均返回 `DATABASE_TLS_INVALID`。合法单向 TLS、共用 CA 和独立 CA 的双向 TLS 配置仍通过。离线加载成功只说明本地材料能被读取，不能据此判断数据库已接受证书。 |
| 客户端证书链 | 直连与 SSH 均验证共用 CA 及独立签发的客户端链。服务端仅预置信任根，独立签发时中间证书由客户端发送。PostgreSQL 的 [pg_stat_ssl](https://www.postgresql.org/docs/17/monitoring-stats.html#MONITORING-PG-STAT-SSL-VIEW) 显示单向连接的 `client_dn` 和 `issuer_dn` 均为空，双向连接为 `/CN=reader`，签发者分别为 `/CN=fixture-ca` 和 `/CN=client-intermediate`。 |
| 互信与拒绝 | 七库均拒绝错误的服务端 CA、SSH 转发时不匹配的数据库主机名，以及强制双向认证时缺失的客户端证书。保持账号、客户端私钥和服务端 CA 不变，换用另一套 CA 正常签发的客户端证书。该组合可离线加载，七库均在连接时拒绝，随后使用受信凭据可以正常查询。 |
| 错误分类 | Elasticsearch 向 Node.js 25.9.0 返回 `ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_UNKNOWN`，修复后返回 `DATABASE_TLS_INVALID`。MongoDB 此时可能只报告断连，MCP 保留 `SOURCE_UNAVAILABLE`，用例必须从隔离实例的 `mongod` 日志确认对应的证书拒绝原因。 |

离线检查按 [Node.js TLS 选项](https://nodejs.org/api/tls.html#tlscreatesecurecontextoptions) 区分 `ca` 和 `cert`。对客户端链中实际提供的相邻证书，同时检查[签发关系](https://nodejs.org/api/crypto.html#x509checkissuedothercert)和[证书签名](https://nodejs.org/api/crypto.html#x509verifypublickey)。仅凭服务端 CA 与客户端签发者同名，不能要求这七种驱动的客户端证书也由该 CA 签发。

在 macOS ARM64 上，Node.js 22.16.0、24.21.0、25.9.0 均通过 5 项证书单测和覆盖七库的双向 TLS 真库用例。22 和 24 各通过 9 项真库测试，零跳过。25 的普通回归通过 266 项，默认跳过 12 项容器测试。随后同一构建开启容器及 Oracle 制证配置，九库联合验收通过 86 项，失败、取消和跳过均为 0，耗时 185.7 秒。

复跑本次证书用例需要 Docker、OpenSSL 和项目依赖。ClickHouse 镜像可按下方九库命令指定。

```bash
npm run build
node --test dist/tests/database-tls.test.js
DB_MCP_DOCKER_TESTS=1 node --test --test-concurrency=1 \
  dist/tests/classic-tls-integration.test.js \
  dist/tests/relational-tls-integration.test.js \
  dist/tests/elasticsearch-integration.test.js
```

## 2026-12-14 Oracle 客户端证书复核

上次的失败记录显示，`outsider` 的 `select_rows` 返回了 `PROTOCOL=tcps`。数据库执行了查询，但 [NETWORK_PROTOCOL](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/SYS_CONTEXT.html) 不能标识对端证书。上次临时证书和服务端握手记录没有保留，不能据此认定 Oracle 按名称或序列号缓存、复用了证书。

本次确认了两处项目问题。

1. 原测试生成的两份客户端证书具有相同的签发者名称、主体名称和序列号。用原生成逻辑离线复核，叶证书指纹和签发公钥确实不同。第二份证书与自己的私钥匹配，但第一份 CA 的公钥无法验证其签名。旧代码仍能加载两份配置。修复后，客户端证书链末端遇到同名 CA 时必须通过签发关系和签名校验。错误组合在 `--check` 和连接准备阶段就返回 `DATABASE_TLS_INVALID`，不会发送到数据库。同名 CA 轮换包中有有效签发者时通过。
2. [Oracle Thin 26.1.0](https://github.com/oracle/node-oracledb/blob/v26.1.0/lib/thin/sqlnet/ntTcp.js) 将同一份钱包交给 Node.js 作为证书链、私钥和信任库。旧代码把服务端 CA 作为普通 PEM 追加，[Node.js 加载附加证书](https://github.com/nodejs/node/blob/v25.9.0/src/crypto/crypto_context.cc#L210-L240)时会将无关 CA 也放入待发送的证书链。用临时证书和本机 OpenSSL 对照，在分开签发的场景下，旧格式发出两张证书，新格式发出一张。新格式对管理员配置的 CA 使用等价于 [OpenSSL `-trustout`](https://docs.openssl.org/3.3/man1/openssl-x509/) 的 PEM 标记，签名内容不变。未修改磁盘证书，也未新增信任根。

隔离的 Oracle Free 23.26.3.0 Lite 实例使用同一监听器和同一组合法凭据。确认服务端钱包信任两个签发机构后，分开传入 TLS 选项的握手成功，旧钱包报 `NJS-506`，仅调整 CA 在钱包中的标记后真实查询返回 `tcps`。这组对照定位了分开签发时的握手问题。历史同名错签配置的回归保护在本地执行，避免把本地拦截误记成服务端拒绝。

真库套件先用 `--check` 确认全部联网样例能在本地加载，再通过 MCP 验证 TCP、单向 TCPS、共用 CA 和分开签发的双向 TCPS。缺少客户端证书、服务端 CA 错误、独立非受信 CA 签发的客户端证书均在连接阶段失败，随后正确凭据仍能查询。复跑可按下方 Oracle 环境变量设置执行 `npm run test:oracle`，构建后运行 `node --test dist/tests/database-tls.test.js` 复核离线用例。

在 macOS ARM64 上，Node.js 22.16.0 和 24.21.0 分别通过 5 项证书与 Oracle 真库测试，均零跳过。Node.js 25.9.0 通过 2 项 Oracle 真库测试，另以临时中间证书验证链末端的同名 CA 检查。普通套件通过 264 项，按默认设置跳过 12 项容器测试。首轮本机 OpenSSH 用例触发过一次 3 秒建连超时，原因未确认。保留原超时和断言，单独连续通过 3 次，随后原并发度的完整普通套件通过。Schema 检查通过。本轮只重跑 Oracle 网络真库，未重跑其他网络数据库。

## 2026-12-13 数据库 TLS 与双向认证

本机 macOS ARM64，Node.js 25.9.0、OpenSSL 3.3.0。九库联合验收通过 86 项，失败、取消和跳过均为 0，耗时 247.8 秒。测试生成独立 CA、服务端证书和客户端证书，只使用临时目录、回环端口、隔离容器和临时 SQLite 文件。八种网络数据库均保留账号凭据，服务端要求验证客户端证书。

| 数据库 | 真实验证 |
| --- | --- |
| PostgreSQL 17.9 | 同一实例分账号验证单向 TLS 和强制 mTLS。`pg_stat_ssl` 两次均报告 `ssl=true`，`client_dn` 分别为 `NULL` 和 `/CN=reader`。密码正确但缺少证书时拒绝认证。直连使用文件私钥，SSH 通道使用环境变量提供加密私钥和口令。错误 CA 和主机名均拒绝。 |
| Oracle Free 23.26.3.0 Lite，node-oracledb 26.1.0 Thin | 两个独立监听器分别要求单向和双向 TCPS。MCP 查询 `SYS_CONTEXT('USERENV','NETWORK_PROTOCOL')` 对应视图列，明文对照为 `tcp`，两个加密连接均为 `tcps`。强制双向时缺少客户端证书、错误服务端 CA、独立非受信 CA 签发的客户端证书均返回 `DATABASE_TLS_INVALID`。 |
| ClickHouse 25.8 | HTTPS 和强制 mTLS、SSH 转发、加密私钥和口令。错误 CA、主机名和缺少客户端证书均拒绝。 |
| MySQL 8.4.8、MariaDB 11.4.14、Redis 7.4.7、MongoDB 7.0.31 | 直连读取、缺少证书被拒、经 SSH 审批提交写入、双路径回读。MongoDB 缺证时上报 `SOURCE_UNAVAILABLE`，同时检查了服务端拒绝缺证的日志。 |
| Elasticsearch 8.17.4 | 分别执行单向 HTTPS 和强制 mTLS 的读写、SSH、字段和索引范围、条件写入与回复丢失用例。缺证与不可信服务端证书均被拒绝。 |
| SQLite | 继续使用本地文件。元数据、读写、锁等待及恢复通过，不接收 TLS 配置。 |

Oracle 早期负例中，两套测试凭据的签发者名称、客户端名称和序列号相同，服务端曾接受第二套，具体原因未确认。最终负例使用不同的签发者名称、客户端名称和序列号。该结果仅覆盖独立签发者场景。

现役测试按原并发度运行，通过 263 项，默认跳过 12 项容器测试。对应真库测试在上述联合验收中运行。旧版回归 30 项通过。普通套件和真库套件均包含 SQLite，数量有重叠。

联合验收后补强了 Oracle 自签名客户端证书识别，增加一例不具备证书签发用法的自签名叶证书。重新构建并执行完整现役套件后，Oracle 真库单独复验 2 项通过，零跳过。配置 Schema、安装包文件和模块检查、隔离安装通过。逐字段核对中英文 README 示例，替换为临时证书路径后，使用实际中间证书链、加密私钥和口令，从隔离安装的包对八种网络数据库执行 `--check` 均通过。该检查只验证本机配置和凭据。

与容器测试并行的前两轮普通回归中，离线凭据检查曾触发 10 秒超时，写入队列取消用例也曾在 30 毫秒预算的准备阶段未取得 `operationId`。两项分别按原预算和断言单独连续通过 3 次，随后完整回归通过。未确认首次失败的具体原因。Elasticsearch 的一次定向调试直接从 TypeScript 启动，未能拉起用例需要的相邻 `index.js`，联合验收使用构建后的入口通过。

### 复跑

本次使用本机已有的 ARM64 Oracle 镜像。测试通过 Java 19.0.2 和 [Oracle PKI 23.26.3.0.0](https://repo.maven.apache.org/maven2/com/oracle/database/security/oraclepki/23.26.3.0.0/) 创建监听器测试钱包。该 JAR 的 SHA-256 为 `3e180d09700e56f167052c160b3a16ce5a953455187cc60986a853109fff2356`。也可将 `DB_MCP_ORAPKI` 指向本机 `orapki` 可执行文件，该路径本次未实测。二者都未设置时 Oracle 用例跳过 TCPS 子测试。仅客户端连接无需这些制证工具。

```bash
npm run build
export DB_MCP_ORACLE_TEST_IMAGE=container-registry.oracle.com/database/free:23.26.3.0-lite-arm64
export DB_MCP_ORACLE_PKI_JAR=/absolute/path/oraclepki-23.26.3.0.0.jar
DB_MCP_DOCKER_TESTS=1 \
DB_MCP_CLICKHOUSE_TEST_IMAGE=mirror.gcr.io/clickhouse/clickhouse-server:25.8-alpine \
node --test --test-concurrency=1 dist/tests/*integration.test.js
```

分别运行时，非 Oracle 部分使用 `npm run test:integration`，Oracle 单独使用 `npm run test:oracle`，保留上面的镜像和制证环境变量。需要查看普通测试的跳过数量时，先在新终端移除测试环境变量。

## 2026-12-12 SQLite、MariaDB 和 Elasticsearch 九库联合验收

macOS ARM64，Node.js 25.9.0。现役套件通过 259 项，默认跳过的 7 个容器测试文件在下方联合验收中执行。旧版回归通过 30 项。九种真实数据库联合验收通过 76 项，失败、跳过和取消均为 0，耗时 212.4 秒。SQLite 文件用例同时包含在现役和联合套件中，两个总数有重叠。

| 新接入的数据库 | 实测内容 |
| --- | --- |
| SQLite 3.51.3 | 临时文件与真实 stdio，缺失文件、符号链接、组合元数据、BLOB、内嵌 NUL 的文本、大整数、超大行、原生 SQL 确认、单行增删改、版本冲突、锁超时与取消、文件和结构变化 |
| MariaDB 11.4.14 | TLS 直连及 SSH、表列注释、索引和外键、逐次确认原生 SQL、账号权限、写入审批、增删改、版本冲突、结构变化、锁等待后恢复。共用的 metadata guard 也在 MySQL 8.4.8 上验证 |
| Elasticsearch 8.17.4 | HTTPS、SSH、stdio、索引和字段范围、映射、全文和区间搜索、计数、聚合、按 ID 读取、单文档增删改、版本条件、模拟服务器已写入但回复丢失时阻止重放 |

Node.js 22.16.0 另跑 SQLite 3.49.1 真库、Elasticsearch 策略和跨驱动契约，共通过 14 项。真实 stdio 会话加载九种数据源、发现工具、列出或选择数据源和读取状态时，数据库与 SSH 计数端口均为零连接。中英文 README 的三库配置示例一致，通过配置解析和离线适配器检查。构建、配置 Schema、隔离安装和安装包内 SQLite 子进程查询通过。

首次现役测试中，本机 OpenSSH 用例有一次触发 3 秒建连超时，返回 `SSH_UNAVAILABLE`。保持原超时和断言，单独连续通过 3 次，随后以原并发度复跑现役套件通过。首次超时的具体原因未确认。

以下命令使用本次验收的镜像和临时 SQLite 文件。Oracle 镜像对应 ARM64 环境。测试仅使用本次建立的隔离实例，完成后已核对测试容器清理结果。

```bash
npm run build
DB_MCP_DOCKER_TESTS=1 \
DB_MCP_CLICKHOUSE_TEST_IMAGE=mirror.gcr.io/clickhouse/clickhouse-server:25.8-alpine \
DB_MCP_ORACLE_TEST_IMAGE=container-registry.oracle.com/database/free:23.26.3.0-lite-arm64 \
node --test --test-concurrency=1 dist/tests/*integration.test.js
```

## 2026-12-12 查询精度与元数据复验

Node.js 25.9.0 下，现役测试通过 244 项。默认跳过的 5 个容器测试文件单独串行执行，MySQL、PostgreSQL、Oracle、ClickHouse、MongoDB 和 Redis 隔离实例共通过 62 项，无跳过。旧版测试通过 30 项。配置 Schema 和打包后的隔离安装检查通过。

| 范围 | 本轮核对内容 |
| --- | --- |
| MySQL | 混合表级与列级授权下的外键、视图占位注释、共用表名过滤和旧工具返回值 |
| PostgreSQL | 引用分区表的外键去重、来源分区的外键、带引号的业务 schema、继承父表的原生查询提示与结构化查询结果 |
| Oracle | 时间值回填过滤、JSON 大整数和小数、JSON 与 SQL 空值、单项字节上限、列类型参数和表名分页 |
| ClickHouse | Decimal 等值过滤、非有限浮点数与 NULL 的区分、同名字符串原值和表名分页 |
| MongoDB 和 Redis | MongoDB 部分索引和稀疏索引标记、字段白名单、Redis 按需连接和受控写入 |

首轮现役测试与数据库容器同时运行时，`cancelled application queue never submits a delayed write` 有一次在预览阶段未取得 `operationId`，尚未进入提交阶段。容器套件结束后，该用例单独连续通过 5 次，随后整套现役测试通过。保留原有 30 毫秒预算和断言。现有日志未能确认首次失败的原因。

## 2026-12-12 多库回归与按需连接

Node.js 25.9.0 下，现役测试通过 242 项，默认跳过的 5 个容器测试文件单独执行。六库联合测试 59 项全部通过，旧版测试 30 项全部通过。加入可写源启动和首次预览的连接断言后，连续两轮写入测试均通过 20 项，整轮分别耗时 23.2 秒和 16.3 秒。配置 Schema 和隔离安装检查通过。

在真实 stdio MCP 进程中，将六种数据库和 SSH 的地址指向本机计数端口。初始化、刷新工具、热添加只读源、列出和选择数据源、读取运行状态的连接数均为零。另用隔离 Redis 的 `INFO stats` 核对累计连接数，首次 `redis_get` 才增加连接，MySQL 和 MongoDB 仍为 `disconnected`。两个 HTTP 会话均在新工具可用时收到一次目录变更通知。

真库回归覆盖 PostgreSQL 的 DOMAIN 非空约束、索引键与 INCLUDE 附带列、部分索引和列白名单。Oracle 和 ClickHouse 的原生查询使用带 `PG_` 或 `pg_` 前缀的业务 schema。Oracle 同时核对了微秒、纳秒、时区及特殊浮点数。MongoDB 按 BSON 中的顺序返回包含数字字段名的复合索引。

复查写入套件超时时，先比对测试起止时间和系统休眠记录。macOS 可用 `pmset -g log` 核实合盖、休眠和唤醒时间。在机器保持唤醒时，使用构建后的 `DB_MCP_DOCKER_TESTS=1 node --test dist/tests/write-integration.test.js` 复测，保留默认的 360 秒整组时限。

## 2026-12-11 共用关系型只读工具

| 数据库 | 隔离实例验收 |
| --- | --- |
| MySQL 8.4.8 | 共用工具、中文注释、复合索引和外键、旧工具的返回字段、按工具名精确授权、原生 SQL 逐次确认 |
| PostgreSQL 17.9 | schema 隔离、元数据分页、中文注释、复合外键、参数绑定、原生权限、原生 SQL 逐次确认、查询取消后释放锁等待 |
| ClickHouse 25.8.33.6 | 表与列注释、主键和数据跳过索引、列权限、Decimal 和 UInt64 精度、原生查询逐次审批、类型参数绑定、拒绝外部引擎和超权账号、TLS 直连与 SSH 转发 |
| Oracle AI Database 26ai Free Lite | schema、中文表和列注释、索引、复合外键、等值及 NULL 过滤、带域名的服务名、NUMBER 精度、原生查询逐次审批、重排和重复绑定参数、拒绝超权账号及未授权对象 |

四个 SQL 引擎均逐页验证了 `describe_table` 的 `include` 结果，按顺序与单独读取的表、列、索引、外键对照。ClickHouse 返回外键能力提示。PostgreSQL 的 `mysql_explain` 覆盖列级 SELECT 账号的预估计划，以及对视图请求的拒绝。MongoDB 7.0.31 的 `list_indexes` 覆盖复合索引分页、点路径白名单，以及仅有 `find` 权限时数据库拒绝读取索引。

Oracle 的外键测试在默认 5 秒查询时限下运行。同一个隔离实例的首次请求耗时 1.48 秒，紧接着的相同请求耗时 41 毫秒。列权限过滤后的空页仍能接续到完整的复合外键。

未知驱动测试使用虚构的 `imaginary_db`。通过真实 CLI 和 stdio 验证了配置位置、直接调用的 `UNSUPPORTED_DRIVER` 响应，以及同一进程中正常数据源的读取。现役测试最多并行运行两个测试文件，避免多个启动中的 Node 进程挤占原生 SSH 测试的连接时限。

`npm run test:integration` 会启动隔离的 MySQL、PostgreSQL、ClickHouse、Redis 和 MongoDB，并在结束时清理。ClickHouse 可用 `DB_MCP_CLICKHOUSE_TEST_IMAGE` 指定镜像。

Oracle 验收从指定的本地镜像启动独立实例、创建专用只读账号，并通过 stdio 调用工具。在已加载对应 ARM64 镜像的机器上运行下面的命令。

```bash
DB_MCP_ORACLE_TEST_IMAGE=container-registry.oracle.com/database/free:23.26.3.0-lite-arm64 \
npm run test:oracle
```

## 2026-11-25 v2.0.0 发布前验证

- Node.js 25.9.0 的现役回归通过 184 项，另有 2 个 Docker 聚合单独运行。历史回归通过 30 项。
- 隔离三库集成通过 41 项，覆盖只读查询、SSH、默认为单库、显式切库、黑名单、带连字符的 MySQL 库名、TLS 证书错误和受控写入恢复。
- 校验了带注释的三库配置、最小配置模板、Codex TOML 与通用客户端 JSON。配置示例执行 `--check` 成功。构建生成的 JSON Schema 与运行时一致。
- 全新目录按锁文件安装成功。npm 打包白名单、凭据检查、隔离安装和配置向导验证通过，产物包含 121 个文件。

## 2026-11-24 本地 SSH 故障修复与自动重连

- 先复现 SSH 已打开通道关闭后的引用/缓冲滞留、Redis 静默命令不释放额度、MongoDB 显式端口 80 被误改、MySQL 预览断线误报，再验证修复。补了同一隧道反复关闭、已有缓冲、容量为 1 时等候关闭确认、MongoDB 默认/非默认端口与 IPv6、URI 离线校验，以及重连继续使用启动快照的回归。
- 真实本机 TCP/SSH 故障代理和 stdio 子进程。突然断开时，测试 Redis 服务应用写入后切断链路，丢失确认。多次重试失败后恢复，原进程可读回值，其他数据源可继续工作；旧操作状态和重复提交仍为 `unknown_outcome`，EVAL 仅发送一次。另一个用例保持已建立 TCP 并丢弃双向 SSH 流量，约 20 秒探测到断线，恢复后在同一进程读取成功。旧队列、预览失效和未发送提交另有独立回归。
- 本机原生 Redis 临时实例另测了数据库独立停止并重启。SSH 服务继续监听，同一 registry 自动恢复该数据源并读取新值。使用隔离回环端口、临时目录和合成数据，结束时清理实例与文件。
- Node 25.9.0 上 `npm test` 现役 150 项通过、2 个 Docker 聚合默认跳过，历史 30 项通过。104 文件发布包白名单、执行模块图、凭证样式、缓存隔离安装和配置检查通过，生成的 JSON Schema 一致。
- Docker Desktop 本轮启动等待超时，三库容器集成未运行。实际 Wi-Fi 切换、休眠唤醒、企业 VPN 和真实 OpenSSH 跳板未现场验证。环回测试未改变主机网络配置。

## 2026-10-26 审查缺陷修复与联合额度调度

MySQL JSON 列改为返回数据库 JSON 文本字符串，保留高精度小数、大整数和 JSON 类型；JSON null 为字符串 `"null"`，SQL NULL 为 `null`。调用方需要无损 JSON 解析器，不再将 JSON 列假定为已解析对象。普通列、等值过滤和权限范围沿用既有契约。

读取、写预览与提交使用共享等待项，同时取得实例/source 执行额度；等待项计入两级队列，取消/排队超时一起移除，运行操作仍等真实清理完成才释放两级额度。写预览明确标注为非只读、非幂等、非破坏性的 journal 登记；业务提交授权和 unknown_outcome 阻断保留。普通 build 不再改写配置 Schema，开发者通过 `npm run schema:generate` 显式更新，现有 CI 的构建后检查可以发现遗漏。

| 验证 | 实际结果与边界 |
| --- | --- |
| 修复前失败证据 | 三个跨 source 的 read/preview/commit 回归、预览 annotations、stale Schema 构建检查共 5 项失败；原生 MySQL JSON 回归另行失败，包含小数舍入、大整数/字符串及 JSON null 类型差异 |
| TypeScript 与现役回归 | 构建通过；Node 22.23.3、24.19.0、25.9.0 各 125 通过、0 失败、2 个 Docker 聚合默认跳过 |
| 联合额度边界 | 实例/source 队列各自满额、取消两级等待、排队超时不迟到执行、任一级容量释放后唤醒、运行取消保持实际额度均通过；既有 journal 故障 gate、未知阻断和晚到确认回归通过 |
| 隔离三库集成 | Node 25.9.0：31/31 通过；新增 MySQL JSON 文本与服务端 CAST 文本逐项一致，保留原生授权、TLS、SSH、CAS/事务、丢确认未知和不重放场景 |
| Schema 工作流 | 隔离真实 TypeScript 构建保留 stale 文件，--check 返回失败；显式生成后检查通过。项目 schema:check 通过；未修改配置字段或依赖 |
| 实际产物与安装 | Node 24.19.0：104 文件 tarball 的白名单、执行模块图、凭证样式、隔离安装、读/写/SSH 离线检查和向导 profile 检查通过；未发布 |

Node 22/24 本轮执行现役回归，三库聚合本轮在 Node 25 实跑。保留原有未提交文件和暂存删除；未读取或修改真实配置/秘密，不连接业务库、不提交发布。真实 OpenSSH/VPN、生产授权/TLS、客户端及远程 CI 未验收。

## 2026-10-24 全量审查修复与配置维护优化

修复 SSH 待开通通道超时后累积、秘密分片粘贴回显、MongoDB BSON 有损序列化、stdio 合并合法消息误拒绝、Redis ACL 文档缺 GETRANGE。新增脱敏配置诊断/有效工具清单、发布 JSON Schema、提前选择 SSH 的向导流程、默认关闭的 MongoDB 索引预检。按数据库整理适配器、将 WritePlan 改为判别联合；1.x 实现和测试移入 legacy，现役并发测试保留。构建清理旧 dist，发布白名单与导入图继续生效。

| 验证 | 实际结果与边界 |
| --- | --- |
| 缺陷回归 | SSH/stdio 新测试修复前 5 项失败；秘密粘贴 3 项和向导顺序先失败；BSON、索引检查先失败，修复后对应专项通过 |
| 构建与配置 schema | TypeScript 构建通过；schema:check 通过，示例使用相同生成 schema；运行时继续执行跨字段安全校验 |
| 现役与历史分组 | Node 22.23.3、24.21.0、25.9.0：现役各 114 通过、0 失败、2 个 Docker 聚合默认跳过；legacy 各 30/30 通过。历史测试不计作 v2 覆盖 |
| 隔离三库 | Node 24.21.0、25.9.0：各 30/30 通过；读取/TLS/权限含 BSON 精确类型及索引预检正反向，写入含文档 ACL 模板、SSH、原子条件、确认丢失和不重放 |
| 实际产物与安装 | 104 文件 tarball 的白名单、执行模块图、凭证样式、隔离安装、离线读/写/SSH 配置、向导 profile 和发布 schema 一致性通过；未发布 |
| 真实终端 | Unix PTY：延迟和分片 bracketed paste 多行拒绝、无秘密回显；单行 UTF-8/首尾空格保持、独立 Enter 提交、正常退出并恢复 ECHO |
| 独立交叉复核 | 配置默认权限/脱敏/离线检查、终端输入、SSH/stdio 生命周期、BSON/索引及写入类型拆分未确认新缺陷；修正旧 README 对合并输入的描述 |
| 生产依赖审计 | 官方 npm registry：0 项公开告警。SDK 1.32.2、Zod 4.6.7；body-parser 2.4.0、fast-uri 3.1.9、ip-address 10.7.4。现役配置/工具/journal 已迁移 v4，不再导入 zod/v3 |

MongoDB find/find_one 现在返回 canonical Extended JSON；整数、ObjectId 等具有类型包装，调用方须按新响应契约解码，过滤输入仍限制等值标量/`$oid`。索引检查只做执行前预检，不冻结后续索引或执行计划；未识别计划保守拒绝。秘密粘贴保护依赖终端 bracketed paste 标记，无标记的延迟输入无法与下一次正常回答区分。

未连接实际业务数据库、未修改用户真实配置或秘密、未提交或发布。真实跳板/OpenSSH/VPN、生产 TLS/授权及客户端验收仍未完成；Node 22 本轮未重复 Docker 聚合，Windows 未验证。版本安装曾遇到 npm 子进程下载停滞，改用官方 npm registry 的平台包并校验 SHA-512 后运行 Node 24；不修改系统默认 Node。

## 2026-10-24 固定数据源的可选 SSH 通道

三种数据库共用 SSH 通道生命周期管理，每 source 固定一个目标，支持密码及加密/无口令私钥引用，强制 SHA256 主机指纹校验，保留数据库 TLS 原身份、范围与写入策略。新增中文向导选项、[配置示例](../examples/config.ssh.example.json) 与[中英文说明](SSH.md)。断线关闭数据库连接并标记 unavailable，不自动直连或重放写入。

| 本轮检查 | 结果与证据范围 |
| --- | --- |
| 测试先行 | 最初新增 4 个配置行为测试：旧实现 2 通过、2 失败，确认缺少可选 SSH 契约；再实现并补失败与资源边界 |
| TypeScript 构建与完整默认测试 | Node 25.9.0，128 项中 126 通过、0 失败、2 个 Docker 聚合默认跳过；含真实 stdio、SSH 子进程离线 `--check`、向导密码/私钥及旧功能回归 |
| 本地真实 SSH | 临时 `ssh2` 服务与真实 TCP 数据流；密码、加密私钥认证、主机指纹在认证前拒绝、错误凭证、超时、中途关闭、转发拒绝、连接上限、断线及重复关闭等待完整清理均通过 |
| 隔离三库读取/TLS/权限聚合 | Node 25.9.0、Docker 29.3.1；14/14 通过。MySQL 8.4.8、Redis 7.4.7、MongoDB 7.0.31 经真实 SSH 转发读取；原身份 TLS 校验生效，错误主机名拒绝，策略不放宽，断线状态变 unavailable |
| 隔离受控写入聚合 | 15/15 通过。三库经 SSH 的预览、提交、重复提交保护和管理员读回；确认包在 SSH 内丢失后保持 unknown_outcome，重复提交不重放；保留原有事务、版本/TTL、漂移、轮换及协议回归 |
| 实际产物与隔离安装 | 87 个文件，通过 whitelist、执行模块导入图、凭证样式检查、隔离安装、原读取/写入及新增私钥 SSH `--check`；setup/database/allowlist profile 检查通过，未发布 |
| 改动复核 | `git diff --check` 通过。保留既有未提交改动，不读取或修改真实配置/秘密；测试仅使用一次性账号、证书、容器和随机 loopback 端口，结束后无本次测试容器 |

新增 `ssh2@1.17.0` 及开发类型 `@types/ssh2@1.15.6`，禁用安装脚本的安装路径亦已验证。官方 npm registry 的生产依赖审计仍报告 4 个既有依赖包：`body-parser`（high，[公告](https://github.com/advisories/GHSA-27r3-jxmh-p828)）、`fast-uri`（moderate）、`ip-address`（moderate，[公告](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5)）、`zod`（high，[公告](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)）。前三者来自既有 MCP SDK 链，Zod 也是既有直接依赖；新增 SSH 依赖链未命中。未评估全部可达性或声称无风险，本次未扩大范围执行 Zod 4 迁移或无关依赖升级。

真实跳板机、OpenSSH 服务配置、VPN 路由、生产 TLS/原生授权、用户客户端重启均未验收；未在本轮重跑 Node 22/24 或 Windows。SSH agent/MFA/多级跳板和 MongoDB 自动故障转移不在首版范围。测试使用的 SSH 服务是本地协议 fixture，不能代替用户服务器验收。

## 2026-10-15 默认固定数据库全读与本地配置迁移

用户明确默认全部可读后，未设置范围的只读 source 默认 `readScope:"database"`；保留已有范围的 allowlist 推断与限制，显式空旧名单不放宽，database 与非空名单冲突失败。全库模式可读取敏感字段，不自动脱敏；不开放跨库参数、任意 SQL/脚本、写入或移除预算。Redis default 仅兼容只读密码认证，扫描仍默认关闭；写 source 仍要求明确白名单和非 default Redis 身份。向导默认选全库，可另选名单；原秘密终端输入保护未改。

| 本轮检查 | 结果与证据范围 |
| --- | --- |
| 测试先行 | 新范围测试旧实现 2 通过/8 失败，向导 11/8，适配器最初 1/4；实现后全部通过，没有删除旧范围/安全断言。另补原生大小写元数据回归：原实现通过，疑点不成立，未做推测性 SQL 修改 |
| `npm run build` | TypeScript 全 src 构建通过；新增适配器测试两处 TS7022 通过显式类型修正 |
| Node 22.23.3 / 24.21.0 单元及真实 stdio | 两版各 110 通过、0 失败、2 个 Docker 聚合默认跳过；含 database/allowlist 推断与往返、直接隐藏写拒绝、全字段/列表/取消及三库向导默认问答。stdio 显式/缺省 tier 及无范围配置均保持只读 |
| Node 24.21.0 隔离读取/TLS/权限聚合 | 13/13 通过，真实 MySQL 8.4.8 / Redis 7.4.7 / MongoDB 7.0.31；既有名单不放宽，同身份 database 可读新增/敏感字段、Mongo `_id`、原生可见列表、Redis default 真认证；同一原生可写身份 MCP 拒写且读回未变，扫描仍须另开 |
| MySQL 原生元数据边界 | `lower_case_table_names=0`，同一账号同时可见 `test.reports`、`test.Reports`、`TEST.reports`；database 仅列固定 schema 两表，allowlist 只列精确表，describe 不串表/库列；maxRows=100 不用截断掩盖越界 |
| Node 24.21.0 隔离受控写入聚合 | 13/13 通过；复核原有三库 CAS/版本/TTL/事务、schema 漂移、丢确认未知/不重放、轮换与真实写协议，本轮不将全库读取范围用于写 source；未重跑 Node 22 Docker 聚合 |
| 本地真实配置迁移（离线） | 先保留仓库之外的0700目录/0600原始备份，再把密码/URI提取为0600 file秘密，原子替换同路径 config 为0600 v2，三 source 固定database全读、RO、verify_identity，无journal/writer。Mongo保留原认证库语义；密码空格/尾LF/CRLF/单CR及显式authSource经一次性fixture验证。schema/引用/adapter仅构造并关闭与实际CLI `--check`通过，没有connect/ping/read用户数据库 |
| 迁移脚本交叉复核 | 修复独占创建失败时可能清理既存候选文件的问题，只清理由本次实际创建的临时文件；文件和相关目录fsync、rename前比对旧bytes、读回验证。真实路径别名导致CLI未执行被`--check`发现，新增子进程fixture先失败、按realpath识别入口后通过，未把空输出/exit0当迁移成功 |
| `node scripts/verify-artifact.mjs` | 实际tarball 81文件 whitelist/import graph/凭证样式、隔离安装、原读/写`--check`、安装包生成名单及三库database profile后`--check`，Redis default/扫描关闭与客户端参数校验通过；非TTY setup拒绝，不发布 |
| 独立复审 | schema/policy与driver/native fixture分别交叉检查；修正README扫描行与database空prefix说明矛盾，当前无剩余已确认缺陷。不把静态复核说成全部驱动故障时序已测 |

私有秘密文件及旧备份仍是明文、不是同UID Agent隔离或加密保险箱；同一用户的shell/文件工具仍可读取。实际数据库的TLS支持/私有CA、原生账号权限与视图依赖、客户端重启及生产部署均未验证；没有自动修改真实客户端，也没有降级远程TLS。目录fsync和原子替换不代表断电/NFS/全部介质故障已实测。依赖未变，未重做公开advisory扫描，不宣称历史结果持续有效。仅清理本次一次性测试容器/卷/fixture及Node临时缓存，保留真实配置、秘密、原始备份和镜像缓存。

## 2026-10-14 新手只读配置向导

以下为当日历史记录；当前默认全库、名单可选的契约以上方2026-10-15章节为准。

新增 `npm run setup` / `--setup [--directory /absolute/private/path]`，独立于 MCP 入口，仅接受本机交互终端及 Unix UID/文件权限。中文引导生成单 source 三库只读配置、0700 新 profile、0600 秘密文件及客户端 JSON 启动示例；不覆盖旧资料或真实客户端，不新增 MCP 工具，不主动连接数据库。密码隐藏、不 trim、不存 readline history；对象/字段/字面前缀显式填写，扫描/写入关闭，生产 TLS 不降级。多数据源与高级配置保留手工方式；Windows 保留手工 env 配置，不伪称自动向导可用。

| 本轮检查 | 结果与证据范围 |
| --- | --- |
| 测试先行 | 新模块尚不存在时两新 test 文件均因缺模块退出 1；不是声称各 case 已执行。模块实现后独立复跑配置/保存/问答 15 项通过；秘密终端模拟 6 项通过 |
| 密码粘贴失败回归 | 独立复审复现多行秘密尾部在下一问题公开回显；同 chunk / 同步缓冲跨 chunk 两项旧实现均失败。最终在 readline 前检查秘密 batch，当前输入轮次保持静音并拒绝多行/余项，取消输入、恢复 raw mode 和清理监听；两个回归及独立复验通过 |
| `npm run build` | TypeScript 全 src 构建通过 |
| Node 22.23.3 / 24.21.0：`node --test --test-reporter=spec dist/tests/*.test.js` | 两版各 89 通过、0 失败、2 个 Docker 聚合默认跳过；含正常 MCP stdio 的目录/错误脱敏及关闭 stderr 回归。数据访问实现未改，未重跑三库聚合，不把 skip 当新集成证据 |
| 配置/文件负向矩阵 | 三库只读且字段/前缀完整；密码特殊字符/首尾空格、Mongo URI 编码及整体 64 KiB 上限、TLS/IP/loopback、重复生成不覆盖、权限/symlink 拒绝、缺失 CA 清理、已取消不建目录、确认 n/EOF/Ctrl-C 静态错误 |
| 真实 PTY | 最终构建执行完整本机开发 MySQL 问答，密码不回显、首尾空格保留，生成配置/secret/client 权限及只读标志读回通过；真实多行秘密 paste 返回 1 且首行/尾部均未出现于输出，没有多建 profile。仅一次性 fixture，不连接 MySQL，也不是跨终端/所有粘贴分包时序穷尽证明 |
| `node scripts/verify-artifact.mjs` | 最新实际 tarball 81 文件 whitelist、import graph、凭证样式、隔离安装、原读/写 `--check`，安装包内生成 setup profile 后 `--check` 与客户端启动参数均通过；非 TTY setup 拒绝，不发布 |
| 独立复审 | 复核只读/TLS/显式范围、文件权限/不覆盖、密码隐藏/history/取消、URI 编码、setup 与 MCP 协议隔离，发现的多行粘贴缺陷修复后再次独立复验通过 |
| 文档/差异/清理 | 中英文 20 个仓库链接、9 个 JSON 围栏、8 个 shell 围栏语法及 10 个 npm script 引用离线校验通过；tracked/staged 及本轮新增源码/测试/脚本/验证文档无空白诊断。仅清理本次已分配的 PTY fixture 和私有 Node 缓存目录，旧配置、原 npm 缓存及数据库未动 |

Node 矩阵最初在开始测试前因默认镜像缓存 ENOENT 失败；随后只用本次私有临时缓存及公开 npm registry 拉取精确 Node 版本并通过，没有修改用户 npm 配置或删除原缓存。依赖未变，未重新做公开 advisory 扫描；不宣称扫描结果永远有效。三库原生读取/写入证据仍是下方 2026-10-10 记录，生产授权/连接/TLS 与远程 CI 未验证。向导的 file 引用是本机明文秘密文件，不是加密存储或同 UID Agent 隔离；准备真实数据库 scope/TLS 信息仍由管理员负责。

## 2026-10-10 默认只读与独立应用授权补强

实例和 source 的 `tier` 分别省略时默认 `read_only`，不根据数据库账号权限或实例写模式继承写能力。只有非生产实例/source 双重显式写配置、有效 journal、完整写策略及具体动作授权的交集才允许写；增改删各自默认关闭，不要求为了启用更新而同时开放删除。非法模式、矛盾配置及缺失写前置条件仍拒绝启动。

先新增失败回归，再修改共享 tier schema 的缺省值。修改前，缺省模式的配置/真实 stdio/可写 adapter/读写实例下缺省 source 四类测试失败；修改后全部通过。已有显式只读、配置失败关闭和具体动作授权校验无需放宽。

| 最新检查 | 结果与证据范围 |
| --- | --- |
| `npm run build` | TypeScript 全 src 构建通过 |
| Node 22.23.3 / 24.21.0：`node --test --test-reporter=spec dist/tests/*.test.js` | 两版各 68 通过、0 失败、2 个 Docker 聚合默认跳过；两个聚合已在 Node 24 单独真实执行 |
| 配置与授权负向矩阵 | 两层分别缺省只读；null/false/空值/full_access/admin 等不被转换为模式；8 类不完整或矛盾写配置拒绝。注入可写 adapter 与写工具 allowlist 仍零预览/零写入；读写实例、有真实 journal 和已登记操作 ID 的只读 source 仍拒绝 prepare/commit/status |
| 单动作正反向矩阵 | MySQL/MongoDB/Redis 各自仅开启一项动作，其余标志省略；授权动作通过策略检查，其他两项被拒绝。不是原生账号拒写作为通过依据 |
| 真实 stdio | 显式/缺省只读均正常启动，写工具不列出；强行调用写工具、旧工具和模式切换拒绝。旧 `DB_MCP_SECURITY_MODE=full_access` 不提升权限 |
| Node 24.21.0：`DB_MCP_DOCKER_TESTS=1 node --test dist/tests/integration.test.js` | 11/11；新增三库同身份原生 CRUD 正向对照成功，随后显式/缺省只读 MCP 正常读取、合法形状的直接写请求被应用拒绝、原生读回不变；保留 TLS/原生低权限/取消/扫描/投影回归 |
| Node 24.21.0：`DB_MCP_DOCKER_TESTS=1 node --test dist/tests/write-integration.test.js` | 13/13；显式 opt-in 的受控写入仍可用，保留存储转换/CHECK/预算、漂移、越权、未知结果/不重放、轮换和写协议回归；本次未重新运行 Node 22 的 Docker 聚合 |
| 独立交叉复审 | 复核 schema 默认值、应用早期门禁、真实 journal 绑定、动作独立默认关闭及三库原生可写正向对照；未发现隐式权限继承或把原生拒写误当应用授权的测试漏洞 |
| `node scripts/verify-artifact.mjs` | 最新运行代码实际 tarball 77 文件 whitelist、相对 import graph、凭证样式扫描、隔离安装及安装后读/写 profile `--check` 通过；不发布 |
| 差异/清理 | tracked/staged `git diff --check` 及本次未跟踪源码/测试/文档的 no-index 检查无空白诊断；隔离测试标签下无残留容器，保留镜像缓存 |

本次未修改依赖，沿用同日公开生产依赖 advisory 扫描 0 项的结果，不视为未知漏洞保证。测试中的可写 named 身份只用于私有隔离数据源的权限对照，不推荐生产使用高权限账号；数据库原生最小权限仍为第二道防线。生产写入仍不支持，远程 CI、生产 grants/视图/网络/秘密挂载与其他部署边界不因这些本地测试视为已验证。

## 2026-10-10 全代码审查修复与交叉验证

本轮修复五项有失败证据的缺陷，没有扩展生产写权限、连接范围或任意 SQL/脚本入口：

1. journal 降级后，已持久 pending 的另一 source 排队写入仍可能执行。现队列获准及首条 DML 发送前均同步复查健康/取消/未知状态；覆盖「尚在队列」和「已进 driver setup 但尚未发送」两个真实目录 rename 故障时序，均为 `not_started / JOURNAL_UNAVAILABLE / journalDegraded`，writer 不产生写副作用。已发送操作仍保留真实确认或未知，不盲目重试、不提前释放额度。
2. MySQL `_ci` 排序规则会把 `old → OLD`、重音等真实变化误报 no_change。改为行锁内有界服务端原值捕获、业务字段与条件版本推进**单条 UPDATE**、原生 changed-row 计数及后置版本校验。原生回归覆盖大小写/重音/VARCHAR 尾空格、CHAR/INT/DECIMAL 转换、NULL、严格转换拒绝回滚、跨字段 CHECK 与其 no_change、SMALLINT 上限、旧值超预算 pre-DML 拒绝、FLOAT 相邻可存值、ENUM/SET 序号/位集与 TIMESTAMP(6) 微秒。没有拉回旧字段或新增权限。
3. MongoDB 授权字段的父子路径及 `_id` 子路径会产生服务器投影冲突。仅去掉显式已选父路径下的冗余子项，不把只授权子项扩大成父项；真实独立低权限角色验证父子混选、仅子项、`_id` 子项，并拒绝越权父字段/隐藏子项/filter。
4. stderr 接收端关闭会以异步 EPIPE 终止 MCP。日志统一为有界 best-effort，隔离 stderr 错误；真实子进程关闭该管道后连续三次 MCP 工具调用成功。stdout 协议及真正的 uncaughtException/unhandledRejection 退出行为未被吞掉，journal 不依赖日志。
5. Redis 写预览在 TYPE/STRLEN/GETRANGE/PTTL 等待期间取消后仍继续获取。每次 await 返回即检查应用信号，四个边界分别精确验证不发后续命令；仍不向 node-redis 4.7.1 传 driver AbortSignal，保留已发送命令的实际容量与原有有界取值竞态保护。

| 本轮检查 | 结果与证据范围 |
| --- | --- |
| `npm run build` | TypeScript 全 src 构建通过 |
| Node 22.23.3 / 24.21.0：`node --test --test-reporter=spec dist/tests/*.test.js` | 两版各 61 通过、0 失败、2 个 Docker 聚合默认跳过；聚合已另行真实执行，不用 skip 代替集成证据 |
| Node 24.21.0：`DB_MCP_DOCKER_TESTS=1 node --test dist/tests/integration.test.js` | 10/10；真实只读权限/TLS、取消/扫描边界及新增 MongoDB 投影正反向场景 |
| Node 22.23.3 / 24.21.0：`DB_MCP_DOCKER_TESTS=1 node --test dist/tests/write-integration.test.js` | 两版各 13/13；真实三库及新增 MySQL 存储/约束/预算场景，保留 schema 漂移、原生越权拒绝、确认丢失/不重放、凭证轮换和 MCP 写协议 |
| 独立交叉复审 | 实施者之外复核最终日志、投影/取消、两层 journal gate 与 MySQL 更新/回滚语义；静态复核不冒充运行证据 |
| `npm audit --omit=dev --registry=https://registry.npmjs.org` | 本轮公开生产依赖 advisory 扫描 0 项；不是未知漏洞保证 |
| `node scripts/verify-artifact.mjs` | 最终运行代码的实际 tarball 77 文件 whitelist、相对 import graph、凭证样式扫描、隔离安装及安装后读/写 profile `--check` 通过；不发布 |
| 差异/清理 | tracked/staged `git diff --check` 无诊断；本轮未跟踪源码/测试/文档以 `git diff --no-index --check` 检查无空白诊断（新增文件 exit 1 正常）；隔离测试标签下无残留容器，未删除镜像缓存 |

每项修复都有旧路径失败与最终通过证据。MySQL 中间方案的两次 UPDATE 被新 CHECK 回归拒绝，未保留；最终表达式的 `+ NOT (...)` 被原生 1064 错误拒绝，隔离最小 SQL 实验确认后改为 `+ IF(...,0,1)`，完整 Node 22/24 三库回归再通过，没有弱化断言或隐藏失败。

新增兼容性/证据边界：更新涉及原字段的二进制快照总量受 source `maxItemBytes` 限制，旧值超限即拒绝，即使新值小；geometry/未知类型 update 失败关闭。JSON、DST 重叠、重复 ENUM 标签以及其余字段类型未逐项原生验证，不宣称全类型矩阵通过。预算不保证服务器转换临时内存或硬 RSS。详见 [WRITES.md](WRITES.md)。远程 CI、生产授权/部署及其余部署验收仍未执行。

## 2026-10-09 重构基线证据

| 检查 | 环境/命令 | 结果与范围 |
| --- | --- | --- |
| 改动前基线 | npm test | 34/34，通过原有回归测试 |
| 构建 | npm run build；TypeScript 5.9.3 | 通过，全部 src 类型检查 |
| 单测与真实协议 | Node 22.23.3 / 24.21.0 / 25.9.0，node --test --test-reporter=spec dist/tests/*.test.js | 56 通过、0 失败、2 个 Docker 聚合默认跳过；含 stdio、严格配置、预算、journal、SIGKILL/锁恢复、提交去重/队列取消/最终记录失败、晚到确认及 Redis 预览竞态 |
| 三库读取集成 | Node 25.9.0 / 24.21.0，DB_MCP_DOCKER_TESTS=1 node --test dist/tests/integration.test.js | 9/9，通过；只读权限、TLS、取消/扫描预算；Node 22.23.3 在前阶段亦通过 9/9，该读取逻辑未改变 |
| 三库写入集成 | Node 22.23.3 / 24.21.0，DB_MCP_DOCKER_TESTS=1 node --test dist/tests/write-integration.test.js | 8/8，通过；单目标事务/CAS、原生越权拒绝、schema/触发器/级联、响应丢失/未知源阻断、凭证轮换、真实 MCP、MySQL 唯一冲突回滚及锁等待取消 |
| 生产依赖 | npm audit --omit=dev --registry=https://registry.npmjs.org | 公开 advisory 扫描 0 项；不等于无未知漏洞或源码审计结论 |
| 产物 | node scripts/verify-artifact.mjs | 实际 tarball 77 文件 whitelist、相对 import graph、凭证样式检查、临时安装及安装后只读/写 profile --check；不发布 |
| Git 差异 | git diff --check / git diff --cached --check | 通过；保留已有未提交修复及 config_local.json 暂存删除 |

依赖版本由 package.json 和 lockfile 固定；dotenv 仅用于旧配置回归测试，属于 devDependency，不由 v2 入口加载。CI 已配置 Node 22/24 及读取/写入三库/产物检查；两个 Node 版本均已本地验证，**远程 CI 未执行**。Node 24 初次短 deadline 测试因并发 fsync 在发送前超时，不是重复提交；回归改为确认已发送后显式取消，仍严格验证 unknown/槽位保持/只执行一次，没有放宽安全断言。

## 隔离范围

数据库镜像：mysql:8.4.8、redis:7.4.7、mongo:7.0.31。各自独立容器，随机 127.0.0.1 端口、独立临时账号/密码和 CA，配置只指向本次测试实例；没有复用已有数据库/业务容器。测试 finally 清理本次容器、其匿名卷及临时目录，不删除 Docker 镜像缓存，不改生产数据。

### 真实三库覆盖

- MySQL：流式 prepared select、等值注入字符串仍为值、授权字段元数据、超大多字节项截断、read-only transaction、慢视图取消与 stream/连接清理；独立原生账号拒绝 INSERT/UPDATE/DELETE/ALTER 和越界表 SELECT。
- Redis：专用 ACL username、拒绝 SET/FLUSH/越界 GETRANGE；有界 base64 字符串片段；两个租户前缀扫描不外泄；原生 SCAN 确实会返回其他租户名称；单应用槽位及非 0 DB 的 AUTH/SELECT 初始化；1000 个无匹配 key 的稀疏扫描命中页数预算。
- MongoDB：集合级 find 自定义角色、服务器字段投影、超大文档项停止获取；原生拒绝写入和越界集合；固定单主机 URI。
- 三种驱动：有效 DNS 证书与可信 CA 正向连接；不可信 CA、错误 DNS 证书拒绝；Redis/MongoDB 无 IP SAN 拒绝，MySQL IP 配置在 schema 阶段拒绝。

### TLS 证据边界

错误 DNS 证书经过真实数据库 stop/start 后测试，重新解析随机映射端口并等待 TCP ready，避免将连接拒绝当作 TLS 通过。MySQL 驱动可能把 TLS alert 竞态呈现为 PROTOCOL_CONNECTION_LOST：测试先用**仅限一次性库**的非验证控制连接证明同账号/服务器能正常 SELECT 1，再证明严格适配器拒绝；生产实现没有这种 fallback。

MySQL/Redis 过期证书使用真实服务器。MongoDB 拒绝使用过期证书启动，因此其过期校验用受控 Node TLS endpoint 测试同一个 MongoDB 驱动连接路径；要求原生错误包含 certificate 相关证据，不发送 DB 认证。不能将这一条表述为“真实 MongoDB 服务器成功启动后拒绝了客户端”。MySQL 无池和自动重连，Redis 自动重连关闭，MongoDB 不做拓扑发现；完整副本集/SRV/热轮换不在该证据内。

## 实施中发现并修复的真实缺陷

1. Redis 默认 CLIENT SETINFO + AUTH 超过小内部队列：关闭不必需信息上报，为 AUTH/SELECT 留最小容量，不扩张 ACL。
2. MySQL 提前截断后的 command inactivity timer 触发迟到未处理异常：结果流使用 dispatcher 总期限，不重复留下该计时器；结果 stream 明确清理，迟到 teardown error 不传播成进程异常。
3. MySQL 仅销毁 socket 不等于完成 await/stream：connect/control wait 有取消边界，取消同时销毁结果 stream，真实慢视图验证容量最终释放。
4. node-redis 4.7.1 保留已完成命令的 abort listener，预算拒绝后取消污染队列：不向此版本传 driver signal，停止后续获取并保留真实在途额度；稀疏扫描失败后无测试结束异步异常。
5. 初始化与 shutdown 竞态可能留下后生成的适配器：单测证明关闭后不连接、创建出的适配器被关闭。
6. Redis 写预览如果先 STRLEN 再 GET，值可在两者之间扩容；新增失败测试证明旧路径调用无界 GET，现取值本身也为有界 GETRANGE，比较原始字节。固定 Lua 提交的长度检查与 GET 原子完成。
7. 晚到成功后旧 WRITE_OUTCOME_UNKNOWN code 可能残留，失败回归复现后修复；journal 已降级时也保留内存确认结果供 status/重复 commit 查询，明确标注非持久。未知 source 拒绝新的操作 ID，防止提示要求被新预览绕过。
8. 真实三库失败回归证明目标不存在未被正确区分，Redis 对不存在的覆盖还生成预览 ID；修复为 TARGET_NOT_FOUND，固定 Lua 提交也核对不存在/过期，数据库已确认回滚的拒绝为 WRITE_REJECTED。协议审计补时间、操作 ID 和直接影响数量，不记录请求正文。

## 受控写入 W 子集与恢复证据

- W01：生产 write profile/缺失 journal/隐藏写工具不开放；不完整复合键、NULL 键、越界对象/字段、主键/版本任意赋值、跨 source 提交和参数篡改被拒绝。MySQL 只支持完整 PRIMARY KEY（真实主键变更后拒绝），其他唯一索引不作为定位；MongoDB 只支持 `_id`，非唯一/partial/sparse 替代定位没有入口。无 bulk/upsert/任意 SQL/脚本。
- W02：真实 MySQL/MongoDB 版本推进、目标冲突和 no_change，单条 insert/delete；Redis 两个相同预期值并发只能一个成功，执行时原子值/PTTL 比较和 KEEPTTL。删除各自显式授权。MongoDB 的 no_change 比较在服务端，不拉回待覆盖的大字段。
- W03：MySQL 真实 ALTER/PRIMARY KEY 漂移、触发器、CASCADE/SET NULL 删除拒绝；可信 definer guard 可以观察写身份本身不可完整读取的元数据。MongoDB 真实 index 漂移、drop/recreate UUID 变化后拒绝。不宣称已覆盖全部复杂外键拓扑和数据库对象副作用。
- W04：受控 TCP 代理接收服务端的成功响应后丢弃，管理员读回证明三库已修改，但 MCP 为 unknown_outcome；重复 commit 同 ID 不新增命令，换 ID 的新预览也被 source unknown 阻断。MySQL/Redis 各丢 1 个确认，MongoDB 同一事务 commit 确认丢 2 次（锁定官方驱动重试一次），不重跑 DML。应用排队取消不迟到执行，有真实 MySQL 锁等待取消后不修改目标的复验；驱动/服务器所有故障时序不可能据此视为穷尽。
- W05/W06：journal 独占、容量、0600/0700、损坏拒绝、前置持久失败不提交、最终持久失败仍报告已确认 success + journalDegraded 并关闭新写入；真实 SIGKILL 留 crash lock，确认进程退出后仅删除测试锁并恢复，pending 为 unknown。晚到成功可以在同进程修正未知，磁盘恢复不猜测/不重放。未知不会普通轮转丢弃。MySQL 唯一约束错误确认回滚、零新增行，锁等待截止在 DML 前，连接丢弃后不迟到执行。
- 真实隔离凭证轮换：三个库更新专用读身份密码，新建旧秘密连接拒绝；已认证 Redis 会话仍可读，明确关闭旧 registry 后不能继续调用，重启加载新秘密可读取三库。测试不证明生产所有旧会话已经撤销，也未替管理员执行会话清理。
- W07 不适用：生产写入/可信审批未开放，schema 直接拒绝。模型 prepare/commit 不是人工审批，不能把这些测试视为生产授权。

写入测试使用额外独立容器；MongoDB 为单节点 rs0（带 keyFile/auth），不复用生产或既有副本集。代理和实例/journal 均在 finally 关闭/清理。崩溃/持久化测试的故障仅发生在 mkdtemp 私有目录；不是断电/介质损坏证明。

## 部署前仍需管理员验证

- 生产账户 effective grants/roles、视图定义/依赖、host 网络策略及秘密 mount 由管理员验证；--check 与本地角色模板不能替代生产权限证明。
- 可写对象的可信 metadata guard/DEFINER 完整可见性、全部写方维护版本与定位键不重用的业务协议由管理员确认；整数版本不能消除删除重建的 ABA，无法保证时关闭对应更新/删除，改用业务 generation token。Redis 值/TTL 条件验证当前状态，不是永久 key 身份或跨实例去重。
- 真实生产容量、长时间多 source 并发、公平性、网络故障/挂起、MongoDB 真实查询取消、Redis 挂起时的退出，以及跨平台部署仍需补充。当前有相关预算/取消单测，但不是全部真实故障矩阵。
- 已做隔离三库改密/旧连接关闭/新实例加载演练；真实生产凭证撤销、残留会话及远程 CI 仍需管理员验证。
- 扫描是产物路径/样式与测试 sentinel 检查，不是完整 Git 历史/所有秘密形态扫描；如历史存在真实凭证，应由管理员轮换和专项扫描，不把 ignore/删除提交当作撤销泄露。
- 响应/获取有界，不承诺任意大行/文档/SCAN 回复的硬 RSS 上限；stderr audit 可丢，write journal 独立持久、满容量失败关闭。文件系统断电/NFS/跨平台 durability、长期容量与并发负载尚未验证。
- 开发/测试受控写入已完成支持子集；生产写入/独立可信审批、DDL/批量、其他唯一索引定位、任意脚本/SQL、Keychain/云短凭证、热轮换/自动补偿仍不支持，不是可偷偷打开的兼容功能。

## 复现

```bash
npm ci --ignore-scripts
npm test
npm run test:integration
npm run verify:artifact
npm audit --omit=dev --registry=https://registry.npmjs.org
```

测试只使用自己的临时数据源。Docker/OpenSSL 不可用时集成未验证，不能用单测代替；未通过的场景不删除或弱化断言。部署或发布前按上述边界补证据。
