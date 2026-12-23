# PostgreSQL 会话与授权基础

本阶段提供可撤销数据库会话、受限目的门禁、事务内权限复核，以及会话查询/退出接口。现有 SQLite 登录和管理页面仍是参照路径；本阶段不切流旧 Express 或迁移账号。新 Cookie `geofeed_pg_session` 不接受旧 `geofeed_session` 的身份。

## 配置与迁移

按 [PostgreSQL 基础层](postgresql-foundation.md) 配置独立数据库，显式执行 `npm run pg:migrate`。第二次迁移新增 sessions 和 identity_audit_events，保留第一版 SQL；从基础层数据库升级不会清空已有记录。

新接口运行时必需 `PG_DATABASE_URL` 和 `IDENTITY_ORIGIN`。Origin 为精确的 HTTP(S) origin，不能含账号、路径、查询或 fragment；生产要求 HTTPS。可选 `IDENTITY_RESTRICTED_SESSION_SECONDS` 默认 600 秒，`IDENTITY_FULL_SESSION_SECONDS` 默认 172800 秒，均为 1..604800 的整数。构建不连接数据库；运行时缺配置或数据库故障返回脱敏 503。示例见 `.env.postgres.example`，真实配置不提交。

## 可用接口与集成边界

- `GET /api/identity/session`：根据 opaque Cookie 查询当前数据库会话，返回最小 userId、purpose、expiresAt；无有效会话返回 401。受限会话返回其真实 purpose，并不表示可以管理资源。
- `POST /api/identity/logout`：要求 Origin 与配置精确一致，撤销当前数据库会话后清除 Cookie；缺失、无效或已撤销 Cookie 可幂等退出。数据库异常不会假报成功。
- 两个接口均 `Cache-Control: no-store`，不暴露 token 摘要、凭据或数据库异常。请求体中的 userId、role、mfaVerified 均不是身份来源。
- `POST /api/identity/sessions/revoke`、`POST /api/identity/sessions/revoke-others`：账号页 Sessions 卡登出其他会话，见下文「会话列表与登出其他会话」。
- `POST /api/identity/change-password`：账号页的改密码，结束其他所有会话、把当前会话原地换成新 token，见下文「改密码时保留当前会话」与[密码生命周期](identity-password.md)。
- `requirePageIdentity(capability)` 给新页面使用，同样读取数据库，不缓存授权；当前旧 dashboard 尚未接入。页面通过检查后，实际数据访问仍须走 `authorizedRead/authorizedWrite`，不能把页面判断当成长期凭证。

生产组合入口现已接入[密码生命周期](identity-password.md)的真实密码验证器及受限会话签发端点，以及 [TOTP 与恢复码](identity-mfa.md) 的真实服务端验证器。缺验证器拒绝签发；Passkey 尚未实现。

## 会话及权限约定

32 字节随机 token 只返回调用方，数据库只存 SHA256 摘要；Cookie 使用 HttpOnly、SameSite=Lax、Path=/，生产 Secure。数据库时间决定绝对过期时间，无自动滑动续期。

`email_pending` 仅允许邮箱验证和退出；`password_verified` 仅允许 MFA 挑战/绑定流程及退出；`full` 还要求当前账号 active、邮箱有效、未软删和 auth_version 匹配。管理员和迁移用户没有例外。后续绑定服务必须区分首次绑定与已有因素挑战，不能只凭本层 mfa_challenge 能力替换已有因素。

不能直接创建 full 会话。受限会话升级须由服务端验证器在同一事务确认用户、原 session、purpose 和 auth_version，提供新近密码/MFA证据；旧 token 撤销和新 token 签发原子完成。验证器可使用传入事务消费一次性证据，不能引入客户端成功标记，不能进行长网络调用。TOTP 证据消费、首次因素激活和轮换已在同一事务接入。

`authorizedRead/authorizedWrite` 接收 token 和显式 targetUserId。普通用户只能操作自己；管理员访问其他用户必须显式 administrative，并实时检查管理员角色。回调得到同一事务连接及 actor/target；查询必须使用 target 的归属字段，授权层不会自动改写任意 SQL。回调为可信服务代码，不可提交/回滚事务、做网络请求或把连接泄漏到事务外。

