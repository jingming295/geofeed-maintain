# 用户自有 ASN 的添加与列表

本切片交付 `/manage/asns` 页面和 `/api/manage/asns` 接口：已通过强制两步验证的账号可以添加自己的 ASN 并查看自己的列表。旧 `/dashboard`、`/api/asn/*` 与 SQLite 栈已于 2026-11-21 下线（404）。

## 前置条件

- 已按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；本切片不新增迁移，`user_asns` 的唯一约束、范围 CHECK、`public_id` 与软删除字段沿用既有 schema。
- 运行时需要 `PG_DATABASE_URL` 与 `IDENTITY_ORIGIN`，与[数据库会话](postgresql-sessions.md)相同。
- 请求必须携带 `full` 会话 Cookie `geofeed_pg_session`。`email_pending`、`password_verified`、已撤销、`auth_version` 变更、停用或软删账号都无法读写。

## 接口

### `GET /api/manage/asns`

- 不要求 `Origin`；Cookie 是唯一身份来源。
- 只返回当前会话账号自己的、未软删除的记录，按 ASN 升序、同号按记录 ID 升序，因此顺序稳定。
- 成功：`200 {"code":0,"message":"Your ASNs","data":{"asns":[{"id","asNumber","publicId","revision","status"}]}}`。
- 不返回他人记录，也不返回 `public_id` 以外的任何归属信息。

### `POST /api/manage/asns`

- 必须与配置的 `IDENTITY_ORIGIN` **精确**一致，缺失或不一致返回 `403`，且不写入。
- `Content-Type` 必须是 `application/json`；请求体上限 8 KiB（声明或实际超限均为 `413`）。
- 请求体只接受一个字段：`asNumber`，JSON 整数，范围 `1..4294967295`。浮点数、字符串（包括 `"64500"`）、布尔、`null`、数组、对象、缺失字段以及任何多余字段（如 `userId`、`ownerId`、`deletedAt`）都返回 `400`，写入前失败。
- 成功：`201 {"code":0,"message":"ASN added.","data":{"asn":{"id","asNumber","publicId","revision","status"}}}`，记录归属当前会话账号。
- 同一账号已存在该 ASN 时返回 `409 conflict`：不新增第二行、不改变原行。若那行**已被软删除**，状态码与 `code` 完全相同，只有文案不同——回复会说明该记录已被删除且可恢复（`This ASN was deleted for your account. It cannot be added again, and the deleted record was kept — an administrator can recover it.`），因为唯一键同样覆盖软删除行，重新添加永远不会新建第二条记录。响应仍不包含记录 ID、`publicId`、删除时间或状态，所以这个差异只对“本账号自己的记录”成立，不构成他人归属的预言。
- 另一账号拥有同号 ASN 不影响本账号：双方各自成功，`id`/`publicId` 不同，修订互不影响。

### `POST /api/manage/asns/[asnId]/delete`

owner 的**硬删除**：记录与它的全部从属数据在同一事务里消失，不可恢复，不留宽限期，也不写 `deleted_at`。

