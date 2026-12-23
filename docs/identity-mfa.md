# 强制 TOTP、Passkey 与恢复码

Passkey 已提供首次绑定、密码后的登录及受保护的恢复管理，配置与迁移见 [identity-passkey.md](identity-passkey.md)。恢复码现归账号 MFA 行所有；原 TOTP UUID 摘要上下文与 set version 保留。

PostgreSQL 身份入口 `/identity/mfa` 为已过密码、尚未完成第二因素的受限会话提供首次绑定、后续挑战与恢复码登录；已完成两步验证的会话打开它会被页面门禁送到账号页 `/account`，安全设置在那里。所有新用户、迁移用户和平台管理员都必须通过同一服务端验证。密码登录仍只签发受限会话；绑定或验证成功后，数据库在同一事务启用因素、记录已接受时间步、消费挑战并旋转为 `full` 会话。旧 SQLite 登录、Cookie 和 dashboard 没有切流。

账号状态（第二因素是否开启、当前这组恢复码还剩几个）显示在外壳内的账号页 `/account`（侧栏页脚的账号行进入），它的读取不调用下文的 MFA 接口；passkey 账号可以在那里原地更换 passkey（两段式，接口与证据规则见 [identity-passkey.md](identity-passkey.md)「在账号页更换 passkey」）；重新生成恢复码与重置两步验证也在那里原地进行（epic 9 story 5，见下文操作 5–6），调用的仍是下表的接口，证据规则不变；页面最下面还有 Delete account（票 10，平台管理员没有），证明与重置相同，抹掉的是整个账号，见 [account-delete.md](account-delete.md)；`/identity/mfa` 原来的管理界面已删除。

## 配置

显式执行 `npm run pg:migrate` 应用 `0003_furry_blockbuster.sql`，旧迁移保持不变。MFA 运行时需要 `PG_DATABASE_URL`、`IDENTITY_ORIGIN`、`IDENTITY_MFA_KEY_ID` 和 `IDENTITY_MFA_KEYS`。后两项分别为当前密钥 id（1..40 个字母、数字、下划线或连字符）和 JSON 对象（id → 32 字节密钥的标准 base64）。无默认密钥，缺配置统一返回脱敏 503。构建和迁移生成不连接数据库，不需要运行密钥。

独立生成 MFA 密钥，不复用邮件密钥。AES-256-GCM 使用随机 nonce；AAD 绑定版本、用户、凭据 id 和 key-id。轮换时先部署包含新旧 id 的密钥集合，再切换 active id；已有凭据仍依赖原 key，必须一直保留其旧 key，除非完成另行受控的数据重加密或用户安全重绑。此切片没有批量重加密命令。备份需要独立保护这些密钥，丢失会导致已有 TOTP 无法解密。

生产 `IDENTITY_ORIGIN` 必须是 HTTPS 精确 Origin。所有 mutation 要求精确 Origin、JSON、最多 8 KiB 请求体，拒绝 userId、role、mfaVerified 等额外字段。响应全部 `no-store`；Cookie 为 opaque token、HttpOnly、SameSite=Lax，HTTPS 使用 Secure。非生产 HTTP 仅供隔离本地调试；部署必须使用 HTTPS。数据库时间决定会话、挑战和 TOTP 有效性，客户端无法选择时间。

## 操作

