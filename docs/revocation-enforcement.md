# 撤权在业务写入层的强制执行（FR4）

FR4 要求"停用、软删除或撤权的账号，旧会话不能继续写入"。本文档描述这一约束在两个业务写入面——用户自有 ASN（`/api/manage/asns`）与 Prefix 位置标注（`PUT /api/manage/asns/[asnId]/prefixes/[prefixId]/location`）——上的执行语义。本切片不新增接口、页面或迁移，只交付真实 PostgreSQL 强制执行套件（`tests/postgres/revocation.test.ts`）与本说明；机制本身随 CAP-1/7/9 基础交付，两个目录适配器（`PostgresUserAsns`、`PostgresPrefixes`）从一开始就运行在其内。

## 什么使旧会话失效

以下任一状态变化都会让既有 Cookie 立即失效，恢复账号状态也不能复活旧会话：

- **会话撤销**：`revoked_at` 置位（`revoke_all` 撤销该账号全部会话；`/api/identity/logout` 撤销当前会话；账号页的 `POST /api/identity/sessions/revoke` 撤销本人另一个仍有效的会话，`POST /api/identity/sessions/revoke-others` 撤销本人其他所有会话（不论 purpose），两者都保留调用者自己的会话、不递增 `auth_version`；账号页的改密码 `POST /api/identity/change-password` 同样撤销本人其他所有会话（不论 purpose），同时递增 `auth_version`，调用者自己的会话原地换成新 token 和新版本继续有效，旧 token 随即失效）。
- **停用**：`users.status = 'disabled'`。
- **软删除**：`users.deleted_at` 置位。
- **`auth_version` 递增**：`changeAccountSecurity` 的所有动作都会递增；密码修改/重置与 MFA 重置服务同样在各自事务内递增（见[密码生命周期](identity-password.md)与[TOTP 与恢复码](identity-mfa.md)）；管理员解除停用也递增它。
- **解除停用**：恢复状态不会复活任何旧会话——停用时撤销的会话是终态，解除停用既不撤销也不签发会话，用户必须重新用密码加第二因素登录。

## 生效时机

- **下一次私有访问**：两个目录面的读（`authorizedRead`）和写（`authorizedWrite`）都在同一事务内以行锁复读账号与 `auth_version`；失效后的下一次请求返回 `401`（`Cache-Control: no-store`），且不会产生任何业务行。
- **排队中的写（撤权先提交）**：在 `locked()` 用户行锁上排队的写入，在锁释放后的复读中看到新的 `auth_version`/状态，事务内复核失败，整体回滚，零业务行。
- **先获锁的写（写先提交）**：已持有用户行锁的写入先提交；等待中的撤权随后完成，此后该账号所有旧会话的读写一律 `401`。锁顺序（按用户 UUID 排序先锁 users 再锁 sessions）与两种序列化结果的完整说明见[数据库会话与授权基础](postgresql-sessions.md)，此处不重复。

## 触发面

