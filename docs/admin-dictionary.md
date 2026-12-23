# 平台管理员：国家/地区字典跟随 ISO 3166（检查与应用新增、改名、作废与恢复）

本切片交付 epic 10 的故事 1（R1，以及 R2 的新增与改名部分）：`/admin/dictionary` 页面、`POST /api/admin/dictionary/check`、`POST /api/admin/dictionary/apply` 与新表 `location_dictionary_syncs`。平台管理员在页面上看到国家/地区字典跟的是哪个 Debian iso-codes 正式版、上次同步的时间和操作人；**Check for updates** 下载官方仓库的最新正式版、校验后预览要新增与改名的国家和要新增的地区；**Apply** 把这份预览原样写入——行、同步记录与一条审计在同一个事务里，要么全部生效，要么都不变。

故事 2（R2 的作废与恢复部分、R3、R4，以及 R6 里作废的规则）在同一次 Check 与 Apply 里加上**作废与恢复**：ISO 任何一层都不再列出的国家与地区标为作废（不删除），预览给出每个作废代码被多少前缀、城市、邮编引用；之后的正式版重新列出时恢复为有效。生成 feed 时作废的地区写空，作废的国家或地区位置四列全空（城市与邮编也不打印，见下文）；应用会让打印这些代码的记录出现待发布改动，由所有者自己发布（见下文「作废与恢复」）。

选择器只列有效代码、给用了作废代码的前缀标记与 Overview 提示属于 10.3，见 [Prefix 位置标注](prefix-locations.md) 与 [用户自建城市与邮编](user-locations.md)。

10.2 与 10.3 评审之后（2026-11-19），Check 与 Apply 把一次同步做的事全部摆出来并记下来：预览给出每个作废代码有几个前缀**在路由**、应用会让**几条记录、几位所有者**出现待发布改动、要恢复的地区 ISO 另起的名字；作废国家或地区、或作废超过有效地区 5% 时，Apply 要操作人先勾确认；Apply 带回卡片显示的七个计数，服务端在锁内核对；同步行记下作废与恢复了哪些代码、递增了哪些记录（迁移 0023）。

## 前置条件

- 按 [PostgreSQL 基础层](postgresql-foundation.md) 迁移：故事 1 新增迁移 `drizzle/0021_classy_stingray.sql`（`location_dictionary_syncs` 表），故事 2 新增 `drizzle/0022_premium_moondragon.sql`（`countries`、`subdivisions` 的 `retired_at`，以及同步表的四个作废/恢复计数），部署新版本前应先执行 `npm run pg:migrate`。0021 只建空表；0022 只加可空列和默认 0 的列（元数据级变更，不重写表）并换掉计数的 CHECK，不改任何已有数据，所有代码在管理员应用一次同步之前都仍然有效。旧代码在 0022 之后照常运行（它不读这些列，写同步行时四个计数取默认值），所以先迁移再部署是安全的。`drizzle/0023_normal_barracuda.sql` 给同步表加五个数组列（作废与恢复的国家、地区代码，递增的记录 id），都是 `NOT NULL DEFAULT '{}'`：常量默认值只改元数据、不重写表，已有的行读作「没有记下」，上一个版本写同步行时不提这些列，照常取默认值，所以同样先迁移再部署。
- 字典要先播种（`npm run locations:seed`，见 [用户自建城市与邮编](user-locations.md)），然后由平台管理员在 `/admin/dictionary` **同步一次**：新环境的顺序是「迁移 → 播种 → 同步」。未播种（`countries` 或 `subdivisions` 为空）时，Check 与 Apply 在复核管理员身份之后、下载之前返回 `409 not_seeded`，不写任何数据；而一旦 `location_dictionary_syncs` 已有同步记录，`npm run locations:seed` 会拒绝再次运行，避免把快照里的旧非 ISO 代码以有效态重新插回。只播种不同步时字典仍是 GeoNames 快照，缺 SG、TW、IL、MC、PS、MG 等国家的全部地区代码。
- 上游地址是服务端配置 `ISO_CODES_URL`，默认 `https://salsa.debian.org`，永远不来自请求。可指向镜像（允许路径前缀，末尾斜杠会去掉），但必须是 http(s)，不得带凭据、查询串或片段；设为空串等于默认。配置非法时 Check 与 Apply 在**复核管理员身份之后**返回脱敏的 `503`，页面头部的版本读取不受影响。服务器需要能出站访问该地址。
- 需要 `PG_DATABASE_URL` 与 `IDENTITY_ORIGIN`；调用者必须是 `platform_admin` 的 `full` 会话（密码 + 第二因素）。不发邮件，不需要 `IDENTITY_MAIL_*`。

## 数据来源

