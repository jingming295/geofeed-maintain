# 公开 Feed 的稳定链接与匿名读取

本切片交付公开 Feed 的**读取面**与发布数据模型：每条 UserASN 记录都有一个稳定的 `f_` 随机公开 ID，第三方可以匿名 `GET /geofeed/<public id>/geofeed.csv` 取得当前已发布的 CSV。读取路径只认数据库指针；指针由生成任务的完成事务写入（3.2 的队列 + 3.3 的发布），保留与恢复只移动同一个指针（3.4，见 [feed-generation.md](feed-generation.md)），本文件不改变读取行为。

## 前置条件

- 已按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移数据库；`drizzle/0009_*.sql` 新增 `feed_versions` 与 `feed_pointers`，不含数据。
- 运行期需要与[数据库会话](postgresql-sessions.md)相同的 PostgreSQL 配置，另加可选的 `FEED_STORAGE_DIR`（默认 `<DATA_DIR>/feeds`）。生产环境应使用绝对路径，并与 `DATA_DIR/geofeed`（旧 SQLite 产物）分开。
- 公开读取**不需要** Cookie、会话、`Origin`、登录账号或任何账号级授权，但它不是“零配置”的：与[公开字典](user-locations.md)等现有公开面一样，读取仍要求部署侧配置好 PostgreSQL 连接、`IDENTITY_ORIGIN` 与 `SESSION_SECRET`（`publicationDependencies()` 复用同一个 identity runtime 与 `getConfig()`）。缺任一项时每个链接都返回脱敏 `503`，而不是 404。

## 路由

| 路径                                | 行为                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `/geofeed/<f_ 公开 ID>/geofeed.csv` | 新公开链接：按数据库指针读取不可变版本文件                                                                              |
| 任何非 `f_` 开头的段值（含全数字）  | 旧读取器：响应头与响应体不变；只有迁移过的号按固定别名提供那条记录的指针，其余数字号一律旧 `404`（2026-11-21 起，见下） |

Next 不允许同一层出现两个不同的动态段名（`[asnumber]` 与 `[feedId]`），因此该段改名为 `[id]`，由一个纯谓词 `isPublicFeedSegment`（见 `src/modules/publication/domain/feed.ts`）区分两条路径：只有 `f_` 前缀进入新的公开读取，其余一律交给旧读取器。因此 `/geofeed/64496/geofeed.csv` 走旧读取器，`/geofeed/abc/geofeed.csv` 继续返回旧版的 `400 {"message":"Invalid AS number"}`（无缓存头）。`f_` 开头但格式不合法的段值（如 `f_abc`）才由新路径解析并以 `400 {"code":"invalid_request"}` 拒绝。

公开路由只导出 `GET`，`POST`/`PUT`/`PATCH`/`DELETE` 由框架返回 `405`：不存在写入处理器，也不存在任何可经该路径写入的代码。

## 可见性门禁

每次请求都在一次 SQL 中重新判定，不看缓存、不看会话：

1. `user_asns.public_id` 命中且 `deleted_at IS NULL`；
2. `user_asns.moderation_block = false`；
3. 账号 `users.status = 'active'` 且 `users.deleted_at IS NULL`；
4. 存在 `feed_pointers` 行，且它指向的 `feed_versions.state = 'successful'` 且 `byte_size > 0`（零字节产物不算已发布）。

指针是唯一可变的部分，发布与恢复都用比较交换：首次发布插入指针行，之后 `UPDATE … WHERE user_asn_id = $1 AND version_id = $old`，行数不符就不写。两条路径共用同一段 SQL（`src/infra/db/feed-access.ts` 的 `switchFeedPointer`），因此恢复历史版只换指针、不复制文件、也不回退标注。

### 旧数字地址的门禁

> **2026-11-21 更新：旧文件不再提供。** 旧 SQLite 栈下线时去掉了数字地址的磁盘回退：`/geofeed/<AS 号>/geofeed.csv` 只在该号有迁移别名、别名指向的记录可见时返回那条记录当前版本的字节（缓存头不变）；其余情况——没有别名（不论 PostgreSQL 是否认识这个号、磁盘上是否还有文件）、被下架、退役——一律是旧读取器的固定 `404`，门禁无法判定或版本文件不符仍是脱敏 `503`，非数字段值仍是旧 `400`。读取器不再导入任何文件系统模块，也不再读 `DATA_DIR/geofeed`（该目录留在磁盘上，只给迁移工具与切流门禁）。下文中“读旧文件”“PostgreSQL 不认识的号行为不变”“没有别名时继续提供旧文件”等描述都是这之前的行为。