1. 密码登录后进入 `/identity/mfa`，点击 “Set up an authenticator app”。首次返回 `otpauth://` URI 和 10 个恢复码，仅在这次响应与页面内存中展示。将 URI 导入支持该格式的验证器，安全保存恢复码，再输入当前六位动态码确认。没有外部二维码服务，也不会将材料写入 URL、浏览器持久存储或日志。
2. 首次展示只建立待启用凭据；提交正确 TOTP 才启用。取消或丢失响应后可重新开始，服务端创建新材料并使旧待绑定资料失效；已经启用的因素不能通过重新开始覆盖。恢复码在因素启用前不能使用。
3. 已有因素的账号只返回登录挑战，不再显示 URI 或恢复码。TOTP 使用锁定版本 otplib 13.5.0、SHA1、6 位、30 秒周期，接受当前和前一时间步，不接受未来时间步。数据库行锁及单调增长的最后成功时间步阻止并发重放。刚用过的动态码需要等待下一周期再使用。
4. 设备不可用时，密码登录后选择 “Use a recovery code”。每个码为 128 位随机值，以四组小写十六进制输入。数据库只保存绑定用户/凭据的 SHA256 摘要；原子消费并审计后获得完整会话，保留原因素；此后 10 分钟内，账号页的重新生成、重置或更换 passkey 可以只凭当前密码做**一次**（恢复证据一次性，用掉即清空，见操作 5）；页面说明为 “Without your {factor}, sign in with a recovery code; your password is then enough once, within 10 minutes.”。
5. 重生成恢复码或重置因素在账号页 `/account` 进行：Recovery codes 行的 Regenerate 和 Two-step 行的 Reset 在行下展开原地表单（只在第二因素开启时出现）。两者都需要当前完整会话、新挑战、重新输入当前密码及现有因素的新证据：认证器账号填一个未用过的六位动态码；passkey 账号由设备确认当前 passkey，走 `/api/identity/passkey/*`（见 [identity-passkey.md](identity-passkey.md)「在账号页重新生成恢复码与重置」）。表单先调用所属服务的 `begin`，它返回的 `recoveryEvidence` 表示会话在恢复码登录后 10 分钟内：这时只凭密码，不弹设备提示、动态码可以留空，证据用一次即失效；否则没填动态码时页面提示 “Enter the 6-digit code from your authenticator app.”，不提交。账号页不提供恢复码输入框：接口仍接受 `recoveryCode`（见下表），页面上恢复码的用法是先用它登录（2026-11-13 决定）。密码 Argon2 校验在锁外执行，锁内重新核对精确 hash、scheme 和 auth_version；密码证据最多有效 5 分钟。重生成使之前整组恢复码失效，新码只显示一次：只有恰好 10 个格式正确、互不相同的码才显示在行下的面板里（Copy codes、Done），刷新后不再出现；面板收起时页面才刷新计数，免得刷新在码还显示时把页面换掉。请求结果丢失、读不懂或不合格时页面说 “Couldn't confirm the new codes. Regenerate again to get a set you can save.”：需用下一次有效证据重新生成，无法重新显示已生成的码。被拒绝时什么都不变：完成请求的 401（密码或证据不对）说 “Your password or second factor didn't match. Nothing changed.”，限流 “Too many attempts. Try again in N minutes.”（`N` 为 `Retry-After` / 60 向上取整，读不到时 15），其余失败——包括完成请求之前 `begin` 的拒绝（如会话已结束的 401）——说 “Couldn't regenerate your recovery codes. Nothing changed.” 或 “Couldn't reset two-step verification. Nothing changed.”；任何 401 之后页面都会刷新，会话已失效时回到登录。
6. 重置撤销全部 session、因素、恢复码、挑战和邮箱 token，取消旧邮件 outbox，提升 auth_version，清除浏览器 Cookie。账号页只在应答为 `reset: true` 时把浏览器送到登录页（其他浏览器下一次打开页面也回到登录）；应答丢失或读不懂时提示 “Couldn't tell whether two-step verification was reset. Reload to check.”。随后必须重新密码登录并绑定新的因素。密码找回本身保留 MFA。信任设备、默认豁免与临时口令均不存在；首管理员由一次性 [bootstrap CLI](bootstrap-admin.md) 创建，同样受邮箱验证与强制 MFA 约束。
7. 因素与恢复码同时丢失时，由平台管理员核验身份后执行人工重置，见 [管理员 MFA 重置](admin-mfa-reset.md)。该操作清除目标的全部因素、恢复码、挑战、会话与待发送邮件，递增 `auth_version`，写一条审计并向目标邮箱排队一封无链接通知；它不签发会话、不改账号状态，也不能用于管理员自己的账号。
8. 普通用户在账号页最下面删除自己的账号（票 10）：证明与操作 5 相同，用途是单独的 `delete`，为别的操作开的挑战不能拿来删，反过来也不行。它不收 `recoveryCode`（`400`），平台管理员是 `403`。成功后账号和名下的全部资料都不复存在，Cookie 清除，应答为 `deleted: true`；服务端也不知道结果时是 `503 outcome_unknown`。见 [account-delete.md](account-delete.md)。