- **只认官方正式版**：salsa.debian.org 上 `iso-codes-team/iso-codes` 仓库形如 `v<major>.<minor>[.<patch>]` 的 tag（每段是不带前导零的数字）。`iso-codes-4.7.0` 这类旧式 tag、`-rc` 之类都不算正式版。GitLab 的 Releases 停在 2018 年，因此不用。
- 最新版取自 `GET /api/v4/projects/iso-codes-team%2Fiso-codes/repository/tags?order_by=version&sort=desc&per_page=100`，在返回的 tag 里按数字比较取最大（`4.20` 等于 `4.20.0`，`4.9` 比 `4.20` 旧），不依赖返回顺序。没有任何正式版 tag 视为校验失败。
- 文件取自 `/iso-codes-team/iso-codes/-/raw/v<版本>/data/iso_3166-1.json` 与 `.../iso_3166-2.json`，两个文件并行下载，一个失败另一个立即停止。
- 2026-11-17 核对：最新是 `v4.20.1`；249 个国家，5046 个地区，其中 3590 个没有 `parent`。对仓库种子：0 个国家要新增、25 个要改名，284 个顶级地区要新增。
- 2026-11-18 用 `v4.20.1` 复核作废：种子里有 80 个地区代码 ISO 任何一层都不列出（GT 22、HK 18、BM 11、NO 7、PF 5、MP 4、NC 3、TK 3、VI 3、PM 2、GL 1、VN 1，`HK-NKT` 在内），要作废；ID、DO、MH、CV、KN、GQ、GW、IQ 的 149 个代码 ISO 在下一层列出，仍然有效；没有国家要作废。

## 下载不可信：先校验，后比较

比较或写入之前，下面每一条都必须成立，任何一条不成立整个版本都被拒绝（`502`），什么都不写：

- **大小与时间**：标签列表 1 MiB、3166-1 1 MiB、3166-2 8 MiB，声明的长度与实际读到的字节都算；每次尝试 15 秒，共 2 次（之间停 1 秒），整个上游对话（标签与两个文件）最多 75 秒；不跟随重定向。超时、连接失败、重定向或非 200 是「上游不可用」（`503`，会重试）；读到了但超限、不是 UTF-8、不是 JSON 是「校验失败」（`502`，不重试——同样的字节再读一次也不会变对）。
- **JSON 形状**：3166-1 是 `{"3166-1": [对象…]}`，3166-2 是 `{"3166-2": [对象…]}`。用不到的字段（`alpha_3`、`official_name`、`type` 等）不读，所以上游加字段不影响。
- **代码形状且唯一**：国家 `^[A-Z]{2}$`，地区 `^[A-Z]{2}-[A-Z0-9]{1,3}$`；两类代码各自不得重复。
- **层级完整**：每个地区的国家必须在 3166-1 里；每个 `parent` 必须是存在的地区代码，且属于同一国家、不是自己。
- **名称**：`name`（以及有的话 `common_name`）1–200 个字符，不得全是空白，不得含控制字符（C0、DEL、C1）或孤立代理项；两个名字都校验，即使只用其中一个。
- **条目数**：国家 200–400 条，地区 3000–10000 条。截断、掏空或根本不是 ISO 3166 的文件在这里被拦下。

校验后的版本**保留 3166-2 的所有层级及其 `parent`**：低一级的代码同样是有效代码（只有 ISO 在任何层级都不再列出的代码才作废）。

## 差异规则

- 国家名优先用 ISO 的 `common_name`，没有时用 `name`（所以 TW 是 "Taiwan"，不是 "Taiwan, Province of China"）。
- **新增**：ISO 有而字典没有的国家；ISO 中**没有 `parent`**（顶级）而字典没有的地区，名字取 ISO 的。存储时地区代码是 `XX-` 之后的部分（`SG-01` 存为国家 `SG`、代码 `01`）。
- **改名只改国家**：字典里国家的名字与 ISO 不同就改成 ISO 的（对种子是 25 个，如 `CI` Ivory Coast → Côte d'Ivoire）。
- **已有地区永不改名**：ISO 的本地写法会改掉 1807 个（Bavaria → Bayern、Bangkok → Krung Thep Maha Nakhon），而 feed 只带代码，所以地区名保持原样。
- **低一级的 ISO 代码从不新增**；字典里已经有的低一级代码（ID、DO、MH、CV、KN、GQ、GW、IQ 共 149 个，如印尼的省）原样保留，不在差异里。
- **作废**：字典里有效的国家，ISO 3166-1 不再列出；字典里有效的地区，ISO 3166-2 **任何一层**都不再列出。ISO 只在下一层列出的代码（上面那 149 个）仍然有效，不作废。一个国家不在 3166-1 里时，它的地区也不可能在 3166-2 里（校验要求每个地区的国家都在 3166-1），所以一并作废。
- **恢复**：已作废的代码，之后的版本又在任何一层列出时恢复为有效。作废的代码仍在字典里，所以重新列出是恢复，不是新增。
- 作废与恢复的行都用字典里**现有的名字**：地区从不改名，即使 ISO 恢复它时给了别的名字——这时差异里这一项多一个 `isoName`（ISO 的名字，只给人看，不写入）；国家名照常走改名规则（同一个版本可以既恢复又改名一个国家），所以恢复的国家不带 `isoName`，新名字在改名那一组。
- **XK 永不触碰**：不新增、不改名、不作废，它的地区也不进差异。
- 代码从不变化，任何行都不删除，也不用新代码替换作废的代码。
- 每个列表按代码排序。差异的**摘要**是规范 JSON `{version, countries:{added, renamed, retired, restored}, subdivisions:{added, retired, restored}}`（固定键序、每个列表按代码排序；新增、作废、恢复项为 `{code, name}`，改名项为 `{code, from, to}`）的 SHA-256 十六进制。Check 返回它，Apply 把它带回来。每个作废代码的引用数与其中在路由的数、恢复项的 `isoName`、应用会递增的记录数、是否需要确认，都**不在摘要里**：摘要只覆盖应用会写入的东西，这些只是给操作人看的信息（确认另外在锁内核对），所以 Check 与 Apply 之间有人改了位置，计数会变，摘要不变，Apply 照常写入。

