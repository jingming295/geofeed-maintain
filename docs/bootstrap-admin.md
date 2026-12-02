# 首个平台管理员一次性初始化

`admin:bootstrap` 只做一件事：在空库中创建**唯一的首个 `platform_admin`**，写入永久初始化标记，并排队一封正常的邮箱验证邮件。它不是通用管理工具：命令不重置密码、不再次提权、不创建第二个管理员，也不能绕过邮箱验证或强制 MFA。

## 前置条件

1. 已按 [PostgreSQL 基础层](postgresql-foundation.md) 创建数据库并**先应用迁移**（含 `0007` 的 `bootstrap_state`）。
2. 数据库尚未初始化（`bootstrap_state` 中没有 `platform_admin_v1`）。
3. 以下值通过显式环境变量提供：CLI 不自动加载 `.env`，不会回退到 libpq 默认值或旧 SQLite 配置。

| 配置                          | 规则                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `PG_DATABASE_URL`             | 必填，显式 PostgreSQL URL；只允许 `sslmode=disable` 或 `verify-full`                 |
| `IDENTITY_BOOTSTRAP_EMAIL`    | 必填，初始化邮箱；规范化后作为账号邮箱，不得已被任何现有账号占用                     |
| `IDENTITY_BOOTSTRAP_PASSWORD` | 必填，一次性密码；沿用注册规则 12–128 个字符，仅存 Argon2id 哈希                     |
| `IDENTITY_ORIGIN`             | 必填，精确 Origin（无路径/查询/fragment）；除 localhost/127.0.0.1/[::1] 外必须 HTTPS |
| `IDENTITY_MAIL_KEY_ID`        | 必填，与 Web/worker 相同的邮件加密 key-id                                            |
| `IDENTITY_MAIL_KEYS`          | 必填，key-id → 32 字节 base64 密钥的 JSON 映射；CLI 只加密入队，不在命令内发信       |

在**尚未初始化**的数据库上，缺少任一项都会在**任何写入之前**失败，退出码非 0，错误只说明缺失的变量名，不回显任何值。已初始化时命令直接返回成功，不校验这些值，因此成功后可以安全移除凭据并重复部署。`IDENTITY_SMTP_*` 不属于本命令的输入。

## 执行顺序

```bash
# 1. 应用迁移（幂等）
node --env-file=/absolute/private/identity.env --import tsx scripts/pg-migrate.ts
# 2. 一次性初始化（成功后立即从部署配置移除 bootstrap 变量）
node --env-file=/absolute/private/bootstrap.env --import tsx scripts/bootstrap-admin.ts
# 3. 由邮件 worker 投递已排队的验证邮件（Web/CLI 都不在请求或命令内发信）
node --env-file=/absolute/private/identity.env --import tsx scripts/mail-worker.ts
```

环境已由进程注入时可直接用 `npm run pg:migrate`、`npm run admin:bootstrap`、`npm run mail:worker`。`bootstrap.env` 只需包含本命令用到的变量，且必须与 Web/worker 使用同一组邮件密钥，否则 worker 无法解密该邮件。

## 成功时写入的内容

在**同一个事务**内完成，任一步失败整体回滚：

- `users`：一条 `role='platform_admin'`、`status='pending'`、`credential_scheme='argon2id'` 的账号，`email_verified_at` 与 `verification_source` 为空，无 MFA 因素、无会话。
- `identity_tokens` + `mail_outbox`：一条 24 小时有效的 `verify_email` token 及其加密 outbox 行（与注册完全相同的 SQL 与时长）。
- `bootstrap_state`：`platform_admin_v1` 标记行，永久存在。
- `identity_audit_events`：`bootstrap_admin_created`，目标为该账号，`actor_user_id` 为空（系统初始化）。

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
2. 该一次性密码只用于首次登录：先点击邮件里的验证链接完成邮箱验证，再用密码登录并**必须**绑定 TOTP 或 Passkey，之后才获得完整管理权限。
3. 没有任何“第二个管理员”“提升现有用户”“重置管理员密码”或“MFA 豁免”命令。管理员设备全部丢失时的恢复流程尚未实现，属于后续运维设计项。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/bootstrap-admin.test.ts` 为每次运行创建并删除独立的 `geofeed_test_bootstrap_*` 数据库，覆盖首跑、换值重跑、邮箱冲突、标记丢失、缺参、并发与输出脱敏。该测试文件需要测试角色具备 `CREATEDB` 权限；其他套件只用随机 schema，不需要该权限。
