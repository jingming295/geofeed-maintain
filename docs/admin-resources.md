# 平台管理员：用户目录与代改标注（含审计）

本切片交付 Story 2.3（FR3/FR31）：`platform_admin` 可以按邮箱查找账号、查看某个账号的 ASN、Prefix 与位置标注，并以**目标账号自己的**城市/邮编代改某条 Prefix 的位置。每次代改与它的审计事件在同一个事务里提交；管理权限只来自会话与路径中的目标 id，角色一旦被撤销，下一次调用立即失效。本切片不返回任何凭据、第二因素、恢复码或会话材料，也不触发发布。人工核验后的 MFA 重置在 [管理员 MFA 重置](admin-mfa-reset.md) 中单独交付。

## 前置条件

- 按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；本切片不新增迁移。`identity_audit_events` 的 `metadata`（jsonb）列与 `identity_audit_target_idx` 已存在（`npm run pg:generate` 应无变化）。
- 管理员账号须已由 [首个平台管理员初始化](bootstrap-admin.md) 创建，或由后续账号管理切片提升为 `platform_admin`；会话必须是 `full`（密码 + 第二因素）。
- 需要 `PG_DATABASE_URL` 与 `IDENTITY_ORIGIN`，与[用户 Prefix 查看与搜索](user-prefixes.md)相同。
- 公开字典需已执行 `npm run locations:seed`；否则任何位置写入都会因国家不存在返回 400。
- 目标账号的私有城市/邮编来自其[自建字典](user-locations.md)。管理员不能凭空创建目标账号的字典条目。

## 接口

### `GET /api/admin/users`

- 目录只返回六个安全字段：`id`、`email`、`role`、`status`、`emailVerifiedAt`、`createdAt`。`password_hash`、`credential_scheme`、`auth_version`、`verification_source`、`deleted_at` 以及任何会话、令牌、MFA、恢复码、Passkey 材料都不在查询列中。
- 已软删除的账号不出现在列表里；`status` 为 `pending`/`active`/`disabled` 的账号都在。
- 查询参数只有三个，未知或重复参数一律 400：

| 参数     | 规则                                                                    |
| -------- | ----------------------------------------------------------------------- |
| `limit`  | 整数，默认 50，夹紧到 `[1, 200]`；前导零（如 `01`）为 400               |
| `after`  | 键集游标：上一页返回的 `nextAfter`，必须是规范化的完整邮箱（≤254 字符） |
| `search` | 邮箱前缀，去空白并转小写；只接受地址字符，`min` 这类片段是合法的        |

- 排序为 `email, id`（邮箱唯一，`id` 只是确定性兜底）。`search` 用精确前缀比较（`left(email, length(term)) = term`），不是 `LIKE`，因此 `%`、`_` 不会扩大匹配范围。
- 成功：`200 {"code":0,"message":"Users","data":{"users":[…],"nextAfter":"<email>"|null}}`。`nextAfter` 为最后一行的邮箱；没有下一页时为 `null`。

### `GET /api/admin/users/[userId]/resources`

- 返回目标账号的在线资源与它自己的私有字典：
  - `asns`：`id`、`asNumber`、`publicId`、`revision`、`status`、`deletedAt`、`moderationBlock`。**已软删除的记录仍会返回**，`deletedAt` 是删除时间（ISO 字符串），活跃记录为 `null`——这是管理员区分“已删除”与“活跃”的唯一位置；`moderationBlock` 是那条记录的独立下架状态（FR20，见下文的 block/unblock）。`/api/admin/users` 目录仍然不显示已删除账号。
  - `prefixes`：`id`、`userAsnId`、`cidr`、`countryCode`、`subdivisionCode`、`subdivisionRetired`、`cityId`、`zipcodeId`（只含在线 ASN 下的 Prefix；已软删除记录下的 Prefix 保留在库里但被 join 出去，因此不可编辑）。
  - `cities`、`zipcodes`：目标账号自建的城市与邮编（`id`、`name`/`code`、`countryCode`、`subdivisionCode`、`subdivisionRetired`、`cityId`）。页面用它们填充位置编辑器，因为代改只能引用目标账号自己的条目。
  - `subdivisionRetired`（epic 10 故事 3）说明存着的地区已被 ISO 3166 同步作废（没有地区时为 `false`），与所有者的列表同一口径；国家或地区的状态从公开国家列表读。
