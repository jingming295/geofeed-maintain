# 首个平台管理员一次性初始化

`admin:bootstrap` 只做一件事：在空库中创建**唯一的首个 `platform_admin`**，写入永久初始化标记。它不是通用管理工具：命令不重置密码、不再次提权、不创建第二个管理员，也不能绕过强制的两步验证。

**首个管理员不用验证邮箱**（2026-12-17 起）：账号一创建就是 `active`，邮箱算已验证，由运行这条命令的人担保，审计里也这样记。原因是网站要等这位管理员登录、在 [Settings 页](admin-settings.md) 填好发信设置之后才发得出邮件，不可能先收到一封验证邮件。其他人照旧：普通注册仍须验证邮箱，所有账号（包括这一个）仍须完成两步验证。

## 前置条件

1. 已按 [PostgreSQL 基础层](postgresql-foundation.md) 创建数据库并**先应用迁移**（含 `0007` 的 `bootstrap_state` 与 `0027` 的验证来源 `bootstrap`）。
2. 数据库尚未初始化（`bootstrap_state` 中没有 `platform_admin_v1`）。
3. 以下值通过显式环境变量提供：CLI 不自动加载 `.env`，不会回退到 libpq 默认值或旧 SQLite 配置。

| 配置                          | 规则                                                                 |
| ----------------------------- | -------------------------------------------------------------------- |
| `PG_DATABASE_URL`             | 必填，显式 PostgreSQL URL；只允许 `sslmode=disable` 或 `verify-full` |
| `IDENTITY_BOOTSTRAP_EMAIL`    | 必填，初始化邮箱；规范化后作为账号邮箱，不得已被任何现有账号占用     |
| `IDENTITY_BOOTSTRAP_PASSWORD` | 必填，一次性密码；沿用注册规则 12–128 个字符，仅存 Argon2id 哈希     |

在**尚未初始化**的数据库上，缺少任一项都会在**任何写入之前**失败，退出码非 0，错误只说明缺失的变量名，不回显任何值。已初始化时命令直接返回成功，不校验这些值，因此成功后可以安全移除凭据并重复部署。本命令不发邮件，不读 `IDENTITY_ORIGIN`、邮件密钥和 `IDENTITY_SMTP_*`。

## 执行顺序

```bash
# 1. 应用迁移（幂等）
node --env-file=/absolute/private/identity.env --import tsx scripts/pg-migrate.ts
# 2. 一次性初始化（成功后立即从部署配置移除 bootstrap 变量）
node --env-file=/absolute/private/bootstrap.env --import tsx scripts/bootstrap-admin.ts
```

环境已由进程注入时可直接用 `npm run pg:migrate`、`npm run admin:bootstrap`。`bootstrap.env` 只需包含上表的三个变量。接下来去网页上登录，见[初始化之后](#初始化之后)。

## 成功时写入的内容

在**同一个事务**内完成，任一步失败整体回滚：

- `users`：一条 `role='platform_admin'`、`status='active'`、`credential_scheme='argon2id'` 的账号，`email_verified_at` 为当时，`verification_source='bootstrap'`，无 MFA 因素、无会话。不创建验证 token，也不排队任何邮件。
- `bootstrap_state`：`platform_admin_v1` 标记行，永久存在。
- `identity_audit_events`：`bootstrap_admin_created`，目标为该账号，`actor_user_id` 为空（系统初始化），`metadata.verification` 记着邮箱是由初始化认定的（`email verified by bootstrap`）。

标准输出只有邮箱与后续步骤；错误信息只输出固定文案或变量名，不回显密码、哈希、token 或密文。

## 幂等与拒绝规则

| 场景                           | 行为                                                                      |
| ------------------------------ | ------------------------------------------------------------------------- |
| 标记已存在                     | 退出码 0，提示已初始化；不校验、不哈希、不改任何行（换值重跑同样如此）    |
| 初始化邮箱已属于现有账号       | 退出码非 0，该账号所有字段不变，不写标记                                  |
| 已存在任一 `platform_admin`    | 退出码非 0，不写入；不会因为“没有 active 管理员”而重新初始化              |
| 两个进程同时执行               | 数据库 advisory lock 串行化，事务内二次检查；最终只有一个管理员、一个标记 |
| 缺少或非法配置值（未初始化时） | 退出码非 0，写入前失败                                                    |

删除 `bootstrap_state` 行本身不会重新开启初始化路径：只要存在管理员，命令仍然拒绝。同时删除该标记与管理员行需要数据库所有者权限，已超出本命令的防护范围，应通过审计与备份发现。

## 初始化之后

1. 从部署配置与**运行中容器/服务**的环境里移除 `IDENTITY_BOOTSTRAP_EMAIL`、`IDENTITY_BOOTSTRAP_PASSWORD`。只删宿主机变量不会更新已在运行的容器，需要重新创建相关容器并确认变量已消失。
2. 用这个邮箱和一次性密码登录，**必须**绑定 TOTP 或 Passkey，之后才获得完整管理权限。
3. **先去 Settings 填发信设置**：侧栏 Settings，发一封测试邮件试通再保存（见 [Settings 页](admin-settings.md)）。填好之前，别人注册和找回密码的邮件都在队列里等，也会照常过期。
4. 没有任何“第二个管理员”“提升现有用户”“重置管理员密码”或“MFA 豁免”命令。管理员设备全部丢失时的恢复流程尚未实现，属于后续运维设计项。

## 从旧版本升级

旧版本（2026-12-17 之前）创建的首个管理员是 `pending`，要点邮件里的链接验证邮箱。**还没验证的，先在旧版本上验证完再升级**：升级之后那封邮件要等 Settings 填好才会发出，而能打开 Settings 的只有他，两边会互相等下去；重新运行本命令也不会改动已有的账号。已经验证过的不受影响。一直没验证的管理员不会被当成没人要的账号[抹掉](account-cleanup.md)：满 30 天的自动清理从不碰平台管理员。

已经升级了才发现的，用上一个版本的构建或镜像跑一次它的邮件 worker：它从 `IDENTITY_SMTP_*` 发信，在新迁移之后也能运行。链接过期了就先在登录页重新发送一次验证邮件。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/bootstrap-admin.test.ts` 为每次运行创建并删除独立的 `geofeed_test_bootstrap_*` 数据库，覆盖首跑（账号直接可用、一封邮件都不排队）、换值重跑、邮箱冲突、标记丢失、缺参、不读来源与邮件密钥、并发与输出脱敏。该测试文件需要测试角色具备 `CREATEDB` 权限；其他套件只用随机 schema，不需要该权限。