## 接口

两个接口都按管理写的顺序检查：先要求 `Origin` 与 `IDENTITY_ORIGIN` **精确**一致（缺失或不一致为 `403 origin_not_allowed`），再检查 Cookie（缺失为 `401`），最后读正文（`application/json`，上限 8 KiB）。管理员身份在存储层的授权事务里（`administrative: true`）从 users 行重新判定，**判定通过之前不会发生任何下载**；任何网络调用都不在数据库事务里进行。所有响应带 `Cache-Control: no-store`。

### `POST /api/admin/dictionary/check`

- 正文必须是空对象 `{}`：版本永远是最新正式版，地址是服务端配置。其他任何正文都是 `400`。
- 步骤：授权读事务复核管理员能力 → 事务外下载并校验最新正式版 → 另一个授权读事务里用**一条语句**读出当前版本与整个字典（含每行是否作废；一个快照，不需要锁）并计算差异；有要作废的代码时，同一个事务里再用**一条按代码分组的语句**数出引用它们的前缀、城市、邮编行，以及其中在路由的前缀；有要作废或恢复的代码时，再用一条语句数出应用会递增的记录与它们的所有者——和应用递增修订的语句**共用同一个谓词**（`src/infra/db/dictionary.ts` 的 `changedRecords`）。**什么都不写**。
- 引用数是数据库里直接数出来的行数：每一个前缀、城市、邮编行都算，不管路由状态，也不管记录是否已软删；作废的国家算它名下的全部行（不论地区），作废的地区只算写着这个地区的行。`routed` 是其中 feed 会打印的前缀：`route_active` 且所在记录未软删（`deleted_at IS NULL`），正是应用的递增会匹配的前缀。
- `affected`：`records` 是应用会递增修订、让所有者看到待发布改动的记录数（未软删、有仍在路由的前缀用到要作废或恢复的国家，或要作废或恢复的（国家，地区）对），`owners` 是这些记录分属的用户数。只是检查那一刻的数：之后有人改了位置，应用递增的是它运行时成立的那些记录。
- `needsConfirmation`：应用会作废任何国家或地区，或作废的地区超过字典里有效地区的 5%（`作废数 × 20 > 有效地区数`，用整数比较）时为 `true`（所有者 2026-11-19 的决定）。校验只要求 3000 个地区，被截断的版本也能通过，并一次作废几百个代码；平常的版本只作废几个（4.20.1 对线上是约 3,800 个中的 80 个，约 2%）。
- 成功：`200 {"code":0,"message":"iso-codes 4.20.1 has changes to apply." | "Already up to date.","data":{"check":{"version":"4.20.1","upToDate":false,"digest":"<64 位十六进制>","needsConfirmation":false,"affected":{"records":1,"owners":1},"countries":{"added":[{"code","name"}],"renamed":[{"code","from","to"}],"retired":[{"code","name","prefixes","routed","cities","zipcodes"}],"restored":[{"code","name"}]},"subdivisions":{"added":[{"code","name"}],"retired":[{"code","name","prefixes","routed","cities","zipcodes"}],"restored":[{"code","name","isoName"?}]}}}}`。`upToDate` 即差异为空；`isoName` 只在 ISO 的名字与字典不同时出现。
- 最新 tag 比字典当前跟的版本还旧（tag 被撤回、镜像落后）时，没有可应用的东西，答 `upToDate: true` 与空差异（`affected` 为 0，`needsConfirmation: false`）。

### `POST /api/admin/dictionary/apply`