锁顺序为 actor/owner 用户 UUID 排序，再锁会话；所有身份修改遵守相同顺序。提交前复核当前状态、版本和 DB 时间；被撤权会话不能继续提交。写入先获得锁时先提交，撤权等待随后完成；撤权先获得锁时排队写入被拒绝。管理员代写审计与业务修改同事务。

`changeAccountSecurity` 提供 revoke_all（本人或管理员）、disable、soft_delete（管理员）。所有动作递增目标 auth_version、撤销全部会话并写审计，失败整体回滚。恢复账号状态不会复活旧会话。密码重置现由[密码服务](identity-password.md)把凭据修改、token 撤销、版本递增、邮件清理及审计放在同一事务；登录状态下的改密码同样在一个事务里递增 auth_version 并撤销会话，但保留调用者自己的会话（见下文「改密码时保留当前会话」）；MFA 重置由独立服务要求新近密码加当前第二因素，原子撤销因素和所有身份状态并强制重绑。

用户彻底删除自己的账号（票 10，[account-delete.md](account-delete.md)）不在其中，没验证的和被管理员删除的账号满 30 天自动抹掉（票 11，[account-cleanup.md](account-cleanup.md)）也不在：它们不递增版本、不撤销会话，而是锁住 users 那一行（用户自己删除时还有会话行），验过证明或确认到期之后把这些行整个删掉，所以旧 Cookie 从提交那一刻起就是未知会话，一律 401。两者也改写审计：关于这个账号的 `identity_audit_events` 行留着动作和时间，账号 id（`actor_user_id`、`target_user_id`）清空，内容清成 `{}`，另加一行两个 id 都为空的 `delete_account`；读审计的代码要能接受空的操作人与对象。按操作人查的索引 `identity_audit_actor_idx` 由迁移 `0028` 加上。

## 会话列表与登出其他会话

账号页 `/account` 的 Sessions 卡（epic 9 story 3）列出本账号仍有效的登录会话，可登出其中任一其他会话或全部其他会话；被登出的会话下一次请求即失效（页面回到登录，接口 401）。两个登出都不递增 `auth_version`，也不登出当前会话（侧栏的登出做这件事）。

**设备标签。** 密码登录时，HTTP 适配器从 User-Agent 解析一个粗粒度的 "Browser · OS"（`src/modules/identity/domain/device.ts`：浏览器 Edge、Opera、Samsung Internet、Chrome、Firefox、Safari；系统 Windows、macOS、iOS、Android、ChromeOS、Linux，例如 "Chrome · Windows"），随受限会话写入 `sessions.device_label`；受限会话经两步验证旋转成完整会话时，`rotateSession` 从已加锁的原会话行把标签复制过去。解析只看 User-Agent 的前 1 KiB，任一半认不出、请求没有 User-Agent 或输入异常都得到 null（页面显示 "Unknown device"），从不让登录失败；store 只写解析器可能产生的标签，否则写 null，所以列上的 CHECK（null 或 1–64 个字符）不会成为登录失败的原因。不存原始 User-Agent，也不存 IP。迁移 `0020` 只加这一可空列和 CHECK，之前签发的会话保持 null，显示 "Unknown device"；新代码会写这一列，所以要先迁移再部署。

**列表。** 账号页那次本人读取（`PostgresAccount.summary`，`authorizedRead`）在同一事务里多一条语句：本人的 `full` 会话，未撤销、按数据库时钟未过期、`auth_version` 等于账号当前版本，按 `created_at` 新的在前，并标出读取者自己的会话。受限会话、已撤销、已过期和旧版本的会话不列出。同一事务里再数一次停在两步验证那一步的登录：本人的 `password_verified` 会话，同样未撤销、未过期、`auth_version` 为当前版本（epic 9 回顾，2026-11-15 用户决定只显示数量）。卡上不逐行列出它们，只在卡底写一行 "1 sign-in waiting for two-step" / "N sign-ins waiting for two-step"（`ink-secondary`）；只要有其他完整会话或有等待中的登录，卡底就显示 "This browser stays signed in." 与 Sign out all other sessions，后者经 `revokeSessionsExcept` 一并结束它们。读取失败时整页只显示读取失败那一行。