`/geofeed/<asnumber>/geofeed.csv` 仍由旧读取器服务 `DATA_DIR/geofeed/<asn>/geofeed.csv`，但只要 PostgreSQL 认识这个 AS 号，它就不再能绕过上面的门禁（Story 5.1，FR20/FR32）：同一条 SQL 先问“是否存过这个号”，再问“其中是否还有一条记录通过 `recordAuthority`”。有记录但没有任何可用负责人（账号停用/软删、记录软删或 `moderation_block`）时，旧读取器返回它自己的 `404 {"message":"CSV file not found, please build the geofeed first"}`，与文件不存在的回答完全相同；PostgreSQL 从未见过的号保持原行为。判定失败（数据库不可用、配置缺失）时旧地址 fail closed 为脱敏 `503`，不会退回“直接给文件”。详见 [管理员停用账号与立即下架](admin-disable.md#旧数字-asn-地址)。

### 迁移后的数字地址：别名优先

Story 6.3（FR21/FR22）给 `legacy_feed_aliases` 加了一行**每个 AS 号一条**的固定映射：`as_number` 主键、`user_asn_id` 指向迁移时创建的那条记录、`run_id` 指向写入它的那次导入。一旦某个号有别名，数字地址就不再按“号”判定，而是先解析到那条记录，再读它的当前指针：

1. 别名指向的记录通过 `recordAuthority` → 返回该记录指针所指的 `successful` 版本字节（版本文件在 `FEED_STORAGE_DIR`，与 `f_` 链接同一棵树）；
2. 记录被软删、账号被停用、记录被 `moderation_block`，或该记录还没有可服务的版本 → 旧读取器自己的固定 `404`，**不读文件**；
3. 版本文件缺失或长度与 `byte_size` 不符 → 冻结的 `503 {"message":"An error occurred while retrieving the CSV file."}`，不变成 404；
4. 没有任何别名时才回到上一节的按号规则（认识的号按“是否还有可用负责人”判定，不认识的号直接给文件）。

因此旧地址从此跟着**那条记录**走：迁移账号之后自己再发布的版本会立刻出现在旧地址上（不复制第二份 Feed），新用户添加同号 ASN 不会改变旧地址指向谁，迁移记录被下架时旧地址同样下架。别名由导入写入、从不被应用代码改写，只有三种情况会在同一事务里跟着它指向的记录一起删掉：[owner 硬删除](user-asns.md#post-apimanageasnsasniddelete)这条记录，[用户彻底删除自己的账号](account-delete.md)，或被管理员删除的账号[满 30 天自动抹掉](account-cleanup.md)；旧文件留在磁盘上但已不再参与回答。响应头仍是冻结的 `application/geofeed+csv` + `public, max-age=0, must-revalidate`。

### 硬删除后的数字地址：退役标记优先

owner 硬删除最后一条同号记录后，别名和 `user_asns` 行都不在了，如果只看“有没有别名 / PostgreSQL 认不认识这个号”，旧地址会退化成“从未见过”，从而把迁移前的旧 CSV 重新放出来。`retired_as_numbers` 就是挡住这条路的一行号级标记（每个 AS 号一行，主键 `as_number`，含 `retired_at` 与 `retired_by_user_id`，永不更新；只有写下它的账号被彻底抹掉时才一起删掉，见第 4 点）：

1. 数字地址的解析顺序是**退役标记 → 别名 → 认识与否**，同一句 SQL 内判定；命中退役标记直接返回旧读取器自己的固定 `404`，**不读文件**。
2. 标记只在删除后该号**已无任何** `user_asns` 行（含软删行）时写入。别的账号还管理着同号时本次删除不写标记，数字地址维持删除前的按号答案——一次删除不会把别人管理的地址一起下架。
3. 标记是永久的：删除后重新添加同号只得到新的 `f_` 地址和新的 `public_id`，旧数字地址仍然 `404`，标记也不会被重新计时。
4. 写下标记的账号被彻底抹掉时（[自己删除](account-delete.md)，或被管理员删除[满 30 天](account-cleanup.md)），标记跟着抹掉，因为里面的 ASN 和时间会让人看出是谁。旧数字地址照样是 `404`：2026-11-21 起，没有别名的号一律 `404`。抹掉账号本身也不写新标记，免得把别的账号的同号地址一起关掉。

因此“下架不可绕过”与“迁移过的号不回退到旧文件”两条旧保证在硬删除后同样成立，且删除请求本身不碰任何文件。

## 保留五个版本与恢复

每条记录最多保留 **5 个可选成功版本**：当前指针指向的那一版，加上按 `version` 倒序最新的 4 个其他成功版（FR18）。保留在**发布事务内**执行——完成事务在切换指针之后、置任务为 `succeeded` 之前，用一条语句把超出集合的 `successful` 版本改成 `deleting`，同一个提交里完成“新版本可读 + 旧版本退出可选集合”：

- 指针指向的版本在保留集合里排第一，所以保留本身永远不会把当时的当前版标成 `deleting`；反过来，恢复把指针放到较老版本后，如果它落在那 4 个最新成功版之外，下一次发布会把它淘汰——这正是“当前 + 最新 4 个”应有的结果。
- `deleting` 只是标记，**不删行也不删文件**：物理 GC 与备份屏障属于 Epic 6，因此正在读取旧字节的第三方不会因为一次发布变成 404（本切片根本不删文件）。
- `deleting` 与 `staged` 版本既不进列表、也不能被恢复：保留规则同样约束恢复，所以被淘汰的版本、`successful` 但落在保留集合之外的版本、`successful` 但 `byte_size = 0` 的产物、别人的版本和不存在的 uuid 都是同一个 `404 not_found`。零字节产物在这里与公开门禁一致：指向它只会让“恢复成功”变成链接上的 404。

恢复只移动 `feed_pointers`，并在指针确实移动时递增记录的 `revision`：它锁住记录行、用与发布相同的比较交换 `UPDATE … WHERE version_id = $expected` 换指针，同一事务里再 `revision = revision + 1` 并写一条 `restore_feed` 审计（审计写不进去就整体回滚、回答 `503`，指针与修订不变；AD-7 把手动恢复也算一次修订写，所以在恢复之前入队的生成任务提交时看到修订已变，只会 `stale` 失败，不会把指针换回去）。恢复的版本已经是当前版时不换指针、不递增 `revision`、也不写审计——那次点击没有改变任何可见内容，递增只会取消一个正在运行的生成。它不重新生成、不写版本行、不碰 Prefix 与标注，所以“恢复历史 CSV”不会把标注回退到那一版的时间点。跨站/超大正文（`403`/`413`）在读取正文前就被拒绝，恢复请求的正文必须是空对象 `{}`——版本只由路径指定。

让版本行整批消失的路径只有三条：owner 硬删除一条记录，[用户彻底删除自己的账号](account-delete.md)，和被管理员删除的账号[满 30 天自动抹掉](account-cleanup.md)。三者都在删除记录时让 `feed_versions`、`feed_jobs`、`feed_pointers` 与 `prefix_sync_candidates` 由 `ON DELETE CASCADE` 一起走，指针与公开链接在同一提交后立即 `404`。三者都**不删除任何文件**；版本目录从此没有任何行命名，由 `npm run feed:gc` 在备份屏障下按目录 mtime 超过 `FEED_GC_GRACE_SECONDS` 后回收（AD-9）。备份里的旧快照不随之清除，恢复备份会带回删除前的数据，这是已知边界。

## 指针何时改变

公开内容只由三个写路径改变：生成任务的**完成事务**（`FeedJobQueue.complete`）、owner 的**恢复**（`PostgresFeedHistory.restore`）和**迁移导入**（把旧系统已经发布的文件发布成迁移记录的首版，`src/infra/migration/feeds.ts`）。读取面不写任何东西。完成事务在锁内用数据库时钟复核四项条件：

1. 任务的 `deadline_at` 尚未过去；
2. 本次 attempt 仍持有租约，且 `attempts` 仍是任务的当前 fence；
3. 请求者与记录所有者的 `auth_version` 与入队时一致，两个账号都 `active` 且未软删，记录未软删且未被 `moderation_block` 下架；
4. 记录的 `revision` 仍是入队时的那一个（所有者标注、管理员代改标注、手动恢复，以及同步时填了位置的前缀不见了或回来了，都会递增它）。

四项全部成立时，同一事务把新版本置为 `successful`、以比较交换把 `feed_pointers` 指向它，并把任务置为 `succeeded`；首次发布创建指针行，后续成功替换指针。任一项不成立则整体回滚：不写版本行，指针与公开字节都不变，链接继续提供上一成功版本。因此失败、迟到（超过 60 秒）、授权被撤销或记录被下架的生成不会替换已发布内容，也不能绕过下架门禁。

## 保存内容从不发布

“发布是唯一改变公开内容的显式动作”是这套读取面的前提（FR16/FR19），因此任何内容写入都只写输入、不动输出：

- 所有者标注、管理员代改标注都只写 `prefixes`（管理员写入另加一条审计行），并在同一事务里把记录的 `revision` 加一；版本行、`feed_pointers` 与已发布字节逐一不变，公开链接继续提供上一版。
- 保存成功后界面明确说明这一点：`/manage/asns/<asnId>` 与 `/admin/users` 的保存文案都会写明公开链接仍提供上一已发布版本（从未发布过则仍是 `404`），直到 owner 点击生成。
- 只有内容、从未发布过的记录，公开链接是与未知 ID 完全相同的 `404`，不会用当前标注临时拼出一份 CSV。

**三个写路径，一个写模块，一个守卫。** `feed_pointers` 的写语句只出现在 `src/infra/db/feed-access.ts` 的 `switchFeedPointer` 里，并且只有 `src/infra/db/feed-jobs.ts`（完成事务）、`src/infra/db/feed-history.ts`（owner 恢复）与 `src/infra/migration/feeds.ts`（迁移把旧文件发布成首版）导入它；保留规则同样只有一处（`applyFeedRetention`），发布与导入都调用它。`tests/postgres/no-auto-publish.test.ts` 扫描 `src/`、`scripts/` 与 `drizzle/`（含迁移 SQL），剥掉注释、识别裸名、带引号、schema 限定的表名、`COPY` 与 drizzle builder，还禁止其他文件导入 `feedPointers` 符号，因此别名导入也绕不过去。第四个写点或第四个调用者会让测试在提交前变红并指出文件，所以“以后再加一个自动发布”不是靠约定避免。Epic 4 的前缀同步同样受这条规则约束：它只写 `prefixes`、零活跃候选与草稿标记（记录的两个计数、线上版本的 `input_revision`，见 [同步以后是不是草稿](prefix-sync.md#同步以后是不是草稿)），不得触碰指针。迁移导入是唯一新增的写者，且是刻意的：它发布的正是旧系统**已经发布过**的那份文件。

## 响应

| 状态 | 场景                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200  | 命中当前成功版本：`Content-Type: application/geofeed+csv`、`Cache-Control: no-cache, must-revalidate`、`Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`X-Robots-Tag: noindex`，正文为该文件的原始字节；旧数字地址命中时正文是它自己的来源（迁移记录的指针版本，或没有别名时的旧文件），头部仍是冻结的 `application/geofeed+csv` + `public, max-age=0, must-revalidate`（附带 `nosniff` 与 `X-Robots-Tag: noindex`） |
| 404  | 未发布、未知 ID、账号停用或软删、ASN 软删或被 block、指针指向非成功版本或零字节产物：**同一个**字节级相同响应体，`Cache-Control: no-store`；旧数字地址只在“别名指向的记录不可服务”或“PostgreSQL 认识这个 AS 号、但其中已没有记录通过授权谓词”时返回旧读取器自己的固定 404，与该号是否发布过无关                                                                                                                                                                                                    |
| 400  | `f_` 开头但格式不合法：JSON `{"code":"invalid_request"}`，不读数据库也不读文件；非 `f_` 段值由旧读取器返回其原有的 `400 {"message":"Invalid AS number"}`                                                                                                                                                                                                                                                                                                                                           |
| 503  | 指针存在但文件缺失、文件长度与 `byte_size` 不符、配置缺失或数据库不可用：脱敏 JSON `{"code":"unavailable"}`，不回显路径、版本 ID 或 SQL；旧数字地址的门禁无法判定或别名版本不可读时返回脱敏的 `{"message":"An error occurred while retrieving the CSV file."}`，同样不带路径或 SQL                                                                                                                                                                                                                 |
| 405  | 任何写方法                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

`no-cache` 让每次请求都重新过门禁，避免下架被缓存掩盖；`must-revalidate` 禁止在无法回源时使用旧副本。命中的正文按“数据”而不是“文档”处理：位置文本是用户可写内容，却由应用自己的源站以 CSV 类型返回，因此 `nosniff` 禁止浏览器按内容猜类型，空 CSP 加 `sandbox` 不允许其中出现脚本、样式或框架，`attachment` 让它成为下载而不是可在本站渲染的页面。404 只有一个固定响应体，因此无法用它探测某个 ID 是否存在、属于谁或为何下架。所有命中与未命中响应都不包含账号、ASN 号、修订号或发布时间。

## 存储布局

```text
<FEED_STORAGE_DIR>/
  <feed_versions.id>/
    geofeed.csv
```

版本文件写入后不再修改：生成会先写临时目录、fsync、再原子改名（3.2），读取只按数据库指针里的版本 ID 定位，因此不存在“当前文件”这种可变路径。文件名中的 ID 必须先通过 uuid 校验，任何非 uuid 值都不会拼接进路径。

## 数据模型

- `feed_versions`：`id`、`user_asn_id`（级联删除）、`version`（每记录唯一）、`state`（`staged`/`successful`/`deleting`）、`content_sha256`、`byte_size`、`line_count`、`created_at`。只有 `successful` 可被公开读取；`deleting` 是保留规则留下的淘汰标记——发布事务把超出“当前 + 最新 4 个成功版”的版本标成它，文件本身仍在磁盘上（物理删除与备份屏障属 Epic 6）。
- `feed_pointers`：`user_asn_id` 主键、`version_id`、`updated_at`。复合外键 `(user_asn_id, version_id)` 保证指针永远指向同一条记录的版本。
- `legacy_feed_aliases`：`as_number` 主键（`1..4294967295`）、`user_asn_id`（指向迁移创建的记录）、`run_id`（写入它的那次导入）、`created_at`。每个迁移过的 AS 号一行，是旧数字地址的**固定映射**：它只由迁移写入，应用代码从不改写，只在它指向的记录被硬删除、或那个账号被彻底抹掉时一起删掉，所以另一个账号后来添加同号记录既拿不走这个地址，也不会改变它指向谁。它不复制字节——旧地址读的仍是那条记录的指针。
- 指针独立成表而不是 `user_asns` 上的列：既避免循环外键，也让切换保持比较交换的内存语义，符合架构对恢复的要求。

## 页面

`/manage/asns` 的列表每行显示该记录的公开链接（`/geofeed/<publicId>/geofeed.csv`）、复制按钮与状态。状态由浏览器以第三方身份直接请求该链接得到：`200` 显示已发布，`404` 显示 “Not published yet”，其余显示无法确认。列表接口本身不含发布状态，页面也不因编辑或新增而自动发布。

## 验证

```bash
PG_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:55432/geofeed_test_local npm run test:pg
```

`tests/postgres/public-feed.test.ts` 每次创建随机 schema 与临时存储目录，直接播种账号、记录、版本行与文件，覆盖 I/O 矩阵的每一行：命中响应的字节与五个响应头（逐字节断言，含 `nosniff`、CSP 与 `attachment`）、十种未命中（含零字节 `byte_size = 0`）却共用同一 404 且不读文件、格式错误 ID 的 400 且不触达任何适配器、指针无文件与文件长度不符（截短与变长）的脱敏 503、双账号各自只取自己的字节、指针切换与指针恢复、`isPublicFeedSegment` 对数字/`f_` uuid/任意其他段值的判定、路由只导出 `GET`、旧动态段已移除、文件适配器拒绝非 uuid，以及配置故障的 503 脱敏。另有一条端到端用例走完整链路：入队 → 领取 → 生成 → 写文件 → 完成事务发布，然后匿名读取到 worker 产出的字节，并证明同一记录的后续失败任务仍由公开链接提供上一版。跨账号用例用两份**相同**内容证明隔离：一方未发布时其链接与未知 ID 共用同一个 404 且没有指针行，随后该账号走真实发布链路时，另一方的指针与字节逐字节不变。

`tests/postgres/no-auto-publish.test.ts` 不需要数据库：它先自检守卫本身（带引号、schema 限定、`TRUNCATE TABLE`、`MERGE`、`COPY`、drizzle builder 与迁移 SQL 形状的写语句必须命中，读语句与注释必须不命中），再扫描 `src/`、`scripts/` 与 `drizzle/`，要求写点集合恰好是 `src/infra/db/feed-access.ts`、导入 `switchFeedPointer` 的文件恰好是 `feed-jobs.ts`、`feed-history.ts` 与 `migration/feeds.ts`，且没有其他文件导入 `feedPointers` 符号。

`tests/postgres/legacy-feed.test.ts` 与 `tests/postgres/feed-storage-root.test.ts` 不需要数据库：前者钉住旧读取器的回答（400 文案无缓存头、404 文案无缓存头；2026-11-21 起磁盘上的 `DATA_DIR/geofeed/<asn>/geofeed.csv` 不再被读取，读取器也不导入任何文件系统模块），并钉住别名分支——命中时给的是记录版本的字节（同号旧文件被忽略）、头部仍是冻结的两个值，记录不可服务是旧 404，版本缺失/长度不符/gate 失败都是冻结的 503 且不退回文件；后者把读取侧与 worker 的存储根放在同一张参数表里断言（`FEED_STORAGE_DIR`、`DATA_DIR` 尾部斜杠、空白值），并要求两侧都调用同一个解析器而不是各自再写一份。旧数字地址的实时门禁与别名解析（没有别名的号一律 404、迁移号跟随记录）由 `tests/postgres/admin-disable.test.ts`、`admin-enable.test.ts`、`admin-block.test.ts` 与 `migration-import.test.ts` 用真实数据库覆盖，见 [管理员停用账号与立即下架](admin-disable.md)。

`tests/postgres/public-bypass.test.ts` 从两个方向钉住“下架不可绕过”：一半用真实 schema 与临时目录同时请求两条 200 地址，断言缓存策略分别是 `no-cache, must-revalidate` 与 `public, max-age=0, must-revalidate`（都要求复用前重新验证）；另一半不需要数据库，直接读仓库断言 `public/` 没有 `.csv`/`geofeed` 文件、`next.config.ts` 没有 rewrite/redirect、`src/app` 只有 `geofeed/[id]/geofeed.csv` 一个路由引用发布处理器。

## 兼容边界

- 旧数字 ASN 路径继续读 `DATA_DIR/geofeed/<asn>/geofeed.csv`，响应头仍是 `public, max-age=0, must-revalidate`，404 文案未变；本切片不写入、不迁移、也不清理该目录。**唯一的例外是迁移**（Story 6.3）：导入会为每个旧记录写一条 `legacy_feed_aliases` 行，从那一刻起该号的数字地址改由记录的指针回答；文件本身不移动、不删除、不重写。
- **两条 200 的缓存契约都是“可存但必须重新验证”**：`f_` 链接是 `no-cache, must-revalidate`，旧数字地址是冻结的 `public, max-age=0, must-revalidate`。`max-age=0` 加 `must-revalidate` 与 `no-cache` 对本标准等价，所以任何一个缓存都不能在门禁之外重放旧字节，下架也不会被缓存掩盖。两条都由 `tests/postgres/public-bypass.test.ts` 钉住，别名分支的 200 也用同一组头部。
- **不存在不经门禁的静态路径**：`public/` 里没有任何 `.csv` 或 `geofeed` 文件，`next.config.ts` 没有 rewrite/redirect，`src/app` 中只有 `geofeed/[id]/geofeed.csv` 这一个路由引用发布处理器。同一个测试文件把这三条从仓库本身读出来断言，新增一份拷贝或一条 rewrite 都会让它在引入时失败。如前置反向代理，同样不应直接挂载存储目录，而应始终反代到应用路由。
- 读取面不生成、不重建、不缓存 Feed，也不判断标注是否变化；版本行与指针只由生成任务的完成事务写入（`docs/feed-generation.md`）与迁移导入（`docs/migration-import.md`），保存标注或同步前缀都不会触发发布。
- 旧链接走独立读取器：它自己的 `400`/`404` 文案、文件路径与缓存头未变；Story 5.1 给 PostgreSQL 认识的 AS 号加了“仍有可用负责人”的实时门禁，Story 6.3 给迁移过的号加了固定别名（见[迁移后的数字地址](#迁移后的数字地址别名优先)），从未见过的号仍按原样处理。