- 正文**恰好**是 `{"version","digest","counts"}`，Check 要求确认且操作人勾了时再加 `"confirmed":true`：`version` 必须是正式版形状（不带 `v`），`digest` 必须是 64 位小写十六进制，`counts` 是卡片显示的七组数量 `{"countriesAdded","countriesRenamed","subdivisionsAdded","countriesRetired","countriesRestored","subdivisionsRetired","subdivisionsRestored"}`，恰好这七个键、每个都是 ≥0 的整数；`confirmed` 可以省略，有的话只能是 `true`。缺字段、多字段、类型或形状不对都是 `400`，且不下载——包括改版之前打开的标签页只带 `{version, digest}` 的正文：它没见过要作废的那些代码，不能替它应用。
- 为什么带计数而不是整份差异：正文上限 8 KiB，而摘要已经钉住了内容；七个计数证明页面读完了每一组——旧标签页发不出来，漏读了一组的客户端对不上。
- 步骤：
  1. 授权读事务复核管理员能力并读当前版本；要应用的版本比当前旧 → `409`（「已过时」文案），不下载。
  2. 事务外**重新下载**该版本并校验（预览只用来点名版本，从不当作版本内容的依据）。
  3. 授权写事务：先以排他模式拿字典锁（等正在进行的前缀写入提交，之后的写入等这次应用提交，见「已知边界」），再 `LOCK TABLE countries, subdivisions IN SHARE ROW EXCLUSIVE MODE`——这个模式与自己冲突，也与种子的 `INSERT` 冲突，所以字典的写者一次只有一个；普通读取和 cities、zipcodes、prefixes 写入时的外键检查不受影响。锁内重读当前版本与字典：版本更旧 → `409` 已过时；重算的差异摘要与正文不同（包括要作废或恢复的代码集合在检查之后变了）→ `409` 已过时；摘要相同而正文的七个计数与重算的差异不符 → `409` 已过时；差异需要确认而正文没有 `confirmed: true` → `400 invalid_request`（页面不勾就点不了 Apply，只有手写的请求会遇到）；差异为空 → `409` 已是最新。否则锁内取一次 `clock_timestamp()`，依次写入：新增国家、改名（条件里带上预览时的旧名，只会替换预览过的那个名字）、新增地区、恢复与作废（作废只改仍有效的行，恢复只改仍作废的行，每一步核对改到的行数与差异一致，不一致就抛错回滚，和改名的条件一样）、给受影响的记录递增修订（见下文「作废与恢复」；语句 `RETURNING id`）、一行 `location_dictionary_syncs`（连同作废与恢复的代码和递增的记录 id），审计行由存储在同一事务里写入。同步行的 `synced_at` 与这次作废写入的 `retired_at` 是同一个时刻。任何一步失败整个事务回滚。
- 成功：`200 {"code":0,"message":"Dictionary updated to iso-codes 4.20.1. 1 record now has a pending change.","data":{"sync":{"version","syncedAt","countriesAdded","countriesRenamed","subdivisionsAdded","countriesRetired","countriesRestored","subdivisionsRetired","subdivisionsRestored","recordsBumped"}}}`。`recordsBumped` 是这次递增了修订的记录数；消息的第二句随它变复数（"2 records now have a pending change."），为 0 时没有第二句。

### 状态码

| 状态                       | 场景                                                                                                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200                        | Check 成功（有变化或已是最新）；Apply 写入成功                                                                                                                                                     |
| 400 `invalid_request`      | 已认证后：非 JSON、Check 正文不是 `{}`、Apply 正文不是恰好 `{version, digest, counts}`（可加 `confirmed: true`）或形状不对（含旧标签页只带 `{version, digest}`）；锁内发现差异需要确认而正文没带   |
| 401                        | 无 Cookie、Cookie 无效、会话已撤销、`auth_version` 变化、管理员停用/软删                                                                                                                           |
| 403 `origin_not_allowed`   | `Origin` 缺失或不匹配（先于 Cookie，匿名跨站请求得到 403 而不是 401）                                                                                                                              |
| 403 `forbidden`            | 会话不是 `full`、不是 `platform_admin`、角色已被撤销                                                                                                                                               |
| 409 `not_seeded`           | 字典尚未播种（`countries` 或 `subdivisions` 为空），Check 与 Apply 在下载前拒绝："The dictionary has not been seeded yet. Run npm run locations:seed before syncing. Nothing changed."          |
| 409 `up_to_date`           | Apply 时差异为空："Already up to date. Nothing changed."                                                                                                                                           |
| 409 `stale_preview`        | Apply 时字典在检查之后变了（例如另一次应用、要作废或恢复的集合变了）、重算的摘要不同、正文的七个计数与重算的差异不符，或版本比当前跟的旧："The dictionary changed since you checked. Check again." |
| 413                        | 已认证后：正文超过 8 KiB                                                                                                                                                                           |
| 502 `invalid_release`      | 坏 JSON、超限、坏代码、重复、未知国家或 `parent`、条目数越界、没有正式版 tag："The iso-codes release didn't pass validation. Nothing changed."                                                     |
| 503 `upstream_unavailable` | 超时、连接失败、重定向或非 200："Couldn't reach iso-codes. Nothing changed."                                                                                                                       |
| 503 `unavailable`          | 配置缺失、数据库不可用等基础设施故障；响应脱敏，不含 SQL、URL 或凭据                                                                                                                               |

