# 平台管理员：人工核验后重置 MFA（FR37）

本切片交付 Story 2.4（FR37）：用户同时丢失验证器与恢复码后，`platform_admin` 可以在核验身份后重置该账号的两步验证。一次重置在一个事务内删除目标的全部因素、Passkey、恢复码、挑战、会话、身份 token 与待发送邮件，递增 `auth_version`，写一条审计，并向目标邮箱排队一封通知。它**不**签发任何会话、不解除停用、不改角色或邮箱，也不提供临时口令或 MFA 豁免。自服务重置（见 [强制 TOTP、Passkey 与恢复码](identity-mfa.md)）保持不变，并且仍是管理员唯一能重置自己账号的路径。

## 前置条件

- 已应用 `npm run pg:migrate`（本切片新增 `0008_woozy_hellcat.sql`：`identity_tokens.purpose` 允许 `mfa_reset_notice`）。`npm run pg:generate` 应无变化。
- 运行时需要 `PG_DATABASE_URL`、`IDENTITY_ORIGIN`、`IDENTITY_MAIL_KEY_ID`、`IDENTITY_MAIL_KEYS` 与 `IDENTITY_MFA_KEY_ID`、`IDENTITY_MFA_KEYS`；缺少邮件密钥时重置在写入前以 503 fail closed，不会静默跳过通知；这个检查在 `Origin`、Cookie 与目标解析之后——鉴权先于配置，未认证的调用者不会得知密钥缺失。
- 操作者须是有 `full` 会话（密码 + 第二因素）的 `platform_admin`；目标账号可以是 `active`、`pending`、`disabled`，也可以是已软删除的账号。
- 通知由独立的 `npm run mail:worker` 投递，与验证邮件、密码重置邮件共用同一加密 outbox、加密密钥与重试策略。唯一的差别是收件人状态：验证与密码重置链接继续**不**投递给停用或软删除的账号（避免把可用的链接交给无法使用的账号），而 `mfa_reset_notice` 会投递——它不含链接与明文 token，且重置本就允许作用于这两类账号。到期、已消费、`auth_version` 匹配、租约与尝试次数等其余门禁对它完全一致。

## 接口

### `POST /api/admin/users/[userId]/mfa-reset`

写路径顺序与其余管理写一致：先要求 `Origin` 与 `IDENTITY_ORIGIN` **精确**一致（缺失或不一致为 `403 origin_not_allowed`，不写入），再检查 Cookie（缺失为 `401`），最后解析正文。匿名且 Origin 不符的请求得到 `403` 而非 `401`。

正文只有两个字段，均为必填字符串：

| 字段           | 规则                                                                    |
| -------------- | ----------------------------------------------------------------------- |
| `reason`       | 去空白后 1–500 字符；提交值必须已 trim，首尾带空格视为客户端错误（400）；不含控制字符或孤立代理项 |
| `verification` | 同上；记录操作者如何核验了目标身份（渠道、材料、时间由操作者自行写清）  |

控制字符（C0、DEL、C1）与孤立代理项一律 400：备注写入 `jsonb`，U+0000 会被数据库拒绝、孤立代理项无法编码，若不在这里挡住就会把客户端错误变成脱敏的 503。配对代理（emoji）与非拉丁文字正常通过。

- `Content-Type` 必须是 `application/json`；正文上限 8 KiB（声明或实际超限均为 `413`）。
- 多出任何字段（含 `userId`、`role`、`authVersion`、`mfaVerified`）都是 400：目标只来自路径，操作者只来自会话。
- 成功：`200 {"code":0,"message":"Two-step verification reset. …","data":{"userId":"<目标 uuid>"}}`。响应不回显 `reason` 或 `verification`，也不返回任何因素、摘要或 token。
- 路径 id 必须是严格小写 UUID；格式错误为 400（在 Cookie 检查之后，因此匿名调用仍然是 401）。

### 状态码

| 状态                     | 场景                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| 200                      | 重置成功                                                                                  |
| 400                      | 已认证后：路径 id 非严格 UUID、非 JSON、缺字段、空值、未 trim、超 500 字符、控制字符/孤立代理项、多余字段 |
| 401                      | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、操作者停用/软删（Origin 通过后） |
| 403 `origin_not_allowed` | `Origin` 缺失或不匹配                                                                     |
| 403 `forbidden`          | 会话不是 `full`、不是 `platform_admin`、角色已被撤销，或目标是操作者自己                  |
| 404 `not_found`          | 目标 uuid 不存在（与其他管理面同一句文案，逐字节相同）                                    |
| 413                      | 已认证后：正文超过 8 KiB                                                                  |
| 503                      | 邮件密钥或数据库不可用、审计/outbox 写入失败；响应脱敏，不含 SQL、约束名或凭据            |

所有响应（含错误）都带 `Cache-Control: no-store`。

## 事务内容

一次成功的重置在**同一事务**内完成，任一步失败则整体回滚：

1. 以 `FOR UPDATE` 按排序锁定操作者与目标两个 users 行，从锁定的行重新判定 `admin` 能力（目标行**不带** `deleted_at` 过滤）。
2. 目标与操作者是同一账号时以 403 拒绝——自恢复必须走能证明持有因素的自服务重置。
3. `users.auth_version + 1`；`status`、`role`、`email`、`deleted_at`、`email_verified_at` 不变。
4. 删除 `mfa_credentials` 与 `mfa_accounts`；后者按 `(user_id, account_id)` 级联删除 `passkey_credentials`、`mfa_challenges`、`mfa_recovery_codes`。
5. 撤销目标**全部**会话（含受限与已撤销行，只补 `revoked_at`），消费其全部 `identity_tokens`，并把排队中/投递中的 `mail_outbox` 行置为 `cancelled` 且清除密文。
6. 写一条 `identity_audit_events`，动作为 `admin_mfa_reset`。
7. 通过同一 token + outbox 管线排队一封 `mfa_reset_notice`：24 小时有效期、无链接、不含明文 token。
8. 重新核对操作者会话期限，仍然有效才提交。