- 未知 uuid 与已软删除的目标账号都是 `404 not_found`，响应逐字节相同；路径 id 不是严格小写 UUID 时为 400。
- 该接口是管理员的检视入口：目标账号为 `disabled` 时仍可读取（便于排障），但代改接口会拒绝（见下）。

### `PUT /api/admin/users/[userId]/prefixes/[prefixId]/location`

- 写路径顺序与目录面一致：先要求 `Origin` 与配置的 `IDENTITY_ORIGIN` **精确**一致（缺失或不一致为 `403 origin_not_allowed`，不写入），再检查 Cookie（缺失为 `401`），最后解析正文。匿名且 Origin 不符的写请求得到 `403` 而非 `401`。
- `Content-Type` 必须是 `application/json`；正文上限 8 KiB（声明或实际超限均为 `413`）。
- 正文与[所有者位置接口](prefix-locations.md)完全相同：只接受 `countryCode`、`subdivisionCode`、`cityId`、`zipcodeId` 四个字段，整体替换，省略或 `null` 表示无该值，`{}` 清空；只带下级字段而没有 `countryCode` 为 400。
- 层级与归属在同一授权事务内按**目标账号**解析：国家/行政区来自公开字典，`cityId`/`zipcodeId` 必须属于目标账号且层级一致。管理员自己的城市或邮编与陌生 uuid 一样是 `404`，代改接口永远不能把管理员的私有字典写进目标账号。
- Prefix 先按 `(user_id = 目标, id = prefixId)` 解析出所属记录，再按 `(id = 记录, user_id = 目标, deleted_at IS NULL)` 锁住该 `user_asns` 行（`FOR UPDATE`，AD-7 的顺序是 users → 字典锁（共享）→ 记录 → Prefix）；已软删除记录下的 Prefix 因此与未知 Prefix 一样是 `404`，也不会递增那条已删除记录的 `revision`——与所有者路径的规则一致。随后按 `(user_id = 目标, id = prefixId, user_asn_id = 记录)` 锁 Prefix（`FOR UPDATE`）；不经过 ASN 路径，因此同一目标账号下任何一条在线 Prefix 都可定位。未知 Prefix、他人 Prefix 与已删除记录下的 Prefix 的 404 逐字节相同。
- **作废的代码**与所有者路径同一规则（同一个 `resolveLocation`，见 [Prefix 位置标注](prefix-locations.md)）：作废的国家或地区、地区只在它就是这条 Prefix 锁住时读出的已存值时被接受，所以代改可以保留它（例如只换城市），不能新选；拒绝是 `400 invalid_request`，正文带 `reason: "retired_code"` 与作废那句文案（层级不匹配等其他 400 没有 `reason`），不写入、不写审计、不递增修订。
- 成功：`200 {"code":0,"message":"Prefix location saved.","data":{"prefix":{"id","userAsnId","cidr","countryCode","subdivisionCode","subdivisionRetired","cityId","zipcodeId"}}}`。
- 一次 `UPDATE` 只写四个位置列与 `prefixes.updated_at`；`canonical_cidr`、`route_active`、`last_seen_at`、`created_at`、归属与 `user_asn_id` 不变。同事务还会 `user_asns.revision = revision + 1`（生成输入的版本号），`public_id`、状态与 `updated_at` 不变。

### 状态码

| 状态                     | 场景                                                                                                                                                                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200                      | 目录/资源读取成功，或代改/停用/解除停用/软删除/下架/解除下架成功                                                                                                                                                                                         |
| 400                      | 已认证后：路径 id 不是严格小写 UUID、查询参数形状非法、非 JSON、正文字段非法、缺 `countryCode`、层级不匹配、新选了作废的国家或地区或地区（正文带 `reason: "retired_code"` 与一句作废文案）、正文不是空对象；block/unblock 另加“记录不可写或已处于该状态” |
| 401                      | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、管理员停用/软删（写路径在 Origin 通过后才检查 Cookie）                                                                                                                                          |
| 403 `origin_not_allowed` | 写路径的 `Origin` 缺失或不匹配（与权限 403 用不同 `code` 区分）                                                                                                                                                                                          |
| 403 `forbidden`          | 会话不是 `full`、不是 `platform_admin`、角色已被撤销，或目标账号不允许被代改（停用/未验证）；删除自己的账号                                                                                                                                              |
| 404 `not_found`          | 未知或已软删的目标账号（所有路由）；未知/他人/已软删的 ASN 记录只对 `…/asns/[asnId]/delete` 是 404——`…/block` 与 `…/unblock` 对这三种情形回答 `400`；未知或他人的 Prefix、已软删记录下的 Prefix、未知或他人的城市/邮编（彼此不可区分）                   |
| 413                      | 已认证后：正文超过 8 KiB                                                                                                                                                                                                                                 |
| 503                      | 配置缺失、数据库不可用、审计写入失败等基础设施故障；响应脱敏，不含 SQL 或凭据                                                                                                                                                                            |