所有非 200 的回答都没有写入任何东西。

## 写入什么

- `location_dictionary_syncs` 一行：`version`（不带 `v`，CHECK 限定正式版形状）、`synced_by`（应用的平台管理员，外键到 users）、`synced_at`（锁内写入时的 `clock_timestamp()`，所以最新一行就是最后一次应用）、`countries_added`、`countries_renamed`、`subdivisions_added`，以及故事 2 加的 `countries_retired`、`countries_restored`、`subdivisions_retired`、`subdivisions_restored`（均 ≥ 0；这四个默认 0，所以故事 1 写下的行仍然成立），以及 0023 加的 `countries_retired_codes`、`countries_restored_codes`、`subdivisions_retired_codes`（ISO 形式，如 `HK-NKT`）、`subdivisions_restored_codes`、`bumped_record_ids`（`uuid[]`，递增语句 `RETURNING` 的 id）——各自排序，默认空数组：0023 之前写的行，或上一个版本写的行，不知道这些，计数照样说明有几个；用户[彻底删除自己的账号](account-delete.md)，或被管理员删除满 30 天后[自动抹掉](account-cleanup.md)时，他的记录 id 从每一行的 `bumped_record_ids` 里去掉，别人的 id 与各项计数不变；`synced_at` 上有索引。最新一行就是字典跟的版本；没有任何行表示从没同步过。差异为空时不写这一行。
- `countries.retired_at`、`subdivisions.retired_at`：作废时写成这次同步的 `synced_at`，恢复时清空；为空即有效。
- 一条审计 `location_dictionary_sync`，操作者与目标都是该管理员，元数据 `{before, after, changed}`：`before` 是应用前的版本（从没同步过时为 `null`），`after` 是新版本，`changed` 是这次新增、改名、作废与恢复的条目总数。
- **从不发布**：前缀、城市、邮编保留原来的代码，已发布的版本与公开 feed 地址都不变，也从不用新代码替换作废的代码。新增与改名不改变任何 feed 字节（feed 只带代码），所以不碰任何记录；作废与恢复改变 feed 的输出，所以给打印这些代码的记录递增修订，变化进入所有者的待发布块（见下节）。
- 公开字典接口（`/api/locations/*`）本来就是 `no-store`，应用之后选择器立即列出新代码，不需要失效任何缓存。

## 作废与恢复

作废只改字典行的状态，名字、行本身和所有引用都保留；恢复把状态改回来。它的效果全在生成 feed 这一侧：

- **feed 里写空**：生成 feed 时（`src/infra/db/feed-source.ts`，worker 与待发布块共用这一个读取），作废的地区写空、国家与城市邮编照常（`cidr,HK,,city,postal`）；作废的国家或地区位置四列全空（`cidr,,,,`），不论它的地区是否作废，所有者自己的城市与邮编也不打印：RFC 8805 明确的「不要定位」就是位置各列全空（审查发现 A4，所有者 2026-11-19 的决定，取代故事 2 R4 的「作废的国家连同地区写空」）。恢复之后代码照常打印。规则只写在一处，`src/modules/publication/domain/feed.ts` 的 `printedLocation`：feed 源只读存着的代码、名称与两个作废标记再交给它，Overview 检查卡里那行 feed（`src/infra/db/strip-prefix.ts`，以及 `overview.ts` 随页面带来的稀疏记录明细）也经它打印。卡片标题写存着的位置：城市照写，国家或地区名后面标 "retired"；Overview 的国家图例同样标（见 `DESIGN.md`「Components · Legend / Inspector card」）。
- **待发布改动**：同一个事务里，对每条未软删、并且有仍在路由（`route_active`）的前缀用到作废或恢复的国家、或作废或恢复的（国家，地区）对的记录，执行 `revision + 1, input_revision + 1`，与一次位置修改相同（`src/infra/db/prefixes.ts`）。于是所有者的 Overview 出现 draft，待发布块显示要变的行（例如 `−…,HK,HK-NKT,…` / `+…,HK,,…`），公开 feed 只在所有者发布后才变；应用时正在运行的发布在完成事务里看到修订已变，以 `stale` 结束（任务记为 `stale`，2026-11-25 之前记为 `generation_failed`），不产生版本，公开链接继续提供上一版。用到这些代码的前缀全都不在路由、记录已软删、或只用有效代码的记录都不递增；只有新增与改名的同步也不递增任何记录。检查时的 `affected` 用的是同一个谓词，所以预览说的「几条记录、几位所有者」就是这次递增会动的（只要检查与应用之间没有人改位置）；递增了哪些记录记在同步行的 `bumped_record_ids`。
- **大批作废要确认**：作废任何国家或地区，或作废超过有效地区 5% 时，Check 答 `needsConfirmation: true`，页面要操作人勾选之后才放开 Apply，Apply 带 `confirmed: true`；服务端在锁内对重算的差异再判一次，不带就 `400`，什么都不写。
- **永不作废**：XK 与它的地区；ISO 只在下一层列出的代码。
- 选择器只列有效代码（已存的作废值保持选中并标记），前缀、城市、邮编列表原地标 "retired"，Overview 提示每条记录有几个前缀用了作废代码，服务端只在作废代码就是前缀已存的值时接受它（见 [Prefix 位置标注](prefix-locations.md) 与 [用户自建城市与邮编](user-locations.md)）。