挑战最多有效 5 分钟，且不超过来源 session 的期限，绑定用户、session、用途和 auth_version。受限登录的密码证据最多 10 分钟，同时受现有会话寿命配置约束。所有提交证据的 MFA 请求（setup、登录第二步、recovery、regenerate、reset、delete，以及 passkey 的 replace、replace-finish）共用 PostgreSQL 原子限流桶 `mfa`：15 分钟账号 20 次、账号+来源 10 次、全来源 1000 次；失败也计数，创建新挑战或登录 session 不重置账号预算。`begin` 不检查任何秘密，计入单独的 `mfa_begin` 桶（账号 120 次、账号+来源 60 次），不占上面的次数（2026-11-15 起；此前 begin 也扣，正常用一圈就会触发限流）。因此 setup、登录第二步、recovery、regenerate、reset、delete 各扣 `mfa` 1 次；passkey 的 Replace 扣 2 次（`replace` 与 `replace-finish`），注册阶段每按一次 “Create new passkey” 重试再扣 1 次。注意：对尚未完成绑定的账号，`authenticate` 的 begin 会删除并重建待绑定的材料，它同样只计入 `mfa_begin`（2026-11-15 用户决定维持）；这需要受限会话（已知密码），只影响本人尚未完成的绑定。`actions` 查询另有同样大小的 `mfa_discovery` 桶。三者互不影响，全来源 1000 次是共用的。扣谁的次数由 Cookie 决定：只有仍有效的会话（任意 purpose——登录第二步来自受限会话——且未撤销、未过期、`auth_version` 为账号当前版本）计入其账号；已登出、已过期、旧版本或未知的 Cookie 一律计入共用的 `invalid-session`，随后 401，不会耗掉原账号本人的 `mfa`、`mfa_begin`、`mfa_discovery` 次数（epic 9 回顾起）。这只决定扣谁的次数，授权仍在各自事务内复核。来源配置沿用密码流程。

## API

| POST 路径                      | JSON 字段                                                                | 结果                                                                |
| ------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| `/api/identity/mfa/begin`      | purpose: `authenticate` / `recovery` / `regenerate` / `reset` / `delete` | challenge、action、expiresAt；仅首次设置额外返回 uri、recoveryCodes |
| `/api/identity/mfa/setup`      | challenge, code                                                          | 验证并启用，旋转为 full Cookie                                      |
| `/api/identity/mfa/login`      | challenge, code                                                          | 验证已有因素，旋转为 full Cookie                                    |
| `/api/identity/mfa/recovery`   | challenge, recoveryCode                                                  | 一次性消费，旋转为 full Cookie                                      |
| `/api/identity/mfa/regenerate` | challenge, password, code 或 recoveryCode                                | 新 recoveryCodes，只返回一次                                        |
| `/api/identity/mfa/reset`      | challenge, password, code 或 recoveryCode                                | 撤销身份状态并清 Cookie                                             |
| `/api/identity/mfa/delete`     | challenge, password, code                                                | 抹掉账号和全部资料并清 Cookie（见 account-delete.md）               |

失败响应不透露因素或账号状态。只有有效来源 session 能取得下一步 required action；错误证据/挑战返回 401，格式 400，Origin 403，超大请求 413，限流 429，基础设施或密钥故障 503。成功审计只记录固定动作和用户关联，不记录种子、动态码、恢复码、密码或挑战；删除账号那一行连用户也不写。

## 验证范围

`npm run test:mfa` 是确定性 TOTP/AEAD 检查及真实 PostgreSQL 随机 schema 测试；`npm run test:pg` 自动包含该套件，并继续运行已有基础层、session 和密码套件。覆盖绑定/重启、挑战与时间步并发竞争、恢复码竞争、账号状态、管理员/迁移用户、未来码及密码证据、重生成、重置撤权和故障回滚、密码重置保留 MFA、HTTP 防护与限流。`npm run test:mail` 继续验证回环 TLS/STARTTLS SMTP。账号页重新生成、重置与删除账号三张表单对每种应答的解读与文案由 `npm run test:client` 的 `tests/client/two-step-proof.test.ts` 覆盖；删除账号在数据库里的部分见 [account-delete.md](account-delete.md#验证)；浏览器流程（`/identity/mfa` 的受限会话、完整会话跳转、账号页的重新生成、重置与删除账号）见 [identity-passkey.md](identity-passkey.md) 的浏览器脚本。

Linux PostgreSQL 17.10 为本轮数据库验证环境。Docker PostgreSQL 17.11、Windows、真实认证器应用互操作、真实设备 Passkey、首管理员 bootstrap 的部署演练及生产切流未验证；浏览器验证如执行，以实施计划记录为准。人工恢复已由 [管理员 MFA 重置](admin-mfa-reset.md) 实现并通过真实 PostgreSQL 验证，其运维演练（核验材料规范、值班授权）仍待确认。