重置后目标必须重新用密码登录并绑定新的因素；旧会话、旧恢复码、旧挑战、旧邮件链接全部失效，也没有任何能跳过 MFA 的会话被创建。`auth_version` 递增本身就否定了所有旧会话与旧 token，数据库会话门禁会在下一次私有访问时返回 401。

## 审计

- 每次成功重置写入一行：`actor_user_id`（操作者）、`target_user_id`（目标）、`action = 'admin_mfa_reset'`、`created_at`（数据库时间）。
- `metadata` 形状为：

```json
{
  "reason": "<操作者填写的原因>",
  "verification": "<操作者填写的核验记录>",
  "authVersion": { "before": 1, "after": 2 }
}
```

- 审计行在同一次 `BEGIN`/`COMMIT` 中写入：审计插入失败会让因素、恢复码、会话、token、outbox 与版本全部回滚（测试用注入的 CHECK 约束与注入的 outbox 触发器验证）。审计只记录这两段文本、版本号与关联，不记录 Cookie、token、种子或恢复码（NFR4）。
- 目标以后[彻底删除自己的账号](account-delete.md)，或被管理员删除满 30 天后[自动抹掉](account-cleanup.md)时，这一行留下动作、时间和操作的管理员，`metadata`（含这两段文本）清成 `{}`，`target_user_id` 清空。

## 通知

- 通知复用现有身份邮件管线，因此 `mail_outbox.token_id` 仍为 NOT NULL、worker 的 join 不变：目的为 `mfa_reset_notice` 的 token 是**惰性**的——没有任何接口接受它，明文 token 也不会写入邮件正文，泄漏一封通知不能变成权限。正因如此，worker 的收件人状态门禁（停用、软删除）对它豁免：`verify_email` 与 `reset_password` 链接仍被这两条门禁挡住，通知不会。
- 正文说明：管理员在核验身份后重置了两步验证、全部因素与恢复码已移除、所有会话已退出；要重新使用账号需密码登录并绑定新因素，而停用、尚未完成邮箱验证或已关闭的账号此时无法登录，正文要求其先联系运维恢复访问（不指示一个做不到的动作）；没有链接，只有到期时间。
- 通知与重置同事务入队，因此重置失败不会留下"已通知但没重置"或反之的状态。

## 页面

- `/admin/users` 选中账号后的标题区新增「Reset MFA」按钮，打开唯一的 `Dialog`（`src/components/ui/dialog.tsx`）：
  - 两个必填输入（原因、核验方式），`maxLength` 与域层同为 500；提交时先 trim。
  - 提交期间按钮与取消都禁用并显示 spinner；失败按 400/403/404/413/503 给出不同文案，403 明确指出不能重置自己。
  - 成功后关闭对话框、清空输入，并清掉该选择上残留的行内标注编辑状态与提示；账号状态、角色与邮箱本来就不会变化，因此列表行无需改动。
- 切换选中账号会关闭对话框并清空已输入的说明，避免把上一个账号的核验记录提交给另一个账号。

## 已知边界

- 目标为停用或软删除账号时，重置照常成功（只清认证材料），通知照常投递；同一账号排队的验证链接或密码重置链接仍会被 worker 取消，不会外发。
- 停机期间累积的 `mfa_reset_notice` 与其它身份邮件一样只有 24 小时有效期：outbox 未在到期前取出投递时，通知按既有策略标记为 `expired` 而不再补发。
- 本切片不实现账号停用、软删除、解除停用、角色变更或代理登录（Epic 5），不恢复任何方式的数据，也不触碰 ASN、Prefix、标注或发布。
- 核验材料的形式（工单号、通话记录、证件类型）与值班授权流程仍待运维确认；本切片只强制"必须填写并有审计"。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/admin-mfa-reset.test.ts` 每次创建随机 schema，覆盖：输入解析（缺失/空/未 trim/超长/多余字段/非字符串）、完整重置（真实 TOTP 绑定与恢复码、两个真实 full 会话、受限会话、未完成挑战、待发送密码重置邮件）后因素/Passkey/恢复码/挑战/会话/token/outbox 全部清除且账号六字段不变、审计形状与 `authVersion` before/after、通知可解密且不含 token 或链接、旧会话与旧恢复码失效、下次登录必须重新绑定、TOTP 与 Passkey 同时存在的账号、`disabled`/`pending`/软删除目标与无因素账号、用假 `MailSender` 跑真实 `MailOutbox` 证明通知对停用/软删账号仍被领取并投递而同一账号的密码重置链接仍被取消、自我重置 403 且零写入零通知、非管理员/受限/撤销/停用/软删/版本失效的会话、角色撤销后下一次 403、未知 id 的逐字节相同 404 与格式错误 400、Origin/非 JSON/超大正文/多余字段全部零写入、审计失败与 outbox 失败整体回滚、缺邮件密钥时 503，以及所有响应的 `no-store` 与脱敏。

## 兼容边界

- 自服务 MFA 重置（`/api/identity/mfa/reset`）的契约未改动：仍需完整会话 + 当前密码 + 一个未使用的因素。
- `identity_tokens` 只新增一个允许值；`verify_email` 与 `reset_password` 的 24 小时 / 30 分钟有效期、`#token=` 链接与消费规则不变。
- 旧 `/dashboard`、`/api/asn/*`、`/api/location/updateprefixlocation` 与 SQLite 完全未改动。