## 页面

`/admin/dictionary` 在外壳内，只给平台管理员：侧栏在 Administration 下多一行 Dictionary（lucide `Globe`），非管理员看不到这一行；服务端 `requirePageIdentity("admin")` 门禁，已登录的非管理员得到 404，未登录去登录页。页面判断只是入口检查，版本读取、Check 与 Apply 各自在授权事务内复核。

- 句子："The dictionary follows iso-codes 4.20.1."，说明 "Last synced 17 Nov 2026 08:12 UTC by a@b.example."；从没同步过时为 "The dictionary has never been synced." 与 "It still holds the bundled GeoNames snapshot."。
- 一张白卡：Check for updates（转圈 "Checking…"）；有变化时展开预览——mono 小标题 "iso-codes 4.20.1"、计数行（如 "80 subdivisions retired · 1 record of 1 owner will get a pending change"，按分组顺序只列非零项，末尾是应用会让几条记录、几位所有者出现待发布改动，一条都没有时 "no record will get a pending change"）、按类分组并按代码排序的变更表（新增、改名、新增地区之后依次是 Countries or regions retired、Countries or regions restored、Subdivisions retired、Subdivisions restored；新增与恢复行 `+` 在 `plus-wash` 底上，恢复的地区 ISO 另起了名字时后面是 `ink-secondary` 的 "ISO: Kwai Tsing"；改名行旧名删除线加 `minus-wash` 底，作废行 `− HK-NKT  Kwai Tsing District  used by 10 prefixes (9 routed)`：名字删除线加 `minus-wash` 底，后面是 `ink-secondary` 的用量，只列非零的种类，前缀数后面括号里是其中在路由的，都为 0 时 "unused"），超过约 24rem 自己滚动；sunken 卡底是主按钮 "Apply iso-codes 4.20.1"（转圈 "Applying…"）与 Cancel；需要确认时按钮上方多一行 `ink-secondary` 的提示（作废国家或地区："This release retires a country or region, which is rare. Check the list before you apply."；否则 "This release retires more than 5% of the subdivisions, which is rare. Check the list before you apply."）与复选框 "I've checked the list."，勾上之前 Apply 不可点，新的预览从未勾开始。
- 结果是卡下一条 `role="status"` 的状态文字：成功 "Dictionary updated to iso-codes 4.20.1. 1 record now has a pending change."（复数 "N records now have a pending change."，没有记录被递增时只有第一句）并刷新页面（句子换成新版本与操作人）；旧标签页的 400 与其他失败一样说 "Couldn't update the dictionary. Nothing changed."；应答丢失或读不懂时 "Couldn't tell whether the update was applied. Reload to check."；其余为上表的文案。完整的视觉与文案契约见 `DESIGN.md`「Components · Dictionary page」。

## 验证

```bash
npm run lint && npx tsc --noEmit
npm run test:client                                   # tests/client/dictionary-view.test.ts
PG_TEST_DATABASE_URL=… npm run test:pg                # 含 tests/postgres/dictionary.test.ts
ISO_CODES_LIVE=1 PG_TEST_DATABASE_URL=… npx tsx --test tests/postgres/dictionary.test.ts
npm run build
PLAYWRIGHT_MODULE=… CHROMIUM_EXECUTABLE=… PG_TEST_DATABASE_URL=… node tests/browser/dictionary.cjs
```