**接口。** 两个接口都在 `authorizedWrite` 内复核 token，只作用于调用者自己的会话；沿用身份接口的精确 Origin、8 KiB JSON、只允许列出的键、`no-store` 与脱敏失败，检查顺序为：精确 Origin（否则 403）→ JSON 请求体不超过 8 KiB（否则 413）、只含列出的键（否则 400）→ token（无有效会话 401，受限会话 403）→ 会话 id。和 logout 一样不限流：这两个登出要求完整会话、不校验任何秘密，只结束调用者自己的会话。所有应答 `Cache-Control: no-store`；请求体过大的 413 为 `{ "code": "body_too_large", "message": "Request body is too large." }`，其余失败为脱敏的 `{ "code": "<code>", "message": "Identity service: <code>." }`。成功应答为 `{ "code": 0, "message": …, "data": { "revoked": n } }`。

- `POST /api/identity/sessions/revoke`，请求体 `{ "sessionId": "<uuid>" }`：撤销调用者另一个仍有效的完整会话（与列表同一条件）。不是这样一个会话的 id——已结束、未知或属于别的账号——一律 200、`revoked: 0`，与已结束的会话应答完全相同，无法借此探测别的账号的会话；调用者当前会话的 id 或格式不对的 id 为 400。
- `POST /api/identity/sessions/revoke-others`，请求体 `{}`：撤销调用者的其他所有会话，不论 purpose（停在两步验证那一步的受限会话也一起结束），保留当前会话。撤销由 `revokeSessionsExcept`（`src/infra/db/identity-material.ts`）完成，调用方持有事务并已锁 users 行；story 9.4 的改密码在自己的事务里复用它，两条路径结束的是同一组会话。

真正撤销了会话时，审计行（`session_revoke`、`session_revoke_others`，不带 metadata）与撤销在同一事务提交，审计失败则整体回滚；什么都没撤销的请求不写任何东西。

## 改密码时保留当前会话

账号页的改密码（epic 9 story 4，`POST /api/identity/change-password`，接口与密码规则见[密码生命周期](identity-password.md)）要递增 `auth_version`，又要让当前这个浏览器保持登录，所以由 `PostgresIdentityStore.changePassword` 在自己的一个事务里完成，不经过 `authorizedWrite`（它的第二次锁内读取会拒绝版本递增）：按 users → sessions 的锁顺序锁住调用者的行并复核 `private_write`（只有完整会话有）；凭据适配器的回调在锁内核对并写入新密码哈希、消费身份 token；`auth_version` 加 1；`revokeSessionsExcept` 撤销本账号其他所有会话（不论 purpose）；调用者的会话行原地改写 `token_digest` 与 `auth_version`，id、`created_at`（Sessions 卡的 "since"）、设备标签、`expires_at` 与 password/MFA/恢复码证据都保留；写审计 `password_change`；最后确认这个会话仍未过期。不新插会话行：`insert()` 对新近 MFA 证据的检查会让改密码再要一次第二因素，而原地改写既不延长寿命也不改变登录时间。旧 token 的摘要不复存在，提交后立即失效；应答用新 token 设置 Cookie，Expires 不变。任何失败整体回滚，旧 Cookie 照常可用。之后 Sessions 卡只列出这个浏览器，其他浏览器下一次请求回到登录。

## 验证

`npm run test:pg` 同时运行基础层和身份测试，仅接受专用 `PG_TEST_DATABASE_URL`，每次创建随机 schema，清理只删除自己创建的 schema。覆盖升级保留数据、目的限制、双用户隔离、管理员降权、重复升级、撤销与业务写入竞争、过期回滚、审计失败回滚和真实数据库支持的 Request/Response 适配测试。`tests/postgres/account-sessions.test.ts` 按会话列表的 I/O 矩阵逐行覆盖（经真实登录处理器记录标签、列表筛选与排序、两个登出接口的各种应答与审计），`tests/client/device-label.test.ts` 覆盖标签解析本身。`tests/postgres/password-change.test.ts` 覆盖改密码对会话的作用：当前会话同一行换新 token、过期时间与证据不变，其他完整会话和受限会话被撤销，失败时一切回滚。

已在真实 PostgreSQL 17.10 验证。后续密码切片已补 Linux Chromium 的注册、验证、登录和重置流程；Docker 17.11、Windows 和真实 MFA 完整流程仍未验证。