- 顺序固定为 `Origin` → Cookie → 正文 → 路径：`Origin` 必须与 `IDENTITY_ORIGIN` 精确一致（缺失或不匹配为 `403 origin_not_allowed`，先于 Cookie 与正文）；缺少 Cookie 为 `401`；正文必须是空对象 `{}`（`Content-Type: application/json`，上限 8 KiB，非 JSON/多余字段/非对象为 `400`，超限为 `413`）；`asnId` 必须是合法记录 id（否则 `400`）。
- 归属只来自会话：记录按 `(会话账号, id)` 解析并 `FOR UPDATE` 锁定。未知、他人、已软删、已删除的 id 都是**同一个** `404`，零写入、零审计。
- 被管理员 `moderation_block` 的记录返回 `409 conflict`，文案要求先由管理员解除下架；同样零写入、零审计。
- 成功：`200 {"code":0,"message":"ASN deleted.","data":{"asnId","asNumber"}}`。同一事务内删除 `prefixes`、`legacy_feed_aliases`、指向该记录/其前缀/其版本的 `legacy_id_map` 行，再删父行，由 `ON DELETE CASCADE` 带走 `feed_versions`、`feed_jobs`、`feed_pointers` 与 `prefix_sync_candidates`；`cities`、`zipcodes` 与共享字典不属于该记录，保留不动。
- **退役标记**：删除后该 AS 号若已无任何 `user_asns` 行（含软删行），同一事务写一条 `retired_as_numbers`（号级、永久、不重复计时）。旧数字地址先看这条标记并固定 `404`，绝不回退到迁移前的旧文件；删除后重新添加同号只得到新记录与新 `public_id`（`201`），旧数字地址仍是 `404`。另一账号仍管理同号时**不写**标记；没有别名的号其数字地址本来就是 `404`（2026-11-21 起不再提供旧文件）。写下标记的账号以后整个抹掉时（用户[自己删除](account-delete.md)，或被管理员删除满 30 天后[自动清理](account-cleanup.md)），标记一起抹掉，旧数字地址照样是 `404`。
- **审计**：每次成功删除恰好一条 `identity_audit_events`，`action = hard_delete_asn`，`metadata = {asnId, asNumber}`，随删除事务提交；记录消失后审计仍可读。owner 路径通过显式 `audit` scope 写审计，管理员写的默认 `admin_write` 行为不变。
- **文件**：删除请求不 `unlink` 任何文件。版本行消失后目录成为无主目录，由 `npm run feed:gc` 在无活跃备份时按 `FEED_GC_GRACE_SECONDS` 回收。
- **发布竞争**：允许在生成任务进行中删除。完成事务与删除事务锁同一记录行——删除先提交则 worker 查不到父行返回 `lost`，不写版本与指针；发布先提交则本次删除把版本、指针与任务一并移除。

### 状态码

| 状态                     | 场景                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| 200                      | 列表成功；删除成功                                                                               |
| 201                      | 添加成功                                                                                         |
| 400                      | 已认证后：非 JSON、字段非法或越界、多余字段、正文无法解析、路径 id 非法                          |
| 401                      | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、账号停用/软删                           |
| 403 `origin_not_allowed` | `Origin` 缺失或不匹配（与权限 403 用不同 `code` 区分）                                           |
| 403 `forbidden`          | 会话目的不足以进行私有读写                                                                       |
| 404                      | 删除：未知、他人、已软删或已删除的记录（同一个响应体）                                           |
| 409                      | 添加：本账号已有该 ASN（活跃行与软删除行文案不同，`code` 相同）；删除：记录被 `moderation_block` |
| 413                      | 已认证后：请求体超过 8 KiB                                                                       |
| 503                      | 配置缺失、数据库不可用等基础设施故障；响应脱敏，不含 SQL 或凭据                                  |

本接口自身返回的所有响应都带 `Cache-Control: no-store`，包括错误响应。写路径按顺序校验：先要求 `Origin` 精确一致（缺失或不一致为 `403 origin_not_allowed`，不写入），再检查 Cookie（缺失为 `401`），最后解析正文——因此匿名且 Origin 不符的写请求得到 `403` 而非 `401`。列表读取不要求 `Origin`，缺少 Cookie 时先返回 `401`；Cookie 存在但其有效性在授权事务内判定，因此无效 Cookie 配合非法正文会先得到 `400`，且不泄露任何归属信息。

## 归属与授权规则

- 归属（owner）只来自会话 token：写入经 `authorizedWrite`、读取经 `authorizedRead`，两者都从数据库重新读取账号与会话，并在提交前复核状态、`auth_version` 与数据库时间。请求体中不存在任何可用于指定其他账号的字段。
- 写入使用 `ON CONFLICT (user_id, as_number) DO NOTHING RETURNING`：唯一键包含软删除行，因此冲突时既没有新行，也没有被恢复的行。
- 冲突响应不包含记录 ID、`publicId`、状态或删除时间，攻击者无法用它判断他人是否拥有某个 ASN；“已被删除”的文案只描述调用者**自己**账号下的那行，因此不跨账号泄露任何归属。
- 硬删除同样只按 `(会话账号, id)` 解析记录，不接受任何客户端指定的归属；未知、他人与已删除的 id 字节一致。
- 本文件对应的切片不提供修改、恢复、Prefix 管理、发布或管理员代改；这些属于其他 Story。软删除由管理员在 [管理员用户目录](admin-resources.md) 执行，恢复软删记录不在当前范围。

## 软删除与硬删除的分工