- `tests/postgres/dictionary.test.ts`：纯函数规则（正式版 tag 与版本比较、每一条校验、差异规则、摘要的规范性、正文解析）；适配器对着本机回环上游（请求路径与 `Accept`、重试、不跟随重定向、坏 JSON/非 UTF-8/超限不重试、单次超时与总预算、连接失败、配置）；在完整种子上逐行走完 I/O 矩阵（非管理员与坏请求不下载、上游不可用 `503`、各种坏版本 `502`、检查找到新增与改名且 DE-BY、FR-75C、印尼的省与 XK 不在差异里、应用写入行与同步行与一条审计且 `?country=SG` 立即列出 `01`、prefix/城市/邮编/feed/版本不变、另一次应用之后的旧预览 `409`、再检查已是最新、空差异 `409`、同步行写入失败时整个事务回滚、新版本新增国家及其地区、旧版本 `409` 且不下载）；另一个写者持锁改名期间应用会在锁内重算并 `409`；两位管理员同时应用同一份预览只有一个写入。故事 2 的作废与恢复另走一遍，从线上 2026-11-18 的状态开始（种子加上 4.20.1 的新增与改名）：只新增与改名的应用不递增任何记录；再检查 4.20.1 恰好列出 80 个作废（按国家的分布、不含印尼的下一层代码与 XK），`HK-NKT` 是 9 个前缀、0 个城市、0 个邮编，每个作废代码的引用数都等于数据库里的直接计数；检查之后改位置，计数变而摘要不变、应用照常写入；应用标记这 80 个（`retired_at` 等于同步行的时刻）、同步行与审计记下数量、有仍在路由的 `HK-NKT` 前缀的记录 `revision` 与 `input_revision` 各加一而只用有效代码、前缀不在路由、记录已软删的不动，前缀/城市/邮编的代码与已发布版本不变，feed、检查卡那一行与待发布块都把作废的地区写空，Overview 只有这些记录出现 draft，应用前已在运行的发布以 `stale` 结束；再检查已是最新；要作废的集合在检查之后变了时 `409` 且什么都不写；去掉一个国家的版本把这个国家的位置四列全空（`cidr,,,,`，所有者的城市与邮编也不打印）；之后的版本重新列出时恢复、名字不变、递增用到它们的记录、feed 照常打印。评审之后的矩阵（2026-11-19）：检查给出每个作废代码的 `routed`（`HK-NKT` 9 个前缀、6 个在路由；位置修改之后 10 个、7 个）且与按递增谓词直接数的一致，`affected`（1 条记录 1 位所有者；之后 2 条 1 位）与应用实际递增的记录数一致；80 个作废不需要确认；去掉 AD 的版本需要确认，旧标签页的正文 `400` 且不下载、计数少一 `409`、不带确认 `400`，三者都什么都不写，带上确认才应用；重新列出 `HK-NKT` 时预览带 `isoName: "Kwai Tsing"`，存的名字不变；4.20.1 作废 80 个、4.21.0 去掉 AD、4.22.0 恢复，以及 AQ 的作废与恢复，这几次应用都核对同步行记下的作废与恢复的代码（排序）和递增的记录 id（与 `RETURNING` 一致；只新增与改名的应用核对这几列为空，第一个竞争只核对递增的记录 id），答复带 `recordsBumped`，消息第二句随之变化；只有一个没有地区的国家（AQ）被作废再恢复时，`changeCount` 与审计的 `changed` 都是 1，检查是预览而不是已是最新，两个用到它的前缀一个不在路由、一个在已删的记录上，所以 `affected` 为 0、什么记录都不动。只用国家、不带地区的在路由前缀，国家作废与恢复时都递增它的记录（作废时那一行是 `cidr,,,,` 并出现 draft）。两个方向的竞争：保存在途时开始的应用等它提交，这条记录的两个计数各 +2，等待中生成的发布打印了旧代码、之后出现 draft；应用在途时开始的保存等它提交，随后以作废那句 `400` 被拒，什么都不变。`ISO_CODES_LIVE=1` 时再对着 salsa 上真实的最新版走一遍，作废集合必须恰好是种子里 ISO 任何一层都不列出的代码，下一层的代码与 XK 不作废，应用后再检查已是最新（2026-11-18：`iso-codes 4.20.1: 0 countries to add, 25 to rename, 0 to retire, 0 to restore; 284 subdivisions to add, 80 to retire, 0 to restore`，下一层代码 149 个、分属 8 国）。
- `tests/postgres/prefix-locations.test.ts`、`admin-resources.test.ts`、`prefix-sync.test.ts`（刷新与确认）、`migration-import.test.ts`（新账号与对账）：另一个连接以排他模式持有字典锁时，每条写入路径都在这把 advisory lock 上排队，释放后照常成功；锁被持有超过连接的 `lock_timeout`（10 秒）时，所有者的保存与 Replace… 等满之后得到脱敏的 `503`，前缀的代码与记录的两个计数都不变（在 `prefix-locations.test.ts`，这两条各约 10 秒）。
- 作废代码的打印，各文件查的是：`tests/postgres/feed-generate.test.ts` 是 worker 写出的字节——作废的地区为空而城市与邮编照常（`203.0.113.0/24,HK,,Kwai Chung,999077`），带城市与邮编的作废国家四列全空（`198.51.100.0/24,,,,`），前缀保留代码、恢复后照常打印，没有作废时字节与之前相同；`pending-diff.test.ts` 是待发布块的 `−`/`+` 行（作废的地区写空，作废的国家写成 `198.51.100.0/24,,,,`；它的 Andorra 前缀没有城市与邮编，带城市与邮编的待发布行在上面的 `dictionary.test.ts` 里：Andorra la Vella / AD500 的 `+` 行是 `198.51.100.0/24,,,,`）；`strip-prefix.test.ts` 是检查卡那一行（带城市的 Andorra 前缀也是 `,,,,`）与它带的 `countryRetired`、存着的城市 `cityName`；`overview.test.ts` 是 Overview 的稀疏明细（与检查卡逐条相同）、地址条游程的作废状态（稠密的也有）与标题用的存着的城市。`tests/client/printed-location.test.ts` 逐条钉住这条规则，并在 feed 源或检查卡不再经过 `printedLocation` 时失败。
- `tests/client/dictionary-view.test.ts`：预览解析作废（带引用数与在路由数，数不是非负整数、在路由数多于前缀数时整个回答作废）与恢复列表（`isoName` 只能缺省或是名字），`affected` 与 `needsConfirmation` 与列表自洽（作废国家必须要确认、没作废就不要确认、没有作废或恢复就不会有记录）；只有一个国家或地区作废或恢复时是预览、`previewChanges` 为 1；计数行按分组顺序、末尾是记录与所有者（"no record will get a pending change"）；用量那一句（"used by 10 prefixes (9 routed), 1 city"、"unused"）；提示句按原因选；Apply 正文带七个计数、只在要求且勾了时带 `confirmed`；成功那句随 `recordsBumped` 变化，缺了或不是数时说「不确定是否已应用」。
- `tests/browser/dictionary.cjs`：生产构建，隔离 schema 与回环上游，在 1280px 与 390px 下走「从没同步 → Check（转圈）→ 平常版本的预览（三个作废的地区：名字删除线、`ink-secondary` 的用量，`HK-NKT` 是 "used by 2 prefixes (1 routed)"；计数行末尾 "1 record of 1 owner will get a pending change"；没有提示也没有复选框）→ Cancel → 同一版本又去掉 BV 的预览（提示句、复选框，勾之前 Apply 不可点，点标签也能勾）→ Apply（转圈，复选框也变灰）→ "Dictionary updated to iso-codes 4.20.1. 1 record now has a pending change."、新版本与操作人、BV 与三个代码作废、用到 `HK-NKT` 的记录修订加一、同步行记下这些代码和那条记录 → 再 Check 已是最新 → 4.20.2 以 "Kwai Tsing" 恢复 `HK-NKT` 的预览（`ISO: Kwai Tsing`，不需要确认）后 Cancel」，以及上游失败那一句、无横向滚动；非管理员 404 且没有导航项，未登录去登录页。

