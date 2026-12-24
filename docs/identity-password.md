# 注册、邮箱验证与密码生命周期

登录相关操作集中在 `/identity/login`：用 `?mode=register|request-reset|resend-verification|reset-password|verify-email` 在同一页切换；旧的独立入口保留为跳转。所有入口使用 PostgreSQL。旧 SQLite 栈的 `/login`、`/api/auth/*` 和 dashboard 已于 2026-11-21 下线（404）。会话 Cookie 是 `geofeed_pg_session`。

密码登录仅签发 `email_pending` 或 `password_verified` 受限会话。验证邮箱后必须重新输入密码；旧 pending 会话被撤销。邮箱算验证过有两种办法：点开验证链接，或用找回密码改好新密码（见 [API 与密码策略](#api-与密码策略)）。私有读取、写入及管理员操作要求真实 MFA 后的 `full` 会话。后续 [TOTP 与恢复码切片](identity-mfa.md) 已提供 `/identity/mfa` 绑定/验证；首管理员由一次性 [bootstrap CLI](bootstrap-admin.md) 创建，邮箱直接算已验证（两步验证照旧），不会提升旧用户。

## 配置与启动

先按 [PostgreSQL 基础层](postgresql-foundation.md) 创建隔离实例，显式应用 migration：`npm run pg:migrate`。新增 `0002_daffy_spiral.sql` 创建 identity_tokens、mail_outbox、identity_rate_counters；已应用的迁移保持原样。构建、生成迁移和模块导入不连接 PG/SMTP；Web 在请求时懒加载配置，缺失或数据库错误统一返回脱敏 503。

`.env.postgres.example` 是字段参考，真实值由运维填写。CLI/worker 不自动加载 `.env`；可通过进程环境或 Node 的显式 env-file 传入：

```bash
node --env-file=/absolute/private/identity.env --import tsx scripts/pg-migrate.ts
node --env-file=/absolute/private/identity.env --import tsx scripts/mail-worker.ts
# 环境已经注入时
npm run mail:worker
```

| 配置                                            | 规则/默认值                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| `PG_DATABASE_URL`                               | 必填，显式 PostgreSQL URL                                          |
| `IDENTITY_ORIGIN`                               | Web 必填，精确 Origin，生产必须 HTTPS，无路径/查询/fragment        |
| `IDENTITY_RESTRICTED_SESSION_SECONDS`           | 默认 600 秒，1..604800                                             |
| `IDENTITY_FULL_SESSION_SECONDS`                 | 基础层保留，默认 172800 秒；密码 API 不签发 full                   |
| `IDENTITY_MAIL_KEY_ID`                          | 必填，当前加密 key-id，1..40 个字母/数字/下划线/连字符             |
| `IDENTITY_MAIL_KEYS`                            | 必填，JSON 对象，key-id → 32 字节随机密钥的标准 base64；无默认密钥；Settings 里存着的 SMTP 密码也用它加密 |
| `IDENTITY_SMTP_HOST`                            | 网站的邮件不读这一组，见下文。SMTP 主机                            |
| `IDENTITY_SMTP_MODE`                            | 同上。`tls` 或 `starttls`                                          |
| `IDENTITY_SMTP_PORT`                            | 同上。默认 tls=465、starttls=587；不允许 tls+587 或 starttls+465   |
| `IDENTITY_SMTP_USER` / `IDENTITY_SMTP_PASSWORD` | 同上。SMTP 认证凭据                                                |
| `IDENTITY_SMTP_FROM`                            | 同上。单一发件邮箱                                                 |
| `IDENTITY_MAIL_BATCH_SIZE`                      | worker 每次最多处理 20 封，范围 1..100                             |
| `IDENTITY_SOURCE_MODE`                          | 默认 `shared`；可显式设置 `trusted-ingress`（线上自 2026-11-22 起） |
| `IDENTITY_TRUSTED_IP_HEADER`                    | trusted-ingress 必填，单一被入口覆盖的 IP 头；禁用 Forwarded/XFF；线上为 `cf-connecting-ip` |

**网站的发信设置在网页上填，不在环境变量里**（2026-12-17 起）。平台管理员在 `/admin/settings` 填写、测试并保存 SMTP 网关，邮件 worker 每批从数据库读它；没填时邮件在队列里等，不拿 `IDENTITY_SMTP_*` 顶替，规则见 [Settings 页](admin-settings.md)。`IDENTITY_SMTP_*` 只剩两个用处：服务器故障告警（`scripts/ops-alert.ts`，数据库坏了也要能发出去），以及换回上一个版本——它缺了这一组，登录也会 503。所以先不要从线上删掉；新装的、不用告警的环境可以不填。

### 轮换邮件加密密钥

密钥在私密终端生成，例如 `openssl rand -base64 32`，不得提交或写日志。这一组密钥加密两样东西：队列里的邮件，和 Settings 里存着的 SMTP 密码。轮换的顺序：

1. 将旧、新 key-id 同时配置到 Web 和 worker，再切换 active id。
2. 平台管理员打开 Settings，点 Edit，重填一次 SMTP 密码并保存：每次保存都用 active 的密钥加密。
3. 确认旧 key 已经没有用处：它的待发邮件全部处理完成（`SELECT count(*) FROM mail_outbox WHERE key_id = '<旧 key-id>' AND ciphertext IS NOT NULL` 为 0），SMTP 密码也已换到新 key（`SELECT password_key_id FROM email_settings`）。
4. 再从两边的配置里删掉旧 key。

漏了第 2 步就删旧 key，存着的 SMTP 密码解不开，网站按还没设置处理：邮件等着、不消耗重试次数，到 Settings 重填密码即可恢复。

AES-256-GCM 的 AAD 绑定版本、mail-id、token-id 和 key-id，数据库替换行或密文篡改不能正常解密。备份需要独立保护密钥恢复材料。

SMTP 使用 Nodemailer 11.1.0（版本锁在 `package.json`）。隐式 TLS 或强制 STARTTLS，始终验证证书且最低 TLS 1.2，必须登录；DNS 5 秒、连接/问候/空闲各 10 秒，单封发送硬截止 30 秒。Web 只把邮件加密入队，不连网关（管理员在 Settings 页发的测试邮件除外）；SMTP 在 worker 领取事务提交后运行。发送失败归为有限的几类（连不上、加密失败、登录被拒、发件人被拒、收件人被拒、未接受、结果不明），并分清是网关这一头的问题还是只跟这一封有关；网关的原话不保存、不写日志。

## 邮件队列与重试

token 和加密邮件同事务创建。邮箱验证 token 有效 24 小时，密码重置 30 分钟；重试不会延长原 deadline。数据库只保存 token 的 SHA256 摘要，邮件 bearer 仅存在 AEAD 密文中。邮件链接使用 `#token=...`，页面载入时从浏览器历史移除 fragment，仅保留在组件内存中；GET 不会消费 token，必须点击确认。页面设置 no-referrer，无外部脚本、图片或其他第三方内容。刷新已清除 fragment 的页面后，需要重新打开邮件链接。

worker 是有界单次命令（`npm run mail:worker` 或 `npm run build:worker` 打包出的 `worker/mail-worker.mjs`），不会在 Web 启动中自动发信。生产环境可通过定时器（如每 30 秒一次、非重叠执行）拉起它跑一批，每批先从数据库读一次发信设置，所以在网页上保存之后不用重启；结束时输出一行 JSON（`processed`、`sent` 与队列各状态计数，邮件在等设置时多一个 `waiting`）。每次最多 20 封，每封 60 秒租约，`SKIP LOCKED` 领取并递增 fence。只跟某一封有关的失败（收件人被拒、网关没有接受这一封、内容发出后断线）重试最多 5 次，间隔 30/60/120/240 秒；终态为 succeeded/failed/cancelled/expired，成功和终态失败都清除密文。所有邮件在已消费、已过期或用户 `auth_version` 已变化时停止并清除密文；此外，**带可用链接的** `verify_email` 与 `reset_password` 在收件人停用或软删除时同样停止投递，避免把可用链接交给无法使用的账号。管理员重置通知 `mfa_reset_notice` 不含链接与明文 token，因此豁免这条收件人状态门禁，仍会投递给停用或软删除的账号（见 [管理员 MFA 重置](admin-mfa-reset.md)）。worker 也清理过期限流计数。

**发信设置没填或填错时，邮件等着，不消耗次数。** 没填、或存着的 SMTP 密码解不开时，这一批只清理过期数据，一封都不领。网关这一头有问题时（连不上、加密失败、登录被拒、发件人被拒，或一连上就被拒绝），领到的那一封还回队列、退回这次消耗的次数、排到队尾，这一批到此为止，下一批再试——所以填错的网关每批最多被连一次，一封有毛病的邮件也挡不住后面的。有效期不因等待而延长。`waiting` 写明在等什么：`not_set_up`、`password_unreadable`、`unreachable`、`encryption`、`login`、`sender` 或 `rejected`（怎么处理见 [Settings 页](admin-settings.md#邮件为什么还没发出去)）。

成功投递不能证明邮箱已经验证。SMTP 可能已接受但进程在 ACK 前退出，故只保证 **at-least-once**，可能收到相同邮件；每个 outbox id 使用稳定 Message-ID。fence 阻止过期 worker 更新队列状态，但 SMTP 不支持撤销已经开始的外部投递；消费/撤权与发送最后检查之间发生竞争时，用户可能收到已不可使用的链接。密码重置和验证会立即取消关联待发邮件并递增 fence。

worker 输出仅包含 processed/sent、`waiting` 和各状态数量，失败存固定 `delivery_failed`/`attempt_limit`，不存服务器回复或秘密。关注 `waiting`、failed/expired 数量和积压；发信设置没填或填错是正常结束（退出码 0），环境变量缺失、schema 或数据库连通性错误退出码为 1。投递失败正常入重试队列，可通过状态计数观察；终态失败需用户重新请求邮件。历史终态记录的长期保留/清理属于后续运维策略。

## API 与密码策略

所有 mutation 使用 POST JSON 和精确 Origin；请求体按流计数上限 8 KiB。不接受 userId、role 或 MFA 声明。成功 code=0；无效输入或 token=400、错误密码=401、Origin=403、过大=413、限流=429、基础设施故障=503；响应均 no-store。只有成功密码登录和登录状态下的改密码设置 HttpOnly、SameSite=Lax Cookie，生产 Secure。token、密码和数据库错误不会出现在响应中。

| API                                                   | JSON 字段                    |
| ----------------------------------------------------- | ---------------------------- |
| `/api/identity/register` / `login`                    | email, password              |
| `/api/identity/resend-verification` / `request-reset` | email                        |
| `/api/identity/verify-email`                          | token                        |
| `/api/identity/reset-password`                        | token, password              |
| `/api/identity/change-password`（身份来自会话 Cookie）| currentPassword, newPassword |

注册、重新发送和找回的成功提示不区分存在/不存在/不可用账号。一直没验证的账号不会永远占着邮箱：注册满 30 天、手上也没有能用的验证链接时由发布 worker 彻底抹掉，被管理员删除的账号从删除算起也是 30 天，之后同一个邮箱可以重新注册（[account-cleanup.md](account-cleanup.md)）。停用而没有被删除的账号不抹，邮箱一直由它占着。账号还在时再注册一次，提示照旧，但不会寄信。邮箱 trim+lowercase，使用有界 ASCII 邮箱格式。新密码为 12..128 Unicode code points、最多 1024 UTF-8 字节，不 trim，不做 Unicode 规范化；拒绝孤立 surrogate。旧密码登录允许短密码但仍受 1024 字节上限约束。

新凭据使用 Argon2id（19456 KiB、2 次、parallelism=1）；显式支持 legacy_double_sha256（sha256(sha256(plain).hex + 历史固定盐)）与 argon2id_sha256。成功旧密码登录升级为原文 Argon2id。昂贵哈希在事务外完成，用户锁内重新核对刚验证的 hash/scheme/auth_version；变化则拒绝签发。未知账号进行 dummy Argon2 校验。密码重置锁定用户后原子消费 token、更新密码、递增 auth_version、撤销全部会话/token、取消邮件并写审计；任何失败全部回滚。不会修改 MFA 因素。重置链接只发到账号的邮箱，所以从没验证过的账号改好新密码，就说明邮箱是本人的：同一事务里账号变成 `active`、记为已验证（来源 `email`），审计在 `reset_password` 之外再写一条 `verify_email`。已经验证过的账号，验证时间和来源不变；停用或删除的账号照旧重置不了。

**登录状态下改密码（epic 9 story 4）。** 账号页 `/account` Security 卡 Password 行的 Change 调用 `POST /api/identity/change-password`，请求体只允许 `currentPassword`、`newPassword` 两个键，账号只由会话 Cookie 决定。要求完整会话的 `private_write`：没有会话、已登出、已过期、旧 `auth_version`，或停在两步验证那一步的受限会话，都在限流计数（计入 `invalid-session`）后直接 401，不做 Argon2 计算（epic 9 回顾起；此前受限会话要先校验当前密码再得到 403）；不再要求第二因素（2026-11-13 决定：会话已过两步验证，邮件找回也不要求因素）。新密码按上面的新密码规则（12..128 code points），当前密码只按旧密码登录的边界校验，所以较短的旧密码也能改。与登录同样拆分：当前密码的 Argon2 校验和新密码的哈希都在锁外完成；store 随后在一个事务里按 users → sessions 的锁顺序加锁并复核 `private_write`，锁内的 hash/scheme/auth_version 必须仍是刚验证的那一份（否则 401，什么都不写），然后依次：写入新的 Argon2id 哈希（旧方案账号也就此转为 `argon2id`），像邮件重置一样消费全部未用的身份 token 并取消其待发邮件；`auth_version` 加 1；用 `revokeSessionsExcept` 撤销本账号其他所有会话（不论 purpose，与 Sessions 卡的 "Sign out all other sessions" 同一条语句）；把调用者的会话行原地换成新 token 和新版本，保留其 id、登录时间、设备标签、过期时间与因素证据——不签发新会话、不延长寿命，旧 token 随摘要被替换而失效；写审计 `password_change`（actor 与 target 都是本人，无 metadata）；最后确认这个会话直到最后一次写入仍未过期。任何一步失败整体回滚，旧密码、旧 Cookie 和其他会话都保持原样。它不经过 `authorizedWrite`：那条路径的第二次锁内读取会拒绝版本递增。成功应答为 `{ "code": 0, "message": "Password changed. Other sessions were signed out.", "data": { "revoked": n } }`（没有其他会话时 message 为 "Password changed."），并设置新 Cookie，Expires 与原会话相同。同一账号的两个会话同时改密码时只有一个成功，另一个 401 且什么都不改。不发通知邮件，不改登录、邮件重置、两步验证、因素和恢复码。

## 来源与限流

Next Request 没有可信 socket IP。默认 `shared` 忽略全部代理头，所有访问者共用一个来源桶，同时保留独立账号桶和账号+来源桶。15 分钟固定窗口：全来源 1000 次、登录每账号+来源 10 次 / 分布式每账号兜底 100 次（可通过 `IDENTITY_LOGIN_ACCOUNT_LIMIT` 配置，1..10000），MFA 每账号 20 次 / 每账号+来源 10 次，其他动作每账号 10 次 / 每账号+来源 5 次。对登录而言，先扣减并检查来源/IP/`pair` 桶，任一超限即拒绝，不再扣减全局 `login:account` 桶，避免单个恶意 IP 把某个账号锁定在所有客户端之外。计数为 PostgreSQL 单语句 UPSERT，失败也计数，在哈希之前执行；更换进程或并发请求不能绕过。无效 token 共享受限桶，合法 token 由数据库映射其账号，浏览器无法指定账号身份。改密码有自己的 `change-password` 桶（每账号 10 次/每账号+来源 5 次），账号是会话 Cookie 指向的仍有效**完整**会话（`full`、未撤销、未过期、`auth_version` 为账号当前版本）的账号；会话缺失、未知、已结束（已登出或已过期）、版本过旧，或是停在两步验证的受限会话时，计入共用的 `invalid-session` 桶，随后直接 401，不做任何 Argon2 计算，也不占用账号本人的次数（受限会话这一半为 epic 9 回顾补上：知道密码但过不了第二因素的人不能耗掉本人的改密码次数）。这个 hint 只决定扣谁的次数，授权仍在 store 的事务里复核。每次尝试都在校验两个密码之前计数，所以格式不合格的新密码、错误的当前密码也占用次数。保存发信设置同样要输登录密码，次数与改密码相同，记在自己的 `email-settings` 桶；测试邮件记在 `email-test` 桶，每账号 10 次（见 [Settings 页](admin-settings.md)）。

**按客户端 IP 的桶。** 只在 `trusted-ingress` 下生效（来源就是客户端自己的 IP）：注册 `register:ip` 每 IP 默认 5 次（`IDENTITY_REGISTER_IP_LIMIT`）；登录 `login:ip` 每 IP 默认 100 次（`IDENTITY_LOGIN_IP_LIMIT`）；注册、重新发送验证邮件、找回密码三者共用 `mail:ip` 每 IP 默认 10 次（`IDENTITY_MAIL_IP_LIMIT`），一个客户端不能拿任意地址批量建账号、发邮件，四个阈值均支持通过环境变量配置为 `1..10000` 的整数。`mail:ip` 与 `register:ip` 只在输入合法之后记（邮箱格式、注册还有密码规则都通过，在哈希与查账号之前），所以打错一次不占；账号是否存在、邮件是否真的发出从不影响记不记，否则次数会透露哪些邮箱已注册。`login:ip` 与其余桶照旧在校验之前记。键为 `<桶>:ip:<sha256(IP)>`；IPv6 按 /64 计（一个客户端通常拿到整个 /64，能在里面随意换地址，按 /128 计等于每换一个地址就多一份额度），IPv4 映射的 IPv6 按其 IPv4 计；`source:` 与 `pair` 桶仍按完整地址。同样 15 分钟固定窗口、失败也计数（`mail:ip` 与 `register:ip` 从输入合法起），被拒的那一次也算在它碰到的每个桶上。没有全站邮件上限。`shared` 下所有访问者来源相同，这些键会变成全站上限，所以不启用；其余桶两种模式下都不变。MFA 沿用同一个 `throttle`，没有新桶。

**超限应答与脱敏日志。** 所有身份接口（密码与 MFA/passkey）超限都是 `429 {"code":"rate_limited","message":"Too many attempts. Try again later."}`，`Retry-After` 为到重试能过为止的秒数（至少 1）：这次碰到的、已到上限的桶里剩余最长的，包括这次刚好用满的那个，不再固定 900。同时通过 `src/infra/logging/redact.ts`（`identity` scope）输出一行脱敏 JSON 日志，仅包含 `action`、超限的桶类别 `buckets`、8 位来源哈希 `sourceHash` 与 `retryAfterSeconds`，不记录邮箱、明文 IP 或 token。各身份页面（登录、注册、找回、重新发送、两步验证、账号页的四张表单）只按状态码和 `Retry-After` 自己拼 "Too many attempts. Try again in N minutes."，`N` 为秒数 / 60 向上取整，1 写作 "1 minute"；读不到可用的 `Retry-After`（如代理给的 429，没有 JSON 正文）时写 15，不读服务端文案（`src/modules/shared/retry-after.ts`，与 publish/sync 的分钟规则同一份）。

启用 trusted-ingress 前必须满足：源站网络仅允许受信入口访问；入口删除客户端同名头并写入真实单个 IP；Web 仅信任配置的那个头，拒绝逗号链和非法 IP。若源站可直连，该模式会允许伪造来源；不要仅凭设置头名认为边界已建立。IPv6 规范化后计数。不要信任任意 X-Forwarded-For 链。trusted-ingress 下请求没有该头或头值不是单个合法 IP 时，登录、注册、发邮件（重发验证、找回）、密码（验证邮箱、重置、改密码）与两步验证（`/api/identity/mfa/*`、`/api/identity/passkey/*`）这些接口一律 403，在计数之前拒绝（只带 `X-Forwarded-For`/`Forwarded` 的请求也是 403）；`session`、`logout`、`sessions/revoke`、`sessions/revoke-others` 不读来源，不受影响。

**使用 `trusted-ingress` 时的部署前提。** 例如将应用绑定在回环地址（如 `127.0.0.1`），并且所有公网流量都强制经受信任的边缘反代或隧道转发，由边缘统一覆盖单个客户端 IP 头（如反向代理覆盖自定义头，或 CDN 覆盖其专用头）且外部无法直连源站。一旦源站暴露公网或入口不再覆盖该头，必须切回 `shared` 模式。

默认共享来源上限旨在允许同 IP 多用户工作；不是 DDoS 防护或容量承诺。入口仍需设置请求速率、并发、连接/请求体超时和网络访问策略。部署这些外部设施不属于本切片。

## 验证与限制

`npm run test:pg` 在真实 PG 的随机 schema 中覆盖注册原子性、token 用途/期限/版本/重放、三种密码方案、凭据竞争、受限 session、并发重置、审计回滚、原子限流、HTTP 防护和队列故障/fence；`tests/postgres/credentials.test.ts` 还经真实处理器以 `trusted-ingress` + `cf-connecting-ip` 覆盖按 IP 计数：一个 IP 用完来源额度另一个 IP 仍能登录、同 IP 第 6 次注册、同一 IPv6 /64 里不同地址合计第 6 次注册、注册/重发/找回合计第 11 次邮件、`login:ip` 第 101 次、真实的 `Retry-After`、缺头或只带转发头时 403 且不计数，以及 `shared` 下不建按 IP 的桶。页面文案由 `npm run test:client` 的 `tests/client/rate-limited.test.ts` 与 `two-step-proof.test.ts` 覆盖。`tests/postgres/password-change.test.ts` 经真实处理器按改密码的 I/O 矩阵逐行覆盖：成功（新 Cookie、过期不变、同一会话行、其他完整会话和停在两步验证的登录被撤销、身份 token 与邮件被取消、审计）、两种旧方案转存 argon2id、错误当前密码、不合格新密码与 12/128 code point 边界、两个会话并发改密码、锁外校验后凭据变化、未登录/已登出/过期/旧版本/受限会话（都是 401 且不占本人次数）、限流（同来源第 6 次、同账号第 11 次，`Retry-After` 为剩余秒数）、Origin/请求体/多余键，以及审计失败时整体回滚；矩阵各行最后都用旧密码和新密码各登录一次。`npm run test:mail` 使用临时本地证书和回环 SMTP fixture，实际走 TLS、STARTTLS、每一类失败、证书拒绝、禁止明文降级与 30 秒截止（约 40 秒），全程没有向外部发邮件；发信设置与 worker 等待的测试见 [Settings 页](admin-settings.md#验证)。

本次在 Linux、Node 24、PostgreSQL 17.10 验证；Docker 17.11、Windows、真实 SMTP 服务商投递、真实 MFA 以及旧系统切流不在已验证范围。浏览器及最终检查结果见实施计划的 Verification。完整 MFA 上线前，新身份流程不能进入私有资源管理。
