# 管理员停用与解除停用账号（立即下架与原版恢复）

本切片交付 Story 5.1 与 5.2（FR20/FR32）：`platform_admin` 可以在 `/admin/users` 上停用某个账号，也可以在之后把停用的账号恢复。停用在**下一次请求**就生效——该账号全部公开链接（新的 `f_` 链接与旧的数字 ASN 地址）都不可读，旧会话在私有面一律 `401`，生成点击不再产生任务行；解除停用同样在下一次请求生效——公开链接恢复提供**停用前**那一版，不重新生成。两个动作都只改账号状态：公开指针、每一个版本行、每一个版本文件与每一条标注在停用与解除停用中都不被触碰，从未发布过的记录仍然 `404`。同一套门禁也支撑 Story 5.3 的软删除——删除整账号或单条 ASN 记录只写 `deleted_at`，见本文的[软删除用户与 ASN](#软删除用户与-asn)；删除的账号**保留 30 天，然后[全部抹掉](account-cleanup.md)，不能恢复**。Story 5.4 又把独立的 `user_asns.moderation_block` 接上管理面（[单条记录的独立下架与解除](#单条记录的独立下架与解除)），并证明迟到的生成结果、旧别名与静态路径都绕不过这些下架。

## 前置条件

- 按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；本切片不新增迁移，`users.status`（`CHECK ('pending','active','disabled')`）、`users.auth_version`、`sessions` 与 `identity_audit_events`（`action` 只要求非空）都已存在（`npm run pg:generate` 应无变化）。
- 管理员账号须已由 [首个平台管理员初始化](bootstrap-admin.md) 创建，或由后续账号管理切片提升为 `platform_admin`；会话必须是 `full`（密码 + 第二因素）。
- 需要 `PG_DATABASE_URL` 与 `IDENTITY_ORIGIN`。停用与解除停用都**不发送邮件**，因此不要求 `IDENTITY_MAIL_*`。
- 旧数字地址的读取根部仍是 `DATA_DIR/geofeed`（见 [公开 Feed](public-feed.md#存储布局)），两个动作都不移动、不删除该目录。

## 接口

### `POST /api/admin/users/[userId]/disable`

- 写路径顺序与其它管理写一致：先要求 `Origin` 与配置的 `IDENTITY_ORIGIN` **精确**一致（缺失或不一致为 `403 origin_not_allowed`），再检查 Cookie（缺失为 `401`），最后读取正文。匿名且 Origin 不符的写请求得到 `403` 而非 `401`。
- `Content-Type` 必须是 `application/json`；正文上限 8 KiB（声明或实际超限均为 `413`）。
- 正文必须是**空对象** `{}`：目标只来自路径，操作者只来自会话，没有任何第二个来源可以与被停用的账号不一致，跨站表单也没有可夹带的值。任何字段、数组或 `null` 都是 `400`。
- 目标 id 必须是严格小写 UUID（否则 `400`）；未知 uuid 与已软删除的目标都是 `404 not_found`，响应逐字节相同（与目录、资源、代改、MFA 重置共用同一句文案）。
- 成功：`200 {"code":0,"message":"Account disabled and audited. …","data":{"userId","status":"disabled","authVersion","revokedSessions"}}`；`authVersion` 是停用后的新版本，`revokedSessions` 是同一事务撤销的活动会话数。响应不含密码、因素、恢复码、令牌或会话内容。

### `POST /api/admin/users/[userId]/enable`

- 解除停用是停用的镜像，写路径顺序完全相同：`Origin` 精确 → Cookie → 正文；`Content-Type` 必须是 `application/json`；正文上限 8 KiB；正文必须是**空对象** `{}`。
- 正文同样不携带任何值：恢复成什么状态由**存储的行**决定（已验邮箱 → `active`，从未验证邮箱 → `pending`），客户端不能选择。带 `{"status":"active"}` 之类字段的正文是 `400`，且在写入之前被拒绝。
- 目标 id 必须是严格小写 UUID（否则 `400`）；未知 uuid 与已软删除的目标都是 `404 not_found`，响应逐字节相同。软删除的账号不能恢复，这里也不会顺手复活它。
- 目标当前不是 `disabled` 时是 `400 invalid_request`：`WHERE … AND status = 'disabled'` 是带状态的守卫更新，所以“已经启用”或“仍待验证”都是**拒绝**而不是静默成功，也不会写第二条审计。
- 成功：`200 {"code":0,"message":"Account re-enabled and audited. …","data":{"userId","status","authVersion"}}`。`status` 是写入后的状态（`active` 或 `pending`），`authVersion` 是恢复后的新版本；响应**不含** `revokedSessions`，因为解除停用既不撤销也不签发任何会话。
- 与停用不同，这里没有额外的“不能操作自己”规则：被停用的账号没有可用会话，`admin` 能力是在锁定后重读 `users` 行时判定的，所以一个停用的管理员自己调用只会得到 `401`。

### 状态码

| 状态                     | 场景                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| 200                      | 停用或解除停用成功                                                                                   |
| 400                      | 已认证后：路径 id 不是严格小写 UUID、非 JSON、正文不是空对象；`enable` 另加“目标当前不是 `disabled`” |
| 401                      | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、管理员停用/软删                             |
| 403 `origin_not_allowed` | `Origin` 缺失或不匹配（与权限 403 用不同 `code` 区分）                                               |
| 403 `forbidden`          | 会话不是 `full`、不是 `platform_admin`、角色已被撤销；`disable` 另加“目标是操作者自己的账号”         |
| 404 `not_found`          | 未知或已软删除的目标账号                                                                             |
| 413                      | 已认证后：正文超过 8 KiB                                                                             |
| 503                      | 配置缺失、数据库不可用、审计写入失败；响应脱敏，不含 SQL 或凭据                                      |

所有响应（含错误）都带 `Cache-Control: no-store`。

## 授权与自停用

- 停用不是绕过授权检查的特殊路径：`PostgresAdmin.disable` 先在与其它管理写相同的 `authorizedRead(…, { administrative: true })` 中按 id 解析目标，因此未知 id 是 `404` 而不是身份层的 `401`，非管理员在目标被查找之前就被拒绝。
- 真正的写入是身份存储里**唯一**的账号安全变更 `changeAccountSecurity`（`disable`）。`disableAccount` 是它的管理员外壳，只多加两条规则并先于写入执行：调用者必须持有 `admin`（`full` 会话 + `platform_admin`，每次从 `users` 行重读），并且**不能停用自己的账号**——自我停用会把最后一个管理员锁在门外，直到另一位管理员把他恢复。
- `PostgresAdmin.enable` 与 `enableAccount` 遵循同一顺序（先在管理权限下解析目标，再在存储自己的事务里重新判定 `admin`），但恢复不是第四个 `SecurityAction`：它不撤销会话，也没有 “不能操作自己” 的规则，因为停用的账号根本进不来。
- 角色被改回 `user` 之后的下一次调用立即 `403`，不需要等会话过期；角色恢复后同一会话又能调用。

## 停用：一次事务写入什么

同一条事务里，要么全部提交，要么全部不提交：

1. `users.auth_version = auth_version + 1`、`users.updated_at = clock_timestamp()`、`users.status = 'disabled'`（`deleted_at` 不变）；
2. `sessions.revoked_at = clock_timestamp()` 覆盖该账号所有未撤销会话（只标记，不删行）；
3. 一条 `identity_audit_events`：`actor_user_id` 为操作者、`target_user_id` 为目标、`action = 'disable'`、`created_at` 由数据库填充，`metadata` 为空。

审计写入失败会让整笔事务回滚：账号仍是 `active`、版本未变、会话仍有效。业务行只改这三处，`user_asns`、`prefixes`、`feed_versions`、`feed_pointers` 不被触碰。

## 解除停用：一次事务只恢复状态

同一条事务里，要么全部提交，要么全部不提交：

1. `users.status = CASE WHEN email_verified_at IS NULL THEN 'pending' ELSE 'active' END`；
2. `users.auth_version = auth_version + 1`、`users.updated_at = clock_timestamp()`；
3. 一条 `identity_audit_events`：`actor_user_id` 为操作者、`target_user_id` 为目标、`action = 'enable'`、`created_at` 由数据库填充，`metadata` 为空。

这条 `UPDATE` 自带状态检查（`WHERE id = $1 AND status = 'disabled' AND deleted_at IS NULL`）：没有行就是 `400`，因此并发或重复点击不会写出第二条审计，也不会把已启用的账号“再启用”一次。它**不**撤销会话（停用已经撤销了全部，它们不会复活）、**不**签发会话、**不**动 `deleted_at`、`role`、`email`、`email_verified_at` 或任何 MFA 材料，也不碰 `user_asns`、`prefixes`、`feed_versions`、`feed_pointers` 与版本文件。

`pending` 仍然是 `pending`：停用前还没验证邮箱的账号，解除停用后回到 `pending` 而不是 `active`——行政操作不能替代邮箱验证。注册早过 30 天的，一小时之内就会被[自动抹掉](account-cleanup.md)，除非本人先重新要一封验证邮件，或用找回密码改好新密码（改好也算验证过邮箱）。

## 恢复的是什么

- **公开内容就是停用前那一版。** 公开读取每次请求都按 `users.status`（与账号/记录的软删、`moderation_block`）重新判定，所以在恢复后的下一次请求，`f_` 链接与旧数字 ASN 地址都返回停用前的字节；指针与版本行从未移动过，因此不需要重新生成，也不会产生新任务或新版本。
- **停用期间改过的标注不会进入公开内容。** 解除停用不生成、不重写、不按当前标注重新推导——否则“内容与停用前一致”在标注一改就失效。
- **从未发布过的记录仍然不可读。** 两个地址都还是 `404`（`f_` 是共用的 404 体，旧地址是旧读取器的固定文案），也没有任何任务或版本被补建。
- **不签发会话。** 登录仍需密码 + 第二因素；停用时的旧 Cookie 不会复活（会话已撤销，`auth_version` 又变了一次）。完整说明见 [撤权在业务写入层的强制执行](revocation-enforcement.md)。

## 立即下架：两条公开路径同一个答案

### `f_` 公开链接

公开读取的每次请求都在一次 SQL 中重新判定（见 [公开 Feed](public-feed.md#可见性门禁)）。`users.status = 'active'` 是其中的一项，所以停用之后的下一次请求就是 `404`，响应体与未知 ID 逐字节相同；解除停用之后的下一次请求就恢复该版本的字节。`no-cache, must-revalidate` 保证缓存不会掩盖下架或恢复。

### 旧数字 ASN 地址

> **2026-11-21 更新：旧文件不再提供。** 旧 SQLite 栈下线时去掉了数字地址的磁盘回退：`/geofeed/<AS 号>/geofeed.csv` 只在该号有迁移别名、别名指向的记录可见时返回那条记录当前版本的字节（缓存头不变）；其余情况——没有别名（不论 PostgreSQL 是否认识这个号、磁盘上是否还有文件）、被下架、退役——一律是旧读取器的固定 `404`，门禁无法判定或版本文件不符仍是脱敏 `503`，非数字段值仍是旧 `400`。读取器不再导入任何文件系统模块，也不再读 `DATA_DIR/geofeed`（该目录留在磁盘上，只给迁移工具与切流门禁）。本文中“没有别名时按是否还有活跃负责人提供旧文件”“PostgreSQL 不认识的号保持旧行为”等描述，以及测试小节里对应的 `200`，都是这之前的行为；测试已改为断言 `404`，需要 `200` 的用例改用迁移别名。

`/geofeed/<asnumber>/geofeed.csv` 仍由旧读取器服务那个 SQLite 时代的文件，但它不再能绕过下架：

- 数字地址先被换算成 AS 号（`0`、超出 `1..4294967295` 的值与任何非数字段值都不可能是数据库里的记录，因此不查询数据库）；前导零按同一个 AS 号处理（`064500` 与 `64500` 相同），否则多写一个 `0` 就能绕开已下架文件的目录。
- **这个号有迁移别名时（Story 6.3，FR22）**，地址解析到别名指向的那条记录，读的是它的当前指针：记录软删、账号停用/软删或被 `moderation_block` 时返回旧读取器自己的 `404 {"message":"CSV file not found, please build the geofeed first"}`，**不读文件**；记录可用时返回它指针所指版本的字节。同号记录属于其他账号也不影响结果——别名是每个号一条、由迁移写入、之后不再改变。
- **没有别名时**，只要 PostgreSQL 里存在这个 AS 号的记录，就要求其中至少有一条记录的负责人是 `active` 且未软删、记录本身未软删且未 `moderation_block`（与公开链接共用的 `recordAuthority` 谓词）。不满足时返回同一个旧读取器的固定 `404`——与“文件不存在”完全相同的回答，因此这个地址不能用来探测账号状态。
- 第一条规则只看别名，第二条只看“是否还有可用负责人”，都不看是否发布过：一个从未发布、但账号已停用的号同样不可读；恢复账号后，有别名时提供记录指针的那一版，没有别名时只要还有文件就继续提供旧文件。
- PostgreSQL **完全不认识**的号（迁移前的历史号）行为不变：有文件就是 `200` 与旧缓存头，没有文件就是旧 `404`。解除停用不会让某个号变成“被管理”。
- 判定是一次数据库读取。数据库不可用或配置缺失时旧地址 **fail closed**：`503 {"message":"An error occurred while retrieving the CSV file."}`，不提供可能属于已停用账号的文件；别名版本的字节缺失或长度不符同样是这个 `503`。日志只记录错误类/码。

## 私有面与生成

- 停用后该账号的每一次私有读写都是 `401`：`auth_version` 变了、会话被撤销、`users.status` 不是 `active`，身份层在业务回调运行之前就拒绝，所以不会有任何业务行被写入。
- 生成点击在入队时就失败：会话已失效的请求得到 `401`，不创建任务行；即使记录本身被单独下架，入队也会按与公开读取相同的授权谓词回答 `404`。停用期间不会产生新版本。
- 解除停用不恢复旧会话，也不缩短重新登录的步骤：需要新的密码登录 + 第二因素才能再次写入。停用期间没有产生新版本，公开链接在恢复后立刻提供停用前那一版。

## 保留什么

停用**不删除、不移动、不清空**任何东西：

- `feed_pointers` 指向的版本不变，`feed_versions` 的每一行都在（成功版、`deleting` 标记都保留），版本文件仍在 `FEED_STORAGE_DIR`；
- Prefix、位置标注与记录的 `revision` 都不变；
- `DATA_DIR/geofeed/<asn>/geofeed.csv` 原样留在磁盘上（只是不再对外提供）。

解除停用同样只写 `users` 的一行与一条审计，所以公开内容仍是停用前的那一版。删除用户或 ASN 是另一条路径（软删除，见下一节），不能恢复。

## 软删除用户与 ASN

Story 5.3（FR33）给管理面加了两个删除入口，两者都是**软删除**：请求只写 `deleted_at`（账号删除还递增 `auth_version` 并撤销会话），一行数据、一个版本、一个文件、一条标注都不删。**删除的账号保留 30 天，然后连同里面的一切由发布 worker [全部抹掉](account-cleanup.md)**（票 11，所有者 2026-12-21 的决定）；单独删除的一条 ASN 记录留到它的账号被抹掉时才一起消失。门禁不需要新增——`f_` 公开链接、旧数字 ASN 地址、入队、完成提交、历史恢复与 prefix 同步都已经读 `users.deleted_at` / `user_asns.deleted_at`（`recordAuthority`），所以删除在下一次请求就生效。

用户在账号页[彻底删除自己的账号](account-delete.md)（票 10）是另一条路：当场就抹掉，不等 30 天。被停用或软删除的账号登录不了，所以走不到那条路；停用的账号资料一直留着，软删除的等 30 天到期。

### `POST /api/admin/users/[userId]/delete`

- 顺序与停用相同：`Origin` 精确 → Cookie → 空对象正文（`Content-Type: application/json`，上限 8 KiB）。
- 未知 uuid 与已软删除的账号都是同一个 `404 not_found`（重复删除不写第二条审计、不改写任何行）；非管理员、受限会话、已撤销角色与**删除自己**都是 `403`；正文不是 `{}` 是 `400`，超限 `413`。
- 成功：`200 {"code":0,"message":"Account deleted. …","data":{"userId","authVersion"}}`。`message` 与页面上的结果是同一句：公开链接和旧数字网址已经打不开，30 天后账号和里面的一切全部抹掉，不能恢复。
- 同一事务只写：`users.deleted_at = clock_timestamp()`、`auth_version = auth_version + 1`（`updated_at` 同事务）、撤销全部未撤销会话、一条 `action='soft_delete'` 审计（`metadata` 为空）。`status`、`role`、`email`、`email_verified_at` 与 MFA 材料都不变，这个请求里也没有任何物理删除或级联。

### `POST /api/admin/users/[userId]/asns/[asnId]/delete`

- 同一顺序，路径多一个记录 id；成功：`200 {"code":0,"message":"ASN record deleted (soft delete) and audited. …","data":{"userId","asnId","deletedAt"}}`。
- 记录按 `(user_id = 目标, id = 记录)` 解析并带 `deleted_at IS NULL` 守卫：未知、他人与已删除记录都是同一个 `404`，一个管理员无法通过另一个账号的作用域删除别人的记录，重复删除也不写第二条审计。
- 同一事务只写该行的 `deleted_at`（与 `updated_at`），并写一条 `action='soft_delete_asn'`、`metadata = {"asnId"}` 的审计。`public_id`、`revision`、`status`、它下面的 Prefix、版本行、指针、版本文件与标注全部保留。

### 生效范围与保留内容

- **账号删除**：该账号的 `f_` 链接在下一次请求就是 `404`（共用 404 体）；别名指向它的记录的旧数字地址同样立刻 `404`（不读文件），别的账号有没有同号记录都一样。旧会话私有面一律 `401`，账号从目录消失。指针、版本行、版本文件与标注在这 30 天里不变；`user_asns` 的行不做级联删除。
- **单条记录删除**：该记录的 `f_` 链接变为 `404`；旧数字地址在该号有迁移别名且别名指向这条记录时同样 `404`，否则在该号仍有活跃负责人（例如另一个账号的同号记录）时继续可读，没有时才 `404`。**同一 AS 号在另一个账号下的记录继续正常服务**，目标账号的其他记录也不受影响。该记录从所有者自己的列表消失，在管理视图里仍返回并带 `deletedAt` 标记，其 Prefix 保留在库里但不再是可编辑资源（代改与所有者路径一样回答 `404`）。
- **重新添加同号 ASN**：唯一键覆盖软删除行，所以是一次 `409 conflict`，文案说明该记录已被删除且可恢复；不会出现第二行，也不会静默恢复。
- **不能恢复**：网页和接口都没有恢复入口（`enable` 对已软删除账号仍是 `404`）。账号删错了，30 天之内可以[在数据库里人工救回来](account-cleanup.md#删错了怎么救回来)。

## 单条记录的独立下架与解除

Story 5.4（FR20）给 `user_asns.moderation_block` 接上了管理面。它是**独立于停用与删除**的第三个开关：只作用于一条记录，账号、会话、同一 AS 号在其他账号下的记录都不受影响。两个方向都不需要新门禁——公开读取、入队、完成提交、历史恢复与 Prefix 同步从 Epic 3/4 起就都读这一个谓词（`recordAuthority`）。

### `POST /api/admin/users/[userId]/asns/[asnId]/block` 与 `…/unblock`

- 顺序与记录删除相同：`Origin` 精确 → Cookie → 空对象正文（`Content-Type: application/json`，上限 8 KiB）。目标与记录都只来自路径，状态只来自动词，跨站表单没有可夹带的值。
- 成功：`200 {"code":0,"message":"ASN record blocked and audited. …","data":{"userId","asnId","blocked","revision"}}`，unblock 的 `message` 与 `blocked:false` 对应。
- 同一事务只写三样：`user_asns.moderation_block`、`revision = revision + 1` 与 `updated_at`。公开指针、每一个版本行、每一个版本文件、Prefix 与标注全部保留；不生成 CSV、不写版本行、不移动指针。
- 更新带状态守卫（`deleted_at IS NULL AND moderation_block IS DISTINCT FROM $blocked`）：未知记录、他人记录、已软删除记录与**已经处于该状态**的记录都是同一个 `400 invalid_request`，不写行、不写审计。因此“重复点击”是客户端错误，而不是悄悄成功；记录级的 `404` 不存在，`404` 只表示未知或已软删除的**目标账号**。
- 非管理员、受限会话、已撤销角色 `403`（目标账号为 `disabled`/未验证时行政写同样是 `403`），正文不是 `{}` `400`，超 8 KiB `413`，全部在写入之前拒绝。
- 审计动作 `moderation_block` / `moderation_unblock`，`metadata = {"asnId"}`，`created_at` 由数据库填充。

### 修订就是杀死开关

`revision = revision + 1` 不是装饰：完成事务（`feed_jobs.complete`）在锁内比较入队时记下的 `record_revision`。所以在 block 之前入队的任务提交时看到修订已变，只会 `stale` 失败——不写版本行、不移动指针、worker 随后删除已写出的文件。于是：

- **迟到结果，记录被下架**：结果 `stale`，指针与两条公开地址都不变，两条地址在 block 期间都是共用 `404`。
- **下架后又解除，而任务仍在飞**：那一版同样 `stale`，unblock 只让指针原本指向的那一版重新可见，绝不发布这个迟到的结果。
- **下架期间**：入队本身就是 `404`（`recordAuthority` 在点击时判定），所以不会产生新任务，也不会花费上游预算。

只有管理员能解除：被下架的记录上，所有者恢复历史版得到与其他不可用版本相同的 `404 not_found`，指针与修订都不动（`restore` 用同一个 `recordAuthority` 复核）。

### 两条公开地址与保留内容

- **`f_` 链接**按记录判定：block 之后的下一次请求就是共用 `404`（与未知 ID 逐字节相同），unblock 之后的下一次请求恢复指针原本指向的那一版，不产生新版本。
- **旧数字 ASN 地址**：该号有迁移别名且别名指向这条记录时（FR22），block 之后的下一次请求就是旧读取器的固定 `404`（不读文件），unblock 之后恢复该记录指针原本指向的那一版——与其他账号是否还有同号记录无关。没有别名时按 **AS 号**判定：被下架的记录若不再让这个号拥有可用负责人，该地址返回固定 `404`（与“文件不存在”和“PostgreSQL 从未见过的号”逐字节相同）；同一号在其他账号下仍有活跃记录时，那个地址继续提供文件。迁移过的号因此不再有这个按号边界。
- **从未发布过的记录**：block 与 unblock 之后都仍是 `404`（`f_` 是共用 404 体，旧地址是旧读取器的固定文案），指针为空、零版本、零任务，也没有任何版本被补建。
- **保留**：`feed_pointers`、`feed_versions`、版本文件、Prefix、标注、`public_id`、`status` 与 `deleted_at` 全部不变，只有 `moderation_block`、`revision` 与 `updated_at` 变化。所以解除下架不需要重新生成，也不会按当前标注重写公开内容。
- **不发布**：两个方向都不自动发布、不替管理员选版、不重新生成、不删除或移动任何文件。

## 页面

- `/admin/users` 选中账号的标题区新增「Disable account」：先弹出确认对话框说明立即下架、会话撤销、数据保留与“之后可以再启用”，确认后调用停用接口；成功后就地更新目录行与标题区的状态，并显示被撤销的会话数。
- 已停用的账号只显示 `disabled` 状态与一段说明（私有过 `401`、公开 `404`、版本与文件保留、启用只恢复状态），此时标题区的操作按钮变成「Enable account」：确认对话框说明恢复后两条公开路径立刻提供停用前那一版、不重新生成、不产生新版本、停用期间改过的标注不会进入公开文件、从未发布的账号仍是 `404`、未验证邮箱的账号回到 `pending`（注册早过 30 天的，一小时之内就会被抹掉，除非本人先重新要一封验证邮件），并且不签发会话；确认后同样就地更新目录行与标题区。
- 两个动作共用同一个 `inspectRequest` 失效守卫：答案属于发起时的选中账号，页面已切到另一个账号时，迟到的成功或失败都不会覆盖当前账号的文案与编辑器。
- 「Reset MFA」在停用账号上仍然可用：它只清认证材料，不改账号状态（见 [管理员 MFA 重置](admin-mfa-reset.md)）。
- 同一标题区还有「Delete account」：确认对话框写明公开链接和旧数字网址马上打不开、会话全部结束，30 天后账号和里面的一切全部抹掉，不能恢复，只想先挡住这个人就用「Disable account」；成功后该行与选中状态一起从目录移除，页面状态行再说一遍结果。
- ASN 表新增「Actions」列：「Delete」只针对该记录弹一个确认对话框（只下架该记录、同号的其他账号不受影响、数据保留、再添加会被拒绝）；「Block」/「Unblock」是单条记录的独立下架与解除，确认对话框写明只保证 `f_` 链接下架（数字地址只在该号不再有其他活跃负责人时同样下架）、解除只让 `f_` 链接重新提供指针原本指向的那一版（数字地址仍按自己的旧规则提供文件）、两个方向都不发布任何东西；被下架的记录在状态列下标记 `Blocked`，并保留「Block」/「Unblock」与「Delete」两个操作；已删除的记录标记 `Deleted <日期>` 且不再显示任何操作按钮。两种记录都继续留在表里。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/admin-disable.test.ts` 每次创建随机 schema、临时 `DATA_DIR` 与临时 `FEED_STORAGE_DIR`，覆盖停用侧 I/O 矩阵的每一行：

- 停用后 `f_` 链接与数字 ASN 地址在**下一次**请求同时 `404`（前者与未知 ID 逐字节相同，后者是旧读取器的固定文案），而另一账号的两条路径仍 `200`；
- 指针、版本行数、版本文件字节、标注与旧文件全部不变；账号只改 `status`/`auth_version`/`updated_at`，会话全部保留但已撤销；
- 一条审计行：操作者、目标、`action='disable'`、数据库时间；
- 旧会话在私有读、私有写与标注写上都是 `401` 且零业务写入；入队被拒绝且没有任务行与版本行，同一账号的另一条记录与另一账号的点击仍正常，以证明拒绝来自停用；
- PostgreSQL 不认识的号保持旧行为（有文件 `200` 且缓存头不变、无文件旧 `404`），`parseLegacyAsNumber` 的边界（`0`、越界、前导零、非数字）；
- 有迁移别名时（`legacy_feed_aliases` 指向迁移记录、同号还有另一账号的活跃记录、旧文件也存在且内容不同）：别名在停用前提供记录版本的字节，停用后数字地址立即是固定 `404` 且不读文件，另一账号的同号记录与自己的 `f_` 链接不受影响，被停用记录的指针不变；
- 未知目标两次请求逐字节相同的 `404`、畸形 id 的 `400`、匿名畸形 id 的 `401`、软删除目标的 `404` 且不写审计；
- 普通用户、受限管理员会话、角色被撤销的管理员都是 `403` 且零写入；管理员停用自己是 `403`；
- 错误的 `Origin`（含缺失）、缺失 Cookie、错误 `Content-Type`、非 JSON、空正文、带字段/数组/`null` 的正文与超过 8 KiB 的正文分别在 `403`/`401`/`400`/`413` 被拒绝，随后同一请求（精确 Origin + `{}`）成功。

`tests/postgres/admin-enable.test.ts` 覆盖解除停用侧的每一行：

- 停用前已发布的账号：恢复后**下一次**请求两条公开路径都返回停用前的字节（`f_` 带 `no-cache, must-revalidate`，旧地址带旧缓存头），指针、版本行数、版本文件字节、标注、记录 `revision` 与旧目录文件全部不变，没有任务行、没有新版本，另一账号两条路径不受影响；
- 从未发布的账号：恢复后两条路径仍是 `404`（各自固定文案），指针为空、零版本、零任务；
- 有迁移别名的记录：停用后数字地址是固定 `404`，恢复后提供记录指针的那一版（旧文件里是**不同**的字节，因此「读文件」与「读指针」可区分），头部仍是冻结的 `application/geofeed+csv` 与 `public, max-age=0, must-revalidate`，指针与版本数不变；
- 停用期间直接改写标注与记录 `revision`：恢复后公开内容仍是停用前那一版，标注改动仍在库里但没进公开文件；
- 审计：`disable` 之后恰好一条 `enable` 行，操作者、目标、`action='enable'`、`metadata` 为空、数据库时间与账号 `updated_at` 一致；
- 只有 `disabled` 能被恢复：`active` 与 `pending` 目标都是 `400`、零审计、版本不变；
- 未验证邮箱的停用账号恢复成 `pending`（不是 `active`），且 `pending` 账号无法取得任何可用会话；
- 未知目标两次逐字节相同的 `404`、畸形 id 的 `400`、匿名畸形 id 的 `401`、已软删除（且已停用）的目标 `404` 并保持 `deleted_at`/`disabled`/版本不变且零审计；
- 普通用户、受限管理员会话、角色被撤销的管理员都是 `403` 且零写入，角色恢复后同一会话又能成功；
- 错误的 `Origin`（含缺失）、缺失 Cookie、错误 `Content-Type`、非 JSON、空正文、带字段（含试图指定 `status`）/数组/`null` 的正文与超过 8 KiB 的正文分别在 `403`/`401`/`400`/`413` 被拒绝，随后同一请求（精确 Origin + `{}`）成功；
- 恢复后登录仍需第二因素：密码步只得到受限会话（私有面 `403`），没有 MFA 证据无法升级为 `full`，也没有任何路径能直接签发 `full`。

`tests/postgres/admin-delete.test.ts` 覆盖软删除的完整 I/O 矩阵：整个套件共用一次迁移出来的随机 schema 与一对临时 `DATA_DIR`／`FEED_STORAGE_DIR`，每个子用例只播种自己的账号与记录。

- 删除账号：该账号的 `f_` 链接与旧数字地址在**下一次**请求同时 `404`（各自固定文案；该用例里的号没有其他活跃负责人），另一账号不受影响；指针、版本行数、版本文件字节、标注与记录行全部不变；账号只多出 `deleted_at` 并递增 `auth_version`，`status`/`role` 不变，会话全部保留但已撤销，旧会话私有面 `401`，目录按邮箱已经搜不到它；
- 删除一条 ASN 记录：只有该记录的 `f_` 链接 `404`，同一 AS 号在另一账号下的记录与目标账号的另一条记录都继续 `200`（旧数字地址也仍 `200`），而只由该账号拥有、已无活跃记录的号在数字地址上也变 `404`；该行只多出 `deleted_at`（`public_id`/`revision`/`status` 与它的 Prefix、版本行、指针、文件不变）；所有者列表不再包含它，另一账号的同号记录仍在；管理资源返回它并带 `deletedAt`，它的 Prefix 被 join 出去；
- 重复删除（账号与记录各一次）都是同一个 `404`，审计不增加、`deleted_at` 不被改写；通过目标账号的作用域删除另一账号的记录是 `404` 且那行不变；未知记录与未知账号同样是 `404`；
- 普通用户、受限管理员会话、被撤销角色都是 `403` 且零写入；删除自己是 `403` 且会话与账号都不变；
- 审计：账号删除一条 `soft_delete`（`metadata` 为空、时间与 `users.updated_at` 一致），记录删除一条 `soft_delete_asn`（`metadata = {"asnId"}`），兄弟记录不被级联；
- 重新添加已删除的同号 ASN：`409 conflict`，文案说明记录可恢复，仍只有一行且未被恢复；活跃重复仍使用原来的那句文案；
- 错误的 `Origin`（含缺失）、缺失 Cookie、错误 `Content-Type`、非 JSON、空正文、带字段/数组/`null` 的正文、畸形记录 id 与超过 8 KiB 的正文分别在 `403`/`401`/`400`/`413` 被拒绝，随后同一请求（精确 Origin + `{}`）成功。

`tests/postgres/admin-block.test.ts` 覆盖单条记录下架与解除的完整 I/O 矩阵，与软删除共用同一套随机 schema 与临时目录：

- 下架一条已发布记录：`f_` 链接下一次请求就是共用 404（与未知 ID 逐字节相同），数字地址返回与“PostgreSQL 从未见过的号”逐字节相同的固定 404；指针、版本行数、版本文件字节与标注都不变，记录只多出 `moderation_block=true` 与 `revision+1`（`public_id`/`status`/`deleted_at` 不变）；同一 AS 号在另一账号下的记录两条地址都继续可读，证明按记录生效。
- 有迁移别名的记录：别名指向该记录时，旧文件里放另一账号的字节——下架前数字地址给的是记录版本，下架后是固定 404（兄弟记录仍活跃、文件仍在也不改），解除后重新给记录版本；证明别名把数字地址从“按号”改成了“按记录”。
- 解除下架：`200`，指针从未移动，两条地址重新提供**下架前**那一版字节，版本行数不变；从未发布过的记录在解除后仍是两条 404，指针为空、零版本、零任务。
- 被下架记录的所有者恢复历史版返回 `404 not_found`，指针与版本数不变；解除后公开链接提供指针原本指向的那一版。
- 重复 block、重复 unblock、未知记录、他人记录、已软删除记录都是同一个 `400 invalid_request`（行、`updated_at` 与审计都不变）；普通用户会话、受限管理员会话、被撤销角色都是 `403` 且零写入，随后同一请求用管理员会话成功。
- 审计：`moderation_block` 与 `moderation_unblock` 各一行，操作者、目标、`metadata = {"asnId"}` 与数据库时间（与 `user_asns.updated_at` 同事务、偏差 < 60 秒）。
- 端到端迟到结果：入队 → 领取 → 下架 → 解除 → 提交返回 `stale`，目标版本行不存在、指针与字节不变、任务可被标记失败；下架期间提交同样 `stale` 且两条地址都是 404；下架解除后新发起的任务照常成功并发布自己的字节（证明记录没有被弄坏）。
- 请求侧：错误 `Origin`（含缺失）`403`、缺失 Cookie `401`、非 JSON/带字段/数组/`null` 正文 `400`、畸形用户或记录 id `400`、错误 `Content-Type` `400`、超 8 KiB `413`，每一步都断言零写入零审计。

`tests/postgres/public-bypass.test.ts` 钉住绕过侧的两件事：两条 200 地址的缓存策略（`f_` 为 `no-cache, must-revalidate`，数字地址保持冻结的 `public, max-age=0, must-revalidate`，两者都要求复用前重新验证），以及仓库里没有任何不经门禁的路径——`public/` 没有 `.csv` 或 `geofeed` 文件、`next.config.ts` 没有 rewrite/redirect、`src/app` 里只有 `geofeed/[id]/geofeed.csv` 一个路由引用发布处理器。

## 已知边界

- 软删除（账号与单条 ASN）**没有恢复入口**。已软删除的账号在停用/解除停用接口上都是 `404`，不会被顺手复活，30 天后[全部抹掉](account-cleanup.md)；已软删除的记录也不能通过重新添加来复活。
- 解除停用只恢复账号状态，不是“解除单条记录的违规下架”：`user_asns.moderation_block` 是**另一个**开关，用 `POST /api/admin/users/[userId]/asns/[asnId]/unblock` 单独解除，见[单条记录的独立下架与解除](#单条记录的独立下架与解除)。两者互不代劳：停用/解除停用不动 `moderation_block`，下架/解除下架不动账号状态。
- 旧数字地址的门禁按 **AS 号**判定，不按文件或旧记录判定：同一个号只要还有一个活跃账号管理它，旧文件就继续可读。**迁移过的号例外**（Story 6.3，FR22）：`legacy_feed_aliases` 为每个旧号写一行固定映射，此后该号一律解析到迁移创建的那条记录，按记录级下架生效，新账号添加同号记录也拿不走这个地址。从未迁移的号仍按号判定。
- 两个动作都不改 `role`、`email`、`email_verified_at`，也不清理 MFA 材料；需要时由 [管理员 MFA 重置](admin-mfa-reset.md) 单独执行。