所有响应（含错误）都带 `Cache-Control: no-store`。顺序是：先检查 Cookie 是否存在（完全匿名的调用在解析任何内容之前就被拒绝），再解析查询/路径的形状，最后才在授权事务内校验 token。因此一个无效 Cookie 配上 `?limit=01` 或非 UUID 路径时返回 `400`（形状错误先于身份校验），而完全匿名的调用返回 `401`，得不到任何校验预言。

### `POST /api/admin/users/[userId]/disable`

- 管理员停用账号（FR20/FR32），顺序同样是 Origin → Cookie → 空对象正文；成功 `200`，`data` 为 `{userId,status:"disabled",authVersion,revokedSessions}`。
- 未知或已软删除的目标 `404`、非管理员/受限会话/已撤销角色/停用自己 `403`、正文不是 `{}` `400`、正文超 8 KiB `413`。
- 同一事务写 `status='disabled'`、递增 `auth_version`、撤销全部会话并写一条 `disable` 审计；公开指针、版本、文件与标注保留。完整矩阵与旧数字地址的门禁见 [管理员停用账号与立即下架](admin-disable.md)。

### `POST /api/admin/users/[userId]/enable`

- 解除停用（FR20/FR32），停用的镜像：顺序同样是 Origin → Cookie → 空对象正文；成功 `200`，`data` 为 `{userId,status,authVersion}`，其中 `status` 是恢复后的状态（已验邮箱 `active`，未验证邮箱 `pending`）。
- 目标当前不是 `disabled` 时是 `400 invalid_request`（带状态的守卫更新没有命中），不写审计、不改版本；未知或已软删除的目标 `404`，非管理员/受限会话/已撤销角色 `403`，正文不是 `{}` `400`，正文超 8 KiB `413`。
- 同一事务只把状态恢复、递增 `auth_version` 并写一条 `enable` 审计：不撤销、也不签发任何会话（所以响应没有 `revokedSessions`），公开指针、版本、文件与标注都不动，公开链接在下一次请求提供停用前那一版。完整矩阵见 [管理员停用账号与立即下架](admin-disable.md#解除停用一次事务只恢复状态)。

### `POST /api/admin/users/[userId]/delete`

- 管理员**软删除**整个账号（FR33）：顺序同样是 `Origin` → Cookie → 空对象正文；成功 `200`，`data` 为 `{userId,authVersion}`。这里用 `POST` 而不是 `DELETE`：没有任何物理删除，请求只是追加一次可审计的状态变更。
- 未知 uuid 与**已经软删除**的账号都是 `404 not_found`（与目录、资源、代改共用同一句文案，且逐字节相同），因此重复删除既不写第二条审计也不改写任何行；非管理员/受限会话/已撤销角色/**删除自己** `403`，正文不是 `{}` `400`，正文超 8 KiB `413`。
- 同一事务只写四件事：`users.deleted_at = clock_timestamp()`、`auth_version = auth_version + 1`（`updated_at` 同事务更新）、撤销该账号全部活动会话，以及一条 `action='soft_delete'` 的审计（`metadata` 为空）。`status`、`role`、`email`、`email_verified_at` 与任何认证材料都不变，也没有任何物理删除或级联：`user_asns`、`prefixes`、`feed_versions`、`feed_pointers` 与版本文件全部保留。
- 该账号的 `f_` 链接在下一次请求就 `404`（`recordAuthority` 与可见性谓词已经读取 `users.deleted_at`，所以本切片不需要新增门禁）；旧数字 ASN 地址没有迁移别名时一律 `404`（旧 SQLite 栈于 2026-11-21 下线，旧文件不再提供）。**迁移过的号例外**：`legacy_feed_aliases` 指向该账号的记录时，地址一律解析到那条记录，所以账号一被删除它就返回旧读取器的固定 `404`，既不看该号是否还有别的活跃负责人，也不读旧文件（FR22，见 `docs/migration-import.md`）。旧会话在下一次私有读写返回 `401`。已被删除的账号**不会**出现在目录里，软删除的恢复不在本 Story 范围。

### `POST /api/admin/users/[userId]/asns/[asnId]/delete`

- 管理员软删除目标账号的**一条** ASN 记录（FR33）：顺序相同（`Origin` → Cookie → 空对象正文），路径多一个记录 id；成功 `200`，`data` 为 `{userId,asnId,deletedAt}`。
- 记录按 `(user_id = 目标, id = 记录)` 解析，更新带 `deleted_at IS NULL` 守卫：未知记录、他人记录、已删除记录都是同一个 `404 not_found`，重复删除不写第二条审计、不改写任何行；目标账号未知或已删除同样 `404`。
- 只写该行的 `deleted_at`（与 `user_asns.updated_at`）：`public_id`、`revision`、`status` 与它下面的 Prefix、版本行、指针、文件与标注全部保留。保留不等于可编辑：该记录下的 Prefix 已不在在线资源里，管理员对它的代改与所有者路径一样回答 `404`，也不会再递增这条已删除记录的 `revision`。审计动作是 `soft_delete_asn`，`metadata = {"asnId"}`。
- 影响范围严格限于这一行：同一 AS 号在**其他账号**下的记录继续正常服务——`f_` 链接按记录判定，旧数字地址在该号仍有活跃负责人时继续可读——目标账号的其他记录也不受影响。该账号自己的列表下一次请求起不再包含这条记录；管理视图仍返回它并标记 `deletedAt`。**迁移过的号例外**：别名指向这条记录时，旧数字地址同样在下一次请求就 `404`（固定文案、不读文件），与别的账号是否还有同号活跃记录无关。
- 它是目标作用域上的**行政写**（`authorizedWrite(…, { administrative: true })`），因此目标账号为 `disabled` 或未验证时会被拒绝（`403`），与代改标注一致；删除整个账号不要求目标处于 `active`，停用中的账号仍可被删除。
- 删除后重新添加同号 ASN 由所有者接口回答 `409 conflict`，文案说明记录已被删除且可恢复，并仍只有一行（见 [用户自有 ASN](user-asns.md#post-apimanageasns)）。恢复软删除记录不在本 Story 范围。
- 与 owner 的**硬删除**分工明确，两者不可互相替代：软删除只置 `deleted_at`，行、前缀、版本与文件全保留，同号从此无法再添加（唯一键覆盖软删行），因此管理员仍能在资源视图里看见并处理它；硬删除由记录所有者自己在 `/manage/asns` 发起，物理删除记录与全部从属行、无恢复，但允许同号重新添加，且在该号已无任何记录时写一条永久的号级退役标记，使旧数字地址固定 `404`。管理员没有硬删除入口，也不能代替 owner 硬删除；被 `moderation_block` 的记录 owner 也不能删除（`409`），必须先由管理员解除下架。对照表见 [用户自有 ASN](user-asns.md#软删除与硬删除的分工)。

### `POST /api/admin/users/[userId]/asns/[asnId]/block` 与 `…/unblock`

- 管理员对**一条**记录的独立下架（FR20）与解除它：顺序与记录删除完全相同（`Origin` → Cookie → 空对象正文），路径只差最后的动词；成功 `200`，`data` 为 `{userId,asnId,blocked,revision}`，`blocked` 在 block 上是 `true`、在 unblock 上是 `false`，`revision` 是写入后的记录修订。
- 同一事务只写三样：`user_asns.moderation_block`、`revision = revision + 1` 与 `updated_at`。公开指针、每一个版本行、每一个版本文件、Prefix 与标注全部保留；不生成、不选版、不移动指针，所以 unblock 提供的是指针原本指向的那一版。
- 更新带状态守卫：`deleted_at IS NULL AND moderation_block IS DISTINCT FROM $blocked`。未知记录、他人记录、已软删除记录与**已经处于该状态**的记录都是同一个 `400 invalid_request`，既不写行也不写审计——重复点击是客户端错误，而不是“悄悄成功”。（因此这两条路由没有记录级的 `404`；`404` 只来自未知或已软删的**目标账号**。）
- 非管理员、受限会话、已撤销角色 `403`，未知/已软删目标 `404`，正文不是 `{}` `400`，超 8 KiB `413`，全部在写入之前拒绝。
- 审计动作是 `moderation_block` 与 `moderation_unblock`，`metadata = {"asnId"}`。修订递增是 AD-7 的“杀死开关”：在 block 之前入队的生成任务提交时看到修订已变，只会 `stale` 失败，不会把指针切回去——这也是为什么下架不需要第二个 fence。
- 两条公开地址的形状不同：`f_` 链接按记录判定，被 block 的记录在下一次请求就是共用 `404`；旧数字地址没有迁移别名时一律 `404`（2026-11-21 起不再提供旧文件）。**迁移过的号例外**：别名指向这条记录时，block 之后旧数字地址就是旧读取器的固定 `404`（不读文件），unblock 之后提供该记录指针原本指向的那一版——与同号的其他账号无关。完整矩阵、页面文案与恢复拒绝见 [管理员停用账号与立即下架](admin-disable.md#单条记录的独立下架与解除)。

## 授权与撤权

- 每个读写都在 `authorizedRead`/`authorizedWrite` 中以 `administrative: true` 运行。该作用域要求 `full` 会话 **且** `users.role = 'platform_admin'`，并且由 `locked()` 在每次调用时重新读取 users 行（`FOR UPDATE`），所以角色被改回 `user` 之后的下一次调用就是 `403`，不需要等会话过期，也没有缓存的管理员身份。
- 目标账号先在管理权限下按 `id` 解析（`deleted_at IS NULL`），未知或已软删的 id 得到 404；随后写入事务以 `targetUserId` 锁定目标行，并在提交前再次复核目标 `auth_version`。
- 写入会把目标 users 行也置为锁定状态，因此账号停用/软删与代改不会在事务内交错。目标账号在预检之后、提交之前被删除时，写入以 `403 forbidden` fail closed（`checkScope` 先看到已软删的目标，不会走到 401），不会留下任何行。
- 管理员自己的停用、软删、`revoke_all` 或 `auth_version` 变化，与普通用户完全相同地在下一请求返回 `401`。

## 审计

- 每次成功的代改在**同一事务**写入一行 `identity_audit_events`：
  - `actor_user_id`：管理员；`target_user_id`：目标账号；
  - `action = 'admin_prefix_location'`；
  - `metadata = {"prefixId","cidr","changed","before":{"countryCode","subdivisionCode","cityId","zipcodeId"},"after":{…}}`；`cidr` 是被改的网络，`changed` 说明这一次是否真的改了值——重复保存同一位置仍会写一条 `changed: false` 的审计，读审计不必自己比对前后快照；
  - `created_at` 由数据库填充。
- 审计行在业务 `UPDATE` 之后、事务提交之前插入：审计写入失败（例如约束冲突）会让整笔事务回滚，Prefix 行保持原值。测试用注入的 CHECK 约束验证了这一点。
- 六个动作名分别对应停用、解除停用、账号软删除、记录软删除、单条记录的独立下架与解除：`disable`、`enable`、`soft_delete`、`soft_delete_asn`（`metadata = {"asnId"}`）、`moderation_block` 与 `moderation_unblock`（同样 `metadata = {"asnId"}`）。`soft_delete` 与账号删除在同一事务写入，因此重复删除不会产生第二条审计；下架与解除带状态守卫，重复调用是 `400` 且不写审计。
- 不经管理员的两个动作也写在同一张表里：`publish_feed`（worker 的完成事务，actor 为请求者、target 为记录所有者）与 `restore_feed`（所有者恢复旧版本），每次完成事务发布或所有者恢复移动指针时恰好一条（迁移导入移动指针但不写审计），`metadata` 见 [点击生成与 60 秒期限](feed-generation.md#发布)。
- 其他管理写仍使用默认动作 `admin_write`；`AuthorizationScope.audit` 只是可选的细节载体，未提供时行为不变。
- 代改审计只记录位置快照与记录 id；`publish_feed`/`restore_feed` 只记录 id（记录、版本、任务）、AS 号与版本号。都不记录正文原文、Cookie 或任何凭据。`NFR4` 仍然成立。

## 不发布

代改只写 Prefix 行的四个位置列、该记录递增后的 `revision` 与它的审计行：不生成 CSV、不创建版本、不移动公开指针，也不改变 `user_asns` 的状态或 `public_id`。`revision` 递增是生成任务的输入版本，点击生成后再代改会让那个任务在完成时被拒绝（见 [点击生成与 60 秒期限](feed-generation.md)）；公开 Feed 在有人显式发布（Epic 3）之前保持原样。

## 页面

- `/admin/users` 只在 `requirePageIdentity("admin")` 通过后渲染；已登录但非管理员得到 `notFound()`（不暴露页面存在），未登录跳转 `/identity/login`。
- 页面包含：邮箱搜索 + 键集「Load more」的账号列表；选中账号后显示其 ASN 表、Prefix 表（网络 / ASN / 位置 / 操作）与行内位置编辑器。
- 位置编辑器复用 `src/components/catalog/location-fields.tsx` 的同一套级联：国家来自公开字典，城市/邮编来自**目标账号**的 `resources`，因此界面不会提交目标账号没有的条目。更改上层会清空下层；「No country or region」即清空。
- 作废的代码（epic 10 故事 3）与所有者页面一样处理：Prefix 表的位置一行原地标 "retired"（`Hong Kong · NKT retired · Kowloon`）；编辑器只列有效代码，已存的作废值保持选中并带标记（`Kwai Tsing District (NKT) · retired`），保存它照常成功并写审计；重选已选中的值只收起列表，不清空下层；保存被拒时页面按正文的 `reason` 在状态行显示作废那句文案。
- 「Remove」直接提交 `{}`；保存成功后就地合并返回行并提示已写入审计；403/404/413/503 的文案分别指向角色/目标状态、不可用记录、正文过大与服务不可用。
- 「Reset MFA」入口在选中账号的标题区，打开原因/核验记录两个必填字段的对话框，见 [管理员 MFA 重置](admin-mfa-reset.md#页面)。
- 同一标题区还有「Disable account」：确认后停用该账号，立即下架它的全部公开 Feed 并撤销所有会话，见 [管理员停用账号与立即下架](admin-disable.md#页面)。已停用的账号显示状态与说明，操作按钮变成「Enable account」：确认后只恢复账号状态，两条公开路径重新提供停用前那一版，不重新生成、不产生版本、不签发会话。
- 「Delete account」与它并列，但语义不同：确认对话框写明这是**软删除**——该账号的 `f_` 链接下一次请求起 `404`（旧数字地址在别名指向该账号的记录时同样 `404`，没有别名时才取决于该号是否还有其他活跃负责人）、全部会话撤销、账号从本目录消失，而账号行、记录、版本、文件与标注都保留；本页面不提供恢复，所以文案把它当作账号的终点。成功后该行与选中状态一起从页面移除，状态行给出结果说明。
- ASN 表新增「Actions」列：活跃记录显示「Delete」（打开一个只针对该记录的确认对话框，写明只下架该记录、同号的其他账号不受影响、数据保留且再添加会被拒绝）与「Block」/「Unblock」（同一个确认对话框模式，写明它在两条公开地址上下架该记录、unblock 只提供指针原本指向的那一版、两个方向都不发布任何东西）；已删除的记录不显示按钮，而是在「Status」列下标记 `Deleted <日期>`，被下架的记录在状态列下标记 `Blocked`，两者都保留在表里以便管理员区分与恢复。
- `/manage/asns` 页面仅对 `platform_admin` 显示「Administration: inspect another account's resources」入口。

## 已知边界

- `resources` 一次返回目标账号的全部在线 Prefix（计划约定的形状）。按设计上限（20 个 ASN × 5000 条 Prefix）这会是一个很大的响应；按 ASN 分页的管理视图留给后续切片，当前不作为对外承诺。
- 本切片不提供 ASN/Prefix 文本修改或任务管理（Epic 5 的其余 Story 与 Story 2.4 的账号状态部分），也不签发目标账号的会话或提供任何形式的冒充。
- 账号**停用**与**解除停用**已单独交付：`POST /api/admin/users/[userId]/disable` 与 `POST /api/admin/users/[userId]/enable`，审计动作分别为 `disable` 与 `enable`，停用立即下架两条公开路径并撤销全部会话，解除停用只恢复状态使原版重新可见，见 [管理员停用账号与立即下架](admin-disable.md)。
- **软删除**已交付：`POST /api/admin/users/[userId]/delete` 与 `POST /api/admin/users/[userId]/asns/[asnId]/delete`，审计动作 `soft_delete` 与 `soft_delete_asn`。只写 `deleted_at`，不物理删除、不级联、不动版本与文件；**恢复软删除记录不在本 Story 范围**（Epic 5 明确把恢复规则留给后续）。
- **单条记录的独立下架**（`moderation_block`）已交付：`POST /api/admin/users/[userId]/asns/[asnId]/block` 与 `…/unblock`，审计动作 `moderation_block` 与 `moderation_unblock`。它只降级一条记录，账号与其他同号记录不受影响；解除下架不发布、不选版，只让指针原本指向的那一版重新可见，见 [管理员停用账号与立即下架](admin-disable.md#单条记录的独立下架与解除)。
- **owner 硬删除**已交付：`POST /api/manage/asns/[asnId]/delete`（所有者本人，审计动作 `hard_delete_asn`）。它物理删除记录与全部从属行、不可恢复、不改动软删字段，并在该号已无任何记录时写下永久的 `retired_as_numbers` 标记，使旧数字地址固定 `404`；管理员软删除的语义、审计动作与既有用例完全不变，本目录也没有硬删除入口，见 [用户自有 ASN](user-asns.md#post-apimanageasnsasniddelete)。
- 人工恢复已单独交付：管理员核验身份后重置目标的两步验证见 [管理员 MFA 重置](admin-mfa-reset.md)（`POST /api/admin/users/[userId]/mfa-reset`，审计动作 `admin_mfa_reset`）。该操作只清认证材料，不恢复停用或已软删除的账号。
- 目录不提供按角色/状态过滤，也从不返回软删除账号；已删除的**记录**只在选中账号的资源里出现并带 `deletedAt`。这些需要时再扩展查询参数。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/admin-resources.test.ts` 每次创建随机 schema，覆盖：查询/路径解析的严格形状、六字段目录（并断言响应正文不含密码哈希、MFA 密文、恢复码摘要、令牌摘要及其列名）、键集分页与前缀搜索无重叠、非管理员 403、角色撤销后下一次调用 403、目标资源与私有字典的双账号隔离、在资源里返回并标记已软删除的 ASN 记录而它的 Prefix 被 join 出去、未知/软删目标与未知/他人 Prefix 的逐字节相同 404、代改成功后的行与单条审计（操作者、目标、动作、before/after）及 `cidr`/`route_active`/`last_seen_at`/归属不变而记录 `revision` 加一、非法与外来标注零写入零审计、审计写入失败时业务写入回滚、受限/撤销/版本变化/停用/软删/畸形 Cookie/匿名会话、Origin 缺失或不匹配、超大与错误类型正文，以及 503 脱敏与所有响应的 `no-store`。

同一文件的故事 3 用例：目标账号的 `resources` 只给存着作废地区的 Prefix、城市、邮编带 `subdivisionRetired: true`；代改保留已存的作废地区（同时换城市与邮编）与已存的作废国家或地区是 200 并各写一条审计；新选作废代码一律 400、带 `reason: "retired_code"`、文案是作废那句、零写入零审计；改成有效地区后标记消失，再选回作废的地区是 400；层级不匹配的 400 没有 `reason`。

`tests/postgres/admin-delete.test.ts` 覆盖两个软删除接口的完整 I/O 矩阵，见 [管理员停用账号与立即下架](admin-disable.md#软删除用户与-asn)。

`tests/postgres/admin-block.test.ts` 覆盖单条记录下架与解除的完整 I/O 矩阵，见同一篇文档的[单条记录的独立下架与解除](admin-disable.md#单条记录的独立下架与解除)。

## 兼容边界

- 旧 `/dashboard`、`/api/asn/*`、`/api/location/updateprefixlocation` 与 SQLite 完全未改动。
- 新的 `/api/admin/*` 只读 PostgreSQL；它与所有者接口共享 `resolveLocation`、`parsePrefixLocationInput` 与 `parsePrefixId`，因此两条路径不会在层级规则或位置语义上漂移。