`changeAccountSecurity`（`revoke_all` / `disable` / `soft_delete`）是 identity 端口：`revoke_all` 允许账号本人（`private_write`）或 `platform_admin` 对他人执行——管理员对他人执行会撤销该用户全部会话并写入审计；`disable` 与 `soft_delete` 仅 `platform_admin` 可执行。非管理员对他人触发一律被拒绝且零状态变化。该端口已实现并按上一节语义验证。生产 HTTP 触发面是 `disable`：`POST /api/admin/users/[userId]/disable`（Story 5.1，FR20/FR32）由 `platform_admin` 的 `full` 会话触发，拒绝停用自己，并在同一事务里写审计行（见[管理员停用账号与立即下架](admin-disable.md)）；恢复走的是它的镜像 `POST /api/admin/users/[userId]/enable`（Story 5.2）：`enableAccount` 不是第四个 `SecurityAction`，它只把状态写回 `active`（未验证邮箱回 `pending`）、递增 `auth_version` 并写一条 `enable` 审计，**不撤销也不签发会话**，所以恢复状态不会让任何旧 Cookie 复活，登录仍需密码加第二因素。`soft_delete` 的管理触发面是 `POST /api/admin/users/[userId]/delete`（Story 5.3，FR33）：它在一次事务里写 `deleted_at`、递增 `auth_version`、撤销目标全部会话并写一条 `soft_delete` 审计，拒绝删除自己，所以撤权语义与 `disable` 相同（下一次私有读写即 `401`），只是账号从此不可登录、两条公开路径都 `404`，且恢复不在当前范围。单条记录的软删除（`POST /api/admin/users/[userId]/asns/[asnId]/delete`）不动账号与会话，它只让那条记录不再提供服务（见同一篇文档的[软删除用户与 ASN](admin-disable.md#软删除用户与-asn)）。单条记录的独立下架与解除（`POST /api/admin/users/[userId]/asns/[asnId]/block` 与 `…/unblock`）同样不动账号与会话：它只翻转 `user_asns.moderation_block` 并递增该记录的 `revision`，因此既不签发也不撤销任何 Cookie，作用范围是那一条记录的两条公开地址（并让在途生成变成 `stale`），见[单条记录的独立下架与解除](admin-disable.md#单条记录的独立下架与解除)。`revoke_all` 仍无管理 HTTP 端点（所有者的"全端登出"未被任何验收要求），保持为内部端口，不新增路由。今天生产可用的撤权触发还有 `POST /api/identity/logout`（撤销当前会话），以及账号页 Sessions 卡的两个所有者接口：`POST /api/identity/sessions/revoke`（撤销本人另一个仍有效的会话）与 `POST /api/identity/sessions/revoke-others`（撤销本人其他所有会话，不论 purpose；保留调用者自己的会话，不递增 `auth_version`），见[数据库会话与授权基础](postgresql-sessions.md#会话列表与登出其他会话)；账号页 Password 行的所有者接口 `POST /api/identity/change-password`（改密码：同一事务里递增 `auth_version`、撤销本人其他所有会话（不论 purpose），调用者自己的会话原地换成新 token 继续有效，见[密码生命周期](identity-password.md)与[改密码时保留当前会话](postgresql-sessions.md#改密码时保留当前会话)）；密码与 MFA 生命周期服务在各自事务内递增 `auth_version` 并撤销相关会话。

## 与生成任务的租约回收无关

生成任务被另一个 worker 重新领取（租约到期后的 reclaim）**不会**放宽撤权：完成事务在锁内复读请求者与记录所有者的 `auth_version`、账号状态、记录软删与 `moderation_block`，以及记录的 `revision`，任一项与入队时不同就整体回滚，`attempts` 只决定“谁可以提交”。因此在撤权之前入队的任务，即使被第三个 worker 接管，提交时仍然只会 `stale` 失败，不写版本、不动指针；被回收的任务之所以只发布一次，也是同一个 fence。详见[点击生成与 60 秒期限](feed-generation.md#worker)。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/revocation.test.ts` 每次创建随机 schema，播种普通用户与 `platform_admin`（均经 `issueSession` → `rotateSession("full")` 产生完整会话），把两个目录适配器驱动到 HTTP handler 层，并覆盖：

- 管理员 `disable` / `soft_delete` 后，两个面的下一次读与写均 `401` + `no-store` 且零业务写入（ASN 对照写入前后行数，Prefix 对照写入前后的 `country_code`）。
- 所有者 `revoke_all` 同时杀死两个并发完整会话（含触发会话本身），之后读写全部 `401`。
- 两个序列化方向都同时在两个适配器上复现：撤权先提交时，排队写入在事务内复核失败并回滚（ASN 0 行，Prefix 的 `country_code` 不变）；写先提交时（`user_asns` 行 `FOR UPDATE` 阻塞 `lockOwnAsn` 的 `FOR UPDATE`、未提交冲突唯一键阻塞 ASN 插入），写入提交（ASN 201，Prefix 标注 200），撤权随后完成，之后旧会话全部 `401`。顺序协调只使用 PostgreSQL 锁队列（`pg_locks`），不使用事务内回调屏障。
- `auth_version` 递增杀死 Cookie 后，经密码 + MFA 重新签发的 `full` 会话在两个适配器上正常写入（ASN 201，Prefix 标注 200），旧 Cookie 保持失效。
- 非 `platform_admin` 会话调用 `disable` / `soft_delete`（无论目标是自己还是他人）被拒绝，`auth_version`、会话与审计均无变化。
- Story 5.3 的账号软删除接口把 `soft_delete` 送上面向管理员的生产路径：删除后旧会话在下一次私有读写返回 `401` 且零业务写入，两条公开路径同时 `404`，数据的保留由 `tests/postgres/admin-delete.test.ts` 逐项断言；保留 30 天，之后[全部抹掉](account-cleanup.md)。