## 已知边界

- 不做定时同步、上传文件、其他数据源、多语言名称，也不自动把作废的代码迁到新代码。
- 应用与前缀写入共用一把锁：事务级 advisory lock（`src/infra/db/dictionary-lock.ts`，类 `194737`，键含数据库与 schema）。所有者的位置修改与 Replace…（把一条记录的前缀一次移出作废地区，见 [Prefix 位置标注](prefix-locations.md)）、管理员代改、路由刷新与确认零活跃、迁移导入的新账号与对账两条路径，以及用户[彻底删除自己的账号](account-delete.md)与满 30 天的[自动清理](account-cleanup.md)，都在锁住 users 行之后、锁记录与前缀之前以共享模式拿它；应用在锁住自己的 users 行之后、`LOCK TABLE` 之前以排他模式拿它。于是应用先等正在进行的写入提交，之后开始的写入等应用提交，两者之间什么都溜不过去：应用提交时，凡是有在路由的前缀用到它作废或恢复的代码的记录都已递增，在这之前生成的发布要么以 `stale` 结束，要么发布之后留下待发布改动。前缀写入之间共享这把锁，本身互不等待；只是有应用在排队时，之后开始的写入排在它后面，直到它拿到锁或在 `lock_timeout` 放弃。新建城市与邮编不改变任何 feed 行，不拿它。等锁（两次应用，或应用与写入互等）超过连接的 `lock_timeout`（10 秒）照旧失败、什么都不写：应用、位置修改、Replace… 与删除账号得到脱敏的 `503`，路由刷新与确认得到 `409 sync_in_progress`，迁移导入回滚那个账号后停止，自动清理让那个账号原样留着（日志那一行的 `errors` 里是 `55P03`），一小时后再试。