| 维度         | 管理员软删除（`/admin/users`）                     | owner 硬删除（本页）                                       |
| ------------ | -------------------------------------------------- | ---------------------------------------------------------- |
| 入口         | 管理员操作，`POST …/asns/[asnId]/delete`           | 记录所有者在 `/manage/asns` 确认后调用                     |
| 数据         | 只把 `deleted_at` 置位，资料全都留到整个账号被抹掉 | 记录与全部从属行在同一事务内物理删除，无恢复               |
| 公开地址     | 立即下架；数字地址按“是否还有可用负责人”判定       | 立即下架；该号无任何记录时写永久退役标记，数字地址固定 404 |
| 同号再添加   | 被唯一键挡住：`409`，且提示记录可恢复              | 允许：`201`，新 `id` 与新 `publicId`                       |
| 审计动作     | `soft_delete_asn`                                  | `hard_delete_asn`                                          |
| 管理员可逆性 | 可解除/恢复                                        | 不可逆                                                     |

整个账号被抹掉是第三条路：用户在账号页自己彻底删除（票 10，见 [account-delete.md](account-delete.md)），或被管理员删除满 30 天后自动清理（票 11，见 [account-cleanup.md](account-cleanup.md)）。两种都不看记录的状态，被下架的和被管理员软删除的记录也一起物理删除，不写退役标记。

## 页面

`/manage/asns` 由服务端 `requirePageIdentity("private_read")` 门禁，未通过时重定向到 `/identity/login`。页面判断只是入口检查，实际读写仍由上面的接口在授权事务内复核。列表由服务端随页面带来，读取失败时才由页面调用接口拉取；页面提交新 ASN，显示进行中状态、重复提示与校验反馈。

每一行有 **Delete** 操作：点击后弹出确认对话框，写明记录、前缀、历史版本与公开链接的字节会一并消失、不可撤销；本记录的公开链接立即 404，该号在已无其他记录时数字地址固定 404，同号以后仍可重新添加。确认后成功即从本地列表移除并发起 `router.refresh()`，无需手动刷新；失败则保留该行并显示服务端返回的文案（被下架时为“需管理员先解除下架”）。取消与 `Esc` 在请求进行中不会关闭对话框，非忙时关闭不产生任何请求。按钮是原生 `button`，可键盘到达，对话框沿用 `/admin/users` 的危险操作确认范式。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/user-asns.test.ts` 每次创建随机 schema，直接播种账号与完整会话，覆盖上下界、浮点/字符串/布尔/缺失/多余字段、重复添加（活跃行与软删除行都是 `409 conflict`，后者文案说明记录可恢复且不新增、不恢复任何行）、双账号同号互不影响、跨账号列表隔离、受限/撤销/版本变化的会话、Origin 缺失或不匹配、超大与错误类型正文、503 脱敏，以及所有响应的 `no-store`。已在真实 PostgreSQL 17.11 上通过。

`tests/postgres/user-asn-delete.test.ts` 覆盖硬删除的整张矩阵：含前缀/版本/指针/任务/同步候选/旧号别名/`legacy_id_map` 记录的完整行被逐表清空；审计恰好一条且记录消失后仍可读；真实旧文件存在时数字地址仍返回冻结 404；未知/他人/重复删除同一 404 且零审计；`moderation_block` 为 409 且零写入；Origin→Cookie→正文→路径的顺序与 400/401/403/413；发布中途删除让 `complete` 返回 `lost` 且不产生版本与指针；记录的 `publish_feed`/`restore_feed` 审计在硬删除后仍可读、仍带原 `asnId` 与 `versionId`；另一账号同号时不下架、不写标记；同号重加得到新 `id`/`publicId`；`feed:gc` 在宽限期后、且无活跃备份时清除无主目录；重跑导入跳过退役号并让 cutover 检查无阻断差异。管理员软删除用例（`admin-delete`）保持通过。

## 兼容边界

- 旧 `/dashboard`、`/api/asn/*`、`/geofeed/<asnumber>/geofeed.csv` 与 SQLite 完全未改动，不读取 PostgreSQL 的 `user_asns`。
- `f_` 公开 ID 的匿名读取已由 [公开 Feed](public-feed.md) 提供；本切片只在管理列表中回显 `publicId`，发布与版本管理仍属后续 Story。
